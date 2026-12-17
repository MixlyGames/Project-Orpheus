// Настройки интерфейса (локально, в localStorage).
// Сами файлы фона (картинка, видео) тут не хранятся: они лежат в IndexedDB, см. media.ts.

export type NavPosition = "left" | "top";
export type Theme = "dark" | "light";
export type BgMode = "silk" | "matte" | "image" | "video";
export type AvatarMode = "3d" | "2d";
export type AvatarPlace = "chat" | "desktop" | "both" | "off";
export const AVATAR_PLACES: readonly AvatarPlace[] = ["chat", "desktop", "both", "off"];

/** Показывать ли квадрат с лицом в чате. */
export function placeInChat(place: AvatarPlace): boolean {
  return place === "chat" || place === "both";
}

/** Нужен ли пет на рабочем столе. */
export function placeOnDesktop(place: AvatarPlace): boolean {
  return place === "desktop" || place === "both";
}
export type ProviderKind = "fake" | "orphea" | "gemini" | "nocturnal";

export type ThinkingLevel = "normal" | "high" | "xhigh" | "persistent";

export type Settings = {
  /** Где стоит панель кнопок: слева (вертикально) или сверху (горизонтально). */
  navPosition: NavPosition;
  /** Показывать подписи под иконками кнопок. */
  navLabels: boolean;
  /** Цветовая тема. */
  theme: Theme;
  /** Анимации интерфейса: переходы, «капля» панели, появление карточек. */
  animations: boolean;
  /** Движение фона: шейдер и видео. Если выключено, фон остаётся статичным. */
  bgAnimated: boolean;
  /** Что показывать на фоне. */
  bgMode: BgMode;
  /** Затемнение (в светлой теме осветление) фона для читаемости, 0–80 %. */
  bgDim: number;
  /** Имена выбранных файлов, только для показа в настройках. */
  bgImageName: string;
  bgVideoName: string;
  /** Тип аватара: 3D-модель (VRM) или 2D-спрайты (спрайтшит). */
  avatarMode: AvatarMode;
  /** Где видна Орфея: квадрат в чате, пет на рабочем столе, и там и там, или нигде. */
  avatarPlace: AvatarPlace;
  /** Кто отвечает в чате: заглушка или Орфея (Python-сервер). */
  provider: ProviderKind;
  /** Режим размышления */
  thinkingLevel: ThinkingLevel;
  /** Режим разработчика: технические детали и отладочные записи во вкладке «Дебаггер». */
  devMode: boolean;
  /** Акцентный цвет (#rrggbb) для переключателей, ползунков и выбранных плиток. Пусто: по умолчанию. */
  accent: string;
  /** Фон-картинка плиткой: ширина плитки в % от ширины экрана. 0 = не плиткой, во весь экран. */
  bgTile: number;
  /** Оттенок темы (Графит, Полночь, Кремовая, Дымка). Пусто: обычная тёмная или светлая. */
  skin: SkinId;
};

/** Оттенки тем и их базовая схема: от неё зависят остальные правила CSS (data-theme). */
export const SKIN_SCHEME = {
  graphite: "dark",
  midnight: "dark",
  cream: "light",
  mist: "light",
} as const;
export type SkinId = "" | keyof typeof SKIN_SCHEME;

const SETTINGS_KEY = "orpheus.settings";

const prefersReduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const DEFAULTS: Settings = {
  navPosition: "left",
  navLabels: true,
  theme: "dark",
  animations: !prefersReduced,
  bgAnimated: !prefersReduced,
  bgMode: "silk",
  bgDim: 30,
  bgImageName: "",
  bgVideoName: "",
  avatarMode: "3d",
  avatarPlace: "both",
  provider: "fake",
  devMode: false,
  accent: "",
  bgTile: 0,
  skin: "",
  thinkingLevel: "normal",
};

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function load(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULTS };
    const p = JSON.parse(raw) as Partial<Settings>;
    const skin: SkinId = typeof p.skin === "string" && p.skin in SKIN_SCHEME ? (p.skin as SkinId) : "";
    // Оттенок задаёт и схему: у «Графита» она тёмная, у «Кремовой» светлая.
    const theme: Theme = skin ? SKIN_SCHEME[skin] : p.theme === "light" ? "light" : "dark";
    return {
      navPosition: p.navPosition === "top" ? "top" : "left",
      navLabels: typeof p.navLabels === "boolean" ? p.navLabels : DEFAULTS.navLabels,
      theme,
      animations: typeof p.animations === "boolean" ? p.animations : DEFAULTS.animations,
      bgAnimated: typeof p.bgAnimated === "boolean" ? p.bgAnimated : DEFAULTS.bgAnimated,
      bgMode: p.bgMode === "image" || p.bgMode === "video" || p.bgMode === "matte" ? p.bgMode : "silk",
      bgDim: typeof p.bgDim === "number" ? clamp(Math.round(p.bgDim), 0, 80) : DEFAULTS.bgDim,
      bgImageName: typeof p.bgImageName === "string" ? p.bgImageName : "",
      bgVideoName: typeof p.bgVideoName === "string" ? p.bgVideoName : "",
      avatarMode: p.avatarMode === "2d" ? "2d" : "3d",
      avatarPlace: AVATAR_PLACES.includes(p.avatarPlace as AvatarPlace) ? (p.avatarPlace as AvatarPlace) : "both",
      provider: p.provider === "orphea" || p.provider === "gemini" ? p.provider : "fake",
      devMode: p.devMode === true,
      accent: typeof p.accent === "string" && /^#[0-9a-f]{6}$/i.test(p.accent) ? p.accent : "",
      bgTile: typeof p.bgTile === "number" ? clamp(Math.round(p.bgTile), 0, 100) : DEFAULTS.bgTile,
      skin,
      thinkingLevel:
        p.thinkingLevel === "high" ||
        p.thinkingLevel === "xhigh" ||
        p.thinkingLevel === "persistent"
          ? p.thinkingLevel
          : "normal",
    };
  } catch {
    return { ...DEFAULTS };
  }
}

let current: Settings = load();
const listeners = new Set<(s: Settings) => void>();

/** Тема и режим анимаций применяются к документу сразу: на них завязан весь CSS. */
function applyToDocument(s: Settings): void {
  document.documentElement.dataset.theme = s.theme;
  if (s.skin) document.documentElement.dataset.skin = s.skin;
  else delete document.documentElement.dataset.skin;
  document.body?.classList.toggle("no-motion", !s.animations);
  document.body?.classList.toggle("dev-mode", s.devMode);
  const root = document.documentElement.style;
  if (s.accent) {
    const n = parseInt(s.accent.slice(1), 16);
    const rgb = `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
    root.setProperty("--accent", s.accent);
    root.setProperty("--accent-rgb", rgb);
    root.setProperty("--accent-soft", `rgba(${rgb}, 0.24)`);
    root.setProperty("--accent-line", `rgba(${rgb}, 0.55)`);
  } else {
    ["--accent", "--accent-rgb", "--accent-soft", "--accent-line"].forEach((k) => root.removeProperty(k));
  }
}

applyToDocument(current);
// <body> на момент загрузки модуля уже есть (скрипт отложенный), но на всякий случай:
document.addEventListener("DOMContentLoaded", () => applyToDocument(current));

export function getSettings(): Settings {
  return current;
}

export function updateSettings(patch: Partial<Settings>): void {
  current = { ...current, ...patch };
  // Оттенок привязан к схеме: если схему сменили отдельно (без оттенка), оттенок сбрасываем.
  if (current.skin && SKIN_SCHEME[current.skin] !== current.theme) current.skin = "";
  current.bgDim = clamp(Math.round(current.bgDim), 0, 80);
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(current));
  } catch (err) {
    console.warn("Orpheus: не удалось сохранить настройки", err);
  }
  applyToDocument(current);
  listeners.forEach((l) => l(current));
}

export function onSettings(listener: (s: Settings) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** true, если анимации интерфейса надо пропустить (выключены в настройках или в системе). */
export function motionReduced(): boolean {
  return (
    !current.animations ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
