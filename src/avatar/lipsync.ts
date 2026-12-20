// Липсинк: анализирует звук и управляет пятью формами рта VRM.
// Звук воспроизводится в главном окне, движения рта передаются Desktop Pet
// через BroadcastChannel.

export const MOUTH_KEYS = ["aa", "ih", "ou", "ee", "oh"] as const;

export type MouthKey = (typeof MOUTH_KEYS)[number];
export type Mouth = Record<MouthKey, number>;

const CHANNEL = "orpheus.lipsync";

// ---------- Настройки анализа ----------

const NOISE = 0.02;
const GAIN = 6;

const ATTACK = 0.5;
const RELEASE = 0.28;

const VOWELS: Record<MouthKey, [number, number]> = {
  aa: [850, 1400],
  oh: [550, 950],
  ou: [350, 800],
  ee: [550, 2000],
  ih: [330, 2500],
};

const VOICE_SCALE = 1;

const F1_RANGE: [number, number] = [250, 1000];
const F2_RANGE: [number, number] = [700, 3000];

const F1_SPREAD = 220;
const F2_SPREAD = 450;

const OPEN_FLOOR = 0.15;

// ---------- Состояние ----------

let ctx: AudioContext | null = null;
let bc: BroadcastChannel | null = null;

type ActivePlayback = {
  src: AudioBufferSourceNode;
  analyser: AnalyserNode;
  raf: number;
  apply: (mouth: Mouth | null) => void;
  finish: (error?: unknown) => void;
};

let current: ActivePlayback | null = null;

// Номер поколения защищает от устаревших асинхронных запусков.
let playbackGeneration = 0;

// ---------- Общие функции ----------

function channel(): BroadcastChannel {
  bc ??= new BroadcastChannel(CHANNEL);
  return bc;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function abortError(): DOMException {
  return new DOMException(
    "Воспроизведение отменено.",
    "AbortError",
  );
}

function assertPlaybackActive(
  generation: number,
  signal?: AbortSignal,
): void {
  if (
    signal?.aborted ||
    generation !== playbackGeneration
  ) {
    throw abortError();
  }
}

// ---------- Анализ частот ----------

function peak(
  spec: Uint8Array,
  hzPerBin: number,
  range: [number, number],
  avoid = -1,
): number | null {
  const a = Math.max(1, Math.floor(range[0] / hzPerBin));
  const b = Math.min(spec.length - 2, Math.ceil(range[1] / hzPerBin));

  let best = -1;
  let bestValue = 0;

  for (let i = a; i <= b; i++) {
    if (
      avoid > 0 &&
      Math.abs(i * hzPerBin - avoid) < 250
    ) {
      continue;
    }

    const value =
      spec[i - 1] +
      2 * spec[i] +
      spec[i + 1];

    if (value > bestValue) {
      bestValue = value;
      best = i;
    }
  }

  return best < 0 || bestValue < 40
    ? null
    : best * hzPerBin;
}

function toMouth(
  volume: number,
  f1: number | null,
  f2: number | null,
): Mouth {
  const out: Mouth = {
    aa: 0,
    ih: 0,
    ou: 0,
    ee: 0,
    oh: 0,
  };

  if (volume <= 0) return out;

  if (f1 === null || f2 === null) {
    out.aa = volume;
    return out;
  }

  let total = 0;
  const weights = {} as Mouth;

  for (const key of MOUTH_KEYS) {
    const [center1, center2] = VOWELS[key];

    const d1 = (f1 - center1 * VOICE_SCALE) / F1_SPREAD;
    const d2 = (f2 - center2 * VOICE_SCALE) / F2_SPREAD;

    weights[key] = Math.exp(-(d1 * d1 + d2 * d2));
    total += weights[key];
  }

  for (const key of MOUTH_KEYS) {
    out[key] = (weights[key] / (total + 1e-6)) * volume;
  }

  out.aa = Math.max(
    out.aa,
    volume * OPEN_FLOOR,
  );

  for (const key of MOUTH_KEYS) {
    out[key] = clamp01(out[key]);
  }

  return out;
}

// ---------- Передача движения рта ----------

function send(mouth: Mouth | null): void {
  current?.apply(mouth);

  try {
    channel().postMessage(mouth);
  } catch {
    // Окно питомца может быть уже закрыто.
  }
}

// ---------- Воспроизведение ----------

/**
 * Проигрывает аудио и синхронизирует движения рта.
 *
 * Promise завершается только после окончания аудио.
 * AbortSignal останавливает воспроизведение.
 */
export async function playLipAudio(
  data: ArrayBuffer,
  apply: (mouth: Mouth | null) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw abortError();
  }

  // Останавливаем предыдущее воспроизведение.
  stopLip();

  const generation = playbackGeneration;

  assertPlaybackActive(generation, signal);

  ctx ??= new AudioContext();

  if (ctx.state === "suspended") {
    await ctx.resume();
  }

  assertPlaybackActive(generation, signal);

  const buffer = await ctx.decodeAudioData(data.slice(0));

  assertPlaybackActive(generation, signal);

  const analyser = ctx.createAnalyser();

  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.35;

  const src = ctx.createBufferSource();

  src.buffer = buffer;
  src.connect(analyser);
  analyser.connect(ctx.destination);

  const spec = new Uint8Array(analyser.frequencyBinCount);
  const wave = new Uint8Array(analyser.fftSize);

  const hzPerBin = ctx.sampleRate / analyser.fftSize;

  const smooth: Mouth = {
    aa: 0,
    ih: 0,
    ou: 0,
    ee: 0,
    oh: 0,
  };

  // ---------- Один кадр анализа ----------

  const frame = (): void => {
    if (
      !current ||
      current.src !== src
    ) {
      return;
    }

    analyser.getByteTimeDomainData(wave);

    let sq = 0;

    for (let i = 0; i < wave.length; i++) {
      const value = (wave[i] - 128) / 128;
      sq += value * value;
    }

    const volume = clamp01(
      (Math.sqrt(sq / wave.length) - NOISE) * GAIN,
    );

    analyser.getByteFrequencyData(spec);

    const f1 = peak(spec, hzPerBin, F1_RANGE);

    const f2 = f1 === null
      ? null
      : peak(spec, hzPerBin, F2_RANGE, f1);

    const target = toMouth(volume, f1, f2);

    for (const key of MOUTH_KEYS) {
      const targetValue = target[key];

      smooth[key] +=
        (targetValue - smooth[key]) *
        (targetValue > smooth[key] ? ATTACK : RELEASE);
    }

    send({ ...smooth });

    current.raf = requestAnimationFrame(frame);
  };

  // ---------- Ожидание окончания аудио ----------

  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);

      src.onended = null;

      try {
        src.stop();
      } catch {
        // Источник уже остановлен.
      }

      src.disconnect();
      analyser.disconnect();
    };

    const finish = (error?: unknown): void => {
      if (settled) return;

      settled = true;

      const isCurrent = current?.src === src;

      if (isCurrent) {
        cancelAnimationFrame(current!.raf);

        // Закрываем рот и отправляем null питомцу.
        send(null);

        current = null;
      }

      cleanup();

      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    };

    const onAbort = (): void => {
      finish(abortError());
    };

    current = {
      src,
      analyser,
      raf: 0,
      apply,
      finish,
    };

    src.onended = () => {
      finish();
    };

    signal?.addEventListener("abort", onAbort, {
      once: true,
    });

    if (signal?.aborted) {
      onAbort();
      return;
    }

    try {
      src.start();

      current.raf = requestAnimationFrame(frame);
    } catch (error) {
      finish(error);
    }
  });
}

// ---------- Остановка ----------

/**
 * Останавливает текущее аудио.
 * Также отменяет ещё не завершившиеся асинхронные запуски.
 */
export function stopLip(): void {
  playbackGeneration++;

  current?.finish();
}

/** Проверяет, воспроизводится ли сейчас звук. */
export function isLipPlaying(): boolean {
  return current !== null;
}

// ---------- Desktop Pet ----------

/**
 * Подписка на движения рта из главного окна.
 * Используется отдельным окном Desktop Pet.
 */
export function onRemoteMouth(
  callback: (mouth: Mouth | null) => void,
): () => void {
  const ch = new BroadcastChannel(CHANNEL);

  ch.onmessage = (event: MessageEvent<Mouth | null>) => {
    callback(event.data ?? null);
  };

  return () => {
    ch.close();
  };
}