// Липсинк: из звука получаем форму рта — веса пяти гласных VRM (aa, ih, ou, ee, oh).
//
// Как: звук идёт через Web Audio; анализатор каждый кадр даёт громкость и спектр.
// Громкость решает, насколько открыт рот. Какая это гласная, решают форманты — два первых резонанса
// голоса: F1 (чем выше, тем шире открыт рот) и F2 (чем выше, тем язык ближе к зубам).
// Каждый кадр находим оба пика в спектре и сравниваем с типичными значениями для «а, о, у, э, и»:
// чем ближе, тем больше вес гласной. Веса смешиваются плавно, без резких переключений.
//
// Источник звука сейчас: файл (mp3, wav, ogg) из вкладки «Анимации». Потом сюда же подключается
// поток из WebSocket или облачного TTS: нужен только узел Web Audio на входе анализатора.
//
// Звук играет в одном окне (главном), а форма рта рассылается по BroadcastChannel: её подхватывает
// и пет на рабочем столе, так что голос звучит один раз, а рот двигается везде.

export const MOUTH_KEYS = ["aa", "ih", "ou", "ee", "oh"] as const;
export type MouthKey = (typeof MOUTH_KEYS)[number];
export type Mouth = Record<MouthKey, number>;

const CHANNEL = "orpheus.lipsync";

// ---------- Настройки анализа (подбирались на слух и на глаз, правятся здесь) ----------

/** Громкость (RMS, 0–1) ниже этого — тишина, рот закрыт. */
const NOISE = 0.02;
/** Во сколько раз усиливаем громкость над порогом, чтобы обычная речь открывала рот почти полностью. */
const GAIN = 6;
/** Сглаживание: как быстро рот открывается и закрывается (доля пути за кадр). */
const ATTACK = 0.5;
const RELEASE = 0.28;
/**
 * Типичные форманты гласных (Гц) для женского голоса: [F1, F2]. Для мужского всё примерно на 15%
 * ниже — тогда уменьши VOICE_SCALE до ~0.85.
 */
const VOWELS: Record<MouthKey, [number, number]> = {
  aa: [850, 1400], // а
  oh: [550, 950], // о
  ou: [350, 800], // у
  ee: [550, 2000], // э
  ih: [330, 2500], // и
};
const VOICE_SCALE = 1;
/** Где ищем пики: F1 и F2 (Гц). */
const F1_RANGE: [number, number] = [250, 1000];
const F2_RANGE: [number, number] = [700, 3000];
/** Насколько «размыто» сравнение (Гц): больше — гласные смешиваются сильнее, меньше — чётче. */
const F1_SPREAD = 220;
const F2_SPREAD = 450;
/** Даже в чистой гласной чуть-чуть «а»: рот при речи всегда немного открыт. */
const OPEN_FLOOR = 0.15;

let ctx: AudioContext | null = null;
let bc: BroadcastChannel | null = null;
let current: { src: AudioBufferSourceNode; raf: number; apply: (m: Mouth | null) => void } | null = null;

function channel(): BroadcastChannel {
  bc ??= new BroadcastChannel(CHANNEL);
  return bc;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Частота самого сильного (сглаженного по соседям) пика в диапазоне; null, если там тихо. */
function peak(spec: Uint8Array, hzPerBin: number, [lo, hi]: [number, number], avoid = -1): number | null {
  const a = Math.max(1, Math.floor(lo / hzPerBin));
  const b = Math.min(spec.length - 2, Math.ceil(hi / hzPerBin));
  let best = -1;
  let bestV = 0;
  for (let i = a; i <= b; i++) {
    if (avoid > 0 && Math.abs(i * hzPerBin - avoid) < 250) continue; // F2 не должен быть тем же пиком, что F1
    const v = spec[i - 1] + 2 * spec[i] + spec[i + 1];
    if (v > bestV) {
      bestV = v;
      best = i;
    }
  }
  return best < 0 || bestV < 40 ? null : best * hzPerBin;
}

/** Форманты и громкость → веса гласных (сумма не больше громкости). */
function toMouth(volume: number, f1: number | null, f2: number | null): Mouth {
  const out: Mouth = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  if (volume <= 0) return out;
  if (f1 === null || f2 === null) {
    out.aa = volume; // пиков не нашли (шум, согласная): просто открытый рот
    return out;
  }
  let total = 0;
  const w = {} as Mouth;
  for (const k of MOUTH_KEYS) {
    const [c1, c2] = VOWELS[k];
    const d1 = (f1 - c1 * VOICE_SCALE) / F1_SPREAD;
    const d2 = (f2 - c2 * VOICE_SCALE) / F2_SPREAD;
    w[k] = Math.exp(-(d1 * d1 + d2 * d2));
    total += w[k];
  }
  for (const k of MOUTH_KEYS) out[k] = (w[k] / (total + 1e-6)) * volume;
  out.aa = Math.max(out.aa, volume * OPEN_FLOOR);
  for (const k of MOUTH_KEYS) out[k] = clamp01(out[k]);
  return out;
}

function send(m: Mouth | null): void {
  current?.apply(m);
  try {
    channel().postMessage(m);
  } catch {
    // окно закрывается: пету уже некому слать
  }
}

/** Проигрывает звук и двигает рот. `apply` получает форму рта каждый кадр (и null в конце). */
export async function playLipAudio(data: ArrayBuffer, apply: (m: Mouth | null) => void): Promise<void> {
  stopLip();
  ctx ??= new AudioContext();
  if (ctx.state === "suspended") await ctx.resume();
  const buffer = await ctx.decodeAudioData(data.slice(0));

  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048; // ~23 Гц на ячейку при 48 кГц: хватает, чтобы различить форманты
  analyser.smoothingTimeConstant = 0.35;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(analyser);
  analyser.connect(ctx.destination);

  const spec = new Uint8Array(analyser.frequencyBinCount);
  const wave = new Uint8Array(analyser.fftSize);
  const hzPerBin = ctx.sampleRate / analyser.fftSize;
  const smooth: Mouth = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

  const frame = (): void => {
    if (!current || current.src !== src) return;
    analyser.getByteTimeDomainData(wave);
    let sq = 0;
    for (let i = 0; i < wave.length; i++) {
      const v = (wave[i] - 128) / 128;
      sq += v * v;
    }
    const volume = clamp01((Math.sqrt(sq / wave.length) - NOISE) * GAIN);
    analyser.getByteFrequencyData(spec);
    const f1 = peak(spec, hzPerBin, F1_RANGE);
    const f2 = f1 === null ? null : peak(spec, hzPerBin, F2_RANGE, f1);
    const target = toMouth(volume, f1, f2);
    for (const k of MOUTH_KEYS) {
      const t = target[k];
      smooth[k] += (t - smooth[k]) * (t > smooth[k] ? ATTACK : RELEASE);
    }
    send({ ...smooth });
    current.raf = requestAnimationFrame(frame);
  };

  src.onended = () => {
    if (current?.src === src) stopLip();
  };
  current = { src, raf: requestAnimationFrame(frame), apply };
  src.start();
}

/** Останавливает звук и закрывает рот. */
export function stopLip(): void {
  const c = current;
  if (!c) return;
  cancelAnimationFrame(c.raf);
  c.src.onended = null;
  try {
    c.src.stop();
  } catch {
    // уже закончился
  }
  c.src.disconnect();
  send(null);
  current = null;
}

/** Звучит ли сейчас что-то из липсинка. */
export function isLipPlaying(): boolean {
  return current !== null;
}

/** Подписка на форму рта из другого окна (пет). Возвращает функцию отписки. */
export function onRemoteMouth(cb: (m: Mouth | null) => void): () => void {
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = (e: MessageEvent<Mouth | null>) => cb(e.data ?? null);
  return () => ch.close();
}
