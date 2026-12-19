import {
  loadTTSConfig,
  type TTSProviderId,
} from "./config";

export interface TTSModel {
  id: string;
  name: string;
  description?: string;
  maxCharacters?: number;
}

export interface TTSVoice {
  id: string;
  name: string;
  description?: string;
  previewUrl?: string;
  category?: string;
}

type JsonObject = Record<string, unknown>;

const FISH_BASE = "https://api.fish.audio";
const ELEVEN_BASE = "https://api.elevenlabs.io";

const FISH_MODELS: TTSModel[] = [
  {
    id: "s3-pro-free",
    name: "S3 Pro Free",
    description: "Бесплатная модель для тестирования",
  },
  {
    id: "s3-pro",
    name: "S3 Pro",
    description: "Рекомендуемая модель Fish Audio",
  },
  {
    id: "s2.1-pro",
    name: "S2.1 Pro",
  },
  {
    id: "s2-pro",
    name: "S2 Pro",
  },
  {
    id: "drama-3",
    name: "Drama 3",
    description: "Управление подачей и интонацией",
  },
];

function apiKey(provider: TTSProviderId): string {
  const cfg = loadTTSConfig();
  return provider === "fish" ? cfg.fishApiKey : cfg.elevenApiKey;
}

function requireKey(provider: TTSProviderId): string {
  const key = apiKey(provider);

  if (!key) {
    throw new Error(
      provider === "fish"
        ? "Сначала укажи API-ключ Fish Audio."
        : "Сначала укажи API-ключ ElevenLabs.",
    );
  }

  return key;
}

async function request(
  url: string,
  init: RequestInit,
  provider: TTSProviderId,
): Promise<Response> {
  let response: Response;

  try {
    response = await fetch(url, init);
  } catch (error) {
    if (init.signal?.aborted) throw error;

    throw new Error(
      "Не удалось связаться с TTS-сервисом. Проверь интернет и доступность API.",
    );
  }

  if (response.ok) return response;

  let message = "";

  try {
    const body = (await response.json()) as JsonObject;
    const detail = body.detail;
    const nestedError = body.error;

    message =
      (typeof body.message === "string" ? body.message : "") ||
      (typeof detail === "string" ? detail : "") ||
      (typeof nestedError === "string" ? nestedError : "");
  } catch {
    // Ответ мог быть не JSON.
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error("Сервис отклонил API-ключ или его разрешения.");
  }

  if (response.status === 402) {
    throw new Error(
      "На аккаунте недостаточно средств или API-кредитов.",
    );
  }

  if (response.status === 429) {
    throw new Error(
      "Слишком много запросов. Подожди немного и попробуй снова.",
    );
  }

  const service = provider === "fish" ? "Fish Audio" : "ElevenLabs";

  throw new Error(
    message
      ? `${service}: ${message}`
      : `${service} вернул ошибку HTTP ${response.status}.`,
  );
}

function fishHeaders(key: string): Record<string, string> {
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
}

function elevenHeaders(key: string): Record<string, string> {
  return {
    "xi-api-key": key,
    "Content-Type": "application/json",
  };
}

// ---------- Каталог моделей ----------

export async function listTTSModels(
  provider: TTSProviderId,
  signal?: AbortSignal,
): Promise<TTSModel[]> {
  const key = requireKey(provider);

  if (provider === "fish") {
    // Fish Audio выбирает движок через заголовок model.
    // Отдельного endpoint для списка TTS-движков нет.
    return [...FISH_MODELS];
  }

  const response = await request(
    `${ELEVEN_BASE}/v1/models`,
    {
      headers: elevenHeaders(key),
      signal,
    },
    provider,
  );

  const data = (await response.json()) as Array<{
    model_id?: string;
    name?: string;
    description?: string;
    can_do_text_to_speech?: boolean;
    maximum_text_length_per_request?: number;
  }>;

  return data
    .filter(
      (model) =>
        model.can_do_text_to_speech === true &&
        !!model.model_id,
    )
    .map((model) => ({
      id: model.model_id!,
      name: model.name || model.model_id!,
      description: model.description,
      maxCharacters: model.maximum_text_length_per_request,
    }));
}

// ---------- Каталог голосов ----------

async function listFishVoices(
  key: string,
  signal?: AbortSignal,
): Promise<TTSVoice[]> {
  const voices: TTSVoice[] = [];
  const seenIds = new Set<string>();

  const pageSize = 100;
  const maxPages = 20;

  for (let page = 1; page <= maxPages; page++) {
    const url = new URL(`${FISH_BASE}/model`);

    url.searchParams.set("page_size", String(pageSize));
    url.searchParams.set("page_number", String(page));

    // Загружаем общий каталог, а не только модели аккаунта.
    url.searchParams.set("sort_by", "score");

    const response = await request(
      url.toString(),
      {
        headers: {
          Authorization: `Bearer ${key}`,
        },
        signal,
      },
      "fish",
    );

    const data = (await response.json()) as {
      total?: number;
      has_more?: boolean;
      items?: Array<{
        _id?: string;
        title?: string;
        description?: string;
        state?: string;
      }>;
    };

    const items = data.items ?? [];

    for (const voice of items) {
      if (!voice._id || !voice.title) continue;

      // Не добавляем голоса, которые ещё обучаются
      // или завершили обучение с ошибкой.
      if (voice.state && voice.state !== "trained") {
        continue;
      }

      // Защита от дубликатов между страницами.
      if (seenIds.has(voice._id)) continue;

      seenIds.add(voice._id);

      voices.push({
        id: voice._id,
        name: voice.title,
        description: voice.description,
      });
    }

    // Если API явно сообщил, что страницы закончились.
    if (data.has_more === false) break;

    // Совместимость с ответами API без has_more.
    if (data.has_more === undefined && items.length < pageSize) {
      break;
    }

    // Защита от бесконечной пагинации.
    if (items.length === 0) break;
  }

  return voices;
}

async function listElevenVoices(
  key: string,
  signal?: AbortSignal,
): Promise<TTSVoice[]> {
  const voices: TTSVoice[] = [];
  const seenIds = new Set<string>();

  let nextPageToken = "";

  const maxPages = 20;

  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`${ELEVEN_BASE}/v2/voices`);

    url.searchParams.set("page_size", "100");
    url.searchParams.set("include_total_count", "false");

    // Только голоса, добавленные в коллекции аккаунта.
    url.searchParams.set("voice_type", "saved");

    if (nextPageToken) {
      url.searchParams.set("next_page_token", nextPageToken);
    }

    const response = await request(
      url.toString(),
      {
        headers: {
          "xi-api-key": key,
        },
        signal,
      },
      "elevenlabs",
    );

    const data = (await response.json()) as {
      voices?: Array<{
        voice_id?: string;
        name?: string;
        description?: string;
        preview_url?: string;
        category?: string;
      }>;
      has_more?: boolean;
      next_page_token?: string;
    };

    for (const voice of data.voices ?? []) {
      if (!voice.voice_id || !voice.name) continue;

      if (seenIds.has(voice.voice_id)) continue;

      seenIds.add(voice.voice_id);

      voices.push({
        id: voice.voice_id,
        name: voice.name,
        description: voice.description,
        previewUrl: voice.preview_url,
        category: voice.category,
      });
    }

    if (!data.has_more || !data.next_page_token) {
      break;
    }

    nextPageToken = data.next_page_token;
  }

  return voices;
}

export async function listTTSVoices(
  provider: TTSProviderId,
  signal?: AbortSignal,
): Promise<TTSVoice[]> {
  const key = requireKey(provider);

  return provider === "fish"
    ? listFishVoices(key, signal)
    : listElevenVoices(key, signal);
}

// ---------- Проверка подключения ----------

export async function checkTTSConnection(
  provider: TTSProviderId,
  signal?: AbortSignal,
): Promise<{ models: TTSModel[]; voices: TTSVoice[] }> {
  const [models, voices] = await Promise.all([
    listTTSModels(provider, signal),
    listTTSVoices(provider, signal),
  ]);

  return {
    models,
    voices,
  };
}

// ---------- Синтез ----------

export async function synthesizeTTS(
  provider: TTSProviderId,
  text: string,
  options: {
    model: string;
    voice: string;
  },
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const cleanText = text.trim();

  if (!cleanText) {
    throw new Error("Сначала введи текст для озвучки.");
  }

  if (!options.model) {
    throw new Error("Не выбрана модель TTS.");
  }

  if (!options.voice) {
    throw new Error("Не выбран голос.");
  }

  const key = requireKey(provider);

  let response: Response;

  if (provider === "fish") {
    response = await request(
      `${FISH_BASE}/v1/tts`,
      {
        method: "POST",
        headers: {
          ...fishHeaders(key),
          model: options.model,
        },
        body: JSON.stringify({
          text: cleanText,
          reference_id: options.voice,
          format: "mp3",
        }),
        signal,
      },
      provider,
    );
  } else {
    const url = new URL(
      `${ELEVEN_BASE}/v1/text-to-speech/${encodeURIComponent(options.voice)}`,
    );

    url.searchParams.set("output_format", "mp3_44100_128");

    response = await request(
      url.toString(),
      {
        method: "POST",
        headers: elevenHeaders(key),
        body: JSON.stringify({
          text: cleanText,
          model_id: options.model,
        }),
        signal,
      },
      provider,
    );
  }

  return response.arrayBuffer();
}