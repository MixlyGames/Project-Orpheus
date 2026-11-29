// Интерфейс провайдера LLM. Новый провайдер: реализовать `stream` и добавить его
// в `providerFor` внизу файла. Выбор хранится в настройках (`provider`).

import type { ProviderKind } from "./settings";
import { GEMINI_BASE, loadGeminiConfig } from "./llm-config";
import { log } from "./log";

export type Role = "user" | "assistant";

export interface Source {
  title: string;
  url: string;
  snippet: string;
}

/** Шаг ленты инструментов над ответом (пока только поиск в интернете). */
export interface SearchStep {
  id: string;
  status: "running" | "done" | "failed";
  query: string;
  sources: Source[];
  /** Короткая причина неудачи, понятная человеку. */
  reason?: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  /** Шаги поиска, которые Орфея сделала перед ответом. */
  trace?: SearchStep[];
  /** Сколько миллисекунд в сумме заняли поиски. */
  traceMs?: number;
}

export interface LLMProvider {
  readonly name: string;
  /**
   * Потоково отдаёт куски ответа. При abort бросает DOMException("AbortError").
   * onStep получает шаги инструментов (поиск), если провайдер умеет их показывать.
   */
  stream(
    messages: ChatMessage[],
    signal: AbortSignal,
    onStep?: (step: SearchStep) => void,
  ): AsyncGenerator<string, void, void>;
}

export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

// Данные о шагах приходят от сервера и из localStorage, поэтому проверяем всё, что читаем.

function parseSources(value: unknown): Source[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v): Source[] => {
    if (!v || typeof v !== "object") return [];
    const o = v as Record<string, unknown>;
    const url = typeof o.url === "string" ? o.url : "";
    if (!isHttpUrl(url)) return [];
    return [
      {
        title: typeof o.title === "string" ? o.title : "",
        url,
        snippet: typeof o.snippet === "string" ? o.snippet : "",
      },
    ];
  });
}

/** live: идущий поиск остаётся «running». У сохранённых сообщений незавершённый шаг считаем неудачным. */
export function parseStep(value: unknown, live: boolean): SearchStep | null {
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  if (typeof o.id !== "string") return null;
  const status: SearchStep["status"] =
    o.status === "done" || o.status === "failed" ? o.status : live ? "running" : "failed";
  return {
    id: o.id,
    status,
    query: typeof o.query === "string" ? o.query : "",
    sources: parseSources(o.sources),
    reason: typeof o.reason === "string" ? o.reason : undefined,
  };
}

export function normalizeTrace(value: unknown): SearchStep[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v): SearchStep[] => {
    const step = parseStep(v, false);
    return step ? [step] : [];
  });
}

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------- Заглушка: печатает ответ по буквам ----------

function buildReply(messages: ChatMessage[]): string {
  const last = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const quoted = last.length > 140 ? `${last.slice(0, 140)}…` : last;
  return (
    "Привет! Сейчас я работаю как заглушка: настоящая модель ещё не подключена, " +
    "зато потоковый вывод уже можно проверить.\n\n" +
    `Ты написал: «${quoted}»\n\n` +
    "Когда подключим LLM, здесь появится настоящий ответ."
  );
}

export const fakeProvider: LLMProvider = {
  name: "Заглушка",
  async *stream(messages, signal) {
    // Короткая пауза «подумать», чтобы был виден индикатор набора.
    await sleep(650, signal);

    const chars = Array.from(buildReply(messages));
    let i = 0;
    while (i < chars.length) {
      const size = 1 + Math.floor(Math.random() * 3);
      const chunk = chars.slice(i, i + size).join("");
      i += size;
      yield chunk;
      await sleep(14 + Math.random() * 20, signal);
    }
  },
};

// ---------- Орфея: Python-сервер по WebSocket ----------
// Сервер: orphea_server.py в PyCharm-проекте Orpheus, протокол описан в начале того файла.

/** Ошибка провайдера с текстом, который не стыдно показать в чате. */
export class ProviderError extends Error {}

const ORPHEA_URL = "ws://127.0.0.1:8765/chat";

type Incoming =
  | { kind: "token"; text: string }
  | { kind: "done" }
  | { kind: "error"; message: string }
  | { kind: "closed" }
  | { kind: "aborted" };

export const orpheaProvider: LLMProvider = {
  name: "Орфея",
  async *stream(messages, signal, onStep) {
    if (signal.aborted) throw abortError();

    const reqId = crypto.randomUUID();
    const queue: Incoming[] = [];
    let wake: (() => void) | null = null;
    let opened = false;

    const push = (item: Incoming): void => {
      queue.push(item);
      wake?.();
      wake = null;
    };

    let ws: WebSocket;
    try {
      log("orphea", "debug", "Подключаюсь к серверу Орфеи.", ORPHEA_URL);
      ws = new WebSocket(ORPHEA_URL);
    } catch {
      throw new ProviderError("Не удалось открыть соединение с сервером Орфеи.");
    }

    ws.onopen = () => {
      opened = true;
      log("orphea", "debug", "Соединение открыто, отправляю историю чата.", `Реплик: ${messages.length}`);
      // На сервер уходит только роль и текст, без шагов поиска.
      const plain = messages.map(({ role, content }) => ({ role, content }));
      ws.send(JSON.stringify({ type: "chat", id: reqId, messages: plain }));
    };
    ws.onmessage = (event) => {
      let data: {
        type?: string;
        id?: string;
        text?: string;
        message?: string;
        level?: string;
        details?: string;
        step_id?: string;
        status?: string;
        query?: string;
        sources?: unknown;
        reason?: string;
      };
      try {
        data = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (data.type === "step") {
        const step = parseStep(
          {
            id: data.step_id,
            status: data.status,
            query: data.query,
            sources: data.sources,
            reason: data.reason,
          },
          true,
        );
        if (step) onStep?.(step);
        return;
      }
      if (data.type === "log") {
        const level =
          data.level === "debug" || data.level === "warn" || data.level === "error" ? data.level : "info";
        log("orphea", level, data.message || "", data.details);
        return;
      }
      if (data.type === "ready") {
        log("orphea", "debug", "Сервер ответил и готов принять запрос.");
        return;
      }
      if (data.id !== undefined && data.id !== "" && data.id !== reqId) return;
      if (data.type === "token" && typeof data.text === "string") {
        push({ kind: "token", text: data.text });
      } else if (data.type === "done") {
        push({ kind: "done" });
      } else if (data.type === "error") {
        push({ kind: "error", message: data.message || "Ошибка на стороне сервера Орфеи." });
      }
    };
    ws.onclose = () => push({ kind: "closed" });

    // Остановка: закрываем соединение, сервер сам прервёт генерацию.
    const onAbort = () => push({ kind: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (true) {
        while (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        const item = queue.shift()!;
        if (item.kind === "token") {
          yield item.text;
        } else if (item.kind === "done") {
          return;
        } else if (item.kind === "error") {
          throw new ProviderError(item.message);
        } else if (item.kind === "aborted") {
          throw abortError();
        } else {
          const reason = opened
            ? "Соединение с Орфеей оборвалось."
            : "Не удалось подключиться к Орфее. Запусти orphea_server.py в PyCharm " +
              "и дождись строки «Орфея готова».";
          log(
            "orphea",
            "error",
            opened
              ? "Связь с сервером Орфеи оборвалась посреди ответа."
              : "Сервер Орфеи недоступен: к нему не удалось подключиться.",
            `Адрес: ${ORPHEA_URL}`,
          );
          throw new ProviderError(reason);
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      ws.onclose = null;
      ws.close();
    }
  },
};

// ---------- Gemini (Google AI Studio) ----------

/** Заготовка характера. Когда появится модуль «Личность», промпт будет браться оттуда. */
const GEMINI_SYSTEM =
  "Ты Орфея: ИИ-спутница, которая живёт на рабочем столе пользователя в виде аватара. " +
  "Отвечай по-русски, тепло и по делу, без лишней воды.";

interface GeminiContent {
  role: "user" | "model";
  parts: { text: string }[];
}

interface GeminiChunk {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

/** Gemini ждёт чередующиеся реплики, начиная с пользователя: склеиваем подряд идущие и пустые пропускаем. */
function toGeminiContents(messages: ChatMessage[]): GeminiContent[] {
  const out: GeminiContent[] = [];
  for (const m of messages) {
    const text = m.content.trim();
    if (text === "") continue;
    const role = m.role === "assistant" ? "model" : "user";
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts[0].text += `\n\n${text}`;
    else if (last || role === "user") out.push({ role, parts: [{ text }] });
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
    if (init.signal?.aborted) throw err;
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

export const geminiProvider: LLMProvider = {
  name: "Gemini",

  async *stream(messages, signal) {
    const { apiKey, model } = loadGeminiConfig();
    if (apiKey === "") {
      throw new ProviderError("Не указан API-ключ Gemini. Добавь его в разделе «Модель» → «Провайдер».");
    }
    const contents = toGeminiContents(messages);
    if (contents.length === 0) throw new ProviderError("Нечего отправлять: нет сообщения от пользователя.");

    let res: Response;
    try {
      res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: GEMINI_SYSTEM }] }, contents }),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err; // отмена пользователем: AbortError идёт дальше как есть
      throw new ProviderError("Не удалось связаться с Google. Проверь интернет.");
    }
    if (!res.ok) throw await geminiError(res);
    if (!res.body) throw new ProviderError("Gemini прислал пустой ответ.");

    let blocked = "";
    let finish = "";
    let got = false;
    // Достаёт текст из события и запоминает причину, если ответ заблокирован или оборван.
    const take = (event: string): string => {
      const chunk = parseGeminiEvent(event);
      if (!chunk) return "";
      if (chunk.promptFeedback?.blockReason) blocked = chunk.promptFeedback.blockReason;
      const candidate = chunk.candidates?.[0];
      if (candidate?.finishReason) finish = candidate.finishReason;
      return (candidate?.content?.parts ?? [])
        .filter((p) => !p.thought)
        .map((p) => p.text ?? "")
        .join("");
    };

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
          const text = take(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
          if (text !== "") {
            got = true;
            yield text;
          }
        }
      }
      const tail = take(buffer);
      if (tail !== "") {
        got = true;
        yield tail;
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }

    if (!got) {
      if (blocked) throw new ProviderError(`Gemini отказался отвечать (причина: ${blocked}).`);
      if (finish && finish !== "STOP") throw new ProviderError(`Gemini не дал ответа (причина: ${finish}).`);
      throw new ProviderError("Gemini вернул пустой ответ.");
    }
  },
};

// ---------- Выбор провайдера ----------

export function providerFor(kind: ProviderKind): LLMProvider {
  if (kind === "orphea") return orpheaProvider;
  if (kind === "gemini") return geminiProvider;
  return fakeProvider;
}
