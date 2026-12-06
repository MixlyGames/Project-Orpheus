import { invoke } from "@tauri-apps/api/core";
import { log } from "../log";
import type { ToolDef } from "./types";

const MAX_READ_BYTES = 256 * 1024;

export const readFileTool: ToolDef = {
  name: "read_file",
  description:
    "Читает текстовый файл. Доступны три папки: `Desktop` (Рабочий стол), `Orpheus` (Документы\\Orpheus), " +
    "`Downloads` (Загрузки). Путь относительный, например `notes/todo.md`. " +
    "Бинарные файлы и файлы больше 256 КБ не читаются.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Относительный путь файла, например `notes/todo.md`." },
      root: {
        type: "string",
        enum: ["Desktop", "Orpheus", "Downloads"],
        description: "Откуда читать. По умолчанию `Desktop`.",
      },
    },
    required: ["path"],
  },

  async run(args, { signal, onStep }) {
    const path = typeof args.path === "string" ? args.path.trim() : "";
    const root = typeof args.root === "string" && args.root.trim() !== "" ? args.root.trim() : undefined;
    if (path === "") return "Ошибка инструмента: не указан параметр path.";

    const id = crypto.randomUUID();
    const fail = (reason: string): string => {
      onStep?.({
        id,
        kind: "read_file",
        status: "failed",
        title: "Чтение файла",
        detail: path,
        sources: [],
        reason,
      });
      return `Ошибка инструмента: ${reason}.`;
    };
    onStep?.({ id, kind: "read_file", status: "running", title: "Чтение файла", detail: path, sources: [] });

    if (signal.aborted) throw new DOMException("Чтение файла отменено.", "AbortError");

    try {
      const text = await invoke<string>("read_file", { path, root });
      if (signal.aborted) throw new DOMException("Чтение файла отменено.", "AbortError");
      if (text.length > MAX_READ_BYTES) {
        return fail(`файл слишком большой: ${text.length} байт`);
      }
      log("system", "info", `Прочитан файл: ${path}`);
      onStep?.({
        id,
        kind: "read_file",
        status: "done",
        title: "Чтение файла",
        detail: path,
        sources: [],
      });
      return `Содержимое ${path}:\n${text}`;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      log("system", "warn", "Не удалось прочитать файл.", String(err));
      return fail(String(err instanceof Error ? err.message : err));
    }
  },
};