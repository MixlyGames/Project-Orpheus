// Выпадающий список в стиле приложения (кнопка со значением и список вариантов).
// Используется там, где вариантов может стать много: провайдер ИИ, модель провайдера.
//
//   const dd = mountDropdown(host, { ariaLabel, options, value, onChange });
//   dd.setOptions([...]);  // обновить варианты (например, когда пришёл список моделей)
//   dd.setValue("id");     // сменить значение снаружи, onChange при этом не вызывается
//
// Выбранное значение всегда видно, даже если его нет среди вариантов (список ещё не загрузился).
// Клавиатура: стрелки, Home, End, Enter, Пробел, Esc. Клик мимо закрывает список.

import "./dropdown.css";

export interface DropdownOption {
  id: string;
  label: string;
  /** Вторая строка мелким шрифтом: пояснение или технический ID. */
  sub?: string;
}

export interface DropdownConfig {
  ariaLabel: string;
  options: DropdownOption[];
  value: string;
  /** Вызывается, когда человек выбрал вариант. */
  onChange: (id: string) => void;
  /** Вторую строку набирать моноширинным шрифтом (для ID моделей). */
  monoSub?: boolean;
}

export interface Dropdown {
  setOptions(options: DropdownOption[]): void;
  setValue(id: string): void;
  close(): void;
}

let counter = 0;

export function mountDropdown(host: HTMLElement, cfg: DropdownConfig): Dropdown {
  const uid = `dd${++counter}`;
  let options = cfg.options;
  let value = cfg.value;

  host.classList.add("dd");

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "dd-btn";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  btn.setAttribute("aria-controls", `${uid}-list`);
  btn.setAttribute("aria-label", cfg.ariaLabel);

  const valueEl = document.createElement("span");
  valueEl.className = "dd-value";
  btn.append(valueEl);
  btn.insertAdjacentHTML(
    "beforeend",
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6.5 4 4 4-4" /></svg>',
  );

  const list = document.createElement("ul");
  list.className = "dd-list";
  list.id = `${uid}-list`;
  list.hidden = true;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", cfg.ariaLabel);

  host.replaceChildren(btn, list);

  const items = (): DropdownOption[] =>
    options.some((o) => o.id === value) ? options : [{ id: value, label: value }, ...options];

  const isOpen = (): boolean => !list.hidden;

  const renderValue = (): void => {
    valueEl.textContent = options.find((o) => o.id === value)?.label ?? value;
  };

  const renderList = (): void => {
    list.replaceChildren(
      ...items().map((o, i) => {
        const on = o.id === value;
        const li = document.createElement("li");
        li.className = "dd-option";
        li.id = `${uid}-opt-${i}`;
        li.tabIndex = -1;
        li.dataset.id = o.id;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(on));
        li.classList.toggle("is-on", on);

        const name = document.createElement("span");
        name.className = "dd-name";
        name.textContent = o.label;
        li.append(name);
        if (o.sub) {
          const sub = document.createElement("span");
          sub.className = cfg.monoSub ? "dd-sub is-mono" : "dd-sub";
          sub.textContent = o.sub;
          li.append(sub);
        }
        return li;
      }),
    );
  };

  const open = (): void => {
    renderList();
    list.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    const target = list.querySelector<HTMLElement>(".is-on") ?? list.querySelector<HTMLElement>(".dd-option");
    target?.focus();
    target?.scrollIntoView({ block: "nearest" });
  };

  const close = (refocus = false): void => {
    list.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    if (refocus) btn.focus();
  };

  const choose = (id: string): void => {
    const changed = id !== value;
    value = id;
    renderValue();
    close(true);
    if (changed) cfg.onChange(id);
  };

  btn.addEventListener("click", () => (isOpen() ? close() : open()));
  btn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen()) open();
    }
  });

  list.addEventListener("click", (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>("[data-id]");
    if (item?.dataset.id !== undefined) choose(item.dataset.id);
  });

  list.addEventListener("keydown", (e) => {
    const nodes = Array.from(list.querySelectorAll<HTMLElement>(".dd-option"));
    const index = nodes.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = Math.min(index + 1, nodes.length - 1);
    else if (e.key === "ArrowUp") next = Math.max(index - 1, 0);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = nodes.length - 1;
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const id = nodes[index]?.dataset.id;
      if (id !== undefined) choose(id);
      return;
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    } else if (e.key === "Tab") {
      close();
      return;
    }
    if (next < 0) return;
    e.preventDefault();
    nodes[next]?.focus();
    nodes[next]?.scrollIntoView({ block: "nearest" });
  });

  document.addEventListener("pointerdown", (e) => {
    if (isOpen() && !host.contains(e.target as Node)) close();
  });

  renderValue();

  return {
    setOptions(next) {
      options = next;
      renderValue();
      if (isOpen()) renderList();
    },
    setValue(id) {
      value = id;
      renderValue();
      if (isOpen()) renderList();
    },
    close: () => close(),
  };
}
