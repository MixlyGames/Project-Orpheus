// Инструмент web_search для облачных провайдеров. Выдачу получаем через общий браузер Playwright (src/browser)
// и пробуем поисковики по очереди (src/tools/search-engines.ts): если один лёг или просит капчу, берём следующий.
// Платных API нет: поисковики открываются как обычные страницы.
//
// Порядок такой. Сначала все поисковики по очереди без окна. Если ни один не ответил, а кто-то просил капчу,
// один раз открываем окно браузера на этом поисковике, человек решает капчу сам, и поиск продолжается.
// Если браузера нет (нет Node.js, Edge или Chrome), работает прежний путь: Rust-команда web_search_html
// (DuckDuckGo, из окна запросы блокирует CORS). Лимиты те же, что у Орфеи в tools.py.

import { invoke } from "@tauri-apps/api/core";
import { BrowserError, describeBrowserError, fetchHtml, isBrowserUnavailable } from "../browser/client";
import type { Source, ToolKind } from "../llm";
import { log } from "../log";
import { FALLBACK_ENGINE, enabledEngines, parseEngineHtml, type SearchEngine } from "./search-engines";
import type { ToolDef } from "./types";

const MAX_RESULTS = 5; // сколько результатов брать
const SNIPPET_LEN = 350; // длина выдержки из каждого результата
const TOTAL_LEN = 2500; // общий потолок текста для модели
const UI_SNIPPET_LEN = 300;

const BLOCKED = /anomaly|captcha|unusual traffic|bots use duckduckgo/i;

const KIND: ToolKind = "search";
const TITLE = "Поиск в интернете";

const isAbort = (err: unknown): boolean => err instanceof DOMException && err.name === "AbortError";

/** Код ошибки из Rust (timeout, network, http_NNN, empty) в короткую причину для человека. */
function failureReason(code: string): string {
  if (code === "timeout") return "поиск не ответил вовремя";
  if (code === "empty") return "пустой запрос";
  if (code === "network") return "нет связи с поиском";
  if (/^http_(202|403|429)$/.test(code)) return "DuckDuckGo ограничил запросы, попробуй позже";
  if (code.startsWith("http_")) return `поиск вернул ошибку ${code.slice(5)}`;
  return "поиск недоступен";
}

type Outcome =
  | { kind: "results"; engine: SearchEngine; results: Source[] }
  | { kind: "none" } // поисковики ответили, но ничего не нашли
  | { kind: "blocked"; reason: string }; // капча или сбой у всех

/**
 * Поиск через браузер по цепочке поисковиков. Бросает AbortError или BrowserError «браузера нет»:
 * в этом случае вызывающий уходит на запасной путь.
 */
async function searchWithBrowser(
  query: string,
  signal: AbortSignal,
  onCaptcha: (engine: SearchEngine | null) => void,
): Promise<Outcome> {
  let answered = false;
  let captchaEngine: SearchEngine | undefined;
  let lastReason = "поиск недоступен";

  const attempt = async (engine: SearchEngine, interactive: boolean): Promise<Source[] | null> => {
    try {
      const page = await fetchHtml(engine.url(query), {
        waitFor: engine.waitFor,
        interactive,
        signal,
        onCaptcha: (state) => onCaptcha(state === "waiting" ? engine : null),
      });
      answered = true;
      return parseEngineHtml(page.html, engine);
    } catch (err) {
      if (isAbort(err) || isBrowserUnavailable(err)) throw err;
      const code = err instanceof BrowserError ? err.code : "internal";
      if (code === "captcha") captchaEngine ??= engine;
      lastReason = describeBrowserError(code);
      log("system", "info", `Поиск через ${engine.name} не удался.`, code);
      return null;
    }
  };

  // Проход 1: без окна, по очереди. Окно с капчей не показываем, пока есть другие варианты.
  for (const engine of enabledEngines()) {
    const results = await attempt(engine, false);
    if (results === null) continue;
    if (results.length > 0) return { kind: "results", engine, results };
    log("system", "info", `${engine.name} ответил, но результатов не разобрано.`);
  }

  // Проход 2: никто не дал выдачу, но кто-то просил капчу. Один раз открываем окно на этом поисковике.
  if (captchaEngine) {
    const results = await attempt(captchaEngine, true);
    if (results && results.length > 0) return { kind: "results", engine: captchaEngine, results };
  }

  return answered ? { kind: "none" } : { kind: "blocked", reason: lastReason };
}

export const webSearchTool: ToolDef = {
  name: "web_search",
  description:
    "Ищет информацию в интернете (DuckDuckGo, Bing, Google). Используй, когда нужны свежие факты, новости, цены, " +
    "версии, документация или то, в чём ты не уверен. Запрос формулируй коротко, как для поисковика. " +
    "Если поиск ничего не дал, честно скажи об этом и не выдумывай.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Поисковый запрос." },
    },
    required: ["query"],
  },

  async run(args, { signal, onStep }) {
    const query = typeof args.query === "string" ? args.query.trim().slice(0, 200) : "";
    if (query === "") return "Ошибка инструмента: не указан параметр query.";

    const id = crypto.randomUUID();
    const fail = (reason: string): string => {
      onStep?.({ id, kind: KIND, status: "failed", title: TITLE, detail: query, sources: [], reason });
      return `Ошибка инструмента: ${reason}.`;
    };
    onStep?.({ id, kind: KIND, status: "running", title: TITLE, detail: query, sources: [] });

    let engineName: string;
    let results: Source[];
    try {
      const outcome = await searchWithBrowser(query, signal, (engine) => {
        // Пока человек решает капчу, в ленте вместо запроса видна подсказка.
        const shown = engine ? `Нужна капча (${engine.name}): реши её в окне браузера` : query;
        onStep?.({ id, kind: KIND, status: "running", title: TITLE, detail: shown, sources: [] });
      });
      if (outcome.kind === "blocked") return fail(outcome.reason);
      if (outcome.kind === "none") {
        onStep?.({ id, kind: KIND, status: "done", title: TITLE, detail: query, sources: [] });
        return "Ничего не найдено. Скажи об этом честно, не выдумывай.";
      }
      engineName = outcome.engine.name;
      results = outcome.results;
    } catch (err) {
      if (isAbort(err)) throw err;
      if (!isBrowserUnavailable(err)) return fail(err instanceof BrowserError ? describeBrowserError(err.code) : "поиск недоступен");

      // Запасной путь: браузера нет, берём DuckDuckGo через Rust.
      log("system", "info", "Браузер для поиска недоступен, использую запасной путь.", err instanceof BrowserError ? err.code : String(err));
      let html: string;
      try {
        html = await invoke<string>("web_search_html", { query });
      } catch (rustErr) {
        return fail(failureReason(String(rustErr)));
      }
      if (signal.aborted) throw new DOMException("Поиск отменён.", "AbortError");
      engineName = FALLBACK_ENGINE.name;
      results = parseEngineHtml(html, FALLBACK_ENGINE);
      if (results.length === 0) {
        return BLOCKED.test(html)
          ? fail("DuckDuckGo просит капчу, поиск временно недоступен")
          : (onStep?.({ id, kind: KIND, status: "done", title: TITLE, detail: query, sources: [] }),
            "Ничего не найдено. Скажи об этом честно, не выдумывай.");
      }
    }
    if (signal.aborted) throw new DOMException("Поиск отменён.", "AbortError");

    const lines: string[] = [];
    const sources: Source[] = [];
    let total = 0;
    for (const r of results.slice(0, MAX_RESULTS)) {
      const body = r.snippet.slice(0, SNIPPET_LEN);
      if (body === "") continue;
      const line = `${r.title}: ${body} (${r.url})`;
      if (total + line.length > TOTAL_LEN) break;
      lines.push(line);
      sources.push({ title: r.title, url: r.url, snippet: r.snippet.slice(0, UI_SNIPPET_LEN) });
      total += line.length;
    }
    if (lines.length === 0) return fail("в выдаче не нашлось текста");

    log("system", "info", `Поиск: ответил ${engineName}, источников ${sources.length}.`);
    onStep?.({ id, kind: KIND, status: "done", title: TITLE, detail: query, sources });
    return `Результаты поиска по «${query}» (${engineName}):\n${lines.join("\n")}`;
  },
};