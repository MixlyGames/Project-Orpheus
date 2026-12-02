// Дисклеймер перед первым запуском: разрешить ли хоррор-секретки.
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./horror-disclaimer.css";

const KEY = "orpheus.horrorChoice.v1"; // "enabled" | "disabled"

function read(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function isHorrorEnabled(): boolean {
  return read() === "enabled";
}

export function resetHorrorChoice(): void {
  try {
    localStorage.removeItem(KEY);
  } catch (err) {
    console.warn("Orpheus: не удалось сбросить выбор", err);
  }
}

function fadeOut(el: HTMLElement, duration: number): Promise<unknown> {
  return el.animate([{ opacity: 0 }], {
    duration,
    easing: "ease-in-out",
    fill: "forwards",
  }).finished;
}

// Показывается, пока выбор не сделан.
export function showHorrorDisclaimer(): void {
  if (read() || document.getElementById("orph-warn")) return;

  const dialog = document.createElement("dialog");
  dialog.id = "orph-warn";
  dialog.innerHTML = `
    <div class="bar" data-tauri-drag-region>
      <button type="button" data-win="min" aria-label="Свернуть">—</button>
      <button type="button" data-win="max" aria-label="Развернуть">□</button>
      <button type="button" data-win="close" aria-label="Закрыть">✕</button>
    </div>
    <div class="box">
      <h1>ВНИМАНИЕ</h1>
      <p>В Project Orpheus скрыт необязательный хоррор-режим.</p>
      <p>Он может содержать пугающие образы, резкие громкие звуки,
      мигающий свет и скримеры. Не рекомендуется людям с эпилепсией,
      болезнями сердца и повышенной тревожностью.</p>
      <p class="note">Всё происходящее в нём вымышлено.
      Если откажешься, интерфейс Орфеи будет работать как обычно.</p>
      <div class="choices">
        <button type="button" data-choice="disabled" autofocus>Отказаться</button>
        <button type="button" data-choice="enabled">Принять</button>
      </div>
    </div>`;

  const box = dialog.querySelector<HTMLElement>(".box")!;
  const choices = dialog.querySelector<HTMLElement>(".choices")!;

  let done = false;
  const finish = async (choice: string): Promise<void> => {
    if (done) return;
    done = true;
    try {
      localStorage.setItem(KEY, choice);
    } catch (err) {
      console.warn("Orpheus: не удалось сохранить выбор", err);
    }
    choices.style.pointerEvents = "none";
    await fadeOut(choices, 500); // 1. исчезают кнопки
    await fadeOut(box, 700); // 2. исчезает текст
    await fadeOut(dialog, 1200); // 3. сквозь чёрный проступает интерфейс
    dialog.close();
    dialog.remove();
  };

  // Esc не должен закрывать окно без выбора.
  dialog.addEventListener("cancel", (e) => e.preventDefault());
  // Если движок всё же закрыл окно, считаем это отказом.
  dialog.addEventListener("close", () => {
    if (!done) {
      void finish("disabled");
      dialog.remove();
    }
  });
  dialog.addEventListener("click", (e) => {
    const { choice, win } = (e.target as HTMLElement).dataset;
    if (choice) void finish(choice);
    else if (win === "min") void getCurrentWindow().minimize();
    else if (win === "max") void getCurrentWindow().toggleMaximize();
    else if (win === "close") void getCurrentWindow().close();
  });

  document.body.append(dialog);
  dialog.showModal();
}
