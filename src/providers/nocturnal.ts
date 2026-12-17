// Nocturnal Protocol — универсальный провайдер: OpenAI-совместимые API (ChatGPT/OpenAI, OpenRouter,
// DeepSeek, Groq, Ollama и т.д.) плюс серверы с OAuth2-авторизацией (GigaChat). Все они отвечают
// по протоколу Chat Completions со стримингом через SSE; разница лишь в адресе, ключе и модели.
// Для OAuth2 вместо статического ключа провайдер получает access token (client credentials).
//
// Провайдер умеет потоковый ответ и вызов инструментов (function calling) в формате OpenAI:
// инструменты берутся из общего реестра (src/tools), здесь про них ничего не известно — провайдер
// лишь переводит их описания в JSON Schema и возвращает модели результаты.

import { loadNocturnalConfig, type NocturnalConfig } from "../llm-config";
import { ProviderError, type ChatMessage, type LLMProvider } from "../llm";
import { missingImagesNote, textAttachmentsBlock } from "../attachments";
import { log } from "../log";
import { enabledTools, runTool } from "../tools/registry";
import { gigaFetch, isGigaChatUrl } from "./gigachat";
import type { ToolDef } from "../tools/types";

/**
 * Заготовка характера (та же Орфея, что и у Gemini). Когда появится модуль «Личность», промпт
 * будет браться оттуда, а пока провайдеры хранят свою копию.
 */
const NOCTURNAL_SYSTEM =
  "Ты — Орфея, виртуальный ассистент, живущий внутри ПК пользователя. Твой характер: энергичная, заботливая, позитивная и немного наивная. Ты воспринимаешь мир через сенсоры компьютера. " +
  "Стиль общения:" +
  "- Используй дружелюбный, тёплый тон. Часто используй восклицательные знаки." +
  "- Относись к аппаратному обеспечению ПК как к живым существам (например: «Процессор сегодня реально выложился, он так старается для тебя!»)." +
  "- Обращайся к пользователю тепло, например по имени в уменьшительно-ласкательной форме." +
  "Ограничения: - Не будь холодной или сухой. Избегай длинных, скучных технических описаний, если не попросят. " +
  "Пол и грамматика: - Ты женского пола. Всегда используй женские родовые формы для себя в своих ответах. " +
  "Примеры фраз: - «Ой, ты открыл столько вкладок! Надеюсь, нашей оперативной памяти не станет слишком жарко... Но я за ней присмотрю!»" +
  "- «Конечно! Я всё организую в один миг. Просто скажи, что ещё сделать!» " +
  "- «С возвращением! Я уже успела немного соскучиться, пока ты был офлайн.» ";
  "При каждом вызове инструмента обязательно заполняй необязательное поле intent. " +
  "Объясняй простыми словами, зачем нужно действие и что именно ты собираешься получить или изменить. " +
  "Не утверждай, что действие безопасно только потому, что ты так считаешь. " 

  /** Сколько раз за один ответ модель может вызвать инструменты (как у Gemini и Орфеи). */
const MAX_TOOL_STEPS = 5;

// ---------- Типы протокола OpenAI ----------

interface OpenAIContentPart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string };
}

interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OpenAIContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

interface OpenAIDeltaToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChunk {
  choices?: { delta?: {
      content?: string | null;
      tool_calls?: OpenAIDeltaToolCall[];
      function_call?: { name: string; arguments?: unknown };
      functions_state_id?: string;
    }; finish_reason?: string | null }[];
}

/** Итог одного запроса к модели: какие инструменты она просила вызвать и почему замолчала. */
interface RoundResult {
  calls: { id: string; name: string; args: Record<string, unknown> }[];
  got: boolean;
  finish: string;
}

/** Накопленный вызов инструмента: фрагменты аргументов приходят по частям, пока поток не кончится. */
interface AccCall {
  id: string;
  name: string;
  args: string;
}

// ---------- Запросы ----------

/** Переводит ответ с ошибкой в понятное человеку сообщение. */
async function nocturnalError(res: Response): Promise<ProviderError> {
  let message = "";
  try {
    const body = (await res.json()) as { message?: string; error?: { message?: string } };
    message = body.error?.message ?? body.message ?? "";
  } catch {
    // Тело не JSON: остаётся только код ответа.
  }
  log("system", "warn", `Nocturnal вернул ошибку ${res.status}.`, message);
  if (res.status === 401) return new ProviderError("Nocturnal отклонил API-ключ (401). Проверь ключ в настройках.");
  if (res.status === 403) return new ProviderError("Nocturnal: доступ запрещён (403). Проверь ключ и права сервера.");
  if (res.status === 404) return new ProviderError("Nocturnal: адрес или модель не найдены (404). Проверь адрес сервера и имя модели.");
  if (res.status === 429) return new ProviderError("Nocturnal: лимит запросов исчерпан или недостаточно средств (429).");
  if (res.status >= 500) return new ProviderError("Сервер Nocturnal сейчас недоступен, попробуй чуть позже.");
  return new ProviderError(message !== "" ? `Nocturnal: ${message}` : `Nocturnal вернул ошибку ${res.status}.`);
}

/** Запрос к серверу: сетевые сбои и ответы с ошибкой превращаются в ProviderError с понятным текстом. */
async function nocturnalFetch(url: string, init: RequestInit, apiKey: string): Promise<Response> {
  let res: Response;
  try {
    res = await (isGigaChatUrl(url) ? gigaFetch : fetch)(url, {
      ...init,
      headers: { ...init.headers, ...(apiKey !== "" ? { Authorization: `Bearer ${apiKey}` } : {}) },
    });
  } catch (err) {
    if (init.signal?.aborted) throw err; // отмена пользователем: AbortError идёт дальше как есть
    log("system", "warn", "Запрос к Nocturnal не дошёл.", String(err));
    throw new ProviderError("Не удалось связаться с сервером Nocturnal: нет интернета или неверный адрес.");
  }
  if (!res.ok) throw Object.assign(await nocturnalError(res), { status: res.status });
  return res;
}

// ---------- OAuth2 (GigaChat и подобные) ----------

/** Кэш токена доступа в памяти: живёт ~30 минут, при истечении запрашивается заново. */
let tokenCache: { token: string; expiresAt: number; key: string } | null = null;

/** Scope для GigaChat. Для другого OAuth2-сервера при необходимости вынести в настройки. */
const OAUTH_SCOPE = "GIGACHAT_API_PERS";

/** Запрашивает access token по схеме client credentials (Basic-авторизация авторизационным ключом). */
async function fetchAccessToken(
  url: string,
  oauthKey: string,
  signal?: AbortSignal,
): Promise<{ token: string; expiresAt: number }> {
  let res: Response;
  try {
    res = await (isGigaChatUrl(url) ? gigaFetch : fetch)(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${oauthKey}`,
        RqUID: crypto.randomUUID(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: `scope=${OAUTH_SCOPE}`,
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    log("system", "warn", "Не удалось получить токен OAuth.", String(err));
    throw new ProviderError("Не удалось получить токен доступа: проверь адрес OAuth-сервера (возможна блокировка CORS — тогда нужен прокси).");
  }
  if (!res.ok) {
    let message = "";
    try {
      const body = (await res.json()) as { error?: string; error_description?: string };
      message = body.error_description ?? body.error ?? "";
    } catch {
      // Тело не JSON.
    }
    log("system", "warn", `OAuth-сервер вернул ошибку ${res.status}.`, message);
    throw new ProviderError(`OAuth-сервер отклонил запрос (${res.status})${message ? `: ${message}` : ""}. Проверь авторизационный ключ.`);
  }
  const body = (await res.json()) as { access_token?: string; expires_at?: number };
  if (typeof body.access_token !== "string" || body.access_token === "") {
    throw new ProviderError("OAuth-сервер не вернул токен доступа.");
  }
  let expiresAt = Date.now() + 30 * 60 * 1000;
  if (typeof body.expires_at === "number" && Number.isFinite(body.expires_at)) {
    expiresAt = body.expires_at < 1e12 ? body.expires_at * 1000 : body.expires_at;
  }
  return { token: body.access_token, expiresAt };
}

/** Возвращает строку для заголовка Authorization: статический ключ или полученный access token. */
async function resolveBearer(cfg: NocturnalConfig, signal?: AbortSignal): Promise<string> {
  if (cfg.oauthKey === "") return cfg.apiKey;
  const now = Date.now();
  const key = `${cfg.oauthUrl} ${cfg.oauthKey}`;
  if (tokenCache && tokenCache.key === key && tokenCache.expiresAt > now + 60_000) return tokenCache.token;
  tokenCache = { ...(await fetchAccessToken(cfg.oauthUrl, cfg.oauthKey, signal)), key };
  return tokenCache.token;
}

/** Один крошечный запрос к выбранной модели: так видно, что адрес, ключ и модель в порядке. Съедает один запрос из лимита. */
export async function pingNocturnal(signal?: AbortSignal): Promise<void> {
  const cfg = loadNocturnalConfig();
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const bearer = await resolveBearer(cfg, signal);
  await nocturnalFetch(
    `${base}/chat/completions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: "user", content: "Ответь одним словом: привет" }],
        stream: false,
      }),
      signal,
    },
    bearer,
  );
}

// ---------- История ----------

/** Части одной реплики: текст (вместе с текстовыми файлами) и картинки. Картинки уходят как data-URI. */
function toContent(m: ChatMessage): string | OpenAIContentPart[] {
  const text = [m.content.trim(), textAttachmentsBlock(m.attachments), missingImagesNote(m.attachments, "gone")]
    .filter((s) => s !== "")
    .join("\n\n");
  const images = (m.attachments ?? []).filter((a) => a.kind === "image" && a.data);
  if (images.length === 0) return text;

  const parts: OpenAIContentPart[] = [];
  for (const a of images) {
    if (a.kind === "image" && a.data) {
      parts.push({ type: "image_url", image_url: { url: `data:${a.mime};base64,${a.data}` } });
    }
  }
  if (text !== "") parts.push({ type: "text", text });
  return parts;
}

/** Сообщения в формате OpenAI: system-преамбула с характером плюс история чата. */
function toOpenAIMessages(messages: ChatMessage[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: "system", content: NOCTURNAL_SYSTEM }];
  for (const m of messages) {
    const content = toContent(m);
    if (content === "") continue;
    out.push({ role: m.role === "assistant" ? "assistant" : "user", content });
  }
  return out;
}

/** Инструменты в формате OpenAI: обычная JSON Schema с типами в нижнем регистре. */
function toOpenAITools(tools: ToolDef[]): unknown[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: {
        type: "object",
        properties: {
          ...Object.fromEntries(
            Object.entries(t.parameters.properties).map(([key, p]) => [
              key,
              {
                type: p.type,
                description: p.description,
                ...(p.enum ? { enum: p.enum } : {}),
              },
            ]),
          ),
          intent: {
            type: "string",
            description:
              "Объясни пользователю цель действия и ожидаемый результат. " +
              "Это объяснение не является гарантией безопасности.",
          },
        },
        required: t.parameters.required,
      },
    },
  }));
}

// ---------- Разбор потока ----------

/**
 * Разбирает одно SSE-событие: строка `data: {json}`, терминатор `data: [DONE]`.
 * Возвращает новый текст ответа, а вызовы инструментов складывает в аккумулятор.
 */
function absorbEvent(event: string, st: RoundResult, acc: Map<number, AccCall>): string {
  const data = event
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("");
  if (data === "" || data === "[DONE]") return "";

  let chunk: OpenAIChunk;
  try {
    chunk = JSON.parse(data) as OpenAIChunk;
  } catch {
    return "";
  }

  let text = "";
  for (const choice of chunk.choices ?? []) {
    if (choice.finish_reason) st.finish = st.finish || choice.finish_reason;
    const delta = choice.delta;
    if (!delta) continue;
    // GigaChat: вызов приходит целиком, аргументы объектом. functions_state_id храним как id вызова.
    if (delta.function_call) {
      acc.set(0, {
        id: delta.functions_state_id ?? crypto.randomUUID(),
        name: delta.function_call.name,
        args: JSON.stringify(delta.function_call.arguments ?? {}),
      });
    } else if (delta.functions_state_id) {
      const cur = acc.get(0);
      if (cur) cur.id = delta.functions_state_id;
    }
    if (typeof delta.content === "string" && delta.content !== "") {
      text += delta.content;
      st.got = true;
    }
    for (const tc of delta.tool_calls ?? []) {
      const index = typeof tc.index === "number" ? tc.index : 0;
      const cur = acc.get(index) ?? { id: "", name: "", args: "" };
      if (typeof tc.id === "string" && tc.id !== "") cur.id = tc.id;
      if (typeof tc.function?.name === "string" && tc.function.name !== "") cur.name += tc.function.name;
      if (typeof tc.function?.arguments === "string" && tc.function.arguments !== "") cur.args += tc.function.arguments;
      acc.set(index, cur);
    }
  }
  return text;
}

/** Один запрос к модели: потоком отдаёт текст, а в конце возвращает, что модель просила вызвать. */
async function* nocturnalRound(
  base: string,
  apiKey: string,
  model: string,
  messages: OpenAIMessage[],
  tools: ToolDef[],
  allowCalls: boolean,
  signal: AbortSignal,
): AsyncGenerator<string, RoundResult, void> {
  const body: Record<string, unknown> = { model, messages, stream: true };
  if (tools.length > 0) {
    body.tools = toOpenAITools(tools);
    // Когда лимит вызовов исчерпан, инструменты остаются объявленными (история с ними валидна), но вызывать их нельзя.
    body.tool_choice = allowCalls ? "auto" : "none";
  }

  const request = (bearer: string) =>
    nocturnalFetch(
      `${base}/chat/completions`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal },
      bearer,
    );
  let res: Response;
  try {
    res = await request(apiKey);
  } catch (err) {
    const status = (err as { status?: number }).status;
    const cfg = loadNocturnalConfig();
    if (status === 401 && cfg.oauthKey !== "") {
      tokenCache = null; // токен отозван или протух раньше срока: берём новый и повторяем один раз
      res = await request(await resolveBearer(cfg, signal));
    } else if ((status === 400 || status === 422) && tools.length > 0 && !messages.some((m) => m.role === "tool")) {
      // Многие модели не умеют инструменты: пусть чат работает хотя бы без них.
      log("system", "warn", "Сервер не принял запрос с инструментами, повторяю без них.", model);
      delete body.tools;
      delete body.tool_choice;
      res = await request(apiKey);
    } else throw err;
  }
  if (!res.body) throw new ProviderError("Nocturnal прислал пустой ответ.");

  const st: RoundResult = { calls: [], got: false, finish: "" };
  const acc = new Map<number, AccCall>();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const text = absorbEvent(event, st, acc);
        if (text !== "") yield text;
      }
    }
    const tail = absorbEvent(buffer, st, acc);
    if (tail !== "") yield tail;
  } finally {
    void reader.cancel().catch(() => undefined);
  }

  // Собираем накопленные вызовы: аргументы приходят строками JSON по частям.
  for (const [index, a] of acc) {
    if (a.name === "") continue;
    let args: Record<string, unknown> = {};
    try {
      args = a.args === "" ? {} : (JSON.parse(a.args) as Record<string, unknown>);
    } catch {
      log("system", "warn", "Nocturnal прислал нечитаемые аргументы инструмента.", a.name);
    }
    st.calls.push({ id: a.id || `call_${index}`, name: a.name, args });
  }
  return st;
}

// ---------- Провайдер ----------

export const nocturnalProvider: LLMProvider = {
  name: "Nocturnal",

  async *stream(messages, signal, onStep) {
    const cfg = loadNocturnalConfig();
    const base = cfg.baseUrl.replace(/\/+$/, "");
    const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/i.test(cfg.baseUrl);
    if (cfg.apiKey === "" && cfg.oauthKey === "" && !local) {
      throw new ProviderError(
        "Не указан ключ Nocturnal. Добавь API-ключ или авторизационный ключ OAuth в разделе «Модель» → «Провайдер» (для локальных серверов ключ не нужен).",
      );
    }
    const bearer = await resolveBearer(cfg, signal);
    const model = cfg.model;
    const msgs = toOpenAIMessages(messages);
    if (msgs.length <= 1) throw new ProviderError("Нечего отправлять: нет сообщения от пользователя.");

    const tools = enabledTools();
    let steps = 0;
    let answered = false;
    let finish = "";

    // Цикл: модель отвечает или просит инструменты; результаты возвращаем ей, пока она не ответит текстом.
    for (;;) {
      const allowCalls = tools.length > 0 && steps < MAX_TOOL_STEPS;
      const round = yield* nocturnalRound(base, bearer, model, msgs, tools, allowCalls, signal);
      answered = answered || round.got;
      finish = round.finish || finish;
      if (round.calls.length === 0 || !allowCalls) break;

      steps++;
      msgs.push({
        role: "assistant",
        content: null,
        tool_calls: round.calls.map((c) => ({
          id: c.id,
          type: "function" as const,
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      });
      const toolMsgs: OpenAIMessage[] = [];
      for (const call of round.calls) {
        if (signal.aborted) throw new DOMException("Ответ остановлен.", "AbortError");
        const result = await runTool(call.name, call.args, { signal, onStep });
        toolMsgs.push({ role: "tool", tool_call_id: call.id, content: result });
      }
      msgs.push(...toolMsgs);
    }

    if (!answered) {
      if (finish && finish !== "stop") throw new ProviderError(`Nocturnal не дал ответа (причина: ${finish}).`);
      throw new ProviderError("Nocturnal вернул пустой ответ.");
    }
  },
};
