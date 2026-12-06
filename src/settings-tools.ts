// Секция «ИИ → Тулзы»: список реальных инструментов из реестра с переключателями вкл/выкл,
// плюс выбор браузера для Playwright.

import { allTools, isToolEnabled, setToolEnabled } from "./tools/registry";
import { getBrowserInfo, setBrowserChannel } from "./browser/client";
import { log } from "./log";

const CHANNEL_KEY = "orpheus.browser.channel";

const CHANNEL_OPTIONS: { value: string; label: string }[] = [
  { value: "auto", label: "Авто" },
  { value: "msedge", label: "Edge" },
  { value: "chrome", label: "Chrome" },
  { value: "chromium", label: "Chromium" },
];

/** Выбранный пользователем браузер: "auto" | "msedge" | "chrome" | "chromium". */
export function loadBrowserChannel(): string {
  return localStorage.getItem(CHANNEL_KEY) ?? "auto";
}

/** Список тулзов с переключателями в стиле остальных настроек. */
export function initToolsView(): void {
  const box = document.getElementById("tools-list");
  if (!box) return;

  const LABELS: Record<string, string> = {
    web_search: "Поиск в интернете",
    read_page: "Чтение страницы",
    create_file: "Создание файла",
    read_file: "Чтение файла",
    list_files: "Просмотр папки",
  };

  box.replaceChildren();
  for (const tool of allTools()) {
    const row = document.createElement("div");
    row.className = "row";

    const text = document.createElement("div");
    text.className = "row-text";
    const title = document.createElement("p");
    title.className = "row-title";
    title.textContent = LABELS[tool.name] ?? tool.name;
    const desc = document.createElement("p");
    desc.className = "row-desc";
    desc.textContent =
      tool.description.length > 140 ? `${tool.description.slice(0, 140)}…` : tool.description;
    text.append(title, desc);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "switch";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(isToolEnabled(tool.name)));
    toggle.setAttribute("aria-label", tool.name);
    toggle.innerHTML = "<i></i>";
    toggle.addEventListener("click", () => {
      const next = toggle.getAttribute("aria-checked") !== "true";
      toggle.setAttribute("aria-checked", String(next));
      setToolEnabled(tool.name, next);
      log("system", "info", `Тулз ${tool.name}: ${next ? "включён" : "выключен"}.`);
    });

    row.append(text, toggle);
    box.append(row);
  }
}

/** Секция «Браузер»: кастомный дропдаун канала + показ реально используемого. */
export function initBrowserView(): void {
  const trigger = document.getElementById("browser-channel");
  const status = document.getElementById("browser-status");
  if (!trigger || !status) return;

  const label = trigger.querySelector<HTMLElement>(".select-label");
  if (!label) return;

  let menu: HTMLElement | null = null;
  let current = loadBrowserChannel();

  const renderLabel = (): void => {
    const opt = CHANNEL_OPTIONS.find((o) => o.value === current) ?? CHANNEL_OPTIONS[0];
    label.textContent = opt.label;
    trigger.setAttribute("aria-expanded", String(menu !== null));
  };

  const close = (): void => {
    menu?.remove();
    menu = null;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
  };

  const onOutside = (e: PointerEvent): void => {
    if (!menu) return;
    if (menu.contains(e.target as Node) || trigger.contains(e.target as Node)) return;
    close();
  };

  const onKey = (e: KeyboardEvent): void => {
    if (!menu) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      trigger.focus();
    }
  };

  const choose = async (value: string): Promise<void> => {
    current = value;
    localStorage.setItem(CHANNEL_KEY, value);
    log("system", "info", `Браузер: выбран ${CHANNEL_OPTIONS.find((o) => o.value === value)?.label ?? value}.`);
    renderLabel();
    close();
    try {
      await setBrowserChannel(value === "auto" ? null : (value as "msedge" | "chrome" | "chromium"));
      status.textContent = "Перезапускаю браузер…";
      window.setTimeout(() => void refreshBrowserStatus(status), 800);
    } catch {
      status.textContent = "Не удалось переключить браузер";
    }
  };

  const open = (): void => {
    if (menu) return;
    menu = document.createElement("div");
    menu.className = "select-menu";
    menu.setAttribute("role", "listbox");
    for (const opt of CHANNEL_OPTIONS) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "select-item";
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(opt.value === current));
      item.textContent = opt.label;
      item.addEventListener("click", () => void choose(opt.value));
      menu.append(item);
    }
    document.body.append(menu);

    // Позиционируем под кнопкой.
    const r = trigger.getBoundingClientRect();
    menu.style.left = `${r.left}px`;
    menu.style.top = `${r.bottom + 4}px`;
    menu.style.minWidth = `${r.width}px`;

    trigger.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onKey, true);
  };

  trigger.addEventListener("click", () => (menu ? close() : open()));
  trigger.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (menu) close();
      else open();
    }
  });

  renderLabel();
  void refreshBrowserStatus(status);
}

async function refreshBrowserStatus(status: HTMLElement): Promise<void> {
  const info = await getBrowserInfo();
  status.textContent = info ? `Сейчас: ${info.browser}` : "Браузер ещё не запускался";
  log("system", "debug", info ? `Браузер сейчас: ${info.browser}` : "Браузер ещё не запускался.");
}