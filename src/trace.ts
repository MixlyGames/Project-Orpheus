// Лента шагов над ответом: инструменты (поиск, файлы, чтение страниц, CoT).
// Данные из сети выводим только через textContent.

import "./trace.css";
import { openUrl } from "@tauri-apps/plugin-opener";
import { isHttpUrl, type Source, type ToolKind, type ToolStep } from "./llm";
import { log } from "./log";

export type TraceBlock = {
  el: HTMLDetailsElement;
  update: (steps: readonly ToolStep[], ms?: number) => void;
  collapse: () => void;
};

/** SVG-иконки по типу инструмента. Инлайн, без файлов и зависимостей. */
const TERMINAL_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M7 9l3 3-3 3M13 15h4"/></svg>';

const ICONS: Record<ToolKind, string> = {
  // лупа
  search:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-3.6-3.6"/></svg>',

  // глобус
  read_page:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4a13 13 0 0 1 0 16M12 4a13 13 0 0 0 0 16"/></svg>',

  create_file: TERMINAL_ICON,
  read_file: TERMINAL_ICON,
  list_files: TERMINAL_ICON,
  launch_app: TERMINAL_ICON,
  open_url: TERMINAL_ICON,
  open_file: TERMINAL_ICON,
  open_folder: TERMINAL_ICON,
  run_shell: TERMINAL_ICON,
  run_file: TERMINAL_ICON,
  delete_file: TERMINAL_ICON,
  move_file: TERMINAL_ICON,
  copy_file: TERMINAL_ICON,
  list_processes: TERMINAL_ICON,
  kill_process: TERMINAL_ICON,
  get_system_info: TERMINAL_ICON,
  get_cpu_usage: TERMINAL_ICON,
  get_memory_info: TERMINAL_ICON,
  get_disk_info: TERMINAL_ICON,
  get_network_info: TERMINAL_ICON,

  other:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-1 5.8A3 3 0 0 0 8 18a3 3 0 0 0 4 0V4.5A2.5 2.5 0 0 0 9 4z"/><path d="M15 4a3 3 0 0 1 3 3 3 3 0 0 1 1 5.8A3 3 0 0 1 16 18a3 3 0 0 1-4 0"/></svg>',
};

/** Подпись по типу инструмента. */
const LABELS: Record<ToolKind, string> = {
  search: "Поиск в интернете",
  read_page: "Чтение страницы",
  create_file: "Создание файла",
  read_file: "Чтение файла",
  list_files: "Список файлов",
  launch_app: "Запуск приложения",
  open_url: "Открытие ссылки",
  open_file: "Открытие файла",
  open_folder: "Открытие папки",
  run_shell: "Выполнение команды",
  run_file: "Запуск EXE",
  delete_file: "Удаление файла",
  move_file: "Перемещение файла",
  copy_file: "Копирование файла",
  list_processes: "Список процессов",
  kill_process: "Завершение процесса",
  get_system_info: "Информация о системе",
  get_cpu_usage: "Загрузка процессора",
  get_memory_info: "Использование памяти",
  get_disk_info: "Информация о дисках",
  get_network_info: "Информация о сети",
  other: "Действие",
};

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function makeIcon(domain: string): HTMLElement {
  const box = document.createElement("span");
  box.className = "trace-ico";
  box.textContent = (domain[0] ?? "?").toUpperCase();
  if (domain) {
    const img = new Image();
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("load", () => box.replaceChildren(img));
    img.src = `https://icons.duckduckgo.com/ip3/${domain}.ico`;
  }
  return box;
}

function openSource(url: string): void {
  if (!isHttpUrl(url)) return;
  openUrl(url).catch((err) => {
    log("system", "warn", "Не удалось открыть ссылку в браузере.", `${url}\n${String(err)}`);
  });
}

function summaryText(steps: readonly ToolStep[], running: boolean, ms?: number): string {
  const kinds = new Set(steps.map((s) => s.kind));
  const label = kinds.size === 1 ? LABELS[[...kinds][0]] : "Инструменты";
  if (running) return `${label}…`;
  const ok = steps.filter((s) => s.status === "done");
  if (ok.length === 0) return `${label}: не удалось`;
  const n = ok.reduce((sum, s) => sum + s.sources.length, 0);
  let text = label;
  if (n > 0) text += ` · ${n} ${plural(n, "источник", "источника", "источников")}`;
  if (steps.length > 1) text += ` · шагов: ${steps.length}`;
  if (ms && ms >= 500) text += ` · ${(ms / 1000).toFixed(1)} с`;
  return text;
}

function span(className: string, text = ""): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

/** SVG-иконка в span, чтобы красилась currentColor. */
function kindIcon(kind: ToolKind): HTMLElement {
  const el = document.createElement("span");
  el.className = "trace-kind-ico";
  el.innerHTML = ICONS[kind];
  return el;
}

function buildSummary(text: string): HTMLElement {
  const summary = document.createElement("summary");
  summary.className = "trace-head";
  summary.append(span("trace-dot"), span("trace-title", text), span("trace-chev"));
  return summary;
}

function buildSource(src: Source): HTMLElement {
  const domain = domainOf(src.url);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "trace-src";
  btn.title = src.url;
  btn.append(makeIcon(domain), span("trace-src-title", src.title || domain || src.url), span("trace-src-domain", domain));
  btn.addEventListener("click", () => openSource(src.url));
  return btn;
}

function buildStep(step: ToolStep): HTMLElement {
  const el = document.createElement("div");
  el.className = "trace-step";
  el.dataset.status = step.status;

  let state: string;
  if (step.status === "running") state = "Выполняется…";
  else if (step.status === "failed") state = step.reason || "Не удалось";
  else state = "Готово";

  const line = document.createElement("div");
  line.className = "trace-line";
  line.append(
    kindIcon(step.kind),
    span("trace-q", step.title || LABELS[step.kind]),
    span("trace-state", state),
  );

  const main = document.createElement("div");
  main.className = "trace-main";
  main.append(line);
  if (step.detail) main.append(span("trace-detail", step.detail));
  if (step.status === "done" && step.sources.length > 0) {
    step.sources.forEach((src) => main.append(buildSource(src)));
  }

  el.append(span("trace-mark"), main);
  return el;
}

export function createTraceBlock(): TraceBlock {
  const el = document.createElement("details");
  el.className = "trace";
  el.hidden = true;
  el.open = true;

  let touched = false;
  el.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("summary")) touched = true;
  });

  return {
    el,
    update(steps, ms) {
      if (steps.length === 0) {
        el.hidden = true;
        return;
      }
      const running = steps.some((s) => s.status === "running");
      el.hidden = false;
      el.dataset.state = running ? "running" : steps.some((s) => s.status === "done") ? "done" : "failed";

      const body = document.createElement("div");
      body.className = "trace-body";
      steps.forEach((s) => body.append(buildStep(s)));
      el.replaceChildren(buildSummary(summaryText(steps, running, ms)), body);
    },
    collapse() {
      if (!touched) el.open = false;
    },
  };
}