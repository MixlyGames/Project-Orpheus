// Окно-пет Орфеи: отдельное прозрачное окно Tauri (метка "pet", см. tauri.conf.json), которое
// остаётся поверх остальных окон, даже когда главное окно свёрнуто или перекрыто.
//
// Что умеет:
// - показывает модель из того же хранилища, что и главное окно, и применяет её сохранённые настройки;
// - Орфею можно взять мышью и перенести, а когда отпустишь, она падает прямо вниз и встаёт на панель
//   задач (физика в physics.ts). Бросать её нельзя: только перетаскивание и гравитация;
// - всё окно «прозрачно для мыши», кроме моментов, когда курсор над самой моделью: тогда клики
//   достаются ей, а в остальное время проходят к тому, что лежит под окном.
//
// Как это устроено: пока окно игнорирует мышь, DOM-событий у нас нет, поэтому положение курсора
// опрашивается через Tauri (cursorPosition). Когда курсор над моделью, игнорирование выключается,
// и мы получаем обычные pointer-события для перетаскивания.

import { invoke } from "@tauri-apps/api/core";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import {
  currentMonitor,
  cursorPosition,
  getCurrentWindow,
  monitorFromPoint,
  primaryMonitor,
} from "@tauri-apps/api/window";
import { listAnims, type AnimSlot } from "../avatar/anim-store";
import {
  onAvatarAnimsChanged,
  onAvatarGraphicsChanged,
  onAvatarModelChanged,
  onAvatarTuningChanged,
} from "../avatar/channel";
import { AvatarEngine } from "../avatar/engine";
import { loadGraphics, QUALITY_RATIO, type Graphics } from "../avatar/graphics-store";
import { onRemoteMouth } from "../avatar/lipsync";
import { loadSavedModel } from "../avatar/store";
import { loadTuning } from "../avatar/tuning-store";
import { centerX, step, type Body, type Platform, type Rect } from "./physics";

/** Размер окна должен совпадать с tauri.conf.json (логические пиксели). */
const WIDTH = 500;
const HEIGHT = 700;
/** Сколько ростов модели помещается в окно по высоте. Модель того же размера, что при 560 и 1.2,
 * а вокруг запас, чтобы руки в анимациях не обрезались о края окна. */
const FILL = 1.5;
/** Отступ при первом появлении от края рабочей области. */
const MARGIN = 24;

/** Как часто опрашиваем курсор, когда Орфея просто стоит, мс. */
const HOVER_POLL_MS = 33;
/** Как часто уточняем рабочую область монитора, мс (при перетаскивании чаще). */
const AREA_POLL_MS = 500;
const AREA_POLL_DRAG_MS = 150;
/** Как часто пересчитываем прямоугольник модели, мс. */
const RECT_POLL_MS = 100;
/** Пока Орфея стоит на опоре, раз в столько мс проверяем, не ушла ли опора из-под неё. */
const SETTLED_RECHECK_MS = 250;
/**
 * Насколько (доля размера) расширяем прямоугольник модели для грубой проверки: руки в анимациях выходят
 * за рамку позы покоя. Точное попадание дальше решают пиксели модели (engine.isPickHit).
 */
const HIT_PAD = 0.25;
/** Как часто спрашиваем у системы края окон, мс. Пока сидит на окне, чаще: чтобы ехать вместе с ним. */
const LEDGE_POLL_MS = 300;
// Пока сидит, за движением окна следит Rust по событию; опрос нужен только чтобы заметить, что окно
// закрыли или перекрыли, поэтому он редкий.
const LEDGE_POLL_SEAT_MS = 250;
/** Насколько ступни могут быть ниже края в момент отпускания, чтобы всё равно на него встать (лог. px). */
const SNAP_LOGICAL = 48;
/** Запас по краям опоры, чтобы не падать из-за того, что события и опрос пришли вразнобой (лог. px). */
const SEAT_SLACK_LOGICAL = 24;
/** Сколько после последнего сдвига окна держим полную частоту кадров, мс. */
const SEAT_MOVE_HOLD_MS = 400;
/** После скольких опросов подряд без её окна под ней она слезает (опрос раз в LEDGE_POLL_SEAT_MS). */
const SEAT_LOST_SCANS = 2;
/** Таз чуть выше того, на чём сидишь: на столько (доля роста) окно опускаем меньше высоты таза. */
const SEAT_SINK = 0.04;
/** После последнего сдвига окна столько держим полную частоту кадров, пока волосы и одежда успокоятся, мс. */
const SPRING_TAIL_MS = 1500;
/** Амплитуда покачивания модели в покое, м (для физики волос и одежды). 0 = выключено. */
const IDLE_SWAY = 0.02;
let lastPx: number | null = null;
let lastPy: number | null = null;
let lastPhysMove = -Infinity;
/** Сколько надо лететь, чтобы включилась анимация падения, мс. */
const FALL_ANIM_DELAY_MS = 120;
/** На сколько (доля роста) другая рука должна быть выше, чтобы перехватить ею. */
const HAND_SWITCH = 0.12;
/**
 * За сколько секунд после хвата точка плавно переезжает с места клика на ладонь (дальше ладонь строго
 * под курсором). Чуть дольше перехода в анимацию перетаскивания, чтобы рука успела подняться.
 */
const HAND_BLEND_S = 0.3;
/** Настройки графики из вкладки «Аватар» → «Конфиг» (частота кадров и потолок разрешения). */
let graphics: Graphics = loadGraphics();

function applyGraphics(): void {
  graphics = loadGraphics();
  engine?.setMaxPixelRatio(QUALITY_RATIO[graphics.quality]);
}

const win = getCurrentWindow();
const body: Body = { x: 0, y: 0, vy: 0 };

let engine: AvatarEngine | null = null;
let hostEl: HTMLElement | null = null;
let modelName = "";

let area: Rect = { left: 0, top: 0, right: 1920, bottom: 1080 };
let rectCss: Rect | null = null;

let dragging = false;

// ---------- Окна как опоры ----------

/** Что отдаёт Rust-команда list_ledges: видимый кусок верхнего края чужого окна. */
interface Ledge {
  id: number;
  left: number;
  right: number;
  y: number;
  wx: number;
}

let ledges: Platform[] = [];
let lastLedges = 0;
/** Край окна, на котором сидит Орфея; null, если на полу или в воздухе. */
let seat: Platform | null = null;
let lastLedgeError = "";
/** Сколько опросов подряд окна под ней не было. */
let seatMisses = 0;
/** Следующий шаг физики разрешает встать на край, даже если ступни уже чуть ниже него (после отпускания). */
let snapNext = false;
/** Когда Rust в последний раз сдвинул её вместе с окном: пока окно едет, рисуем с полной частотой. */
let lastSeatMove = -Infinity;
/** На сколько окно пета опущено, чтобы сидя на краю пришёлся таз (физ. px). Физику не касается. */
let seatDrop = 0;
/** Когда Орфея оторвалась от опоры (для анимации падения); -1, если стоит, сидит или её держат. */
let fallSince = -1;
/** Что аниматор играл в прошлом кадре: падение после отпускания включается без задержки. */
let lastAnimState: AnimSlot = "idle";

/** Сидит ли Орфея на чужом окне (для анимаций и реакций). */
export function isSitting(): boolean {
  return seat !== null;
}

function setSeat(p: Platform | null): void {
  if (p === seat) return;
  const prevId = seat?.id ?? 0;
  const was = seat !== null;
  if (!p && seatDrop !== 0) {
    // Слезла (тащат или окно пропало): посадочный сдвиг становится частью тела, окно не прыгает.
    body.y += seatDrop;
    seatDrop = 0;
  }
  seat = p;
  if (was !== (p !== null)) hostEl?.classList.toggle("is-sitting", p !== null);
  const id = p?.id ?? 0;
  if (id !== prevId) {
    // Rust подписывается на движение этого окна и сам двигает пет вместе с ним (0 — отписаться).
    invoke("seat_watch", { target: id }).catch((err: unknown) => console.error("Орфея: seat_watch.", err));
  }
}

/** Окно пета там, где оно на самом деле (его двигает Rust): тело в JS приводим к нему. */
function syncToWindow(x: number, y: number): void {
  body.x = x;
  body.y = y - seatDrop;
  sentX = x;
  sentY = y;
}

/** Rust уже сдвинул окно пета вместе с окном-опорой; присылает его новую абсолютную позицию. */
void win.listen<{ x: number; y: number }>("seat-moved", (e) => {
  if (!seat || dragging) return;
  syncToWindow(e.payload.x, e.payload.y);
  lastSeatMove = performance.now();
});

/** Берёт свежий список краёв окон и проверяет, что под Орфеей всё ещё есть её окно. */
async function refreshLedges(sh: Rect): Promise<void> {
  let scan: { ledges: Ledge[]; pet: [number, number] | null };
  try {
    scan = await invoke<typeof scan>("list_ledges");
  } catch (err) {
    // Сбой опроса не повод ронять её с окна: оставляем прежние края до следующего раза.
    const text = String(err);
    if (text !== lastLedgeError) {
      lastLedgeError = text;
      console.error("Орфея: не удалось получить окна-опоры.", err);
    }
    return;
  }
  ledges = scan.ledges.map((l) => ({ id: l.id, left: l.left, right: l.right, top: l.y, wx: l.wx }));
  if (!seat || dragging) return;
  // Сверяемся с настоящим положением окна: событие могло потеряться или прийти позже.
  if (scan.pet) syncToWindow(scan.pet[0], scan.pet[1]);

  const cx = centerX(body, sh);
  const slack = SEAT_SLACK_LOGICAL * dpr();
  const under = ledges.find((p) => p.id === seat?.id && cx >= p.left - slack && cx <= p.right + slack);
  if (under) {
    seat = under; // тот же id: без повторной подписки
    seatMisses = 0;
  } else if (++seatMisses >= SEAT_LOST_SCANS) {
    // Окно закрыли, свернули, развернули на весь экран или перекрыли место под ней: падаем.
    // Не с первого промаха: мимолётные оверлеи системы не должны её ронять.
    seatMisses = 0;
    setSeat(null);
    settled = false;
  }
}
let grabX = 0;
let grabY = 0;
/** За какую руку её держат при перетаскивании; null — ещё не выбрана (или рук у модели нет). */
let grabHand: "left" | "right" | null = null;
/** Сколько секунд держим за текущую руку (первые HAND_BLEND_S — плавный переезд на ладонь). */
let handBlend = 0;
/** Откуда (физ. px от угла окна) точка хвата начала переезд на ладонь. */
let blendFromX = 0;
let blendFromY = 0;

/**
 * Пока Орфею тащат, точка хвата (grabX/grabY, физ. px от угла окна) плавно переезжает с места клика
 * на ладонь, и дальше каждый кадр следует за ней: анимация двигает руку, а под курсором остаётся ладонь.
 * Берётся рука, что выше; на другую переключаемся, только если она заметно выше (без дрожания).
 */
function followHand(dt: number): void {
  const pts = engine?.getHandPoints();
  if (!pts || !rectCss) return;
  const { left, right } = pts;
  const switchGap = (rectCss.bottom - rectCss.top) * HAND_SWITCH;
  const was = grabHand;
  if (left && right) {
    if (grabHand === null) grabHand = left.y <= right.y ? "left" : "right";
    else if (grabHand === "left" && right.y < left.y - switchGap) grabHand = "right";
    else if (grabHand === "right" && left.y < right.y - switchGap) grabHand = "left";
  } else {
    grabHand = left ? "left" : right ? "right" : null;
  }
  if (grabHand !== was) {
    // Взялась (или перехватилась другой рукой): переезд начинается с того места, где точка хвата сейчас.
    handBlend = 0;
    blendFromX = grabX;
    blendFromY = grabY;
  }
  const p = grabHand ? pts[grabHand] : null;
  if (!p) return;
  const s = dpr();
  // От точки старта к живой ладони по плавной кривой (мягкое начало и конец). В конце точка ровно
  // на ладони, без доводки рывком; дальше ладонь строго под курсором.
  handBlend += dt;
  const t = Math.min(1, handBlend / HAND_BLEND_S);
  const e = t * t * (3 - 2 * t);
  grabX = blendFromX + (p.x * s - blendFromX) * e;
  grabY = blendFromY + (p.y * s - blendFromY) * e;
}
let settled = false;
let ignoring = true;
let sentX = Number.NaN;
let sentY = Number.NaN;

let lastFrame = 0;
let lastHover = 0;
let lastArea = 0;
let lastRect = 0;
let lastSettled = 0;
let busy = false;
let lastError = "";

const dpr = (): number => window.devicePixelRatio || 1;

/** Где внутри окна находится модель, в физических пикселях. */
function shape(): Rect {
  const s = dpr();
  if (!rectCss) return { left: 0, top: 0, right: WIDTH * s, bottom: HEIGHT * s };
  // Для физики (стены, центр) руки и волосы по краям рамки не считаем частью тела.
  const inset = (rectCss.right - rectCss.left) * 0.12;
  return {
    left: (rectCss.left + inset) * s,
    top: rectCss.top * s,
    right: (rectCss.right - inset) * s,
    bottom: rectCss.bottom * s,
  };
}

/** Рабочая область того монитора, над которым сейчас модель (без панели задач). */
async function refreshArea(): Promise<void> {
  const sh = shape();
  const cx = Math.round(body.x + (sh.left + sh.right) / 2);
  const cy = Math.round(body.y + (sh.top + sh.bottom) / 2);
  const monitor = (await monitorFromPoint(cx, cy)) ?? (await currentMonitor()) ?? (await primaryMonitor());
  if (!monitor) return;
  const { position, size } = monitor.workArea;
  area = {
    left: position.x,
    top: position.y,
    right: position.x + size.width,
    bottom: position.y + size.height,
  };
}

async function moveWindow(): Promise<void> {
  const x = Math.round(body.x);
  const y = Math.round(body.y + seatDrop);
  if (x === sentX && y === sentY) return;
  sentX = x;
  sentY = y;
  await win.setPosition(new PhysicalPosition(x, y));
}

async function setIgnore(value: boolean): Promise<void> {
  if (ignoring === value) return;
  ignoring = value;
  try {
    await win.setIgnoreCursorEvents(value);
  } catch (err) {
    ignoring = !value;
    console.error("Орфея: не удалось переключить прозрачность для мыши.", err);
  }
}

/**
 * Наведён ли курсор (физические координаты экрана) на саму модель, а не на пустое место рядом.
 * Сначала грубо: внутри прямоугольника модели (с запасом на руки в анимациях)? Если да, движок после
 * кадра смотрит, нарисовано ли что-то под курсором. Пусто — клик проходит сквозь пет к окну под ним.
 */
function isOverModel(cx: number, cy: number): boolean {
  if (!rectCss || !engine) return false;
  const s = dpr();
  const x = (cx - body.x) / s;
  const y = (cy - body.y - seatDrop) / s;
  const padX = (rectCss.right - rectCss.left) * HIT_PAD;
  const padY = (rectCss.bottom - rectCss.top) * HIT_PAD;
  const near =
    x >= rectCss.left - padX && x <= rectCss.right + padX && y >= rectCss.top - padY && y <= rectCss.bottom + padY;
  engine.setPickPoint(near ? { x, y } : null);
  return near && engine.isPickHit();
}

// ---------- Кадр ----------

async function tick(now: number): Promise<void> {
  const dt = lastFrame === 0 ? 0.016 : Math.min(0.05, (now - lastFrame) / 1000);
  lastFrame = now;

  if (engine && (rectCss === null || dragging || now - lastRect >= RECT_POLL_MS)) {
    rectCss = engine.getModelRect();
    lastRect = now;
  }
  if (!rectCss) {
    // Модели нет: ничего не считаем и не мешаем мыши.
    await setIgnore(true);
    return;
  }

  if (now - lastArea >= (dragging ? AREA_POLL_DRAG_MS : AREA_POLL_MS)) {
    await refreshArea();
    lastArea = now;
  }

  let cursor: PhysicalPosition | null = null;
  if (dragging || now - lastHover >= HOVER_POLL_MS) {
    cursor = await cursorPosition();
    lastHover = now;
  }

  const sh = shape();
  if (dragging) {
    if (cursor) {
      followHand(dt);
      body.x = cursor.x - grabX;
      body.y = cursor.y - grabY;
      body.vy = 0;
      settled = false;
    }
  } else {
    if (now - lastLedges >= (seat ? LEDGE_POLL_SEAT_MS : LEDGE_POLL_MS)) {
      lastLedges = now;
      await refreshLedges(sh);
    }
    // Пока сидит на окне, её двигает Rust вместе с окном, а физику не трогаем: перепроверка по старому
    // краю роняла её при резких сдвигах. Слезает она, только если окно пропало из-под неё (refreshLedges).
    if (!seat && (!settled || now - lastSettled >= SETTLED_RECHECK_MS)) {
      lastSettled = now;
      const snap = snapNext ? SNAP_LOGICAL * dpr() : 0;
      snapNext = false;
      const res = step(body, dt, { scale: dpr(), shape: sh, area, platforms: ledges, snap });
      settled = res.settled;
      setSeat(res.on);
    }
  }

  // Пока Орфея стоит, хватает редких кадров (дыхание и моргание); при движении нужна плавность.
  // Что делает Орфея: по этому аниматор выбирает слот. Отпустили из рук — падение сразу (без короткого
  // «покоя» между перетаскиванием и падением). Сорвалась с места сама — падение не сразу, чтобы спуск
  // на пару пикселей не дёргал анимацию.
  if (!dragging && !settled && !seat) {
    if (fallSince < 0) fallSince = now;
  } else fallSince = -1;
  const airborne = fallSince >= 0;
  const animState: AnimSlot = dragging
    ? "drag"
    : seat
      ? "sit"
      : airborne && (lastAnimState === "drag" || lastAnimState === "fall" || now - fallSince >= FALL_ANIM_DELAY_MS)
        ? "fall"
        : "idle";
  lastAnimState = animState;
  engine?.setAnimState(animState);

  // Сидя на окне, опускаем окно пета так, чтобы на край пришёлся таз, а не ступни. Высота таза берётся
  // из сидячей анимации; без неё 0 (стоит на краю). Плавно, чтобы не было скачка во время перехода.
  const modelH = rectCss ? (rectCss.bottom - rectCss.top) * dpr() : 0;
  const dropTarget = seat ? Math.max(0, (engine?.getSeatHipsFrac() ?? 0) - SEAT_SINK) * modelH : 0;
  const dropDiff = dropTarget - seatDrop;
  seatDrop = Math.abs(dropDiff) < 0.5 ? dropTarget : seatDrop + dropDiff * Math.min(1, dt * 8);

  // Пока играет анимация, нужна полная частота: на экономной любая анимация идёт рывками.
  // Физика волос и одежды: сообщаем движку, на сколько сдвинулось окно, он даст spring bones инерцию.
  // После остановки ещё SPRING_TAIL_MS держим полную частоту, иначе качание замирает на середине.
  const px = body.x;
  const py = body.y + seatDrop;
  if (lastPx !== null && lastPy !== null && (px !== lastPx || py !== lastPy)) {
    engine?.nudge(px - lastPx, py - lastPy);
    lastPhysMove = now;
  }
  lastPx = px;
  lastPy = py;

  const moving =
    dragging ||
    !settled ||
    now - lastSeatMove < SEAT_MOVE_HOLD_MS ||
    now - lastPhysMove < SPRING_TAIL_MS ||
    Math.abs(dropTarget - seatDrop) > 0.5 ||
    (engine?.isAnimating() ?? false) ||
    (engine?.isSpeaking() ?? false); // говорит: рот на экономной частоте дёргался бы рывками
  engine?.setMaxFps(moving ? graphics.activeFps : graphics.idleFps);

  await moveWindow();

  if (!dragging && cursor) await setIgnore(!isOverModel(cursor.x, cursor.y));
}

function frame(now: number): void {
  requestAnimationFrame(frame);
  if (busy) return;
  busy = true;
  tick(now)
    .catch((err: unknown) => {
      // Одну и ту же ошибку пишем один раз, чтобы не засорять консоль на каждом кадре.
      const text = String(err);
      if (text !== lastError) {
        lastError = text;
        console.error("Орфея: ошибка в цикле пета.", err);
      }
    })
    .finally(() => {
      busy = false;
    });
}

// ---------- Перетаскивание ----------

function startDrag(e: PointerEvent): void {
  if (e.button !== 0 || dragging || !hostEl) return;
  setSeat(null); // посадочный сдвиг окна переходит в само тело: модель под курсором не прыгнет
  dragging = true;
  engine?.setPickPoint(null); // пока держим, проверять пиксели под курсором незачем
  settled = false;
  grabX = e.clientX * dpr();
  grabY = e.clientY * dpr();
  hostEl.setPointerCapture(e.pointerId);
  hostEl.classList.add("is-grabbed");
}

function endDrag(): void {
  if (!dragging) return;
  dragging = false;
  grabHand = null;
  hostEl?.classList.remove("is-grabbed");
  // Бросков нет: отпущенная Орфея просто падает прямо вниз под действием гравитации.
  body.vy = 0;
  settled = false;
  setSeat(null);
  lastLedges = 0; // сразу узнать, какие окна сейчас под ней
  snapNext = true;
}

// ---------- Модель и настройки ----------

function applyTuning(): void {
  if (engine && modelName) engine.setTuning(loadTuning(modelName));
}

/** Список анимаций из вкладки «Анимации» → движок. Сами файлы он прочитает, когда понадобятся. */
async function syncAnims(): Promise<void> {
  try {
    engine?.setAnimLibrary(await listAnims());
  } catch (err) {
    console.error("Орфея: не удалось прочитать анимации.", err);
  }
}

async function loadModel(): Promise<void> {
  if (!engine) return;
  try {
    const saved = await loadSavedModel();
    if (!saved) {
      modelName = "";
      rectCss = null;
      engine.clearModel();
      return;
    }
    await engine.loadModel(saved.data);
    modelName = saved.name;
    applyTuning();
    settled = false;
  } catch (err) {
    console.error("Орфея: не удалось загрузить модель для пета.", err);
  }
}

/** Первое появление: правый нижний угол рабочей области, чуть выше пола, чтобы Орфея упала на него. */
async function placeInitially(): Promise<void> {
  const pos = await win.outerPosition();
  body.x = pos.x;
  body.y = pos.y;
  await refreshArea();
  const s = dpr();
  body.x = area.right - (WIDTH + MARGIN) * s;
  body.y = area.bottom - (HEIGHT + MARGIN + 80) * s;
  await moveWindow();
}

async function main(): Promise<void> {
  const host = document.getElementById("pet-host");
  if (!host) throw new Error("#pet-host не найден в pet.html");
  hostEl = host;

  try {
    engine = new AvatarEngine(host, { controls: false, lite: true, fill: FILL });
  } catch (err) {
    console.error("Орфея: WebGL недоступен, пет не запущен.", err);
    return;
  }
  engine.setActive(true);
  // Лёгкое покачивание для физики волос и одежды, когда окно стоит на месте. Не видно глазом, но
  // spring bones оживают. Сильнее или слабее: больше или меньше значение (метры). 0 = выключить.
  engine.setIdleSway(IDLE_SWAY);
  applyGraphics();

  await Promise.allSettled([placeInitially(), win.setIgnoreCursorEvents(true), loadModel()]);

  host.addEventListener("pointerdown", startDrag);
  host.addEventListener("pointerup", endDrag);
  host.addEventListener("pointercancel", endDrag);
  host.addEventListener("lostpointercapture", endDrag);

  onAvatarModelChanged(() => void loadModel());
  void syncAnims();
  onAvatarAnimsChanged(() => void syncAnims());
  // Липсинк: звук играет в главном окне, сюда приходит только форма рта.
  onRemoteMouth((m) => engine?.setMouth(m));
  onAvatarTuningChanged(applyTuning);
  onAvatarGraphicsChanged(applyGraphics);

  requestAnimationFrame(frame);
}

void main();
