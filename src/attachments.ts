// Вложения к сообщениям чата: картинки и текстовые файлы.
//
// Картинки уменьшаются до MAX_IMAGE_SIDE по длинной стороне и пережимаются в WebP: меньше трафика,
// токенов и памяти, а модели такого размера хватает с запасом. Текст читается как UTF-8, а если не
// вышло — как Windows-1251 (старые русские .txt), чтобы кириллица не превратилась в кракозябры.
//
// Содержимое живёт только в текущем разговоре: при сохранении чатов (store.ts) от вложений остаются
// имя и тип, сами байты отбрасываются, иначе localStorage быстро переполнится.

export interface ImageAttachment {
  kind: "image";
  name: string;
  mime: string;
  /** base64 без префикса data:. Нет после перезапуска (не сохраняется). */
  data?: string;
  size: number;
  width?: number;
  height?: number;
}

export interface TextAttachment {
  kind: "text";
  name: string;
  /** Содержимое. Нет после перезапуска (не сохраняется). */
  text?: string;
  size: number;
}

export type Attachment = ImageAttachment | TextAttachment;

/** Ошибка, которую можно показать человеку как есть. */
export class AttachmentError extends Error {}

/** Сколько файлов можно приложить к одному сообщению. */
export const MAX_FILES = 6;
/** Длинная сторона картинки после уменьшения, px. */
const MAX_IMAGE_SIDE = 1536;
/** Больше этого исходную картинку даже не открываем (байты). */
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
/** Больше этого текстовый файл не берём (байты): иначе один файл съест весь контекст модели. */
const MAX_TEXT_BYTES = 512 * 1024;
/** Качество WebP после пережатия. */
const WEBP_QUALITY = 0.85;

/** Расширения, которые читаем как текст. */
const TEXT_EXT = [
  ".txt", ".md", ".markdown", ".json", ".csv", ".tsv", ".log", ".xml", ".yaml", ".yml", ".toml", ".ini",
  ".html", ".css", ".js", ".ts", ".tsx", ".jsx", ".py", ".rs", ".cs", ".cpp", ".c", ".h", ".java", ".kt",
  ".go", ".lua", ".sh", ".ps1", ".bat", ".sql",
];

/** Что принимает кнопка-скрепка (атрибут accept). */
export const ACCEPT = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", ...TEXT_EXT].join(",");

function ext(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i).toLowerCase();
}

export function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") && file.type !== "image/svg+xml";
}

export function isTextFile(file: File): boolean {
  return TEXT_EXT.includes(ext(file.name)) || file.type.startsWith("text/");
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} МБ`;
  return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

async function readImage(file: File): Promise<ImageAttachment> {
  if (file.size > MAX_IMAGE_BYTES) {
    throw new AttachmentError(`«${file.name}» слишком большая (${formatBytes(file.size)}), предел ${formatBytes(MAX_IMAGE_BYTES)}.`);
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new AttachmentError(`Не получилось открыть картинку «${file.name}».`);
  }
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext("2d");
  if (!g) {
    bitmap.close();
    throw new AttachmentError("Не удалось обработать картинку: нет 2D-холста.");
  }
  g.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", WEBP_QUALITY));
  canvas.width = canvas.height = 0; // отпускаем память холста сразу
  if (!blob) throw new AttachmentError(`Не получилось пережать «${file.name}».`);
  return {
    kind: "image",
    name: file.name || "картинка.webp",
    mime: "image/webp",
    data: toBase64(await blob.arrayBuffer()),
    size: blob.size,
    width,
    height,
  };
}

function decodeText(buf: ArrayBuffer): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    text = new TextDecoder("windows-1251").decode(buf); // старые русские файлы
  }
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
}

async function readText(file: File): Promise<TextAttachment> {
  if (file.size > MAX_TEXT_BYTES) {
    throw new AttachmentError(`«${file.name}» слишком большой (${formatBytes(file.size)}), предел ${formatBytes(MAX_TEXT_BYTES)}.`);
  }
  const text = decodeText(await file.arrayBuffer());
  if (text.includes("\u0000")) throw new AttachmentError(`«${file.name}» не похож на текстовый файл.`);
  return { kind: "text", name: file.name, text, size: file.size };
}

/** Файл → вложение. Бросает AttachmentError с понятным текстом, если файл не подходит. */
export async function readAttachment(file: File): Promise<Attachment> {
  if (isImageFile(file)) return readImage(file);
  if (isTextFile(file)) return readText(file);
  const e = ext(file.name) || file.type || "без расширения";
  throw new AttachmentError(`Формат «${e}» пока не поддерживается (файл «${file.name}»). Можно картинки и текстовые файлы.`);
}

/** Картинка для показа в интерфейсе (data URL), или null, если содержимого уже нет. */
export function imageUrl(a: ImageAttachment): string | null {
  return a.data ? `data:${a.mime};base64,${a.data}` : null;
}

/** Для сохранения чатов: только имя и тип, без содержимого. */
export function stripAttachment(a: Attachment): Attachment {
  return a.kind === "image"
    ? { kind: "image", name: a.name, mime: a.mime, size: a.size, width: a.width, height: a.height }
    : { kind: "text", name: a.name, size: a.size };
}

/**
 * Текстовые вложения одним блоком для моделей, которые понимают только текст (и для текстовой части
 * сообщения у остальных). Пустая строка, если текстовых вложений нет.
 */
export function textAttachmentsBlock(list: readonly Attachment[] | undefined): string {
  if (!list?.length) return "";
  const parts: string[] = [];
  for (const a of list) {
    if (a.kind !== "text") continue;
    parts.push(
      a.text === undefined
        ? `[Файл «${a.name}» был приложен раньше, его содержимое больше недоступно.]`
        : `Файл «${a.name}»:\n\`\`\`\n${a.text}\n\`\`\``,
    );
  }
  return parts.join("\n\n");
}

/** Пометки о картинках, которые модель не увидит (их содержимого уже нет или модель их не принимает). */
export function missingImagesNote(list: readonly Attachment[] | undefined, reason: "gone" | "unsupported"): string {
  const names = (list ?? []).filter((a): a is ImageAttachment => a.kind === "image" && (reason === "unsupported" || !a.data)).map((a) => `«${a.name}»`);
  if (!names.length) return "";
  return reason === "gone"
    ? `[Картинки ${names.join(", ")} были приложены раньше, их больше нет.]`
    : `[К сообщению приложены картинки ${names.join(", ")}, но этот собеседник не умеет их смотреть.]`;
}
