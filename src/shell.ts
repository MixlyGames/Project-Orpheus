import "./shell.css";
import "./dev.css";
import { providerFor } from "./llm";
import * as store from "./store";
import {
  getSettings,
  motionReduced,
  onSettings,
  updateSettings,
  type AvatarMode,
  type AvatarPlace,
  type BgMode,
  type NavPosition,
  type ProviderKind,
  type Theme,
} from "./settings";
import { clearBackgroundFile, setBackgroundFile } from "./background";
import { MEDIA_LIMITS, type MediaKind } from "./media";
import { mountDropdown, type DropdownOption } from "./ui/dropdown";
import { initDebug, refreshDebug } from "./debug";
import { describeError, log } from "./log";
import {
  hideAvatarView,
  hideFace,
  initAvatarView,
  renderAvatarView,
  showAvatarView,
  showFace,
} from "./avatar/view";
import { initAchievementsView, refreshAchievementsView } from "./achievements/view";
import { initMemoriesDev } from "./memories/dev";
import { initDevMode } from "./dev";
import { initModelView } from "./model/view";
import { initCoreSuppression } from "./core/suppression";
import { initTTSSettings } from "./tts/tts-ui";

// ---------- Разделы ----------

export type ViewId = "chat" | "history" | "avatar" | "voice" | "achievements" | "model" | "control" | "settings" | "debug";

// Порядок для направления сдвига при смене раздела. «Аватар» открывается из «Управления».
const VIEW_ORDER: ViewId[] = ["chat", "history", "avatar", "voice", "model", "control", "achievements", "settings", "debug"];

// Разделы, которые открываются по Ctrl + 1…5 (у «Аватара» своей кнопки на панели нет).
const HOTKEY_VIEWS: ViewId[] = ["chat", "history", "control", "settings", "debug"];

// Вложенные разделы подсвечивают на панели кнопку своего родителя.
const DOCK_PARENT: Partial<Record<ViewId, ViewId>> = { achievements: "control", history: "chat" };

function dockView(id: ViewId): ViewId {
  return DOCK_PARENT[id] ?? id;
}

export type ShellHooks = {
  getNickname: () => string;
  getAbout: () => string;
  onEditProfile: () => void;
};

let hooks: ShellHooks = {
  getNickname: () => "",
  getAbout: () => "",
  onEditProfile: () => {},
};

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} не найден в index.html`);
  return el as T;
}

const dock = byId<HTMLElement>("dock");
const dockThumb = byId<HTMLElement>("dock-thumb");
const dockBtns = Array.from(dock.querySelectorAll<HTMLButtonElement>(".dock-btn"));

const viewEls = new Map<ViewId, HTMLElement>();
document.querySelectorAll<HTMLElement>(".view").forEach((el) => {
  viewEls.set(el.dataset.view as ViewId, el);
});

const historySearch = byId<HTMLInputElement>("history-search");
const historyList = byId<HTMLElement>("history-list");
const historyEmpty = byId<HTMLElement>("history-empty");
const historyStart = byId<HTMLButtonElement>("history-start");

const setAva = byId<HTMLElement>("set-ava");
const setName = byId<HTMLElement>("set-name");
const setAbout = byId<HTMLElement>("set-about");
const editProfileBtn = byId<HTMLButtonElement>("edit-profile");
const segBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-nav-pos]"));
const optLabels = byId<HTMLButtonElement>("opt-labels");
const themeBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-theme-opt]"));

const BG_OPTIONS: DropdownOption[] = [
  { id: "silk", label: "Шёлк", sub: "Переливающийся фон, двигается" },
  { id: "matte", label: "Матовый", sub: "Спокойный градиент со звёздочками" },
  { id: "image", label: "Картинка", sub: "Свой файл" },
  { id: "video", label: "Видео", sub: "Свой файл" },
];
const bgDd = mountDropdown(byId<HTMLElement>("bg-dd"), {
  ariaLabel: "Фон",
  options: BG_OPTIONS,
  value: getSettings().bgMode,
  onChange: (id) => {
    showFileError(null);
    updateSettings({ bgMode: id as BgMode });
  },
});
const optAnim = byId<HTMLButtonElement>("opt-anim");
const optBgAnim = byId<HTMLButtonElement>("opt-bg-anim");
const bgFileRow = byId<HTMLElement>("bg-file-row");
const bgFileTitle = byId<HTMLElement>("bg-file-title");
const bgFileName = byId<HTMLElement>("bg-file-name");
const bgFileError = byId<HTMLElement>("bg-file-error");
const bgPick = byId<HTMLButtonElement>("bg-pick");
const bgClear = byId<HTMLButtonElement>("bg-clear");
const bgFile = byId<HTMLInputElement>("bg-file");
const bgDimRow = byId<HTMLElement>("bg-dim-row");
const bgDim = byId<HTMLInputElement>("bg-dim");
const bgDimVal = byId<HTMLOutputElement>("bg-dim-val");
const avatarBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-avatar-opt]"));
const placeBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-place-opt]"));

const clearBtn = byId<HTMLButtonElement>("clear-chats");
const providerBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-provider-opt]"));

let current: ViewId = "chat";
let started = false;
const viewListeners = new Set<(v: ViewId) => void>();

export function currentView(): ViewId {
  return current;
}

export function onView(listener: (v: ViewId) => void): void {
  viewListeners.add(listener);
}

// ---------- Линия под активной кнопкой ----------
// Сверху это тонкая полоска под кнопкой, слева вертикальная полоска у левого края кнопки.
// При смене раздела линия летит к новой кнопке, на лету чуть вытягивается («жидкая»),
// а по прибытии пружинит. К соседней кнопке летит спокойнее и пружинит в меру,
// к дальней быстрее и пружинит чуть сильнее.

type Rect = { left: number; top: number; width: number; height: number };
let thumbRect: Rect | null = null;
let thumbIndex = -1;

const LINE = 2; // толщина линии, px
const LINE_WIDTH = 16; // длина линии под активной вкладкой сверху, px

function activeIndex(): number {
  return dockBtns.findIndex((b) => b.dataset.view === dockView(current));
}

function measure(): Rect | null {
  const btn = dockBtns[activeIndex()];
  if (!btn) return null;
  if (document.body.dataset.nav === "left") {
    const h = Math.round(btn.offsetHeight * 0.5);
    return {
      left: btn.offsetLeft - 4,
      top: btn.offsetTop + (btn.offsetHeight - h) / 2,
      width: LINE,
      height: h,
    };
  }
  return {
    left: btn.offsetLeft + (btn.offsetWidth - LINE_WIDTH) / 2,
    top: btn.offsetTop + btn.offsetHeight + 1,
    width: LINE_WIDTH,
    height: LINE,
  };
}

/** Характер полёта: доля времени на перелёт, сила отскока (px), насколько линия тянется на лету. */
type Flight = { duration: number; travel: number; bounce: number; stretch: number };

function flight(steps: number): Flight {
  return steps <= 1
    ? { duration: 640, travel: 0.48, bounce: 5, stretch: 0.3 } // соседняя: не спеша, средний отскок
    : { duration: 700, travel: 0.4, bounce: 8, stretch: 0.38 }; // дальняя: быстрее, отскок сильнее
}

/** Разгон без резкого старта и прилёт с остаточной скоростью, чтобы отскок выглядел естественно. */
function launch(s: number): number {
  const m = 1.2; // скорость в момент прилёта
  return 3 * s * s - 2 * s * s * s + m * (s * s * s - s * s);
}

function flightFrames(from: Rect, to: Rect, f: Flight, vertical: boolean): Keyframe[] {
  const p0 = vertical ? from.top : from.left;
  const p1 = vertical ? to.top : to.left;
  const s0 = vertical ? from.height : from.width;
  const s1 = vertical ? to.height : to.width;
  const dist = p1 - p0;
  const dir = Math.sign(dist) || 1;
  const maxStretch = Math.min(Math.abs(dist) * f.stretch, 56);

  const N = 48;
  const frames: Keyframe[] = [];
  for (let i = 0; i <= N; i++) {
    const u = i / N;
    let pos = p1;
    let size = s1;
    if (i < N && u < f.travel) {
      const s = u / f.travel;
      const e = launch(s);
      pos = p0 + dist * e;
      size = s0 + (s1 - s0) * e + maxStretch * Math.sin(Math.PI * s);
    } else if (i < N) {
      // Затухающее покачивание вокруг цели: сначала проскакивает вперёд, потом назад.
      const v = (u - f.travel) / (1 - f.travel);
      const off = f.bounce * Math.sin(v * Math.PI * 2.2) * Math.exp(-4.5 * v);
      pos = p1 + dir * off;
      size = s1 - Math.abs(off) * 0.6; // при ударе чуть сжимается
    }
    frames.push(
      vertical
        ? { left: `${to.left}px`, width: `${to.width}px`, top: `${pos}px`, height: `${size}px` }
        : { left: `${pos}px`, width: `${size}px`, top: `${to.top}px`, height: `${to.height}px` },
    );
  }
  return frames;
}

function placeThumb(animate: boolean): void {
  const next = measure();
  if (!next) return;
  // Если активная кнопка откреплена и скрыта, линии под ней нет.
  dockThumb.style.opacity = dockBtns[activeIndex()]?.dataset.pin === "off" ? "0" : "";
  const fromIndex = thumbIndex;
  let start = thumbRect;
  thumbRect = next;
  thumbIndex = activeIndex();

  // Если линия ещё летит, новый полёт начинается с того места, где она сейчас.
  const flying = dockThumb.getAnimations();
  if (flying.length > 0) {
    const cs = getComputedStyle(dockThumb);
    start = {
      left: parseFloat(cs.left),
      top: parseFloat(cs.top),
      width: parseFloat(cs.width),
      height: parseFloat(cs.height),
    };
    flying.forEach((a) => a.cancel());
  }

  Object.assign(dockThumb.style, {
    left: `${next.left}px`,
    top: `${next.top}px`,
    width: `${next.width}px`,
    height: `${next.height}px`,
  });

  if (!animate || !start || fromIndex < 0 || motionReduced()) return;

  const f = flight(Math.abs(thumbIndex - fromIndex));
  const vertical = document.body.dataset.nav === "left";
  dockThumb.animate(flightFrames(start, next, f, vertical), {
    duration: f.duration,
    easing: "linear",
  });
}

/** Пересчёт панели после перестановки или закрепления кнопок (вызывает меню навигации). */
export function refreshDock(): void {
  // Массив кнопок держим в порядке на экране: от него считается длина перелёта линии.
  dockBtns.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  thumbIndex = activeIndex();
  placeThumb(false);
}

// ---------- Переключение разделов ----------

export function showView(id: ViewId): void {
  const prev = current;
  const dir = VIEW_ORDER.indexOf(id) >= VIEW_ORDER.indexOf(prev) ? 1 : -1;
  // Ось сдвига совпадает с положением панели: сверху едем вбок, слева вертикально.
  const axis = document.body.dataset.nav === "top" ? "X" : "Y";
  current = id;

  viewEls.forEach((el, key) => {
    const active = key === id;

    if (started && prev !== id) {
      if (active) {
        el.style.transition = "none";
        el.style.transform = `translate${axis}(${dir * 16}px)`;
        void el.offsetWidth;
        el.style.transition = "";
        el.style.transform = "";
      } else if (key === prev) {
        el.style.transform = `translate${axis}(${-dir * 16}px)`;
      }
    }

    el.classList.toggle("is-active", active);
    el.inert = !active;
    el.setAttribute("aria-hidden", String(!active));
  });

  dockBtns.forEach((b) => {
    const active = b.dataset.view === dockView(id);
    b.classList.toggle("is-active", active);
    if (active) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });

  placeThumb(started && dockView(prev) !== dockView(id));
  started = true;

  if (id === "history") renderHistory();
  if (id === "debug") refreshDebug();
  if (id === "avatar") showAvatarView();
  else hideAvatarView();
  if (id === "chat") void showFace();
  else hideFace();
  if (id === "achievements") refreshAchievementsView();
  viewListeners.forEach((l) => l(id));
}

dockBtns.forEach((b) => {
  b.addEventListener("click", () => showView(b.dataset.view as ViewId));
});

// Ctrl + 1…5: быстрый переход между разделами. Esc во вложенном разделе («Достижения»)
// возвращает в «Управление».
document.addEventListener("keydown", (e) => {
  if (!document.body.classList.contains("is-chat")) return;
  const nested = current === "achievements";
  if (e.key === "Escape" && nested && !e.ctrlKey && !e.altKey && !e.metaKey) {
    showView("control");
    return;
  }
  if (!e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
  if (!/^[1-5]$/.test(e.key)) return;
  e.preventDefault();
  showView(HOTKEY_VIEWS[Number(e.key) - 1]);
});

// Карточки, которые открывают раздел (например «Аватар» в «Управлении»), и кнопки «Назад».
document.querySelectorAll<HTMLElement>("[data-open-view]").forEach((el) => {
  const open = (): void => showView(el.dataset.openView as ViewId);
  el.addEventListener("click", open);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      open();
    }
  });
});

document.querySelectorAll<HTMLElement>("[data-back]").forEach((el) => {
  el.addEventListener("click", () => showView(el.dataset.back as ViewId));
});

export function enableShell(on: boolean): void {
  dock.inert = !on;
  dock.setAttribute("aria-hidden", String(!on));
}

// ---------- История ----------

const dateFmt = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

function snippet(chat: store.Chat): string {
  const last = [...chat.messages].reverse().find((m) => m.content.trim() !== "");
  if (!last) return "Пустой чат";
  const text = last.content.replace(/\s+/g, " ").trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

function renderHistory(): void {
  const q = historySearch.value.trim().toLowerCase();
  const all = [...store.getChats()].sort((a, b) => b.updatedAt - a.updatedAt);
  const list = q
    ? all.filter(
        (c) =>
          c.title.toLowerCase().includes(q) ||
          c.messages.some((m) => m.content.toLowerCase().includes(q)),
      )
    : all;

  historyList.replaceChildren();
  historyEmpty.hidden = list.length > 0;
  historyEmpty.querySelector(".empty-note")!.textContent =
    all.length === 0 ? "Здесь появятся твои разговоры." : "Ничего не найдено.";
  historyStart.hidden = all.length > 0;

  for (const c of list) {
    const card = document.createElement("article");
    card.className = "hcard";
    card.classList.toggle("is-active", c.id === store.getActiveId());

    const open = document.createElement("button");
    open.type = "button";
    open.className = "hcard-open";

    const title = document.createElement("span");
    title.className = "hcard-title";
    title.textContent = c.title;

    const text = document.createElement("span");
    text.className = "hcard-snippet";
    text.textContent = snippet(c);

    const count = c.messages.filter((m) => m.content !== "").length;
    const meta = document.createElement("span");
    meta.className = "hcard-meta";
    meta.textContent = `${dateFmt.format(c.updatedAt)} · ${count} ${plural(count, "сообщение", "сообщения", "сообщений")}`;

    open.append(title, text, meta);
    open.addEventListener("click", () => {
      store.setActive(c.id);
      showView("chat");
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "hcard-del";
    del.setAttribute("aria-label", "Удалить чат");
    del.innerHTML =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>';
    del.addEventListener("click", () => store.removeChat(c.id));

    card.append(open, del);
    historyList.append(card);
  }
}

historySearch.addEventListener("input", renderHistory);
historyStart.addEventListener("click", () => {
  store.setActive(null);
  showView("chat");
});

store.subscribe((e) => {
  if (e !== "list") return;
  if (current === "history") renderHistory();
  clearBtn.disabled = store.getChats().length === 0;
});

// ---------- Настройки ----------

export function refreshProfile(): void {
  const nick = hooks.getNickname().trim();
  const about = hooks.getAbout().trim();
  setName.textContent = nick || "Без имени";
  setAva.textContent = (Array.from(nick)[0] ?? "?").toUpperCase();
  setAbout.textContent = about || "Описание не заполнено.";
}

function applyAvatar(mode: AvatarMode): void {
  markSeg(avatarBtns, "avatarOpt", mode);
  renderAvatarView(); // тексты и предпросмотр ведёт src/avatar/view.ts
}

/** Подсвечивает выбранную кнопку в сегментированном переключателе. */
function markSeg(
  btns: HTMLButtonElement[],
  key: "themeOpt" | "bgOpt" | "avatarOpt" | "placeOpt" | "providerOpt",
  value: string,
): void {
  btns.forEach((b) => {
    const on = b.dataset[key] === value;
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

function applySettings(): void {
  const s = getSettings();
  document.body.dataset.nav = s.navPosition;
  document.body.classList.toggle("nav-no-labels", !s.navLabels);

  segBtns.forEach((b) => {
    const on = b.dataset.navPos === s.navPosition;
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  optLabels.setAttribute("aria-checked", String(s.navLabels));

  // Оформление.
  markSeg(themeBtns, "themeOpt", s.theme);
  bgDd.setValue(s.bgMode);
  optAnim.setAttribute("aria-checked", String(s.animations));
  optBgAnim.setAttribute("aria-checked", String(s.bgAnimated));

  // Блок с файлом и затемнением нужен только для картинки и видео.
  const custom = s.bgMode === "image" || s.bgMode === "video";
  bgFileRow.hidden = !custom;
  bgDimRow.hidden = !custom;
  if (custom) {
    const kind: MediaKind = s.bgMode === "video" ? "video" : "image";
    const name = kind === "video" ? s.bgVideoName : s.bgImageName;
    bgFileTitle.textContent = kind === "video" ? "Файл видео" : "Файл картинки";
    bgFileName.textContent = name || `Не выбран. Максимум ${MEDIA_LIMITS[kind].label}.`;
    bgFileName.title = name;
    bgClear.disabled = !name;
  } else {
    showFileError(null);
  }
  bgDim.value = String(s.bgDim);
  bgDimVal.textContent = `${s.bgDim}%`;

  applyAvatar(s.avatarMode);
  markSeg(placeBtns, "placeOpt", s.avatarPlace);

  markSeg(providerBtns, "providerOpt", s.provider);

  // Размеры панели поменялись: ставим каплю на место без анимации.
  requestAnimationFrame(() => placeThumb(false));
}

function setNavPosition(pos: NavPosition): void {
  if (pos === getSettings().navPosition) return;
  // Панель коротко гаснет, перепрыгивает на новое место и появляется снова.
  dock.classList.add("is-switching");
  window.setTimeout(
    () => {
      updateSettings({ navPosition: pos });
      requestAnimationFrame(() => dock.classList.remove("is-switching"));
    },
    motionReduced() ? 0 : 200,
  );
}

segBtns.forEach((b) => {
  b.addEventListener("click", () => setNavPosition(b.dataset.navPos as NavPosition));
});

optLabels.addEventListener("click", () => {
  updateSettings({ navLabels: !getSettings().navLabels });
});

// ----- Оформление: тема, анимации, фон -----

themeBtns.forEach((b) => {
  b.addEventListener("click", () => updateSettings({ theme: b.dataset.themeOpt as Theme }));
});

optAnim.addEventListener("click", () => {
  updateSettings({ animations: !getSettings().animations });
});

optBgAnim.addEventListener("click", () => {
  updateSettings({ bgAnimated: !getSettings().bgAnimated });
});

// Выбор фона: выпадающий список bgDd (объявлен выше, вместе с остальными элементами).

/** Какой файл сейчас редактируется: зависит от выбранного режима фона. */
function fileKind(): MediaKind {
  return getSettings().bgMode === "video" ? "video" : "image";
}

function showFileError(message: string | null): void {
  bgFileError.hidden = !message;
  bgFileError.textContent = message ?? "";
}

bgPick.addEventListener("click", () => {
  bgFile.accept = fileKind() === "video" ? "video/mp4,video/webm,video/*" : "image/*";
  bgFile.click();
});

bgFile.addEventListener("change", async () => {
  const file = bgFile.files?.[0];
  bgFile.value = ""; // чтобы тот же файл можно было выбрать повторно
  if (!file) return;
  showFileError(null);
  bgPick.disabled = true;
  try {
    showFileError(await setBackgroundFile(fileKind(), file));
  } finally {
    bgPick.disabled = false;
  }
});

bgClear.addEventListener("click", () => {
  showFileError(null);
  void clearBackgroundFile(fileKind());
});

bgDim.addEventListener("input", () => {
  updateSettings({ bgDim: Number(bgDim.value) });
});

// ----- Аватар: режим 3D или 2D -----

avatarBtns.forEach((b) => {
  b.addEventListener("click", () =>
    updateSettings({ avatarMode: b.dataset.avatarOpt as AvatarMode }),
  );
});

// ----- Аватар: где показывать (чат, рабочий стол, везде, нигде) -----

placeBtns.forEach((b) => {
  b.addEventListener("click", () => updateSettings({ avatarPlace: b.dataset.placeOpt as AvatarPlace }));
});

// ----- Чат: кто отвечает (заглушка или Орфея) -----

providerBtns.forEach((b) => {
  b.addEventListener("click", () => {
    const kind = b.dataset.providerOpt as ProviderKind;
    if (kind === getSettings().provider) return;
    updateSettings({ provider: kind });
    log("system", "info", `Теперь в чате отвечает: ${providerFor(kind).name}.`);
  });
});

editProfileBtn.addEventListener("click", () => hooks.onEditProfile());

// Очистка истории: двухшаговая, чтобы не стереть всё случайно.
let clearTimer = 0;

function resetClear(): void {
  window.clearTimeout(clearTimer);
  clearBtn.classList.remove("is-confirm");
  clearBtn.textContent = "Очистить";
}

clearBtn.addEventListener("click", () => {
  if (!clearBtn.classList.contains("is-confirm")) {
    clearBtn.classList.add("is-confirm");
    clearBtn.textContent = "Точно очистить?";
    clearTimer = window.setTimeout(resetClear, 3000);
    return;
  }
  resetClear();
  store.clearChats();
});

onSettings(applySettings);

// ---------- Запуск ----------

/**
 * Переезд вкладки «ИИ» в «Настройки». Узлы переносятся живыми, поэтому обработчики и сохранение
 * работают как раньше. Запускать после initModelView: он ищет поля внутри старой вкладки.
 */
function moveAiProvider(): void {
  const pane = document.getElementById("model-pane-provider");
  const slot = document.querySelector<HTMLElement>('[data-set-sec="ai-provider"]');
  if (!pane || !slot) return;
  const box = document.createElement("div");
  box.className = "model-pane set-moved"; // model-pane сохраняет стили полей из model.css
  box.append(...Array.from(pane.childNodes));
  slot.replaceChildren(box);
  const note = document.createElement("p");
  note.className = "row-desc";
  note.textContent = "Провайдер переехал: «Настройки» → «ИИ».";
  pane.append(note);
}

/** Настройки: все разделы идут одной лентой. Список слева прокручивает к разделу, а подсветка следует за тем, что сейчас на экране. */
function initSettingsNav(): void {
  const main = document.querySelector<HTMLElement>(".set-main");
  const page = main?.closest<HTMLElement>(".page");
  const btns = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-set-nav]"));
  if (!main || !page || btns.length === 0) return;
  // Блоки страниц идут подряд и в том же порядке, что пункты меню слева.
  const pageOrder: string[] = [];
  btns.forEach((b) => {
    const p = main.querySelector<HTMLElement>(`[data-set-sec="${b.dataset.setNav}"]`)?.dataset.setPage;
    if (p && !pageOrder.includes(p)) pageOrder.push(p);
  });
  const rank = (el: HTMLElement): number => {
    const i = pageOrder.indexOf(el.dataset.setPage ?? "");
    return i < 0 ? pageOrder.length : i;
  };
  const paged = Array.from(main.children).filter((el): el is HTMLElement => el instanceof HTMLElement && !!el.dataset.setPage);
  main.append(...[...paged].sort((a, b) => rank(a) - rank(b)));
  const sections = Array.from(main.querySelectorAll<HTMLElement>("[data-set-sec]"));
  // true: справа только выбранная страница. false: лента всех страниц подряд. Переключается одной строкой.
  const SETTINGS_PAGES = false;
  // Заголовок страницы («Общее», «ИИ») ведёт к её первому разделу и показывает страницу сверху.
  document.querySelectorAll<HTMLButtonElement>("[data-set-group]").forEach((head) =>
    head.addEventListener("click", () => {
      head.parentElement?.querySelector<HTMLButtonElement>("[data-set-nav]")?.click();
      page.scrollTo({ top: 0 });
    }),
  );
  // Скрытые разделы (Dev без режима разработчика) и разделы чужих страниц не участвуют.
  const shown = (): HTMLElement[] => sections.filter((s) => s.offsetParent !== null);

  // Страницы: при true справа видны только разделы выбранной страницы, при false вся лента сразу.
  let currentPage = "";
  const applyPage = (name: string): void => {
    currentPage = name;
    main.dataset.page = name;
    main.querySelectorAll<HTMLElement>("[data-set-page]").forEach((el) => {
      el.classList.toggle("is-off-page", SETTINGS_PAGES && el.dataset.setPage !== name);
    });
    pad();
  };

  const select = (id: string): void => {
    const pageOf = sections.find((s) => s.dataset.setSec === id)?.dataset.setPage;
    if (pageOf && pageOf !== currentPage) applyPage(pageOf);
    main.dataset.active = id;
    btns.forEach((b) => {
      const on = b.dataset.setNav === id;
      b.classList.toggle("is-on", on);
      b.setAttribute("aria-pressed", String(on));
    });
  };

  // Пустое место под лентой: чтобы даже короткий последний раздел можно было довести до верха.
  const pad = (): void => {
    const list = shown();
    const last = list[list.length - 1];
    if (!last) return;
    main.style.paddingBottom = `${Math.max(0, page.clientHeight - last.offsetHeight - 48)}px`;
  };

  // Активен первый раздел, которого реально видно: три четверти его высоты или 40% страницы
  // (для высоких). Раздел, почти уехавший под верхнюю панель, уже не считается.
  let lockUntil = 0;
  const spy = (): void => {
    if (performance.now() < lockUntil) return;
    const view = page.getBoundingClientRect();
    const active = shown().find((s) => {
      const r = s.getBoundingClientRect();
      const visible = Math.min(r.bottom, view.bottom) - Math.max(r.top, view.top);
      return visible >= Math.min(r.height * 0.75, view.height * 0.4);
    });
    const id = active?.dataset.setSec;
    if (id && id !== main.dataset.active) select(id);
  };

  btns.forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.setNav ?? "profile";
      const target = sections.find((s) => s.dataset.setSec === id);
      if (!target) return;
      select(id);
      // Пока едем к разделу, подсветку не трогаем, иначе она замигает по пути.
      lockUntil = performance.now() + (motionReduced() ? 0 : 700);
      target.scrollIntoView({ behavior: motionReduced() ? "auto" : "smooth", block: "start" });
    }),
  );

  let ticking = false;
  page.addEventListener(
    "scroll",
    () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        spy();
      });
    },
    { passive: true },
  );

  const refresh = (): void => {
    pad();
    spy();
  };
  new ResizeObserver(refresh).observe(page);
  // Режим разработчика включили или выключили: набор разделов в ленте поменялся.
  new MutationObserver(refresh).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  select(sections[0]?.dataset.setSec ?? "profile"); // первая страница открыта сразу
  refresh();
}

/** Оформление: акцентный цвет (кружки и свой цвет) и заливка у ползунков. */
function initAppearance(): void {
  const swatches = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-accent]"));
  const custom = document.querySelector<HTMLInputElement>("#accent-custom");
  const ranges = Array.from(document.querySelectorAll<HTMLInputElement>('.range input[type="range"]'));
  swatches.forEach((b) => {
    if (b.dataset.accent) b.style.setProperty("--c", b.dataset.accent);
    b.addEventListener("click", () => updateSettings({ accent: b.dataset.accent ?? "" }));
  });
  custom?.addEventListener("input", () => updateSettings({ accent: custom.value }));
  // Плитки тем: каждая задаёт схему (тёмная/светлая) и оттенок (Графит, Кремовая…).
  const tiles = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-scheme]"));
  tiles.forEach((b) =>
    b.addEventListener("click", () =>
      updateSettings({
        theme: b.dataset.scheme === "light" ? "light" : "dark",
        skin: (b.dataset.skin ?? "") as ReturnType<typeof getSettings>["skin"],
      }),
    ),
  );
  const fill = (r: HTMLInputElement): void => {
    const span = Number(r.max) - Number(r.min);
    const pct = span > 0 ? ((Number(r.value) - Number(r.min)) / span) * 100 : 0;
    r.style.setProperty("--fill", `${pct}%`);
  };
  const tile = document.querySelector<HTMLInputElement>("#bg-tile");
  const tileVal = document.querySelector<HTMLElement>("#bg-tile-val");
  const tileRow = document.querySelector<HTMLElement>("#bg-tile-row");
  const tileText = (v: number): string => (v > 0 ? `${v}%` : "Выкл");
  // Мельче 25% плитка превращается в «муравьёв»: от «Выкл» ползунок сразу прыгает на 25%.
  const TILE_MIN = 25;
  const tileValue = (t: HTMLInputElement): number => {
    const n = Number(t.value);
    return n > 0 && n < TILE_MIN ? TILE_MIN : n;
  };
  // Пока тянем ползунок, меняем только подпись; рисуем плитку один раз, когда отпустили.
  tile?.addEventListener("input", () => {
    const v = tileValue(tile);
    tile.value = String(v);
    if (tileVal) tileVal.textContent = tileText(v);
  });
  tile?.addEventListener("change", () => updateSettings({ bgTile: tileValue(tile) }));
  const sync = (): void => {
    const s = getSettings();
    const acc = s.accent;
    tiles.forEach((b) => {
      const skin = b.dataset.skin ?? "";
      const on = skin !== "" ? skin === s.skin : s.skin === "" && b.dataset.scheme === s.theme;
      b.setAttribute("aria-pressed", String(on));
    });
    swatches.forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.accent ?? "") === acc)));
    const preset = swatches.some((b) => (b.dataset.accent ?? "") === acc);
    custom?.parentElement?.classList.toggle("is-set", acc !== "" && !preset);
    if (custom && acc) custom.value = acc;
    if (tile) tile.value = String(s.bgTile);
    if (tileVal) tileVal.textContent = tileText(s.bgTile);
    if (tileRow) tileRow.hidden = s.bgMode !== "image";
    ranges.forEach(fill);
  };
  ranges.forEach((r) => r.addEventListener("input", () => fill(r)));
  onSettings(sync);
  sync();
}

/** Запускает необязательный раздел так, чтобы его сбой не ронял остальной интерфейс. */
function safeInit(name: string, init: () => void): void {
  try {
    init();
  } catch (err) {
    log("system", "error", `Раздел «${name}» не запустился.`, describeError(err));
  }
}

export function initShell(h: ShellHooks): void {
  hooks = h;
  clearBtn.disabled = store.getChats().length === 0;
  applySettings();
  refreshProfile();
  safeInit("Дебаггер", initDebug);
  safeInit("Разделы настроек", initSettingsNav);
  safeInit("Оформление", initAppearance);
  safeInit("Аватар", initAvatarView);
  safeInit("Достижения", initAchievementsView);
  safeInit("Модель", initModelView);
  safeInit("Перенос провайдера", moveAiProvider);
  safeInit("Воспоминания", initMemoriesDev);
  safeInit("Подавление ядра", initCoreSuppression);
  safeInit("Голос", () => {
  const root = document.querySelector<HTMLElement>(
    '.view[data-view="voice"]',
  );

  if (!root) {
    throw new Error("Вкладка «Голос» не найдена.");
  }

  initTTSSettings(root);
});
  safeInit("Режим разработчика", initDevMode);
  showView("chat");
  window.addEventListener("resize", () => placeThumb(false));
  void document.fonts?.ready.then(() => placeThumb(false));
}
