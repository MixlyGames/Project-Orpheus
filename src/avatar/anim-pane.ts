// Вкладка «Анимации» раздела «Аватар»: добавить файлы, разложить по слотам, проверить на сцене, удалить.
// Изменения сохраняются в IndexedDB (anim-store.ts) и сразу долетают до пета через канал.

import { onAvatarAnimsChanged } from "./channel";
import type { AvatarEngine } from "./engine";
import { isLipPlaying, playLipAudio, stopLip } from "./lipsync";
import {
  addAnim,
  ANIM_EXT,
  ANIM_SLOTS,
  isAnimSlot,
  listAnims,
  removeAnim,
  setAnimSlot,
  type AnimEntry,
  type AnimSlot,
} from "./anim-store";

let getEngine: () => AvatarEngine | null = () => null;
let slotsEl: HTMLElement | null = null;
let entries: AnimEntry[] = [];
/** Слот, который сейчас проигрывается на сцене для проверки; null — обычный покой. */
let previewing: AnimSlot | null = null;

function formatSize(bytes: number): string {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} МБ` : `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}

function setPreview(slot: AnimSlot | null): void {
  previewing = slot;
  getEngine()?.setAnimState(slot ?? "idle");
  render();
}

function render(): void {
  if (!slotsEl) return;
  slotsEl.replaceChildren();
  for (const info of ANIM_SLOTS) {
    const list = entries.filter((e) => e.slot === info.id);
    const block = document.createElement("div");
    block.className = "anim-slot";

    const head = document.createElement("div");
    head.className = "row";
    const text = document.createElement("div");
    text.className = "row-text";
    const title = document.createElement("p");
    title.className = "row-title";
    title.textContent = `${info.title}${list.length ? ` · ${list.length}` : ""}`;
    const desc = document.createElement("p");
    desc.className = "row-desc";
    desc.textContent = list.length ? info.desc : `${info.desc} Пока пусто.`;
    text.append(title, desc);
    head.append(text);

    if (list.length) {
      const play = document.createElement("button");
      play.type = "button";
      play.className = "btn";
      const on = previewing === info.id;
      play.textContent = on ? "Стоп" : "Проверить";
      play.setAttribute("aria-pressed", String(on));
      play.addEventListener("click", () => setPreview(on ? null : info.id));
      head.append(play);
    }
    block.append(head);

    for (const entry of list) block.append(buildItem(entry));
    slotsEl.append(block);
  }
}

function buildItem(entry: AnimEntry): HTMLElement {
  const item = document.createElement("div");
  item.className = "anim-item";

  const name = document.createElement("span");
  name.className = "anim-name";
  name.textContent = entry.name;
  name.title = `${entry.name} · ${formatSize(entry.size)}`;

  const select = document.createElement("select");
  select.className = "anim-select";
  select.setAttribute("aria-label", `Слот анимации ${entry.name}`);
  for (const s of ANIM_SLOTS) {
    const opt = document.createElement("option");
    opt.value = s.id;
    opt.textContent = s.title;
    opt.selected = s.id === entry.slot;
    select.append(opt);
  }
  select.addEventListener("change", () => {
    const slot = select.value;
    if (isAnimSlot(slot)) void setAnimSlot(entry, slot).then(refresh);
  });

  const del = document.createElement("button");
  del.type = "button";
  del.className = "anim-del";
  del.textContent = "✕";
  del.title = "Удалить анимацию";
  del.setAttribute("aria-label", `Удалить ${entry.name}`);
  del.addEventListener("click", () => void removeAnim(entry.id).then(refresh));

  item.append(name, select, del);
  return item;
}

/** Перечитывает список, отдаёт его движку сцены и перерисовывает вкладку. */
export async function refresh(): Promise<void> {
  try {
    entries = await listAnims();
  } catch (err) {
    console.error("Анимации: не удалось прочитать библиотеку.", err);
    entries = [];
  }
  if (previewing && !entries.some((e) => e.slot === previewing)) previewing = null;
  const engine = getEngine();
  engine?.setAnimLibrary(entries);
  engine?.setAnimState(previewing ?? "idle");
  render();
}

/** Ушли со вкладки: проверка на сцене больше не нужна, возвращаем покой. */
export function leaveAnimPane(): void {
  if (previewing) setPreview(null);
}

async function addFiles(files: FileList | null): Promise<void> {
  if (!files) return;
  for (const file of Array.from(files)) {
    const lower = file.name.toLowerCase();
    if (!ANIM_EXT.some((ext) => lower.endsWith(ext))) continue;
    try {
      await addAnim(file.name, await file.arrayBuffer());
    } catch (err) {
      console.error(`Анимации: не удалось сохранить «${file.name}».`, err);
    }
  }
  await refresh();
}

export function initAnimPane(view: HTMLElement, engine: () => AvatarEngine | null): void {
  getEngine = engine;
  slotsEl = view.querySelector<HTMLElement>("#avatar-anim-slots");
  const input = view.querySelector<HTMLInputElement>("#avatar-anim-file");
  view.querySelector<HTMLButtonElement>("#avatar-anim-add")?.addEventListener("click", () => input?.click());
  input?.addEventListener("change", () => {
    void addFiles(input.files).finally(() => (input.value = ""));
  });
  onAvatarAnimsChanged(() => void refresh());
  void refresh();
  initLipTest(view);
}

// ---------- Проверка липсинка на аудиофайле ----------

function initLipTest(view: HTMLElement): void {
  const play = view.querySelector<HTMLButtonElement>("#avatar-lip-play");
  const stop = view.querySelector<HTMLButtonElement>("#avatar-lip-stop");
  const input = view.querySelector<HTMLInputElement>("#avatar-lip-file");
  if (!play || !stop || !input) return;

  const setPlaying = (on: boolean): void => {
    stop.hidden = !on;
    play.textContent = on ? "Другое аудио…" : "Выбрать аудио…";
  };

  play.addEventListener("click", () => input.click());
  stop.addEventListener("click", () => {
    stopLip();
    setPlaying(false);
  });
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    void file
      .arrayBuffer()
      .then((data) =>
        playLipAudio(data, (m) => {
          getEngine()?.setMouth(m);
          if (!m) setPlaying(false);
        }),
      )
      .then(() => setPlaying(isLipPlaying()))
      .catch((err: unknown) => {
        setPlaying(false);
        console.error(`Липсинк: не удалось проиграть «${file.name}».`, err);
      });
  });
}
