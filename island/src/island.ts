
import { invoke } from "@tauri-apps/api/core";

const COLLAPSED = { w: 280, h: 70 };
const EXPANDED = { w: 700, h: 420 };

type MediaState = {
  title: string;
  artist: string;
  source: string;
  playing: boolean;
  position_ms: number;
  duration_ms: number;
  cover_url: string | null;
};

export function mountIsland(root: HTMLElement) {
  root.innerHTML = /* html */ `
    <div class="di-island" id="di-island">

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

            <div class="di-left-panel" id="di-media-panel">
              <div class="di-media-empty">
                <svg viewBox="0 0 24 24">
                  <path d="M9 18V5l12-2v13"/>
                  <circle cx="6" cy="18" r="3"/>
                  <circle cx="18" cy="16" r="3"/>
                </svg>
                <span>Ничего не играет</span>
              </div>
            </div>

            <div class="di-volume-row">
              <svg viewBox="0 0 24 24">
                <path d="M11 5 6 9H2v6h4l5 4V5z"/>
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
              </svg>
              <input type="range" class="di-volume-slider" min="0" max="100" value="60">
            </div>

          </div>

          <div class="di-right-actions">
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="14" rx="2"/><path d="M8 21h8"/></svg><span>Скриншот</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><path d="M12 17v4"/><path d="M8 21h8"/></svg><span>Голос</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3v18"/><path d="M12 8h4"/></svg><span>Буфер</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg><span>Полка</span></button>
            <button class="di-action-btn"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></svg><span>Плейлист</span></button>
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

  // ЧАСЫ

  const timeEl = root.querySelector<HTMLSpanElement>("#di-time")!;

  function updateTime() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    timeEl.textContent = `${hh}:${mm}`;
  }

  updateTime();
  const clockTimer = window.setInterval(updateTime, 1000);


// ======================================
// СИСТЕМНАЯ ГРОМКОСТЬ WINDOWS
// ======================================

const volume = root.querySelector<HTMLInputElement>(
  ".di-volume-slider"
);

if (volume) {
  let volumeTimer: number | undefined;
  let volumeTouched = false;

  // Последовательная отправка запросов,
  // чтобы значения не применялись в неправильном порядке.
  let lastVolumeRequest: Promise<void> = Promise.resolve();

  function setVolumeUI(value: number) {
    const normalized = Math.max(0, Math.min(100, value));

    volume!.value = String(normalized);
    volume!.style.setProperty("--val", `${normalized}%`);
  }

  // Получаем текущую громкость Windows.
  async function loadSystemVolume() {
    try {
      const value = await invoke<number>("get_master_volume");

      // Не перезаписываем положение слайдера,
      // если пользователь уже начал его двигать.
      if (!volumeTouched) {
        setVolumeUI(value);
      }
    } catch (error) {
      console.error(
        "Не удалось получить системную громкость:",
        error
      );
    }
  }

  // Отправляем новую громкость в Rust.
  function applySystemVolume(value: number): Promise<void> {
    const normalized = Math.max(0, Math.min(100, value));

    lastVolumeRequest = lastVolumeRequest
      .catch(() => {})
      .then(async () => {
        await invoke("set_master_volume", {
          volume: normalized
        });
      })
      .catch((error) => {
        console.error(
          "Не удалось изменить системную громкость:",
          error
        );
      });

    return lastVolumeRequest;
  }

  // Обновляем интерфейс сразу,
  // а системную громкость меняем с небольшой задержкой.
  volume.addEventListener("input", () => {
    volumeTouched = true;

    const value = Number(volume!.value);

    setVolumeUI(value);

    window.clearTimeout(volumeTimer);

    volumeTimer = window.setTimeout(() => {
      void applySystemVolume(value);
    }, 60);
  });

  // При завершении перемещения применяем последнее значение.
  volume.addEventListener("change", () => {
    volumeTouched = true;

    window.clearTimeout(volumeTimer);

    void applySystemVolume(Number(volume!.value));
  });

  // Загружаем реальную громкость при запуске.
  void loadSystemVolume();
}


  // ПЕРЕКЛЮЧАТЕЛЬ

  function moveThumb() {
    const active = segmented.querySelector<HTMLButtonElement>(
      ".di-seg-btn.active"
    );

    if (!active) return;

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

  // МЕДИАПЛЕЕР

  const mediaPanel = root.querySelector<HTMLDivElement>(
    "#di-media-panel"
  )!;

  let currentMedia: MediaState | null = null;

  // Локальная позиция и время последней синхронизации
  let mediaSyncAt = 0;
  let localPosition = 0;

  let lastTrackKey = "";
  let mediaBusy = false;
  let seekBusy = false;
  let isScrubbing = false;

  function formatTime(ms: number): string {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;

    return `${minutes}:${String(seconds).padStart(2, "0")}`;
  }

  function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (char) => {
      const entities: Record<string, string> = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      };

      return entities[char];
    });
  }

  function getPosition(): number {
    if (!currentMedia) return 0;

    let position = localPosition;

    if (currentMedia.playing) {
      position += Date.now() - mediaSyncAt;
    }

    return Math.min(
      Math.max(0, position),
      Math.max(0, currentMedia.duration_ms)
    );
  }

  // ОБНОВЛЕНИЕ ПРОГРЕССА

  function updateProgressUI() {
    if (!currentMedia || isScrubbing || seekBusy) return;

    const slider = mediaPanel.querySelector<HTMLInputElement>(
      ".di-media-seek"
    );

    const times = mediaPanel.querySelectorAll<HTMLSpanElement>(
      ".di-media-times span"
    );

    if (!slider || !times.length) return;

    const duration = Math.max(0, currentMedia.duration_ms);
    const position = getPosition();

    const progress = duration > 0
      ? (position / duration) * 100
      : 0;

    slider.value = String(position);
    slider.style.setProperty("--progress", `${progress}%`);

    times[0].textContent = formatTime(position);
    times[1].textContent = formatTime(duration);
  }

  // PLAY / PAUSE

  function updatePlayButton(playing: boolean) {
    const button = mediaPanel.querySelector<HTMLButtonElement>(
      '[data-action="toggle"]'
    );

    if (!button) return;

    button.setAttribute(
      "aria-label",
      playing ? "Пауза" : "Воспроизвести"
    );

    button.innerHTML = playing
      ? `
        <svg viewBox="0 0 24 24">
          <path d="M8 5h3v14H8z"/>
          <path d="M15 5h3v14h-3z"/>
        </svg>
      `
      : `
        <svg viewBox="0 0 24 24">
          <path d="m8 5 12 7-12 7z"/>
        </svg>
      `;
  }

  // ОТОБРАЖЕНИЕ МЕДИА

  function renderMedia(media: MediaState | null) {
    if (!media) {
      currentMedia = null;
      localPosition = 0;
      mediaSyncAt = 0;
      lastTrackKey = "";

      mediaPanel.innerHTML = `
        <div class="di-media-empty">
          <svg viewBox="0 0 24 24">
            <path d="M9 18V5l12-2v13"/>
            <circle cx="6" cy="18" r="3"/>
            <circle cx="18" cy="16" r="3"/>
          </svg>
          <span>Ничего не играет</span>
        </div>
      `;

      return;
    }

    const trackKey = [
      media.title,
      media.artist,
      media.source,
      media.duration_ms,
      media.cover_url
    ].join("|");

    const now = Date.now();

    // Если это тот же трек, не пересоздаём HTML
    if (trackKey === lastTrackKey && currentMedia) {
      const oldPlaying = currentMedia.playing;

      // Сначала вычисляем текущую локальную позицию
      const estimatedPosition = getPosition();

      // Не сбрасываем прогресс на устаревшую позицию Rust.
      // Синхронизируемся только при паузе или изменении состояния.
      if (!media.playing || !oldPlaying) {
        localPosition = media.position_ms;
      } else {
        // Серверная позиция используется только как проверка.
        // Небольшая разница не вызывает скачков слайдера.
        const difference = Math.abs(
          media.position_ms - estimatedPosition
        );

        if (difference > 3000) {
          localPosition = estimatedPosition;
        } else {
          localPosition = estimatedPosition;
        }
      }

      currentMedia = media;
      mediaSyncAt = now;

      updatePlayButton(media.playing);
      updateProgressUI();

      return;
    }

    // Новый трек

    lastTrackKey = trackKey;
    currentMedia = media;

    localPosition = Math.max(0, media.position_ms);
    mediaSyncAt = now;

    const title = escapeHtml(media.title || "Без названия");

    const artist = escapeHtml(
      media.artist || media.source || "Неизвестный исполнитель"
    );

    const duration = Math.max(0, media.duration_ms);

    const position = Math.min(
      Math.max(0, localPosition),
      duration || localPosition
    );

    const progress = duration > 0
      ? (position / duration) * 100
      : 0;

    const cover = media.cover_url
      ? `
        <img
          src="${escapeHtml(media.cover_url)}"
          alt="Обложка"
          class="di-media-cover-img"
        >
      `
      : `
        <div class="di-media-placeholder">
          <svg viewBox="0 0 24 24">
            <path d="M9 18V5l12-2v13"/>
            <circle cx="6" cy="18" r="3"/>
            <circle cx="18" cy="16" r="3"/>
          </svg>
        </div>
      `;

    mediaPanel.innerHTML = `
      <div class="di-media">

        <div class="di-media-cover">
          ${cover}
        </div>

        <div class="di-media-info">

          <div class="di-media-title" title="${title}">
            ${title}
          </div>

          <div class="di-media-artist" title="${artist}">
            ${artist}
          </div>

          <div class="di-media-progress">

            <input
              class="di-media-seek"
              type="range"
              min="0"
              max="${duration}"
              value="${position}"
              step="100"
              style="--progress: ${progress}%"
              ${duration <= 0 ? "disabled" : ""}
            >

            <div class="di-media-times">
              <span>${formatTime(position)}</span>
              <span>${formatTime(duration)}</span>
            </div>

          </div>

          <div class="di-media-controls">

            <button
              class="di-media-control"
              data-action="previous"
              aria-label="Предыдущий трек"
            >
              <svg viewBox="0 0 24 24">
                <path d="M6 5v14"/>
                <path d="m19 5-10 7 10 7z"/>
              </svg>
            </button>

            <button
              class="di-media-control di-play-btn"
              data-action="toggle"
              aria-label="${media.playing ? "Пауза" : "Воспроизвести"}"
            >
              ${
                media.playing
                  ? `
                    <svg viewBox="0 0 24 24">
                      <path d="M8 5h3v14H8z"/>
                      <path d="M15 5h3v14h-3z"/>
                    </svg>
                  `
                  : `
                    <svg viewBox="0 0 24 24">
                      <path d="m8 5 12 7-12 7z"/>
                    </svg>
                  `
              }
            </button>

            <button
              class="di-media-control"
              data-action="next"
              aria-label="Следующий трек"
            >
              <svg viewBox="0 0 24 24">
                <path d="M18 5v14"/>
                <path d="m5 5 10 7-10 7z"/>
              </svg>
            </button>

          </div>
        </div>
      </div>
    `;

    const coverImage = mediaPanel.querySelector<HTMLImageElement>(
      ".di-media-cover-img"
    );

    if (coverImage) {
      coverImage.addEventListener("error", () => {
        const container = coverImage.parentElement;
        if (!container) return;

        container.innerHTML = `
          <div class="di-media-placeholder">
            <svg viewBox="0 0 24 24">
              <path d="M9 18V5l12-2v13"/>
              <circle cx="6" cy="18" r="3"/>
              <circle cx="18" cy="16" r="3"/>
            </svg>
          </div>
        `;
      }, { once: true });
    }
  }

  // ПОЛУЧЕНИЕ СОСТОЯНИЯ

  async function refreshMedia() {
    if (mediaBusy || seekBusy || isScrubbing) return;

    mediaBusy = true;

    try {
      const media = await invoke<MediaState | null>(
        "get_media_state"
      );

      renderMedia(media);
    } catch (error) {
      console.error(
        "Не удалось получить состояние медиаплеера:",
        error
      );
    } finally {
      mediaBusy = false;
    }
  }

  // КНОПКИ УПРАВЛЕНИЯ

  mediaPanel.addEventListener("click", async (event) => {
    const target = event.target as HTMLElement;

    const button = target.closest<HTMLButtonElement>(
      "[data-action]"
    );

    if (!button || button.disabled) return;

    event.stopPropagation();

    const action = button.dataset.action;
    if (!action) return;

    button.disabled = true;

    try {
      await invoke("media_control", { action });

      await new Promise((resolve) => setTimeout(resolve, 200));

      await refreshMedia();
    } catch (error) {
      console.error("Ошибка управления медиаплеером:", error);
    } finally {
      button.disabled = false;
    }
  });

  // ПЕРЕМОТКА

  mediaPanel.addEventListener("pointerdown", (event) => {
    const target = event.target as HTMLInputElement;

    if (target.classList.contains("di-media-seek")) {
      isScrubbing = true;
    }
  });

  mediaPanel.addEventListener("input", (event) => {
    const target = event.target as HTMLInputElement;

    if (!target.classList.contains("di-media-seek")) return;

    const position = Number(target.value);
    const duration = Number(target.max);

    const progress = duration > 0
      ? (position / duration) * 100
      : 0;

    target.style.setProperty("--progress", `${progress}%`);

    const times = mediaPanel.querySelectorAll<HTMLSpanElement>(
      ".di-media-times span"
    );

    if (times.length) {
      times[0].textContent = formatTime(position);
    }
  });

  mediaPanel.addEventListener("pointerup", () => {
    // Не снимаем isScrubbing здесь: change отправит seek.
    // Если пользователь отменил перемотку, блокировка снимется
    // через короткую задержку.
    window.setTimeout(() => {
      if (!seekBusy) {
        isScrubbing = false;
      }
    }, 100);
  });

  mediaPanel.addEventListener("pointercancel", () => {
    isScrubbing = false;
  });

  mediaPanel.addEventListener("change", async (event) => {
    const target = event.target as HTMLInputElement;

    if (!target.classList.contains("di-media-seek")) return;

    const positionMs = Number(target.value);

    seekBusy = true;
    isScrubbing = true;

    // Сразу обновляем локальную позицию
    localPosition = positionMs;
    mediaSyncAt = Date.now();

    if (currentMedia) {
      currentMedia.position_ms = positionMs;
    }

    try {
      await invoke("media_seek", { positionMs });
    } catch (error) {
      console.error("Не удалось перемотать:", error);
    } finally {
      seekBusy = false;
      isScrubbing = false;

      await refreshMedia();
    }
  });

  // ТАЙМЕРЫ

  refreshMedia();

  const mediaTimer = window.setInterval(
    refreshMedia,
    1500
  );

  const progressTimer = window.setInterval(
    updateProgressUI,
    100
  );

  // РАСКРЫТИЕ / СВОРАЧИВАНИЕ

  let resizeBusy = false;

  async function setExpanded() {
    if (
      resizeBusy ||
      island.classList.contains("open")
    ) return;

    resizeBusy = true;

    try {
      await invoke("resize_island", {
        width: EXPANDED.w,
        height: EXPANDED.h,
      });

      island.classList.add("open");

      requestAnimationFrame(moveThumb);
    } catch (error) {
      console.error("Не удалось раскрыть островок:", error);
    } finally {
      resizeBusy = false;
    }
  }

  async function setCollapsed() {
    if (
      resizeBusy ||
      !island.classList.contains("open")
    ) return;

    resizeBusy = true;

    try {
      island.classList.remove("open");

      await new Promise((resolve) =>
        setTimeout(resolve, 380)
      );

      await invoke("resize_island", {
        width: COLLAPSED.w,
        height: COLLAPSED.h,
      });
    } catch (error) {
      console.error("Не удалось свернуть островок:", error);
    } finally {
      resizeBusy = false;
    }
  }

  // СОБЫТИЯ ОСТРОВКА

  island.querySelectorAll("button, input").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
    });
  });

  island.addEventListener("click", (e) => {
    if (!island.classList.contains("open")) {
      e.stopPropagation();
      setExpanded();
    }
  });

  function handleDocumentClick(e: MouseEvent) {
    if (!island.contains(e.target as Node)) {
      setCollapsed();
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (
      e.key === "Escape" &&
      island.classList.contains("open")
    ) {
      e.preventDefault();
      setCollapsed();
    }
  }

  document.addEventListener("click", handleDocumentClick);
  window.addEventListener("keydown", handleKeydown);

  // ИНИЦИАЛИЗАЦИЯ

  requestAnimationFrame(() => {
    moveThumb();

    invoke("resize_island", {
      width: COLLAPSED.w,
      height: COLLAPSED.h,
    });
  });

  // УДАЛЕНИЕ СОБЫТИЙ

  return {
    island,
    segmented,

    destroy() {
      window.clearInterval(clockTimer);
      window.clearInterval(mediaTimer);
      window.clearInterval(progressTimer);

      document.removeEventListener(
        "click",
        handleDocumentClick
      );

      window.removeEventListener(
        "keydown",
        handleKeydown
      );
    },
  };
}
