import { loadTTSConfig } from "./config";
import { synthesizeTTS } from "./engine";
import { playLipAudio, stopLip } from "../avatar/lipsync";
import { setAvatarMouth } from "../avatar/view";

export interface TTSStream {
  push(chunk: string): void;
  finish(): Promise<void>;
  cancel(): void;
}

const MIN_CHUNK = 50;
const MAX_CHUNK = 190;

function cleanSpeech(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s*>+\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_~`]/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function createTTSStream(
  parentSignal: AbortSignal,
): TTSStream | null {
  const config = loadTTSConfig();

  const provider = config.provider;

  const apiKey =
    provider === "fish"
      ? config.fishApiKey
      : config.elevenApiKey;

  const model =
    provider === "fish"
      ? config.fishModel
      : config.elevenModel;

  const voice =
    provider === "fish"
      ? config.fishVoiceId
      : config.elevenVoiceId;

  // TTS не запускается, пока не настроены ключ и голос.
  if (!apiKey || !model || !voice || parentSignal.aborted) {
    return null;
  }

  const audioController = new AbortController();

  const textQueue: string[] = [];
  const audioQueue: ArrayBuffer[] = [];

  let speechBuffer = "";
  let markdownTail = "";
  let insideCodeFence = false;

  let synthesizing = false;
  let playing = false;
  let ended = false;
  let cancelled = false;
  let failure: unknown = null;
  let settled = false;
  let finishCalled = false;

  let resolveDone!: () => void;
  let rejectDone!: (error: unknown) => void;

  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  // Ошибка может возникнуть ещё до вызова finish().
  void done.catch(() => undefined);

  function checkDone(): void {
    if (settled) return;

    if (
      !ended ||
      synthesizing ||
      playing ||
      textQueue.length > 0 ||
      audioQueue.length > 0
    ) {
      return;
    }

    settled = true;

    parentSignal.removeEventListener("abort", cancel);

    if (failure) rejectDone(failure);
    else resolveDone();
  }

  function fail(error: unknown): void {
    if (cancelled || failure || parentSignal.aborted) return;

    failure = error;
    ended = true;

    textQueue.length = 0;
    audioQueue.length = 0;

    audioController.abort();
    stopLip();

    checkDone();
  }

  function cancel(): void {
    if (cancelled) return;

    cancelled = true;
    ended = true;

    textQueue.length = 0;
    audioQueue.length = 0;

    audioController.abort();
    stopLip();

    checkDone();
  }

  parentSignal.addEventListener("abort", cancel, {
    once: true,
  });

  function startPlayback(): void {
    if (
      playing ||
      cancelled ||
      failure ||
      audioQueue.length === 0
    ) {
      return;
    }

    playing = true;

    void (async () => {
      try {
        while (
          audioQueue.length > 0 &&
          !cancelled &&
          !failure
        ) {
          const audio = audioQueue.shift()!;

          // Ожидаем окончания текущей фразы.
          await playLipAudio(
            audio,
            setAvatarMouth,
            audioController.signal,
          );
        }
      } catch (error) {
        fail(error);
      } finally {
        playing = false;

        if (audioQueue.length > 0) {
          startPlayback();
        }

        checkDone();
      }
    })();
  }

  function startSynthesis(): void {
    if (
      synthesizing ||
      cancelled ||
      failure ||
      textQueue.length === 0
    ) {
      return;
    }

    synthesizing = true;

    void (async () => {
      try {
        while (
          textQueue.length > 0 &&
          !cancelled &&
          !failure
        ) {
          const text = textQueue.shift()!;

          const audio = await synthesizeTTS(
            provider,
            text,
            { model, voice },
            audioController.signal,
          );

          if (cancelled || failure) break;

          // Синтез следующей фразы не ждёт окончания воспроизведения.
          audioQueue.push(audio);
          startPlayback();
        }
      } catch (error) {
        fail(error);
      } finally {
        synthesizing = false;

        if (textQueue.length > 0) {
          startSynthesis();
        }

        checkDone();
      }
    })();
  }

  function extractReadyText(final = false): void {
    const boundaryPattern =
      /[.!?…]+[»”"')\]]*\s+|\r?\n+/gu;

    while (speechBuffer.length > 0) {
      let cut = -1;

      // Ищем подходящую границу предложения.
      for (const match of speechBuffer.matchAll(boundaryPattern)) {
        const end = (match.index ?? 0) + match[0].length;

        if (end >= MIN_CHUNK && end <= MAX_CHUNK) {
          cut = end;
          break;
        }
      }

      // Если предложение слишком длинное — режем по пробелу.
      if (cut < 0 && speechBuffer.length >= MAX_CHUNK) {
        const space = speechBuffer.lastIndexOf(" ", MAX_CHUNK);

        cut = space >= MIN_CHUNK
          ? space + 1
          : MAX_CHUNK;
      }

      // Остаток ответа после окончания LLM.
      if (cut < 0 && final) {
        cut = speechBuffer.length;
      }

      if (cut < 0) break;

      const piece = speechBuffer.slice(0, cut);
      speechBuffer = speechBuffer.slice(cut);

      const clean = cleanSpeech(piece);

      if (clean) {
        textQueue.push(clean);
      }
    }

    startSynthesis();
  }

  function acceptText(chunk: string): void {
    const source = markdownTail + chunk;
    markdownTail = "";

    let cursor = 0;

    // Не озвучиваем содержимое блоков кода ``` ... ```.
    while (cursor < source.length) {
      const marker = source.indexOf("```", cursor);

      if (marker < 0) {
        const rest = source.slice(cursor);
        const safeLength = Math.max(0, rest.length - 2);

        if (!insideCodeFence) {
          speechBuffer += rest.slice(0, safeLength);
        }

        markdownTail = rest.slice(safeLength);
        break;
      }

      if (!insideCodeFence) {
        speechBuffer += source.slice(cursor, marker);
      }

      insideCodeFence = !insideCodeFence;
      cursor = marker + 3;
    }

    extractReadyText();
  }

  function finish(): Promise<void> {
    if (finishCalled) return done;

    finishCalled = true;

    if (!cancelled && !failure) {
      if (!insideCodeFence) {
        speechBuffer += markdownTail;
      }

      markdownTail = "";

      extractReadyText(true);

      ended = true;

      startSynthesis();
      startPlayback();
      checkDone();
    }

    return done;
  }

  return {
    push(chunk: string): void {
      if (ended || cancelled || failure) return;

      acceptText(chunk);
    },

    finish,

    cancel,
  };
}