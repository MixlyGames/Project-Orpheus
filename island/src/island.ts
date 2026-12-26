import { invoke } from "@tauri-apps/api/core";

const COLLAPSED = { w: 280, h: 70 };
const EXPANDED = { w: 700, h: 420 };

export function mountIsland(root: HTMLElement) {
  root.innerHTML = /* html */ `
    <div class="di-island" id="di-island">

      <!-- точка + время: видны только в свёрнутом -->
      <div class="di-clock">
        <span class="di-dot"></span>
        <span class="di-time" id="di-time">00:00</span>
      </div>

      <div class="di-panel">

        <div class="di-topbar">
          <div class="di-left-group">
            <button class="di-icon-btn active" aria-label="Главная">
              <svg viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/></svg>
              <span>Главная</span>
            </button>
            <button class="di-icon-btn" aria-label="Сообщения">
              <svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            </button>
          </div>

          <div class="di-segmented" id="di-segmented">
            <div class="di-thumb"></div>
            <button class="di-seg-btn active" data-seg="0">Чат</button>
            <button class="di-seg-btn" data-seg="1">Задача</button>
          </div>
        </div>

        <div class="di-content">
          <div class="di-left-column">
            <div class="di-left-panel">
              <svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
              <span>Ничего не играет</span>
            </div>

            <div class="di-volume-row">
              <svg viewBox="0 0 24 24"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
              <input type="range" class="di-volume-slider" min="0" max="100" value="60">
            </div>
          </div>

          <div class="di-right-actions">
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="14" rx="2"/><path d="M8 21h8"/></svg><span>Скриншот</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><path d="M12 17v4"/><path d="M8 21h8"/></svg><span>Голос</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3v18"/><path d="M12 8h4"/></svg><span>Буфер</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg><span>Полка</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></svg><span>Виджеты</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg><span>История чатов</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><path d="M4 20h16"/><path d="M14 4l4 4-8 8H6v-4z"/></svg><span>Новый чат</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18"/><circle cx="6" cy="6" r="1"/></svg><span>Открыть Орфею</span></button>
          </div>
        </div>

        <div class="di-dropzone">
          <button class="di-dropzone-btn" aria-label="Прикрепить файлы">
            <svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8"/><path d="M8 12h8"/></svg>
          </button>
          <span>Положи сюда файлы</span>
        </div>

      </div>
    </div>
  `;

  const island = root.querySelector<HTMLDivElement>("#di-island")!;
  const segmented = root.querySelector<HTMLDivElement>("#di-segmented")!;
  const thumb = segmented.querySelector<HTMLDivElement>(".di-thumb")!;
  const segBtns = segmented.querySelectorAll<HTMLButtonElement>(".di-seg-btn");

  // --- часы ---
  const timeEl = root.querySelector<HTMLSpanElement>("#di-time")!;
  function updateTime() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    timeEl.textContent = `${hh}:${mm}`;
  }
  updateTime();
  setInterval(updateTime, 1000);

  // --- слайдер громкости ---
  const volume = root.querySelector<HTMLInputElement>(".di-volume-slider")!;
  const setVolume = () => {
    volume.style.setProperty("--val", `${volume.value}%`);
  };
  setVolume();
  volume.addEventListener("input", setVolume);

  // --- переключатель Чат / Задача ---
  function moveThumb() {
    const active = segmented.querySelector<HTMLButtonElement>(".di-seg-btn.active")!;
    const segRect = segmented.getBoundingClientRect();
    const btnRect = active.getBoundingClientRect();
    const left = btnRect.left - segRect.left - 2;
    thumb.style.transform = `translateX(${left}px)`;
    thumb.style.width = `${btnRect.width}px`;
  }

  segBtns.forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      segBtns.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      moveThumb();
    });
  });

  // --- раскрытие/сворачивание ---
async function setExpanded() {
  await invoke("resize_island", { width: EXPANDED.w, height: EXPANDED.h });
  island.classList.add("open");
  requestAnimationFrame(moveThumb);
}

async function setCollapsed() {
  island.classList.remove("open");
  await new Promise((r) => setTimeout(r, 380));
  await invoke("resize_island", { width: COLLAPSED.w, height: COLLAPSED.h });
}

  island.querySelectorAll("button, input").forEach((el) => {
    el.addEventListener("click", (e) => e.stopPropagation());
  });

  island.addEventListener("click", (e) => {
    if (!island.classList.contains("open")) {
      setExpanded();
      e.stopPropagation();
    }
  });

  document.addEventListener("click", (e) => {
    if (!island.contains(e.target as Node)) {
      setCollapsed();
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && island.classList.contains("open")) {
      e.preventDefault();
      setCollapsed();
    }
  });

  requestAnimationFrame(() => {
    moveThumb();
    invoke("resize_island", { width: COLLAPSED.w, height: COLLAPSED.h });
  });

  return { island, segmented };
}