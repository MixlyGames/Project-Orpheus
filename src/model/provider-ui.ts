// Выбор провайдера ИИ: выпадающий список «Кто отвечает». Таких списков два (вкладка «Модель» → «Провайдер»
// и «Настройки» → «Чат»), оба помечены атрибутом data-provider-dd в index.html и всегда показывают одно и то же.
// Содержимое строит ui/dropdown.ts.
//
// Новый провайдер: добавить id в ProviderKind (settings.ts), реализацию в providerFor (llm.ts)
// и одну строку в PROVIDERS ниже.

import { providerFor } from "../llm";
import { log } from "../log";
import { getSettings, onSettings, updateSettings, type ProviderKind } from "../settings";
import { mountDropdown, type Dropdown, type DropdownOption } from "../ui/dropdown";

const PROVIDERS: (DropdownOption & { id: ProviderKind })[] = [
  { id: "fake", label: "Заглушка", sub: "Без сервера, для проверки интерфейса" },
  { id: "orphea", label: "Орфея", sub: "Свой сервер на этом компьютере (localhost)" },
  { id: "gemini", label: "Gemini", sub: "Google, работает по бесплатному ключу" },
  { id: "nocturnal", label: "Nocturnal Protocol", sub: "ChatGPT и любой OpenAI-совместимый сервер" },
];

export function initProviderSelects(): void {
  const hosts = Array.from(document.querySelectorAll<HTMLElement>("[data-provider-dd]"));
  if (hosts.length === 0) throw new Error("В index.html нет ни одного [data-provider-dd] (выбор провайдера).");

  const dropdowns: Dropdown[] = hosts.map((host) =>
    mountDropdown(host, {
      ariaLabel: "Кто отвечает",
      options: PROVIDERS,
      value: getSettings().provider,
      onChange: (id) => {
        const kind = PROVIDERS.find((p) => p.id === id)?.id;
        if (!kind || kind === getSettings().provider) return;
        updateSettings({ provider: kind });
        log("system", "info", `Теперь в чате отвечает: ${providerFor(kind).name}.`);
      },
    }),
  );

  // Выбрали в одном списке: остальные подхватывают значение (и если настройки перечитались).
  onSettings((s) => dropdowns.forEach((dd) => dd.setValue(s.provider)));
}
