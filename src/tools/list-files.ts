import { invoke } from "@tauri-apps/api/core";
import { log } from "../log";
import type { ToolDef } from "./types";

type FileEntry = { name: string; size: number; is_dir: boolean };

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export const listFilesTool: ToolDef = {
  name: "list_files",
  description:
    "Показывает содержимое папки в профиле пользователя (без рекурсии, только верхний уровень). " +
    "`root` — подпапка профиля: `Desktop` (Рабочий стол), `Documents` (Документы), `Downloads` (Загрузки), " +
    "`Pictures`, `Videos`, `Music` и т.п. Без `root` — корень профиля. " +
    "Используй, когда не знаешь точное имя файла, прежде чем вызывать read_file.",
  parameters: {
    type: "object",
    properties: {
      root: {
        type: "string",
        description: "Подпапка профиля, например `Desktop`. По умолчанию — корень профиля.",
      },
    },
    required: [],
  },

  async run(args, { signal, onStep }) {
    const root = typeof args.root === "string" && args.root.trim() !== "" ? args.root.trim() : undefined;

    const id = crypto.randomUUID();
    const label = root ?? "профиль";
    const fail = (reason: string): string => {
      onStep?.({
        id,
        kind: "read_file",
        status: "failed",
        title: "Просмотр папки",
        detail: label,
        sources: [],
        reason,
      });
      return `Ошибка инструмента: ${reason}.`;
    };
    onStep?.({ id, kind: "read_file", status: "running", title: "Просмотр папки", detail: label, sources: [] });

    if (signal.aborted) throw new DOMException("Просмотр папки отменён.", "AbortError");

    try {
      const entries = await invoke<FileEntry[]>("list_files", { root });
      if (signal.aborted) throw new DOMException("Просмотр папки отменён.", "AbortError");

      if (entries.length === 0) {
        onStep?.({ id, kind: "read_file", status: "done", title: "Просмотр папки", detail: label, sources: [] });
        return `Папка «${label}» пуста.`;
      }

      const lines = entries.map((e) =>
        e.is_dir ? `[папка] ${e.name}` : `${e.name} (${humanSize(e.size)})`,
      );
      log("system", "info", `Просмотр папки «${label}»: элементов ${entries.length}.`);
      onStep?.({ id, kind: "read_file", status: "done", title: "Просмотр папки", detail: label, sources: [] });
      return `Содержимое папки «${label}»:\n${lines.join("\n")}`;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      log("system", "warn", "Не удалось прочитать папку.", String(err));
      return fail(String(err instanceof Error ? err.message : err));
    }
  },
};