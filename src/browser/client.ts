// Общий клиент браузера Playwright. Один браузер на всех: им пользуются инструменты (src/tools), а через
// реестр инструментов их получают все провайдеры (Gemini сейчас, потом Claude, Grok, DeepSeek, Орфея и т.д.).
// Здесь нет ничего про конкретную модель или сайт: открыть страницу, получить HTML или текст.
//
// Цепочка: этот файл → Rust-команда browser_call (src-tauri/src/browser.rs) → sidecar/browser.mjs → Edge или Chrome.
// Если страница просит капчу, sidecar открывает окно браузера, человек решает её сам, и вызов продолжается.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type CaptchaState = "waiting" | "solved" | "failed";

/** Ошибка браузера. `code` это короткий код из Rust или sidecar (timeout, captcha_timeout, blocked_url и т.д.). */
export class BrowserError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BrowserError";
  }
}

export interface PageHtml {
  url: string;
  title: string;
  html: string;
}

export interface PageText {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
}

export interface PageOptions {
  /** CSS-селектор, появления которого стоит дождаться (например, `.result` у выдачи). */
  waitFor?: string;
  /** Показать окно и ждать человека, если страница просит капчу. По умолчанию да. */
  interactive?: boolean;
  signal?: AbortSignal;
  /** Сообщает, что нужна капча (`waiting`), решена (`solved`) или нет (`failed`). */
  onCaptcha?: (state: CaptchaState) => void;
}

/** Запас на капчу: sidecar ждёт человека до 2 минут. */
const CALL_TIMEOUT_MS = 180_000;

/** Коды, при которых браузера просто нет: тогда можно уйти на запасной способ. */
const UNAVAILABLE = new Set(["no_node", "no_script", "no_browser", "sidecar_start", "sidecar_write", "sidecar_exit"]);

export function isBrowserUnavailable(err: unknown): boolean {
  return err instanceof BrowserError && UNAVAILABLE.has(err.code);
}

/** Короткая причина для человека. */
export function describeBrowserError(code: string): string {
  switch (code) {
    case "no_node":
      return "для браузера нужен Node.js, а он не найден";
    case "no_script":
      return "не найден скрипт браузера";
    case "no_browser":
      return "не нашёл Edge или Chrome для браузера";
    case "blocked_url":
      return "этот адрес открывать нельзя";
    case "captcha":
      return "сайт просит капчу";
    case "captcha_timeout":
      return "капчу не решили вовремя";
    case "captcha_closed":
      return "окно с капчей закрыли";
    case "timeout":
      return "страница не ответила вовремя";
    case "nav_failed":
      return "страница не открылась";
    case "bad_request":
      return "некорректный адрес";
    default:
      return "браузер недоступен";
  }
}

function abortError(): DOMException {
  return new DOMException("Запрос отменён.", "AbortError");
}

async function call<T>(method: string, params: Record<string, unknown>, opts: PageOptions): Promise<T> {
  if (opts.signal?.aborted) throw abortError();

  let unlisten: (() => void) | undefined;
  if (opts.onCaptcha) {
    const notify = opts.onCaptcha;
    unlisten = await listen<{ event?: string; state?: CaptchaState }>("browser-event", (e) => {
      if (e.payload.event === "captcha" && e.payload.state) notify(e.payload.state);
    });
  }

  try {
    const work = invoke<T>("browser_call", { method, params, timeoutMs: CALL_TIMEOUT_MS }).catch((err: unknown) => {
      throw new BrowserError(String(err));
    });
    const { signal } = opts;
    if (!signal) return await work;
    // Остановить уже запущенную загрузку нельзя, но ждать её после отмены не нужно.
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(abortError()), { once: true });
    });
    return await Promise.race([work, aborted]);
  } finally {
    unlisten?.();
  }
}

/** Отрисованный HTML страницы (после выполнения скриптов). Разбор остаётся на стороне вызывающего. */
export function fetchHtml(url: string, opts: PageOptions = {}): Promise<PageHtml> {
  return call<PageHtml>("page.html", { url, waitFor: opts.waitFor, interactive: opts.interactive ?? true }, opts);
}

/** Читаемый текст страницы (основной контент без меню и подвала). */
export function fetchText(url: string, opts: PageOptions & { maxChars?: number } = {}): Promise<PageText> {
  return call<PageText>(
    "page.text",
    { url, waitFor: opts.waitFor, interactive: opts.interactive ?? true, maxChars: opts.maxChars },
    opts,
  );
}

/** Закрывает браузер (освобождает память). Следующий вызов запустит его заново. */
export async function stopBrowser(): Promise<void> {
  try {
    await invoke("browser_stop");
  } catch {
    // Уже остановлен.
  }
}
/** Запоминает выбранный браузер и перезапускает sidecar. null = авто. */
export async function setBrowserChannel(channel: "msedge" | "chrome" | "chromium" | null): Promise<void> {
  await invoke("browser_set_channel", { channel });
}

/** Текущий браузер, которым реально работает sidecar (после отката). */
export async function getBrowserInfo(): Promise<{ browser: string; visible: boolean } | null> {
  try {
    const result = await invoke<{ ok: boolean; browser: string; visible: boolean }>("browser_call", {
      method: "info",
      params: null,
      timeoutMs: 5000,
    });
    return result.ok ? { browser: result.browser, visible: result.visible } : null;
  } catch {
    return null;
  }
}
