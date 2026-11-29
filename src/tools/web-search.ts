// Инструмент web_search для облачных провайдеров: поиск в DuckDuckGo через Rust-команду web_search_html
// (из окна запросы блокирует CORS). Лимиты те же, что у Орфеи в tools.py, чтобы не раздувать контекст.
// Rust отдаёт сырой HTML выдачи, здесь он разбирается: если DuckDuckGo сменит вёрстку, чинить надо только parseResults.

import { invoke } from "@tauri-apps/api/core";
import type { Source } from "../llm";
import type { ToolDef } from "./types";

const MAX_RESULTS = 5; // сколько результатов брать
const SNIPPET_LEN = 350; // длина выдержки из каждого результата
const TOTAL_LEN = 2500; // общий потолок текста для модели
const TITLE_LEN = 120;
const UI_SNIPPET_LEN = 300;

const BLOCKED = /anomaly|captcha|unusual traffic|bots use duckduckgo/i;

const isHttp = (url: string): boolean => /^https?:\/\//i.test(url);

/** Ссылки в выдаче идут через редирект DuckDuckGo: настоящий адрес лежит в параметре uddg. */
function realUrl(href: string): string {
  try {
    const u = new URL(href, "https://duckduckgo.com");
    const url = u.searchParams.get("uddg") ?? u.href;
    return isHttp(url) ? url : "";
  } catch {
    return "";
  }
}

function parseResults(html: string): Source[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const out: Source[] = [];
  for (const el of Array.from(doc.querySelectorAll(".result"))) {
    if (el.classList.contains("result--ad")) continue;
    const a = el.querySelector<HTMLAnchorElement>("a.result__a");
    if (!a) continue;
    const url = realUrl(a.getAttribute("href") ?? "");
    if (!url) continue;
    out.push({
      title: (a.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, TITLE_LEN),
      url,
      snippet: (el.querySelector(".result__snippet")?.textContent ?? "").replace(/\s+/g, " ").trim(),
    });
  }
  return out;
}

/** Код ошибки из Rust (timeout, network, http_NNN, empty) в короткую причину для человека. */
function failureReason(code: string): string {
  if (code === "timeout") return "поиск не ответил вовремя";
  if (code === "empty") return "пустой запрос";
  if (code === "network") return "нет связи с поиском";
  if (/^http_(202|403|429)$/.test(code)) return "DuckDuckGo ограничил запросы, попробуй позже";
  if (code.startsWith("http_")) return `поиск вернул ошибку ${code.slice(5)}`;
  return "поиск недоступен";
}

export const webSearchTool: ToolDef = {
  name: "web_search",
  description:
    "Ищет информацию в интернете (DuckDuckGo). Используй, когда нужны свежие факты, новости, цены, версии, " +
    "документация или то, в чём ты не уверен. Запрос формулируй коротко, как для поисковика. " +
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
      onStep?.({ id, status: "failed", query, sources: [], reason });
      return `Ошибка инструмента: ${reason}.`;
    };
    onStep?.({ id, status: "running", query, sources: [] });

    let html: string;
    try {
      html = await invoke<string>("web_search_html", { query });
    } catch (err) {
      return fail(failureReason(String(err)));
    }
    if (signal.aborted) throw new DOMException("Поиск отменён.", "AbortError");

    const results = parseResults(html);
    if (results.length === 0) {
      return BLOCKED.test(html)
        ? fail("DuckDuckGo просит капчу, поиск временно недоступен")
        : (onStep?.({ id, status: "done", query, sources: [] }), "Ничего не найдено. Скажи об этом честно, не выдумывай.");
    }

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

    onStep?.({ id, status: "done", query, sources });
    return `Результаты поиска по «${query}»:\n${lines.join("\n")}`;
  },
};
