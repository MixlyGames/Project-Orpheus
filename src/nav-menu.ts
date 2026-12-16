// Меню навигации (кнопка с тремя полосками под кнопками окна): порядок вкладок верхней панели
// и закрепление. Вкладки не удаляются: откреплённая остаётся в списке «Ещё» и открывается оттуда.
import "./nav-menu.css";
import { refreshDock, showView, type ViewId } from "./shell";

const KEY = "orpheus.nav";
// Эти вкладки нельзя открепить, иначе человек потеряет путь к самому сбросу.
const FIXED: string[] = ["settings"];

type NavState = { pinned: string[]; off: string[] };

const dock = document.getElementById("dock");
const trigger = document.querySelector<HTMLButtonElement>('#tb-actions .tb-btn[aria-label="Меню"]');
if (!dock || !trigger) throw new Error("nav-menu: не найдены #dock или кнопка «Меню»");

const buttons = new Map<string, HTMLButtonElement>();
dock.querySelectorAll<HTMLButtonElement>(".dock-btn").forEach((b) => {
  if (b.dataset.view) buttons.set(b.dataset.view, b);
});
const DEFAULT: NavState = { pinned: [...buttons.keys()], off: [] };

function load(): NavState {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<NavState> | null;
    if (!raw) return structuredClone(DEFAULT);
    const known = (id: unknown): id is string => typeof id === "string" && buttons.has(id);
    const off = (raw.off ?? []).filter(known).filter((id) => !FIXED.includes(id));
    const pinned = (raw.pinned ?? []).filter(known).filter((id) => !off.includes(id));
    // Новые вкладки из будущих версий попадают на панель сами.
    for (const id of DEFAULT.pinned) if (!pinned.includes(id) && !off.includes(id)) pinned.push(id);
    return { pinned: [...new Set(pinned)], off: [...new Set(off)] };
  } catch {
    return structuredClone(DEFAULT);
  }
}

let state = load();

function save(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* хранилище недоступно: порядок просто не запомнится */
  }
}

/** Применяет состояние к верхней панели. */
function apply(): void {
  for (const id of [...state.pinned, ...state.off]) {
    const b = buttons.get(id);
    if (!b) continue;
    dock!.append(b);
    if (state.off.includes(id)) b.dataset.pin = "off";
    else delete b.dataset.pin;
  }
  refreshDock();
}

/** Вкладка, скрытая не нами (например, «Дебаггер» без режима разработчика), в меню не показывается. */
function available(id: string): boolean {
  const b = buttons.get(id);
  if (!b) return false;
  const pin = b.dataset.pin;
  delete b.dataset.pin;
  const shown = b.offsetParent !== null || !dock!.offsetParent; // панель ещё не показана: считаем доступной
  if (pin) b.dataset.pin = pin;
  return shown;
}

// ---------- Панель ----------

const PIN_SVG =
  '<svg viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M9.6 2.4l4 4-1.3.6-2 2 .4 2.5-1 1L7 9.7l-3.6 3.6-.7-.7L6.3 9 3.6 6.3l1-1 2.5.4 2-2z"/></svg>';
const GRIP_SVG =
  '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="6" cy="4" r="1"/><circle cx="10" cy="4" r="1"/><circle cx="6" cy="8" r="1"/><circle cx="10" cy="8" r="1"/><circle cx="6" cy="12" r="1"/><circle cx="10" cy="12" r="1"/></svg>';

const scrim = document.createElement("div");
scrim.className = "nav-scrim";
const drawer = document.createElement("aside");
drawer.className = "nav-drawer";
drawer.setAttribute("role", "dialog");
drawer.setAttribute("aria-label", "Навигация");
drawer.inert = true;
drawer.innerHTML = `
  <header class="nav-head">
    <h2>Навигация</h2>
    <button type="button" class="nav-x" aria-label="Закрыть">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>
    </button>
  </header>
  <div class="nav-body">
    <h3 class="nav-title">На панели</h3>
    <ul class="nav-list" data-group="on"></ul>
    <h3 class="nav-title">Ещё</h3>
    <ul class="nav-list" data-group="off"></ul>
    <p class="nav-empty" hidden>Здесь появятся откреплённые вкладки.</p>
  </div>
  <footer class="nav-foot">
    <button type="button" class="nav-reset">Как по умолчанию</button>
  </footer>`;
document.body.append(scrim, drawer);

const listOn = drawer.querySelector<HTMLUListElement>('[data-group="on"]')!;
const listOff = drawer.querySelector<HTMLUListElement>('[data-group="off"]')!;
const emptyNote = drawer.querySelector<HTMLElement>(".nav-empty")!;

function row(id: string, pinned: boolean): HTMLLIElement {
  const b = buttons.get(id)!;
  const li = document.createElement("li");
  li.className = "nav-row";
  li.dataset.view = id;

  const grip = document.createElement("span");
  grip.className = "nav-grip";
  if (pinned) grip.innerHTML = GRIP_SVG;

  const open = document.createElement("button");
  open.type = "button";
  open.className = "nav-open";
  open.append(
    b.querySelector("svg")?.cloneNode(true) ?? "",
    Object.assign(document.createElement("span"), { textContent: b.querySelector(".dock-label")?.textContent ?? id }),
  );
  open.addEventListener("click", () => {
    showView(id as ViewId);
    close();
  });

  const pin = document.createElement("button");
  pin.type = "button";
  pin.className = "nav-pin";
  pin.innerHTML = PIN_SVG;
  pin.setAttribute("aria-pressed", String(pinned));
  const fixed = FIXED.includes(id);
  pin.disabled = fixed;
  pin.title = fixed ? "Эту вкладку нельзя открепить" : pinned ? "Открепить от панели" : "Закрепить на панели";
  pin.addEventListener("click", () => togglePin(id));

  li.append(grip, open, pin);
  if (pinned) grip.addEventListener("pointerdown", (e) => startDrag(e, li));
  return li;
}

function render(): void {
  listOn.replaceChildren(...state.pinned.filter(available).map((id) => row(id, true)));
  const off = state.off.filter(available);
  listOff.replaceChildren(...off.map((id) => row(id, false)));
  emptyNote.hidden = off.length > 0;
}

function togglePin(id: string): void {
  if (FIXED.includes(id)) return;
  if (state.pinned.includes(id)) {
    state.pinned = state.pinned.filter((x) => x !== id);
    state.off.push(id);
  } else {
    state.off = state.off.filter((x) => x !== id);
    state.pinned.push(id);
  }
  save();
  apply();
  render();
}

// ---------- Перетаскивание за ручку (свой, а не HTML5: в Tauri он на Windows ненадёжен) ----------

function startDrag(e: PointerEvent, li: HTMLLIElement): void {
  if (e.button !== 0) return;
  e.preventDefault();
  li.classList.add("is-drag");
  document.body.classList.add("is-nav-dragging"); // не выделять текст при перетаскивании
  // Слушатели на window, а не на ручке: при перестановке строки браузер теряет захват указателя.
  const move = (ev: PointerEvent): void => {
    const others = Array.from(listOn.children).filter((r) => r !== li) as HTMLElement[];
    const next = others.find((r) => {
      const box = r.getBoundingClientRect();
      return ev.clientY < box.top + box.height / 2;
    });
    if (next !== li.nextElementSibling) listOn.insertBefore(li, next ?? null);
  };
  const end = (): void => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    li.classList.remove("is-drag");
    document.body.classList.remove("is-nav-dragging");
    // Порядок берём с экрана; вкладки, скрытые не нами, сохраняют своё место в конце.
    const shown = (Array.from(listOn.children) as HTMLElement[]).map((r) => r.dataset.view!);
    state.pinned = [...shown, ...state.pinned.filter((id) => !shown.includes(id))];
    save();
    apply();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}

// ---------- Открытие и закрытие ----------

function open(): void {
  render();
  drawer.inert = false;
  scrim.classList.add("is-open");
  drawer.classList.add("is-open");
  trigger!.setAttribute("aria-expanded", "true");
}

function close(): void {
  drawer.classList.remove("is-open");
  scrim.classList.remove("is-open");
  drawer.inert = true;
  trigger!.setAttribute("aria-expanded", "false");
}

trigger.setAttribute("aria-expanded", "false");
trigger.addEventListener("click", () => (drawer.classList.contains("is-open") ? close() : open()));
scrim.addEventListener("click", close);
drawer.querySelector(".nav-x")?.addEventListener("click", close);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && drawer.classList.contains("is-open")) close();
});

/** Сброс до заводского порядка (вызывается и из «Настроек»). */
export function resetNav(): void {
  state = structuredClone(DEFAULT);
  save();
  apply();
  if (drawer.classList.contains("is-open")) render();
}
drawer.querySelector(".nav-reset")?.addEventListener("click", resetNav);

// Та же кнопка в «Настройки → Внешний вид → Интерфейс».
document.getElementById("reset-nav")?.addEventListener("click", resetNav);

apply();
