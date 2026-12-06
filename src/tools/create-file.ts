import { invoke } from "@tauri-apps/api/core";
import { log } from "../log";
import type { ToolDef } from "./types";

const MAX_CONTENT_BYTES = 256 * 1024;

export const createFileTool: ToolDef = {
  name: "create_file",
  description:
    "Создаёт новый текстовый файл. Доступны три папки: `Desktop` (Рабочий стол), `Orpheus` (Документы\\Orpheus), " +
    "`Downloads` (Загрузки). Если файл с таким путём уже есть — вернёт ошибку (перезаписи нет). " +
    "Путь указывай относительный, например `notes/todo.md`.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Относительный путь файла, например `notes/todo.md`." },
      content: { type: "string", description: "Содержимое файла (UTF-8, не больше 256 КБ)." },
      root: {
        type: "string",
        enum: ["Desktop", "Orpheus", "Downloads"],
        description: "В какую папку писать. По умолчанию `Desktop`.",
      },
    },
    required: ["path", "content"],
  },

  async run(args, { signal, onStep }) {
    const path = typeof args.path === "string" ? args.path.trim() : "";
    const content = typeof args.content === "string" ? args.content : "";
    const root = typeof args.root === "string" && args.root.trim() !== "" ? args.root.trim() : undefined;
    if (path === "") return "Ошибка инструмента: не указан параметр path.";
    if (content.length > MAX_CONTENT_BYTES) {
      return `Ошибка инструмента: слишком большой файл (${content.length} байт, предел ${MAX_CONTENT_BYTES}).`;
    }

    const id = crypto.randomUUID();
    const fail = (reason: string): string => {
      onStep?.({
        id,
        kind: "create_file",
        status: "failed",
        title: "Создание файла",
        detail: path,
        sources: [],
        reason,
      });
      return `Ошибка инструмента: ${reason}.`;
    };
    onStep?.({ id, kind: "create_file", status: "running", title: "Создание файла", detail: path, sources: [] });

    if (signal.aborted) throw new DOMException("Создание файла отменено.", "AbortError");

    try {
      const saved = await invoke<string>("create_file", { path, content, root });
      if (signal.aborted) throw new DOMException("Создание файла отменено.", "AbortError");
      log("system", "info", `Создан файл: ${saved}`);
      onStep?.({
        id,
        kind: "create_file",
        status: "done",
        title: "Создание файла",
        detail: saved,
        sources: [],
      });
      return `Файл создан: ${saved}`;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      log("system", "warn", "Не удалось создать файл.", String(err));
      return fail(String(err instanceof Error ? err.message : err));
    }
  },
};