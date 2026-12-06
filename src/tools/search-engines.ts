// Поисковики для web_search. Каждый описан сам: адрес запроса, что дождаться на странице и как разобрать выдачу.
// Браузер (src/browser) просто отдаёт отрисованный HTML, а разбор живёт здесь: сменится вёрстка у одного
// поисковика, чинить надо один блок ниже. Платных API и ключей нет: все они открываются как обычные страницы.
//
// Порядок по умолчанию: DuckDuckGo, Bing, Google, Mojeek. Google чаще остальных просит капчу, поэтому он не первый.
// Свой порядок можно записать в localStorage: orpheus.search.engines = ["bing","duckduckgo"].
//
// Вёрстка поисковиков меняется без предупреждения. DuckDuckGo разбирается так же, как раньше, остальные проверяй
// вживую: если выдача перестала находиться, в «Дебаггере» будет строка про поисковик, который не сработал.

import type { Source } from "../llm";

export interface SearchEngine {
  id: string;
  name: string;
  /** Адрес выдачи по запросу. */
  url(query: string): string;
  /** Селектор, появления которого стоит дождаться (результаты или надпись «ничего не найдено»). */
  waitFor: string;
  /** Разбор выдачи. Возвращает заголовок, настоящий адрес и выдержку каждого результата. */
  parse(doc: Document): Source[];
}

const TITLE_LEN = 120;
const clean = (s: string | null | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();
const isHttp = (url: string): boolean => /^https?:\/\//i.test(url);

/** Не дописывает выдержку из текста контейнера, если там нет ничего, кроме заголовка. */
function snippetFrom(container: Element | null, snippetSel: string, title: string): string {
  const direct = clean(container?.querySelector(snippetSel)?.textContent);
  if (direct !== "") return direct;
  const all = clean(container?.textContent);
  return all.startsWith(title) ? all.slice(title.length).trim() : all;
}

/**
 * Общий разбор для поисковиков, где результат это ссылка с заголовком внутри.
 * `target` превращает адрес из ссылки в настоящий (у Bing и Google бывают редиректы).
 */
function fromHeadings(
  doc: Document,
  o: { heading: string; container: string; snippet: string; target: (href: string) => string; skipHost?: RegExp },
): Source[] {
  const out: Source[] = [];
  const seen = new Set<string>();
  for (const h of Array.from(doc.querySelectorAll(o.heading))) {
    const a = h.closest("a") ?? h.querySelector("a");
    const url = o.target(a?.getAttribute("href") ?? "");
    if (!url || seen.has(url)) continue;
    try {
      if (o.skipHost?.test(new URL(url).hostname)) continue;
    } catch {
      continue;
    }
    const title = clean(h.textContent).slice(0, TITLE_LEN);
    if (title === "") continue;
    seen.add(url);
    out.push({ title, url, snippet: snippetFrom(h.closest(o.container) ?? a?.parentElement ?? null, o.snippet, title) });
  }
  return out;
}

// ---------- DuckDuckGo ----------

/** Ссылки в выдаче идут через редирект DuckDuckGo: настоящий адрес лежит в параметре uddg. */
function duckTarget(href: string): string {
  try {
    const u = new URL(href, "https://duckduckgo.com");
    const url = u.searchParams.get("uddg") ?? u.href;
    return isHttp(url) ? url : "";
  } catch {
    return "";
  }
}

const duckduckgo: SearchEngine = {
  id: "duckduckgo",
  name: "DuckDuckGo",
  url: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}&kl=wt-wt`,
  waitFor: ".result, .no-results",
  parse(doc) {
    const out: Source[] = [];
    for (const el of Array.from(doc.querySelectorAll(".result"))) {
      if (el.classList.contains("result--ad")) continue;
      const a = el.querySelector<HTMLAnchorElement>("a.result__a");
      const url = duckTarget(a?.getAttribute("href") ?? "");
      if (!a || !url) continue;
      out.push({
        title: clean(a.textContent).slice(0, TITLE_LEN),
        url,
        snippet: clean(el.querySelector(".result__snippet")?.textContent),
      });
    }
    return out;
  },
};

// ---------- Bing ----------

/** Bing прячет адрес в редиректе /ck/a?u=a1<base64>. Раскодируем, иначе модель получит ссылку на bing.com. */
function bingTarget(href: string): string {
  try {
    const u = new URL(href, "https://www.bing.com");
    if (u.hostname.endsWith("bing.com") && u.pathname.startsWith("/ck/")) {
      const raw = u.searchParams.get("u");
      if (raw?.startsWith("a1")) {
        const b64 = raw.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
        const decoded = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
        return isHttp(decoded) ? decoded : "";
      }
      return "";
    }
    return isHttp(u.href) ? u.href : "";
  } catch {
    return "";
  }
}

const bing: SearchEngine = {
  id: "bing",
  name: "Bing",
  url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=ru`,
  waitFor: "li.b_algo, .b_no",
  parse(doc) {
    const out: Source[] = [];
    const seen = new Set<string>();
    // Основная выдача Bing: li.b_algo, внутри — h2 > a. Берём только ссылки из h2,
    // а не любые <a> в контейнере: иначе в выдачу попадают блоки «сервисы» и реклама.
    for (const li of Array.from(doc.querySelectorAll("li.b_algo"))) {
      const h2 = li.querySelector("h2");
      const a = h2?.querySelector<HTMLAnchorElement>("a");
      if (!h2 || !a) continue;
      const url = bingTarget(a.getAttribute("href") ?? "");
      if (!url || seen.has(url)) continue;
      try {
        if (/(^|\.)bing\.com$/.test(new URL(url).hostname)) continue;
      } catch {
        continue;
      }
      const title = clean(h2.textContent).slice(0, TITLE_LEN);
      if (title === "") continue;
      seen.add(url);
      const snippet = clean(li.querySelector(".b_caption p, .b_lineclamp2, .b_lineclamp3")?.textContent);
      out.push({ title, url, snippet });
    }
    return out;
  },
};

// ---------- Google ----------

/** Обычно адрес прямой, но без скриптов бывает /url?q=... */
function googleTarget(href: string): string {
  try {
    const u = new URL(href, "https://www.google.com");
    const url = u.pathname === "/url" ? (u.searchParams.get("q") ?? "") : u.href;
    return isHttp(url) ? url : "";
  } catch {
    return "";
  }
}

const google: SearchEngine = {
  id: "google",
  name: "Google",
  url: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}&hl=ru`,
  waitFor: "#search h3, #botstuff, #topstuff",
  parse: (doc) =>
    fromHeadings(doc, {
      heading: "#search a h3, #rso a h3",
      container: "div[data-hveid], div.g",
      snippet: "[data-sncf], .VwiC3b, [style*='line-clamp']",
      target: googleTarget,
      skipHost: /(^|\.)google\.[a-z.]+$/,
    }),
};

// ---------- Mojeek (свой независимый индекс, редко просит капчу) ----------

const mojeek: SearchEngine = {
  id: "mojeek",
  name: "Mojeek",
  url: (q) => `https://www.mojeek.com/search?q=${encodeURIComponent(q)}`,
  waitFor: "ul.results-standard li, .no-results, .results",
  parse(doc) {
    const out: Source[] = [];
    for (const li of Array.from(doc.querySelectorAll("ul.results-standard > li"))) {
      const a = li.querySelector<HTMLAnchorElement>("a.title");
      const url = a?.getAttribute("href") ?? "";
      if (!a || !isHttp(url)) continue;
      out.push({ title: clean(a.textContent).slice(0, TITLE_LEN), url, snippet: clean(li.querySelector("p.s")?.textContent) });
    }
    return out;
  },
};

// ---------- Список и порядок ----------

const ALL_ENGINES: SearchEngine[] = [duckduckgo, bing, google, mojeek];
const ORDER_KEY = "orpheus.search.engines";

/** Поисковики в том порядке, в котором их надо пробовать. Неизвестные имена из настройки игнорируются. */
export function enabledEngines(): SearchEngine[] {
  try {
    const raw = JSON.parse(localStorage.getItem(ORDER_KEY) ?? "null") as unknown;
    if (Array.isArray(raw)) {
      const picked = raw
        .map((id) => ALL_ENGINES.find((e) => e.id === id))
        .filter((e): e is SearchEngine => e !== undefined);
      if (picked.length > 0) return picked;
    }
  } catch {
    // Битая настройка: используем порядок по умолчанию.
  }
  return ALL_ENGINES;
}

/** Разбирает HTML выдачи выбранного поисковика. */
export function parseEngineHtml(html: string, engine: SearchEngine): Source[] {
  return engine.parse(new DOMParser().parseFromString(html, "text/html"));
}

/** Поисковик, через который работает запасной путь без браузера (Rust отдаёт HTML DuckDuckGo). */
export const FALLBACK_ENGINE: SearchEngine = duckduckgo;
