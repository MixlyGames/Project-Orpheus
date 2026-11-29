// Блок Gemini во вкладке «Модель» → «Провайдер»: ключ, выбор модели и проверка работоспособности.
// Разметка лежит в index.html (#gemini-block), блок виден, только когда выбран провайдер Gemini.
//
// Список моделей подгружается по ключу сам (запрос бесплатный и лимит не тратит): при открытии блока
// и после ввода ключа. «Проверить работоспособность» сверх этого шлёт один тестовый запрос к модели.

import "./gemini.css";
import { describeError, log } from "../log";
import { ProviderError } from "../llm";
import { listGeminiModels, pingGemini, type GeminiModelInfo } from "../providers/gemini";
import { loadGeminiConfig, saveGeminiConfig } from "../llm-config";
import { getSettings, onSettings } from "../settings";
import { mountDropdown, type DropdownOption } from "../ui/dropdown";

type StatusKind = "idle" | "busy" | "ok" | "error";

/** Ключи Gemini начинаются с «AIza» и длиннее 30 символов: раньше этого список не запрашиваем. */
const MIN_KEY_LENGTH = 30;

export function initGeminiSettings(root: HTMLElement): void {
  const q = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const el = root.querySelector<T>(selector);
    if (!el) throw new Error(`В index.html нет ${selector} (блок Gemini).`);
    return el;
  };
  const block = q("#gemini-block");
  const keyInput = q<HTMLInputElement>("#gemini-key");
  const keyToggle = q<HTMLButtonElement>("#gemini-key-toggle");
  const modelHost = q("#gemini-model-dd");
  const checkBtn = q<HTMLButtonElement>("#gemini-check");
  const statusEl = q("#gemini-status");

  const idleText = statusEl.textContent ?? "";
  let models: GeminiModelInfo[] = [];
  let model = loadGeminiConfig().model;
  let loadedForKey = "";
  let checking = false;
  let loadTimer = 0;

  const setStatus = (kind: StatusKind, text: string): void => {
    statusEl.textContent = text;
    statusEl.classList.toggle("is-ok", kind === "ok");
    statusEl.classList.toggle("is-error", kind === "error");
  };

  // ---------- Модель ----------

  const toOptions = (list: GeminiModelInfo[]): DropdownOption[] =>
    list.map((m) => ({ id: m.id, label: m.label, sub: m.label !== m.id ? m.id : undefined }));

  const modelDd = mountDropdown(modelHost, {
    ariaLabel: "Модель Gemini",
    options: [],
    value: model,
    monoSub: true,
    onChange: (id) => {
      model = id;
      saveGeminiConfig({ model });
      setStatus("idle", idleText);
    },
  });

  const setModels = (list: GeminiModelInfo[], apiKey: string): void => {
    models = list;
    loadedForKey = apiKey;
    modelDd.setOptions(toOptions(list));
  };

  // ---------- Ключ ----------

  keyInput.value = loadGeminiConfig().apiKey;

  keyToggle.addEventListener("click", () => {
    const show = keyInput.type === "password";
    keyInput.type = show ? "text" : "password";
    keyToggle.textContent = show ? "Скрыть" : "Показать";
    keyToggle.setAttribute("aria-pressed", String(show));
  });

  /** Тихо подгружает список моделей: ошибки здесь не показываем, о них скажет кнопка проверки. */
  const loadModels = async (): Promise<void> => {
    const apiKey = loadGeminiConfig().apiKey;
    if (apiKey.length < MIN_KEY_LENGTH || apiKey === loadedForKey || checking) return;
    try {
      const list = await listGeminiModels(apiKey);
      setModels(list, apiKey);
      if (list.length > 0 && !list.some((m) => m.id === model)) {
        setStatus("error", `Модели «${model}» нет у этого ключа. Выбери другую в списке.`);
      }
    } catch {
      // Ключ неверный или нет сети: пользователь увидит причину при проверке.
    }
  };

  keyInput.addEventListener("input", () => {
    saveGeminiConfig({ apiKey: keyInput.value });
    if (!checking) setStatus("idle", idleText);
    window.clearTimeout(loadTimer);
    loadTimer = window.setTimeout(() => void loadModels(), 800);
  });

  // ---------- Проверка ----------

  const check = async (): Promise<void> => {
    if (checking) return;
    const { apiKey } = saveGeminiConfig({ apiKey: keyInput.value });
    if (apiKey === "") {
      setStatus("error", "Сначала вставь API-ключ.");
      return;
    }

    checking = true;
    checkBtn.disabled = true;
    try {
      setStatus("busy", "Проверяю ключ…");
      setModels(await listGeminiModels(apiKey), apiKey);

      if (models.length === 0) {
        setStatus("error", "Ключ принят, но подходящих моделей не нашлось.");
        return;
      }
      if (!models.some((m) => m.id === model)) {
        setStatus("error", `Ключ рабочий, но модели «${model}» у него нет. Выбери другую в списке (доступно: ${models.length}).`);
        return;
      }

      setStatus("busy", `Тестовый запрос к ${model}…`);
      await pingGemini(apiKey, model);
      setStatus("ok", `Всё работает: ${model}. Доступно моделей: ${models.length}.`);
      log("system", "info", `Gemini: проверка пройдена (${model}).`);
    } catch (err) {
      setStatus("error", err instanceof ProviderError ? err.message : "Не удалось проверить Gemini.");
      if (!(err instanceof ProviderError)) log("system", "error", "Проверка Gemini не удалась.", describeError(err));
    } finally {
      checking = false;
      checkBtn.disabled = false;
    }
  };

  checkBtn.addEventListener("click", () => void check());

  // ---------- Видимость блока ----------

  const sync = (): void => {
    const show = getSettings().provider === "gemini";
    block.hidden = !show;
    if (show) void loadModels();
    else modelDd.close();
  };
  sync();
  onSettings(sync);
}
