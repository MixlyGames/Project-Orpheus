// GigaChat: запросы идут через Rust (свой корневой сертификат), а тело переводится из формата
// OpenAI (tools / role "tool") в формат GigaChat (functions / role "function").
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";

const HOSTS = ["ngw.devices.sberbank.ru", "gigachat.devices.sberbank.ru", "api.giga.chat"];

type GigaEvent =
  | { type: "head"; status: number }
  | { type: "chunk"; bytes: number[] }
  | { type: "end" }
  | { type: "error"; message: string };

export function isGigaChatUrl(url: string): boolean {
  try {
    return HOSTS.includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

interface AnyMessage {
  role: string;
  content: unknown;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}

function toGigaBody(raw: string): string {
  const body = JSON.parse(raw);
  const names = new Map<string, string>();
  const messages: unknown[] = [];
  for (const m of body.messages as AnyMessage[]) {
    const call = m.tool_calls?.[0];
    if (call) {
      names.set(call.id, call.function.name);
      messages.push({
        role: "assistant",
        content: "",
        function_call: { name: call.function.name, arguments: JSON.parse(call.function.arguments) },
        functions_state_id: call.id,
      });
    } else if (m.role === "tool") {
      const name = names.get(m.tool_call_id ?? "");
      if (name) messages.push({ role: "function", name, content: JSON.stringify({ result: m.content }) });
    } else if (Array.isArray(m.content)) {
      // Картинки GigaChat принимает только через загрузку файлов, этого здесь пока нет.
      const text = (m.content as { text?: string }[]).map((p) => p.text ?? "").join("");
      messages.push({ role: m.role, content: `${text}\n\n[Картинка не отправлена: для GigaChat это пока не поддерживается]` });
    } else {
      messages.push(m);
    }
  }
  body.messages = messages;
  if (body.tools) {
    body.functions = (body.tools as { function: unknown }[]).map((t) => t.function);
    body.function_call = body.tool_choice === "none" ? "none" : "auto";
    delete body.tools;
    delete body.tool_choice;
  }
  return JSON.stringify(body);
}

/** Замена fetch для GigaChat: тот же Response со стримом, но сеть на стороне Rust. */
export function gigaFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (!isTauri()) return Promise.reject(new Error("GigaChat работает только в приложении Tauri, не в браузере."));
  const signal = init.signal;
  const aborted = () => new DOMException("Ответ остановлен.", "AbortError");
  if (signal?.aborted) return Promise.reject(aborted());

  const raw = String(init.body ?? "");
  const body = url.endsWith("/chat/completions") ? toGigaBody(raw) : raw;
  const id = crypto.randomUUID();

  return new Promise((resolve, reject) => {
    let done = false;
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    let started: Promise<unknown> = Promise.resolve();
    const stop = () => void started.then(() => invoke("gigachat_abort", { id })).catch(() => undefined);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
      cancel() {
        if (done) return;
        done = true;
        stop();
      },
    });
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      if (error) {
        ctrl.error(error);
        reject(error);
      } else ctrl.close();
    };
    const onAbort = () => {
      finish(aborted());
      stop();
    };
    signal?.addEventListener("abort", onAbort);

    const channel = new Channel<GigaEvent>();
    channel.onmessage = (e) => {
      if (done) return;
      if (e.type === "head") resolve(new Response(stream, { status: e.status }));
      else if (e.type === "chunk") ctrl.enqueue(new Uint8Array(e.bytes));
      else if (e.type === "end") finish();
      else finish(new Error(e.message));
    };
    const headers = Object.fromEntries(new Headers(init.headers));
    started = invoke("gigachat_start", { id, url, headers, body, channel });
    started.catch((err) => finish(new Error(String(err))));
  });
}
