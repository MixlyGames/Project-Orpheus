// Настройки облачных провайдеров LLM (ключи и модели). Лежат отдельно от Settings: ключ не должен
// попадать в общие настройки, которые рассылаются слушателям и могут светиться в отладке.
//
// Пока всё хранится в localStorage открытым текстом. Когда понадобится защищённое хранилище
// (например, ключница Windows через Rust), достаточно заменить load и save здесь, остальной код не меняется.

const GEMINI_STORAGE_KEY = "orpheus.llm.gemini";

/** Адрес Gemini API (Google AI Studio). Ключ передаётся заголовком x-goog-api-key, а не в адресе. */
export const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Модель по умолчанию: псевдоним «последняя Flash», чтобы не зашивать конкретную версию,
 * которые у Google меняются очень быстро. Точную модель можно выбрать в настройках провайдера.
 */
export const DEFAULT_GEMINI_MODEL = "gemini-flash-latest";

export interface GeminiConfig {
  apiKey: string;
  model: string;
}

export function loadGeminiConfig(): GeminiConfig {
  try {
    const raw = localStorage.getItem(GEMINI_STORAGE_KEY);
    const v = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    return {
      apiKey: typeof v.apiKey === "string" ? v.apiKey.trim() : "",
      model: typeof v.model === "string" && v.model.trim() !== "" ? v.model.trim() : DEFAULT_GEMINI_MODEL,
    };
  } catch {
    return { apiKey: "", model: DEFAULT_GEMINI_MODEL };
  }
}

/** Сохраняет изменённые поля и возвращает итоговый конфиг. */
export function saveGeminiConfig(patch: Partial<GeminiConfig>): GeminiConfig {
  const next = { ...loadGeminiConfig(), ...patch };
  next.apiKey = next.apiKey.trim();
  next.model = next.model.trim() || DEFAULT_GEMINI_MODEL;
  try {
    localStorage.setItem(GEMINI_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Не сохранилось (например, хранилище переполнено): ключ придётся ввести заново после перезапуска.
  }
  return next;
}
