
import "./tts.css";
import { mountDropdown, type DropdownOption } from "../ui/dropdown";
import { playLipAudio, stopLip } from "../avatar/lipsync";
import {
    loadTTSConfig,
    saveTTSConfig,
    type TTSProviderId,
} from "../tts/config";
import {
    checkTTSConnection,
    synthesizeTTS,
    type TTSModel,
    type TTSVoice,
} from "../tts/engine";
import { setAvatarMouth } from "../avatar/view";

type StatusKind = "idle" | "busy" | "ok" | "error";

export function initTTSSettings(root: HTMLElement): void {
    const q = <T extends HTMLElement = HTMLElement>(selector: string): T => {
        const el = root.querySelector<T>(selector);
        if (!el) {
            throw new Error(`В index.html нет ${selector} (блок TTS).`);
        }
        return el;
    };

    const providerHost = q("#tts-provider-dd");
    const keyInput = q<HTMLInputElement>("#tts-key");
    const keyToggle = q<HTMLButtonElement>("#tts-key-toggle");
    const modelHost = q("#tts-model-dd");
    const voiceHost = q("#tts-voice-dd");
    const voiceSearch = q<HTMLInputElement>("#tts-voice-search");
    const textInput = q<HTMLTextAreaElement>("#tts-test-text");
    const checkBtn = q<HTMLButtonElement>("#tts-check");
    const generateBtn = q<HTMLButtonElement>("#tts-generate");
    const stopBtn = q<HTMLButtonElement>("#tts-stop");
    const statusEl = q("#tts-status");

    const idleText = statusEl.textContent ?? "";

    let provider: TTSProviderId = loadTTSConfig().provider;
    let models: TTSModel[] = [];
    let voices: TTSVoice[] = [];
    let model = "";
    let voice = "";
    let busy = false;
    let loadTimer = 0;

    const providerOptions: DropdownOption[] = [
        { id: "fish", label: "Fish Audio", sub: "Fish Audio API" },
        { id: "elevenlabs", label: "ElevenLabs", sub: "ElevenLabs API" },
    ];

    const setStatus = (kind: StatusKind, text: string): void => {
        statusEl.textContent = text;
        statusEl.classList.toggle("is-ok", kind === "ok");
        statusEl.classList.toggle("is-error", kind === "error");
    };

    const resetStatus = (): void => {
        if (!busy) {
            setStatus("idle", idleText);
        }
    };

    const currentKey = (): string => {
        const config = loadTTSConfig();
        return provider === "fish" ? config.fishApiKey : config.elevenApiKey;
    };

    const saveKey = (value: string): void => {
        if (provider === "fish") {
            saveTTSConfig({ fishApiKey: value });
        } else {
            saveTTSConfig({ elevenApiKey: value });
        }
    };

    const currentModel = (): string => {
        const config = loadTTSConfig();
        return provider === "fish" ? config.fishModel : config.elevenModel;
    };

    const currentVoice = (): string => {
        const config = loadTTSConfig();
        return provider === "fish" ? config.fishVoiceId : config.elevenVoiceId;
    };

    const saveModel = (value: string): void => {
        if (provider === "fish") {
            saveTTSConfig({ fishModel: value });
        } else {
            saveTTSConfig({ elevenModel: value });
        }
    };

    const saveVoice = (value: string): void => {
        if (provider === "fish") {
            saveTTSConfig({ fishVoiceId: value });
        } else {
            saveTTSConfig({ elevenVoiceId: value });
        }
    };

    const toModelOptions = (list: TTSModel[]): DropdownOption[] =>
        list.map((item) => ({
            id: item.id,
            label: item.name,
            sub: item.id !== item.name ? item.id : item.description,
        }));

    const toVoiceOptions = (list: TTSVoice[]): DropdownOption[] =>
        list.map((item) => ({
            id: item.id,
            label: item.name,
            sub: item.category || item.id,
        }));

    const modelDd = mountDropdown(modelHost, {
        ariaLabel: "Модель TTS",
        options: [],
        value: "",
        monoSub: true,
        onChange: (id) => {
            model = id;
            saveModel(id);
            resetStatus();
        },
    });

    const voiceDd = mountDropdown(voiceHost, {
        ariaLabel: "Голос TTS",
        options: [],
        value: "",
        onChange: (id) => {
            voice = id;
            saveVoice(id);
            resetStatus();
        },
    });

    const updateVoiceOptions = (): void => {
        const query = voiceSearch.value.trim().toLocaleLowerCase();

        const filtered = voices.filter((item) => {
            const searchable = [
                item.name,
                item.id,
                item.description ?? "",
                item.category ?? "",
            ]
                .join(" ")
                .toLocaleLowerCase();

            return searchable.includes(query);
        });

        voiceDd.setOptions(toVoiceOptions(filtered));

        // Не меняем сохранённый голос только из-за поискового фильтра.
        if (filtered.some((item) => item.id === voice)) {
            voiceDd.setValue(voice);
        }
    };

    const applyCatalog = (
        nextModels: TTSModel[],
        nextVoices: TTSVoice[],
    ): void => {
        models = nextModels;
        voices = nextVoices;

        const savedModel = currentModel();
        const savedVoice = currentVoice();

        model = models.some((item) => item.id === savedModel)
            ? savedModel
            : models[0]?.id ?? "";

        voice = voices.some((item) => item.id === savedVoice)
            ? savedVoice
            : voices[0]?.id ?? "";

        modelDd.setOptions(toModelOptions(models));
        modelDd.setValue(model);

        updateVoiceOptions();
        voiceDd.setValue(voice);

        if (model) saveModel(model);
        if (voice) saveVoice(voice);
    };

    const loadCatalog = async (): Promise<void> => {
        if (busy || !currentKey()) return;

        busy = true;
        checkBtn.disabled = true;
        generateBtn.disabled = true;

        try {
            setStatus("busy", "Загружаю модели и голоса…");

            const result = await checkTTSConnection(provider);
            applyCatalog(result.models, result.voices);

            setStatus(
                "ok",
                `Подключение работает. Моделей: ${models.length}, голосов: ${voices.length}.`,
            );
        } catch (error) {
            setStatus(
                "error",
                error instanceof Error
                    ? error.message
                    : "Не удалось загрузить каталог TTS.",
            );
        } finally {
            busy = false;
            checkBtn.disabled = false;
            generateBtn.disabled = false;
        }
    };

    const providerDd = mountDropdown(providerHost, {
        ariaLabel: "TTS-провайдер",
        options: providerOptions,
        value: provider,
        onChange: (id) => {
            if (id !== "fish" && id !== "elevenlabs") return;
            if (provider === id) return;

            provider = id;
            saveTTSConfig({ provider });

            keyInput.value = currentKey();
            keyInput.placeholder =
                provider === "fish" ? "Fish Audio API key" : "ElevenLabs API key";

            models = [];
            voices = [];
            model = currentModel();
            voice = currentVoice();

            modelDd.setOptions([]);
            voiceDd.setOptions([]);
            modelDd.setValue(model);
            voiceDd.setValue(voice);

            voiceSearch.value = "";
            resetStatus();

            void loadCatalog();
        },
    });

    keyInput.value = currentKey();
    keyInput.placeholder =
        provider === "fish" ? "Fish Audio API key" : "ElevenLabs API key";

    keyToggle.addEventListener("click", () => {
        const show = keyInput.type === "password";

        keyInput.type = show ? "text" : "password";
        keyToggle.textContent = show ? "Скрыть" : "Показать";
        keyToggle.setAttribute("aria-pressed", String(show));
    });

    voiceSearch.addEventListener("input", () => {
        updateVoiceOptions();
    });

    keyInput.addEventListener("input", () => {
        saveKey(keyInput.value);
        resetStatus();

        window.clearTimeout(loadTimer);
        loadTimer = window.setTimeout(() => {
            void loadCatalog();
        }, 900);
    });

    checkBtn.addEventListener("click", () => {
        if (!currentKey()) {
            setStatus("error", "Сначала вставь API-ключ.");
            return;
        }

        void loadCatalog();
    });

    generateBtn.addEventListener("click", async () => {
        if (busy) return;

        if (!currentKey()) {
            setStatus("error", "Сначала вставь API-ключ.");
            return;
        }

        // Если введён полный ID, используем его напрямую.
        const searchValue = voiceSearch.value.trim();

        const catalogVoice = voices.find(
            (item) => item.id === searchValue,
        );

        const customVoiceId =
            searchValue.length >= 12 &&
                !/\s/.test(searchValue) &&
                !catalogVoice
                ? searchValue
                : "";

        const selectedVoice = customVoiceId || voice;
        voice = selectedVoice;
        saveVoice(selectedVoice);

        if (!model || !selectedVoice) {
            setStatus(
                "error",
                "Сначала выбери модель и укажи ID голоса или выбери голос из списка.",
            );
            return;
        }

        busy = true;
        generateBtn.disabled = true;
        checkBtn.disabled = true;

        try {
            setStatus("busy", "Генерирую речь…");

            const audio = await synthesizeTTS(
                provider,
                textInput.value,
                {
                    model,
                    voice: selectedVoice,
                },
            );

            setStatus("busy", "Воспроизвожу аудио…");

            await playLipAudio(audio, setAvatarMouth);

            setStatus("ok", "Готово. Воспроизведение завершено.");
        } catch (error) {
            setStatus(
                "error",
                error instanceof Error
                    ? error.message
                    : "Не удалось синтезировать речь.",
            );
        } finally {
            busy = false;
            generateBtn.disabled = false;
            checkBtn.disabled = false;
        }
    });

    stopBtn.addEventListener("click", () => {
        stopLip();
        setStatus("idle", "Воспроизведение остановлено.");
    });

    // При первом открытии не отправляем запрос без ключа.
    if (currentKey()) {
        void loadCatalog();
    }

    // Dropdown нужен для жизни компонента.
    void providerDd;
}
