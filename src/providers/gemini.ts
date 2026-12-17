// Провайдер Gemini (Google AI Studio): потоковый ответ, вызов инструментов (function calling),
// список моделей и проверка ключа. Инструменты берутся из общего реестра (src/tools), здесь про них
// ничего не известно: провайдер лишь переводит их описания в формат Gemini и возвращает модели результаты.
//
// Gemini 3 требует вернуть «подписи мыслей» (thoughtSignature) вместе с вызовом функции, поэтому ответ
// модели в истории вызовов мы сохраняем частями ровно так, как он пришёл, и ничего не склеиваем.

import { GEMINI_BASE, loadGeminiConfig } from "../llm-config";
import { ProviderError, type ChatMessage, type LLMProvider } from "../llm";
import { missingImagesNote, textAttachmentsBlock } from "../attachments";
import { log } from "../log";
import { enabledTools, runTool } from "../tools/registry";
import type { ToolDef } from "../tools/types";

/** Заготовка характера. Когда появится модуль «Личность», промпт будет браться оттуда. (Пометка от автора: Данный системный промпт был изменен вместе с Гемини.) */
const GEMINI_SYSTEM =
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
  
/** Сколько раз за один ответ модель может вызвать инструменты (как у Орфеи). */
const MAX_TOOL_STEPS = 5;

type GeminiPart = Record<string, unknown>;

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

interface GeminiChunk {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

/** Итог одного запроса к модели: что она сказала, какие инструменты просила и почему замолчала. */
interface RoundResult {
  parts: GeminiPart[];
  calls: GeminiCall[];
  got: boolean;
  blocked: string;
  finish: string;
}

// ---------- Запросы ----------

/** Переводит ответ с ошибкой в понятное человеку сообщение. */
async function geminiError(res: Response): Promise<ProviderError> {
  let message = "";
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    message = body.error?.message ?? "";
  } catch {
    // Тело не JSON: остаётся только код ответа.
  }
  log("system", "warn", `Gemini вернул ошибку ${res.status}.`, message);
  if (res.status === 429) {
    return new ProviderError("Лимит бесплатного тарифа Gemini исчерпан (запросов в минуту или в день). Подожди или выбери другую модель.");
  }
  if (res.status === 400 && /api key/i.test(message)) {
    return new ProviderError("Gemini не принял API-ключ: проверь, что он вставлен целиком.");
  }
  if (res.status === 401 || res.status === 403) {
    return new ProviderError("Gemini отклонил ключ или доступ запрещён: проверь ключ и доступен ли Gemini API в твоём регионе.");
  }
  if (res.status === 404) return new ProviderError("Такой модели нет в Gemini API. Выбери другую модель в настройках.");
  if (res.status >= 500) return new ProviderError("Сервер Gemini сейчас недоступен, попробуй чуть позже.");
  return new ProviderError(message !== "" ? `Gemini: ${message}` : `Gemini вернул ошибку ${res.status}.`);
}

/** Запрос к Gemini API: сетевые сбои и ответы с ошибкой превращаются в ProviderError с понятным текстом. */
async function geminiFetch(url: string, init: RequestInit, apiKey: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { ...init.headers, "x-goog-api-key": apiKey } });
  } catch (err) {
    if (init.signal?.aborted) throw err; // отмена пользователем: AbortError идёт дальше как есть
    log("system", "warn", "Запрос к Gemini не дошёл.", String(err));
    throw new ProviderError("Не удалось связаться с Google: нет интернета или запрос заблокирован.");
  }
  if (!res.ok) throw await geminiError(res);
  return res;
}

export interface GeminiModelInfo {
  id: string;
  label: string;
}

/** Не чатовые модели (озвучка, картинки, эмбеддинги, живой звук): в выбор их не берём. */
const GEMINI_NON_CHAT = /tts|image|embedding|aqa|live|audio|imagen|veo|robotics|computer-use/i;

/** Модели, которые умеют отвечать текстом, по ключу. Заодно это проверка ключа: бесплатная и без расхода лимита. */
export async function listGeminiModels(apiKey: string, signal?: AbortSignal): Promise<GeminiModelInfo[]> {
  const out: GeminiModelInfo[] = [];
  let pageToken = "";
  for (let page = 0; page < 5; page++) {
    const url = `${GEMINI_BASE}/models?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const res = await geminiFetch(url, { signal }, apiKey);
    const body = (await res.json()) as {
      models?: { name?: string; displayName?: string; supportedGenerationMethods?: string[] }[];
      nextPageToken?: string;
    };
    for (const m of body.models ?? []) {
      const id = (m.name ?? "").replace(/^models\//, "");
      if (!id.startsWith("gemini") || GEMINI_NON_CHAT.test(id)) continue;
      if (!m.supportedGenerationMethods?.includes("generateContent")) continue;
      out.push({ id, label: m.displayName || id });
    }
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return out;
}

/** Один крошечный запрос к выбранной модели: так видно, что ключ, модель и лимиты в порядке. Съедает один запрос из лимита. */
export async function pingGemini(apiKey: string, model: string, signal?: AbortSignal): Promise<void> {
  await geminiFetch(
    `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "Ответь одним словом: привет" }] }],
        generationConfig: { maxOutputTokens: 32 },
      }),
      signal,
    },
    apiKey,
  );
}

// ---------- История и разбор потока ----------

/**
 * Части одной реплики: текст (вместе с текстовыми файлами) и картинки. Картинки уходят как настоящие
 * изображения (inlineData), а если их содержимого уже нет (чат из прошлого запуска) — пометкой в тексте.
 */
function toParts(m: ChatMessage): GeminiPart[] {
  const text = [m.content.trim(), textAttachmentsBlock(m.attachments), missingImagesNote(m.attachments, "gone")]
    .filter((s) => s !== "")
    .join("\n\n");
  const parts: GeminiPart[] = [];
  for (const a of m.attachments ?? []) {
    if (a.kind === "image" && a.data) parts.push({ inlineData: { mimeType: a.mime, data: a.data } });
  }
  if (text !== "") parts.push({ text });
  return parts;
}

/** Gemini ждёт чередующиеся реплики, начиная с пользователя: склеиваем подряд идущие и пустые пропускаем. */
function toGeminiContents(messages: ChatMessage[]): GeminiContent[] {
  const out: GeminiContent[] = [];
  for (const m of messages) {
    const parts = toParts(m);
    if (parts.length === 0) continue;
    const role = m.role === "assistant" ? "model" : "user";
    const last = out[out.length - 1];
    if (last && last.role === role) {
      last.parts.push(...parts);
    } else if (last || role === "user") {
      out.push({ role, parts });
    }
  }
  return out;
}

/** Событие SSE: строки «data: {json}». Битые события пропускаем. */
function parseGeminiEvent(event: string): GeminiChunk | null {
  const data = event
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("");
  if (data === "") return null;
  try {
    return JSON.parse(data) as GeminiChunk;
  } catch {
    return null;
  }
}

/** Забирает из куска потока части ответа, вызовы инструментов и причины остановки. Возвращает новый текст. */
function absorb(chunk: GeminiChunk, st: RoundResult): string[] {
  if (chunk.promptFeedback?.blockReason) st.blocked = chunk.promptFeedback.blockReason;
  const candidate = chunk.candidates?.[0];
  if (candidate?.finishReason) st.finish = candidate.finishReason;

  const texts: string[] = [];
  for (const part of candidate?.content?.parts ?? []) {
    st.parts.push(part); // возвращаем модели как есть, вместе с thoughtSignature

    const call = part.functionCall;
    if (call && typeof call === "object") {
      const c = call as { id?: unknown; name?: unknown; args?: unknown };
      if (typeof c.name === "string") {
        st.calls.push({
          id: typeof c.id === "string" ? c.id : undefined,
          name: c.name,
          args: c.args && typeof c.args === "object" ? (c.args as Record<string, unknown>) : {},
        });
      }
      continue;
    }

    if (typeof part.text === "string" && part.text !== "" && part.thought !== true) {
      texts.push(part.text);
      st.got = true;
    }
  }
  return texts;
}

/** Инструменты в формате Gemini. Типы схемы он описывает заглавными (OBJECT, STRING), как в его документации. */
function toDeclarations(tools: ToolDef[]): unknown[] {
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: {
          type: "OBJECT",
          properties: {
            ...Object.fromEntries(
              Object.entries(t.parameters.properties).map(([key, p]) => [
                key,
                { ...p, type: p.type.toUpperCase() },
              ]),
            ),
            intent: {
              type: "STRING",
              description:
                "Кратко объясни пользователю, зачем ты вызываешь этот инструмент и что собираешься сделать. Не более 500 символов.",
            },
          },
          required: t.parameters.required,
        },
      })),
    },
  ];
}

/** Один запрос к модели: потоком отдаёт текст, а в конце возвращает, что модель сказала и что просила вызвать. */
async function* geminiRound(
  apiKey: string,
  model: string,
  contents: GeminiContent[],
  tools: ToolDef[],
  allowCalls: boolean,
  signal: AbortSignal,
): AsyncGenerator<string, RoundResult, void> {
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: GEMINI_SYSTEM }] },
    contents,
  };
  if (tools.length > 0) {
    body.tools = toDeclarations(tools);
    // Когда лимит вызовов исчерпан, инструменты остаются объявленными (история с ними валидна), но вызывать их нельзя.
    body.toolConfig = { functionCallingConfig: { mode: allowCalls ? "AUTO" : "NONE" } };
  }

  const res = await geminiFetch(
    `${GEMINI_BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal },
    apiKey,
  );
  if (!res.body) throw new ProviderError("Gemini прислал пустой ответ.");

  const st: RoundResult = { parts: [], calls: [], got: false, blocked: "", finish: "" };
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
        const chunk = parseGeminiEvent(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (!chunk) continue;
        for (const text of absorb(chunk, st)) yield text;
      }
    }
    const tail = parseGeminiEvent(buffer);
    if (tail) for (const text of absorb(tail, st)) yield text;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return st;
}

// ---------- Провайдер ----------

export const geminiProvider: LLMProvider = {
  name: "Gemini",

  async *stream(messages, signal, onStep) {
    const { apiKey, model } = loadGeminiConfig();
    if (apiKey === "") {
      throw new ProviderError("Не указан API-ключ Gemini. Добавь его в разделе «Модель» → «Провайдер».");
    }
    const contents = toGeminiContents(messages);
    if (contents.length === 0) throw new ProviderError("Нечего отправлять: нет сообщения от пользователя.");

    const tools = enabledTools();
    let steps = 0;
    let answered = false;
    let blocked = "";
    let finish = "";

    // Цикл: модель отвечает или просит инструменты; результаты возвращаем ей, пока она не ответит текстом.
    for (;;) {
      const allowCalls = tools.length > 0 && steps < MAX_TOOL_STEPS;
      const round = yield* geminiRound(apiKey, model, contents, tools, allowCalls, signal);
      answered = answered || round.got;
      blocked = round.blocked || blocked;
      finish = round.finish || finish;
      if (round.calls.length === 0 || !allowCalls) break;

      steps++;
      contents.push({ role: "model", parts: round.parts });
      const responses: GeminiPart[] = [];
      for (const call of round.calls) {
        if (signal.aborted) throw new DOMException("Ответ остановлен.", "AbortError");
        const result = await runTool(call.name, call.args, { signal, onStep });
        responses.push({
          functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response: { result } },
        });
      }
      contents.push({ role: "user", parts: responses });
    }

    if (!answered) {
      if (blocked) throw new ProviderError(`Gemini отказался отвечать (причина: ${blocked}).`);
      if (finish && finish !== "STOP") throw new ProviderError(`Gemini не дал ответа (причина: ${finish}).`);
      throw new ProviderError("Gemini вернул пустой ответ.");
    }
  },
};
