// Масштаб интерфейса от размера окна. В окне обычного размера всё как раньше (коэффициент 1),
// на большом мониторе и в полноэкранном режиме интерфейс плавно растёт, а не тонет в пустоте.
//
// Результат пишется в CSS-переменную --ui-scale на <html>. Пока ею пользуется только стартовый экран
// пустого чата (`.empty`, `.chips`, `.composer-wrap` в chat.css: `zoom: var(--ui-scale, 1)`).
// Ленту сообщений не масштабируем: текст там уже читается, а крупнее он выглядит неуместно.

/** Ширина и высота окна, до которых масштаб равен 1. Это размер окна по умолчанию (tauri.conf.json). */
const BASE_W = 1100;
const BASE_H = 720;
/** Потолок: на очень больших экранах дальше не растём, иначе текст превращается в плакат. */
const MAX_SCALE = 1.12;

function compute(): number {
  // Берём меньшее из отношений: широкое, но низкое окно не должно раздувать интерфейс по ширине.
  const raw = Math.min(window.innerWidth / BASE_W, window.innerHeight / BASE_H);
  const clamped = Math.min(MAX_SCALE, Math.max(1, raw));
  return Math.round(clamped * 100) / 100;
}

let current = 0;

function apply(): void {
  const next = compute();
  if (next === current) return;
  current = next;
  document.documentElement.style.setProperty("--ui-scale", String(next));
}

/** Ставит масштаб сразу и обновляет его при изменении размера окна. */
export function initUiScale(): void {
  apply();
  let frame = 0;
  window.addEventListener("resize", () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      apply();
    });
  });
}
