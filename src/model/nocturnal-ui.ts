// Блок Nocturnal во вкладке «Модель» → «Провайдер»: адрес сервера, ключ, имя модели и проверка.
// Разметка лежит в index.html (#nocturnal-block), блок виден, только когда выбран провайдер Nocturnal.
//
// В отличие от Gemini, модель здесь — свободное текстовое поле, а не список: у разных серверов
// (OpenAI, OpenRouter, DeepSeek, Ollama) свои имена моделей, и единого списка нет.

import "./nocturnal.css";
import { describeError, log } from "../log";
import { ProviderError } from "../llm";
import { pingNocturnal } from "../providers/nocturnal";
import { loadNocturnalConfig, saveNocturnalConfig } from "../llm-config";
import { getSettings, onSettings } from "../settings";

type StatusKind = "idle" | "busy" | "ok" | "error";

export function initNocturnalSettings(root: HTMLElement): void {
  const q = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const el = root.querySelector<T>(selector);
    if (!el) throw new Error(`В index.html нет ${selector} (блок Nocturnal).`);
    return el;
  };
  const block = q("#nocturnal-block");
  const baseInput = q<HTMLInputElement>("#nocturnal-base");
  const keyInput = q<HTMLInputElement>("#nocturnal-key");
  const keyToggle = q<HTMLButtonElement>("#nocturnal-key-toggle");
  const modelInput = q<HTMLInputElement>("#nocturnal-model");
  const oauthUrlInput = q<HTMLInputElement>("#nocturnal-oauth-url");
  const oauthKeyInput = q<HTMLInputElement>("#nocturnal-oauth-key");
  const checkBtn = q<HTMLButtonElement>("#nocturnal-check");
  const statusEl = q("#nocturnal-status");

  const idleText = statusEl.textContent ?? "";
  let checking = false;

  const setStatus = (kind: StatusKind, text: string): void => {
    statusEl.textContent = text;
    statusEl.classList.toggle("is-ok", kind === "ok");
    statusEl.classList.toggle("is-error", kind === "error");
  };

  const reset = (): void => {
    if (!checking) setStatus("idle", idleText);
  };

  const cfg = loadNocturnalConfig();
  baseInput.value = cfg.baseUrl;
  keyInput.value = cfg.apiKey;
  modelInput.value = cfg.model;
  oauthUrlInput.value = cfg.oauthUrl;
  oauthKeyInput.value = cfg.oauthKey;

  keyToggle.addEventListener("click", () => {
    const show = keyInput.type === "password";
    keyInput.type = show ? "text" : "password";
    keyToggle.textContent = show ? "Скрыть" : "Показать";
    keyToggle.setAttribute("aria-pressed", String(show));
  });

  baseInput.addEventListener("input", () => {
    saveNocturnalConfig({ baseUrl: baseInput.value });
    reset();
  });
  keyInput.addEventListener("input", () => {
    saveNocturnalConfig({ apiKey: keyInput.value });
    reset();
  });
  modelInput.addEventListener("input", () => {
    saveNocturnalConfig({ model: modelInput.value });
    reset();
  });
  oauthUrlInput.addEventListener("input", () => {
    saveNocturnalConfig({ oauthUrl: oauthUrlInput.value });
    reset();
  });
  oauthKeyInput.addEventListener("input", () => {
    saveNocturnalConfig({ oauthKey: oauthKeyInput.value });
    reset();
  });

  // ---------- Проверка ----------

  const check = async (): Promise<void> => {
    if (checking) return;
    const { baseUrl, apiKey, model, oauthKey } = saveNocturnalConfig({
      baseUrl: baseInput.value,
      apiKey: keyInput.value,
      model: modelInput.value,
      oauthUrl: oauthUrlInput.value,
      oauthKey: oauthKeyInput.value,
    });
    const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/i.test(baseUrl);
    if (apiKey === "" && oauthKey === "" && !local) {
      setStatus("error", "Вставь API-ключ или авторизационный ключ OAuth (для локальных серверов ключ не нужен).");
      return;
    }
    if (model === "") {
      setStatus("error", "Сначала укажи модель.");
      return;
    }

    checking = true;
    checkBtn.disabled = true;
    try {
      setStatus("busy", `Тестовый запрос к ${model}…`);
      await pingNocturnal();
      setStatus("ok", `Всё работает: ${model} через ${baseUrl}.`);
      log("system", "info", `Nocturnal: проверка пройдена (${model}).`);
    } catch (err) {
      setStatus("error", err instanceof ProviderError ? err.message : "Не удалось проверить Nocturnal.");
      if (!(err instanceof ProviderError)) log("system", "error", "Проверка Nocturnal не удалась.", describeError(err));
    } finally {
      checking = false;
      checkBtn.disabled = false;
    }
  };

  checkBtn.addEventListener("click", () => void check());

  // ---------- Видимость блока ----------

  const sync = (): void => {
    block.hidden = getSettings().provider !== "nocturnal";
  };
  sync();
  onSettings(sync);
}
