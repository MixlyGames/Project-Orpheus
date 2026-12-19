// Настройки TTS. Конфигурации сервисов хранятся отдельно от общих Settings.
// Сейчас localStorage, как и в llm-config.ts; ключи не выводить в логи.

export type TTSProviderId = "fish" | "elevenlabs";

export interface TTSConfig {
  provider: TTSProviderId;
  fishApiKey: string;
  fishModel: string;
  fishVoiceId: string;
  elevenApiKey: string;
  elevenModel: string;
  elevenVoiceId: string;
}

const STORAGE_KEY = "orpheus.tts";

export const DEFAULT_TTS_CONFIG: TTSConfig = {
  provider: "fish",
  fishApiKey: "",
  // Бесплатный вариант для первых проверок. Платную модель можно выбрать вручную.
  fishModel: "s3-pro-free",
  fishVoiceId: "",
  elevenApiKey: "",
  elevenModel: "eleven_v4",
  elevenVoiceId: "",
};

export function loadTTSConfig(): TTSConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const value = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;

    return {
      provider: value.provider === "elevenlabs" ? "elevenlabs" : "fish",
      fishApiKey: typeof value.fishApiKey === "string" ? value.fishApiKey : "",
      fishModel:
        typeof value.fishModel === "string" && value.fishModel.trim()
          ? value.fishModel.trim()
          : DEFAULT_TTS_CONFIG.fishModel,
      fishVoiceId: typeof value.fishVoiceId === "string" ? value.fishVoiceId : "",
      elevenApiKey: typeof value.elevenApiKey === "string" ? value.elevenApiKey : "",
      elevenModel:
        typeof value.elevenModel === "string" && value.elevenModel.trim()
          ? value.elevenModel.trim()
          : DEFAULT_TTS_CONFIG.elevenModel,
      elevenVoiceId: typeof value.elevenVoiceId === "string" ? value.elevenVoiceId : "",
    };
  } catch {
    return { ...DEFAULT_TTS_CONFIG };
  }
}

export function saveTTSConfig(patch: Partial<TTSConfig>): TTSConfig {
  const next = { ...loadTTSConfig(), ...patch };

  next.fishApiKey = next.fishApiKey.trim();
  next.fishModel = next.fishModel.trim() || DEFAULT_TTS_CONFIG.fishModel;
  next.fishVoiceId = next.fishVoiceId.trim();

  next.elevenApiKey = next.elevenApiKey.trim();
  next.elevenModel = next.elevenModel.trim() || DEFAULT_TTS_CONFIG.elevenModel;
  next.elevenVoiceId = next.elevenVoiceId.trim();

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Если хранилище недоступно, ключ придётся ввести повторно.
  }

  return next;
}