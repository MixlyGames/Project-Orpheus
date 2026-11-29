// Рендер Markdown в DOM для ответов ИИ. Без зависимостей и без innerHTML: всё собирается из узлов DOM
// и textContent, поэтому HTML в тексте модели остаётся просто текстом и выполниться не может.
//
// Поддерживается то, что реально выдают модели: абзацы, **жирный**, *курсив*, ~~зачёркнутый~~, `код`,
// блоки кода (```), заголовки, списки (в том числе вложенные), цитаты, таблицы, разделитель и ссылки.
// Ссылки открываются в системном браузере, и только http(s). Переносы строк внутри абзаца сохраняются.
//
// Незакрытая разметка (например, «**текст» посреди потока) остаётся обычным текстом, пока не придёт
// закрывающая часть; незакрытый блок кода показывается как код до конца текста.

import { openUrl } from "@tauri-apps/plugin-opener";
import "./markdown.css";

/** Рисует Markdown в target, заменяя его содержимое. Вызывать можно на каждом куске потока. */
export function renderMarkdown(target: HTMLElement, source: string): void {
  target.classList.add("md");
  target.replaceChildren(...blocks(source.replace(/\r\n?/g, "\n").split("\n")));
}

// ---------- Блоки ----------

const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const line = (lines: string[], i: number): string => lines[i] ?? "";
const indentOf = (s: string): number => s.length - s.trimStart().length;

function isTableStart(lines: string[], i: number): boolean {
  const sep = line(lines, i + 1);
  return line(lines, i).includes("|") && sep.includes("|") && TABLE_SEP.test(sep);
}

/** Начинается ли на этой строке блок, который обрывает абзац. */
function startsBlock(lines: string[], i: number): boolean {
  const l = line(lines, i);
  return FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l) || isTableStart(lines, i);
}

function blocks(lines: string[]): Node[] {
  const out: Node[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = line(lines, i);
    if (l.trim() === "") {
      i++;
      continue;
    }

    const fence = FENCE.exec(l);
    if (fence) {
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const t = line(lines, i).trim();
        if (t.length >= marker.length && t === marker.charAt(0).repeat(t.length)) break;
        body.push(line(lines, i));
        i++;
      }
      i++; // закрывающая ограда (если её нет, блок идёт до конца текста)
      out.push(codeBlock(body.join("\n"), fence[2] ?? ""));
      continue;
    }

    const heading = HEADING.exec(l);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      const el = document.createElement(`h${Math.min(Math.max(level + 1, 3), 6)}`);
      inline(heading[2] ?? "", el);
      out.push(el);
      i++;
      continue;
    }

    if (HR.test(l)) {
      out.push(document.createElement("hr"));
      i++;
      continue;
    }

    if (QUOTE.test(l)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(line(lines, i))) {
        inner.push(line(lines, i).replace(/^\s{0,3}>\s?/, ""));
        i++;
      }
      const el = document.createElement("blockquote");
      el.append(...blocks(inner));
      out.push(el);
      continue;
    }

    if (ITEM.test(l)) {
      const parsed = parseList(lines, i);
      out.push(parsed.el);
      i = parsed.next;
      continue;
    }

    if (isTableStart(lines, i)) {
      const parsed = parseTable(lines, i);
      out.push(parsed.el);
      i = parsed.next;
      continue;
    }

    // Абзац: идёт до пустой строки или начала другого блока.
    const para: string[] = [l.trim()];
    i++;
    while (i < lines.length && line(lines, i).trim() !== "" && !startsBlock(lines, i)) {
      para.push(line(lines, i).trim());
      i++;
    }
    const p = document.createElement("p");
    inline(para.join("\n"), p);
    out.push(p);
  }
  return out;
}

function codeBlock(text: string, lang: string): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "md-code";
  if (lang) {
    const label = document.createElement("span");
    label.className = "md-lang";
    label.textContent = lang;
    wrap.append(label);
  }
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = text;
  pre.append(code);
  wrap.append(pre);
  return wrap;
}

/** Список с вложенностью: вложенные пункты (с бо́льшим отступом) разбираются рекурсивно. */
function parseList(lines: string[], start: number): { el: HTMLElement; next: number } {
  const first = ITEM.exec(line(lines, start));
  const baseIndent = indentOf(first?.[1] ?? "");
  const ordered = /\d/.test(first?.[2] ?? "");
  const list = document.createElement(ordered ? "ol" : "ul");
  if (ordered) {
    const n = parseInt(first?.[2] ?? "1", 10);
    if (n !== 1) (list as HTMLOListElement).start = n;
  }

  let li: HTMLLIElement | null = null;
  let nested: string[] = [];
  const flush = (): void => {
    if (li && nested.some((s) => s.trim() !== "")) li.append(...blocks(nested));
    nested = [];
  };

  let i = start;
  while (i < lines.length) {
    const l = line(lines, i);

    if (l.trim() === "") {
      // Пустая строка не рвёт список, если дальше идёт пункт или вложенный текст.
      const next = line(lines, i + 1);
      const m = ITEM.exec(next);
      const continues = next.trim() !== "" && ((m !== null && indentOf(next) >= baseIndent) || indentOf(next) > baseIndent);
      if (!continues) break;
      nested.push("");
      i++;
      continue;
    }

    const m = ITEM.exec(l);
    const indent = indentOf(l);
    if (m && indent <= baseIndent + 1) {
      if (indent < baseIndent || /\d/.test(m[2] ?? "") !== ordered) break; // пункт родителя или список другого вида
      flush();
      li = document.createElement("li");
      inline(m[3] ?? "", li);
      list.append(li);
      i++;
      continue;
    }

    if (indent > baseIndent && li) {
      nested.push(l); // вложенный пункт или продолжение текста пункта
      i++;
      continue;
    }
    break;
  }
  flush();
  return { el: list, next: i };
}

function splitRow(row: string): string[] {
  let s = row.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function parseTable(lines: string[], start: number): { el: HTMLElement; next: number } {
  const head = splitRow(line(lines, start));
  const aligns = splitRow(line(lines, start + 1)).map((c) => {
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    return left && right ? "center" : right ? "right" : left ? "left" : "";
  });

  const table = document.createElement("table");
  const thead = table.createTHead().insertRow();
  head.forEach((text, col) => {
    const th = document.createElement("th");
    if (aligns[col]) th.style.textAlign = aligns[col] ?? "";
    inline(text, th);
    thead.append(th);
  });

  const tbody = table.createTBody();
  let i = start + 2;
  while (i < lines.length && line(lines, i).trim() !== "" && line(lines, i).includes("|")) {
    const row = tbody.insertRow();
    const cells = splitRow(line(lines, i));
    for (let col = 0; col < head.length; col++) {
      const td = row.insertCell();
      if (aligns[col]) td.style.textAlign = aligns[col] ?? "";
      inline(cells[col] ?? "", td);
    }
    i++;
  }

  const wrap = document.createElement("div");
  wrap.className = "md-table";
  wrap.append(table);
  return { el: wrap, next: i };
}

// ---------- Строчная разметка ----------

// Группы: 1 экранированный символ, 2-3 код, 4-5 жирный, 6 зачёркнутый, 7-8 курсив, 9-10 ссылка, 11 голый адрес.
// Подчёркивания работают только на границе слов, чтобы snake_case не превращался в курсив.
const INLINE =
  /\\([\\`*_~[\]()#+\-.!|>{}])|(`+)([\s\S]*?[^`])\2(?!`)|\*\*(\S(?:[\s\S]*?\S)?)\*\*|(?<![\w])__(\S(?:[\s\S]*?\S)?)__(?![\w])|~~(\S(?:[\s\S]*?\S)?)~~|\*(\S(?:[^*]*?\S)?)\*|(?<![\w*])_(\S(?:[^_]*?\S)?)_(?![\w])|\[([^\]\n]+)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)|(https?:\/\/[^\s<>]*[^\s<>.,;:!?)\]}'"])/g;

/** Простой текст: переносы строк становятся <br>. */
function plain(text: string, parent: ParentNode): void {
  text.split("\n").forEach((part, k) => {
    if (k > 0) parent.append(document.createElement("br"));
    if (part) parent.append(part);
  });
}

function wrapped(tag: string, text: string, parent: ParentNode): void {
  const el = document.createElement(tag);
  inline(text, el);
  parent.append(el);
}

function link(url: string, label: string, parent: ParentNode): void {
  if (!/^https?:\/\//i.test(url)) {
    plain(label, parent); // небезопасные схемы (javascript: и т.п.) ссылкой не делаем
    return;
  }
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noreferrer noopener";
  a.title = url;
  inline(label, a);
  a.addEventListener("click", (e) => {
    e.preventDefault();
    openUrl(url).catch((err) => console.warn("Orpheus: не удалось открыть ссылку", err));
  });
  parent.append(a);
}

function inline(text: string, parent: ParentNode): void {
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    plain(text.slice(last, at), parent);
    last = at + m[0].length;

    if (m[1] !== undefined) parent.append(m[1]);
    else if (m[3] !== undefined) {
      const code = document.createElement("code");
      code.textContent = m[3];
      parent.append(code);
    } else if (m[4] !== undefined) wrapped("strong", m[4], parent);
    else if (m[5] !== undefined) wrapped("strong", m[5], parent);
    else if (m[6] !== undefined) wrapped("del", m[6], parent);
    else if (m[7] !== undefined) wrapped("em", m[7], parent);
    else if (m[8] !== undefined) wrapped("em", m[8], parent);
    else if (m[9] !== undefined && m[10] !== undefined) link(m[10], m[9], parent);
    else if (m[11] !== undefined) link(m[11], m[11], parent);
  }
  plain(text.slice(last), parent);
}
