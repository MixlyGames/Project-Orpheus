// Интерфейс скрепки: кнопка, полоска превью над полем ввода, вставка из буфера, перетаскивание,
// отображение вложений внутри сообщения. Сами файлы читает и сжимает attachments.ts.

import {
  ACCEPT,
  AttachmentError,
  MAX_FILES,
  formatBytes,
  imageUrl,
  readAttachment,
  type Attachment,
} from "./attachments";
import { describeError, log } from "./log";

export interface AttachController {
  /** Копия списка готовых к отправке вложений. */
  getReady(): Attachment[];
  /** Есть что отправлять (готовые вложения). */
  hasAny(): boolean;
  /** Файлы ещё читаются или сжимаются: отправлять рано. */
  isBusy(): boolean;
  /** Очистить полоску (после отправки). Недочитанные файлы отбрасываются. */
  clear(): void;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} не найден в index.html`);
  return el as T;
}

// ---------- Чипы и превью ----------

interface ChipInfo {
  name: string;
  size: number;
  attachment?: Attachment;
  busy?: boolean;
  onRemove?: () => void;
}

/** Подпись на плитке без превью: расширение файла или IMG. */
function iconLabel(name: string, a?: Attachment): string {
  if (a?.kind === "image") return "IMG";
  const i = name.lastIndexOf(".");
  return i < 0 || i === name.length - 1 ? "TXT" : name.slice(i + 1, i + 5).toUpperCase();
}

function chipIcon(info: ChipInfo): HTMLElement {
  const a = info.attachment;
  const url = a?.kind === "image" ? imageUrl(a) : null;
  if (url) {
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    return img;
  }
  const ico = document.createElement("span");
  ico.className = "attach-ico";
  ico.textContent = info.busy ? "…" : iconLabel(info.name, a);
  return ico;
}

function makeChip(info: ChipInfo): HTMLElement {
  const chip = document.createElement("div");
  chip.className = "attach-chip";
  if (info.busy) chip.classList.add("is-busy");

  const meta = document.createElement("span");
  meta.className = "attach-meta";

  const name = document.createElement("span");
  name.className = "attach-name";
  name.textContent = info.name;
  name.title = info.name;

  const size = document.createElement("span");
  size.className = "attach-size";
  size.textContent = info.busy ? "Читаю…" : formatBytes(info.size);

  meta.append(name, size);
  chip.append(chipIcon(info), meta);

  if (info.onRemove) {
    const del = document.createElement("button");
    del.type = "button";
    del.className = "attach-del";
    del.setAttribute("aria-label", `Убрать «${info.name}»`);
    del.textContent = "✕";
    del.addEventListener("click", info.onRemove);
    chip.append(del);
  }
  return chip;
}

/** Картинка во весь экран по клику. Esc или клик закрывают. */
function openLightbox(src: string, alt: string): void {
  const overlay = document.createElement("div");
  overlay.className = "attach-lightbox";
  const big = document.createElement("img");
  big.src = src;
  big.alt = alt;
  overlay.append(big);

  const close = (): void => {
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.stopPropagation(); // чтобы Esc не ушёл в оболочку (например, «Назад» из аватара)
    close();
  };
  overlay.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  document.body.append(overlay);
}

/**
 * Вложения внутри пузыря пользователя. Картинки показываем, если байты ещё живы; после перезапуска
 * остаётся только имя и тип, тогда рисуем обычный чип.
 */
export function attachmentsView(list: readonly Attachment[] | undefined): HTMLElement | null {
  if (!list?.length) return null;
  const wrap = document.createElement("div");
  wrap.className = "msg-attachments";
  for (const a of list) {
    const url = a.kind === "image" ? imageUrl(a) : null;
    if (url) {
      const img = document.createElement("img");
      img.src = url;
      img.alt = a.name;
      img.title = a.name;
      img.addEventListener("click", () => openLightbox(url, a.name));
      wrap.append(img);
    } else {
      wrap.append(makeChip({ name: a.name, size: a.size, attachment: a }));
    }
  }
  return wrap;
}

// ---------- Контроллер скрепки ----------

interface Options {
  /** Контейнер чата: на него вешаем перетаскивание. */
  chatEl: HTMLElement;
  /** Поле ввода: на него вешаем вставку картинок из буфера. */
  input: HTMLTextAreaElement;
  /** Список вложений поменялся (нужно обновить кнопку «Отправить»). */
  onChange: () => void;
}

export function initAttachments(o: Options): AttachController {
  const tray = byId<HTMLElement>("attach-tray");
  const attachBtn = byId<HTMLButtonElement>("attach-btn");
  const attachInput = byId<HTMLInputElement>("attach-input");
  const composerEl = document.querySelector<HTMLElement>("#composer-wrap .composer");
  attachInput.accept = ACCEPT;

  const ready: Attachment[] = [];
  const reading: { id: number; name: string; size: number }[] = [];
  let error = "";
  let errorTimer = 0;
  let nextId = 1;
  /** Растёт при clear(): результаты чтения из прошлого поколения отбрасываем. */
  let generation = 0;

  function setError(text: string): void {
    window.clearTimeout(errorTimer);
    error = text;
    if (text) errorTimer = window.setTimeout(() => {
      error = "";
      render();
    }, 9000);
  }

  function render(): void {
    tray.replaceChildren();
    for (const a of ready) {
      tray.append(
        makeChip({
          name: a.name,
          size: a.size,
          attachment: a,
          onRemove: () => {
            const i = ready.indexOf(a);
            if (i >= 0) ready.splice(i, 1);
            render();
            o.onChange();
            o.input.focus({ preventScroll: true });
          },
        }),
      );
    }
    for (const r of reading) tray.append(makeChip({ name: r.name, size: r.size, busy: true }));
    if (error) {
      const err = document.createElement("div");
      err.className = "attach-error";
      err.setAttribute("role", "alert");
      err.textContent = error;
      tray.append(err);
    }
    tray.hidden = ready.length + reading.length === 0 && !error;
    attachBtn.disabled = ready.length + reading.length >= MAX_FILES;
  }

  async function addFiles(files: readonly File[]): Promise<void> {
    if (files.length === 0) return;
    const gen = generation;
    const errors: string[] = [];

    const free = Math.max(0, MAX_FILES - ready.length - reading.length);
    const take = files.slice(0, free);
    if (take.length < files.length) {
      errors.push(`К одному сообщению можно приложить не больше ${MAX_FILES} файлов.`);
    }

    const items = take.map((f) => ({ id: nextId++, name: f.name || "файл", size: f.size }));
    reading.push(...items);
    setError(errors.join(" "));
    render();
    o.onChange();

    const results = await Promise.all(
      take.map(async (file): Promise<Attachment | null> => {
        try {
          return await readAttachment(file);
        } catch (err) {
          if (err instanceof AttachmentError) {
            errors.push(err.message);
          } else {
            errors.push(`Не получилось прочитать «${file.name}».`);
            log("chat", "warn", `Не удалось прочитать вложение «${file.name}».`, describeError(err));
          }
          return null;
        }
      }),
    );

    if (gen !== generation) return; // пока читали, сообщение уже отправили или полоску очистили

    for (const it of items) {
      const i = reading.findIndex((r) => r.id === it.id);
      if (i >= 0) reading.splice(i, 1);
    }
    for (const a of results) {
      if (!a) continue;
      ready.push(a);
      log("chat", "debug", `Приложен файл «${a.name}» (${formatBytes(a.size)}).`, a.kind === "image" ? `${a.width}×${a.height}, ${a.mime}` : "текст");
    }
    setError(errors.join(" "));
    render();
    o.onChange();
  }

  // Кнопка-скрепка и системный выбор файлов.
  attachBtn.addEventListener("click", () => attachInput.click());
  attachInput.addEventListener("change", () => {
    const files = Array.from(attachInput.files ?? []);
    attachInput.value = ""; // чтобы тот же файл можно было выбрать повторно
    void addFiles(files);
  });

  // Вставка из буфера (скриншоты). Если вместе с файлом вставляется текст, не перехватываем.
  o.input.addEventListener("paste", (e) => {
    const data = e.clipboardData;
    if (!data || data.files.length === 0 || data.getData("text/plain") !== "") return;
    e.preventDefault();
    void addFiles(Array.from(data.files));
  });

  // Перетаскивание файлов на чат. Счётчик глубины нужен, потому что dragenter и dragleave
  // срабатывают и на вложенных элементах.
  const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  let depth = 0;
  o.chatEl.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    composerEl?.classList.add("is-dragover");
  });
  o.chatEl.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) composerEl?.classList.remove("is-dragover");
  });
  o.chatEl.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  });
  o.chatEl.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    composerEl?.classList.remove("is-dragover");
    void addFiles(Array.from(e.dataTransfer?.files ?? []));
  });

  render();

  return {
    getReady: () => ready.slice(),
    hasAny: () => ready.length > 0,
    isBusy: () => reading.length > 0,
    clear() {
      generation++;
      ready.length = 0;
      reading.length = 0;
      setError("");
      render();
    },
  };
}
