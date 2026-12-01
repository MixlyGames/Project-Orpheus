// Матовый фон: статичные звёздочки у нижнего края. Без анимации.
//
// Рисуем векторным SVG, а не холстом: холст на мелких звёздах с тонкими лучами даёт мыло и
// пиксели (особенно при масштабе интерфейса), а SVG остаётся чётким при любом размере.
//
// Форма — та же четырёхконечная звезда, что у `.spark` в чате и у кнопки рейки.
//
// Раскладка: зона у нижнего края делится на две полосы. В нижней звёзд много, в верхней гораздо
// меньше. Для каждой звезды пробуем несколько случайных мест и берём то, что дальше всего от уже
// поставленных («лучший кандидат»): так звёзды расходятся равномерно по всей ширине, без комков и
// пустот, и друг на друга не налезают. Зерно генератора фиксированное: при том же размере окна
// картина всегда одинаковая.

const NS = "http://www.w3.org/2000/svg";
const STAR_PATH =
  "M12 2C12.8 8.2 15.8 11.2 22 12C15.8 12.8 12.8 15.8 12 22C11.2 15.8 8.2 12.8 2 12C8.2 11.2 11.2 8.2 12 2Z";

/** Размер каждой звезды, px. Фиксированный. */
const STAR_SIZE = 14;
/** Какую долю высоты окна снизу занимают звёзды (выше их нет). */
const ZONE = 0.22;
/** Доля зоны (снизу), которая считается «нижней полосой». */
const SPLIT = 0.55;
/** Сколько звёзд в нижней и в верхней полосе на эталонном размере окна (REF_W x REF_H). */
const BOTTOM_COUNT = 40;
const TOP_COUNT = 13;
/** Сколько случайных мест пробуем для каждой звезды. Много (20+) выстраивает звёзды рядами, мало — разброс. */
const CANDIDATES = 3;
/** Минимальное расстояние между центрами звёзд, px (больше размера звезды, чтобы не касались). */
const MIN_DIST = 22;
/** Отступ от нижнего края окна, px. */
const MARGIN = 8;
/** Прозрачность самой яркой звезды у самого низа. */
const MAX_ALPHA = 0.55;
const SEED = 48271;

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Placed {
  /** Центр звезды, px. */
  cx: number;
  cy: number;
  alpha: number;
}

/** Расставляет звёзды в полосе [v0, v1] (0 — низ зоны, 1 — её верх): каждая в самое свободное место. */
function fillBand(out: Placed[], r: () => number, w: number, h: number, v0: number, v1: number, count: number): void {
  const zone = h * ZONE;
  const half = STAR_SIZE / 2;
  const minSq = MIN_DIST * MIN_DIST;

  for (let n = 0; n < count; n++) {
    let best: { cx: number; cy: number; v: number; d: number } | null = null;
    for (let c = 0; c < CANDIDATES; c++) {
      const cx = half + r() * (w - STAR_SIZE);
      const v = v0 + r() * (v1 - v0);
      const cy = h - MARGIN - half - v * zone;
      let d = Infinity; // квадрат расстояния до ближайшей уже стоящей звезды
      for (const p of out) {
        const dd = (p.cx - cx) ** 2 + (p.cy - cy) ** 2;
        if (dd < d) d = dd;
      }
      if (!best || d > best.d) best = { cx, cy, v, d };
    }
    if (!best || best.d < minSq) continue; // даже лучшее место слишком тесное: звезду пропускаем

    const k = 0.6 + r() * 0.4; // разная яркость, чтобы не выглядело штамповкой
    out.push({ cx: best.cx, cy: best.cy, alpha: MAX_ALPHA * k * (1 - 0.7 * best.v) });
  }
}

/**
 * Эталон: размер окна на скриншоте, где густота нравится (полный экран, без панели задач).
 * В окне поменьше то же число звёзд сбивается в кучу, поэтому количество масштабируем по площади:
 * плотность и расстояния между звёздами остаются такими же, как на эталоне.
 */
const REF_W = 1919;
const REF_H = 1032;
/** На очень больших экранах не раздуваем число звёзд больше, чем в 2 раза. */
const MAX_SCALE = 2;

function scaled(base: number, w: number, h: number, min: number): number {
  const k = Math.min(MAX_SCALE, (w * h) / (REF_W * REF_H));
  return Math.max(min, Math.round(base * k));
}
function layout(w: number, h: number): Placed[] {
  const r = rng(SEED);
  const out: Placed[] = [];
  fillBand(out, r, w, h, 0, SPLIT, scaled(BOTTOM_COUNT, w, h, 8));
  fillBand(out, r, w, h, SPLIT, 1, scaled(TOP_COUNT, w, h, 4));
  return out;
}

let svg: SVGSVGElement | null = null;
let on = false;
let size = "";
let queued = 0;

function ensureSvg(): SVGSVGElement | null {
  if (svg) return svg;
  const bg = document.querySelector<HTMLElement>(".bg");
  if (!bg) return null;
  svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "bg-stars");
  svg.setAttribute("aria-hidden", "true");
  bg.append(svg);
  return svg;
}

/** Цвет берём у темы (--fg-rgb): светлые звёзды на тёмном фоне и тёмные на светлом. */
function foreground(): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--fg-rgb").trim();
  const rgb = (raw.includes(",") ? raw : raw.split(/\s+/).join(", ")) || "255, 255, 255";
  return `rgb(${rgb})`;
}

function render(): void {
  const el = svg;
  if (!el || !on) return;
  el.style.color = foreground(); // цвет обновляется при каждой смене темы

  // Размер берём у самого SVG: он в тех же единицах, в которых мы задаём x и y звёзд
  // (при масштабе интерфейса это может отличаться от window.innerWidth).
  const w = el.clientWidth || window.innerWidth;
  const h = el.clientHeight || window.innerHeight;
  const key = `${w}x${h}`;
  if (key === size) return; // раскладка для этого размера уже построена
  size = key;

  el.replaceChildren();
  for (const p of layout(w, h)) {
    const star = document.createElementNS(NS, "svg");
    star.setAttribute("x", (p.cx - STAR_SIZE / 2).toFixed(1));
    star.setAttribute("y", (p.cy - STAR_SIZE / 2).toFixed(1));
    star.setAttribute("width", String(STAR_SIZE));
    star.setAttribute("height", String(STAR_SIZE));
    star.setAttribute("viewBox", "0 0 24 24");
    star.setAttribute("opacity", p.alpha.toFixed(3));

    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", STAR_PATH);
    path.setAttribute("fill", "currentColor");
    star.append(path);
    el.append(star);
  }
}

window.addEventListener("resize", () => {
  if (!on || queued) return;
  queued = requestAnimationFrame(() => {
    queued = 0;
    render();
  });
});

/** Включает или выключает звёзды. Вызывается из background.ts после смены режима фона. */
export function setMatteStars(enabled: boolean): void {
  on = enabled;
  if (!enabled) return; // скрывает SVG CSS (виден только при body[data-bg="matte"])
  if (ensureSvg()) render();
}
