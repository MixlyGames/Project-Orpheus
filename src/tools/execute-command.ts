import { invoke } from "@tauri-apps/api/core";
import type { ToolDef } from "./types";
import type { ToolKind } from "../llm";

const TITLES: Record<string, string> = {
  launch_app: "Запуск приложения",
  run_shell: "Выполнение команды",
  open_file: "Открытие файла",
  run_file: "Запуск EXE",
  delete_file: "Удаление файла",
  move_file: "Перемещение файла",
  copy_file: "Копирование файла",
  list_processes: "Список процессов",
  kill_process: "Завершение процесса",
};

function buildDetail(operation: string, args: Record<string, unknown>): string | undefined {
  const a = args as Record<string, unknown>;
  if (operation === "launch_app" && typeof a.app_name === "string") return a.app_name;
  if (operation === "run_shell" && typeof a.app_name === "string") return a.app_name;
  if (operation === "kill_process") {
    if (typeof a.process === "string") return a.process;
    if (typeof a.app_name === "string") return a.app_name;
  }
  if (typeof a.path === "string") {
    return typeof a.root === "string" ? `${a.root}\\${a.path}` : a.path;
  }
  return undefined;
}

export const executeCommandTool: ToolDef = {
  name: "execute_command",
  description:
    "Универсальная команда для управления ЛОКАЛЬНЫМ компьютером. " +
    "Используй для: запуска приложений, выполнения cmd/powershell команд " +
    "(systeminfo, ipconfig, dir, tasklist, get-process и т.п.), " +
    "файловых операций (удалить, переместить, скопировать, открыть), " +
    "управления процессами. " +
    "НЕ используй для поиска в интернете — для этого есть web_search. " +
    "Операции: launch_app, run_shell, open_file, run_file, delete_file, " +
    "move_file, copy_file, list_processes, kill_process. " +
    "Для run_shell команду клади в app_name. " +
    "Для launch_app имя приложения — в app_name, аргументы — в arguments_json. " +
    "Для файловых операций путь — в path, целевой путь для move/copy — в target. " +
    "Для kill_process PID или имя — в process.",

  parameters: {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: [
          "launch_app",
          "run_shell",
          "open_file",
          "run_file",
          "delete_file",
          "move_file",
          "copy_file",
          "list_processes",
          "kill_process",
        ],
        description: "Что сделать.",
      },
      path: {
        type: "string",
        description:
          "Путь к файлу (относительно выбранной папки). Для open_file, run_file, delete_file, move_file, copy_file.",
      },
      root: {
        type: "string",
        description:
          "Подпапка внутри профиля пользователя: Desktop, Documents, Downloads и т.п. Необязательно.",
      },
      app_name: {
        type: "string",
        description:
          "Имя приложения (для launch_app), команда (для run_shell), или имя процесса (для kill_process).",
      },
      arguments_json: {
        type: "string",
        description:
          'JSON-массив аргументов для launch_app, например ["--new-window"].',
      },
      target: {
        type: "string",
        description:
          "Целевой путь для move_file и copy_file (относительно выбранной папки).",
      },
      process: {
        type: "string",
        description:
          "PID или имя процесса для kill_process. Если не указан — берётся app_name.",
      },
    },
    required: ["operation"],
  },

  async run(args, { signal, onStep }) {
    if (signal.aborted) {
      throw new DOMException("Действие отменено.", "AbortError");
    }

    const operation = typeof args.operation === "string" ? args.operation : "";
    if (!operation) {
      return "Ошибка: не указана операция.";
    }

    const id = crypto.randomUUID();
    const kind = operation as ToolKind;
    const title = TITLES[operation] ?? "Действие";
    const detail = buildDetail(operation, args as Record<string, unknown>);

    onStep?.({
      id,
      kind,
      status: "running",
      title,
      detail,
      sources: [],
    });

    try {
      const result = await invoke<string>("execute_command", {
        operation,
        path: typeof args.path === "string" ? args.path : null,
        root: typeof args.root === "string" ? args.root : null,
        appName: typeof args.app_name === "string" ? args.app_name : null,
        argumentsJson:
          typeof args.arguments_json === "string" ? args.arguments_json : null,
        target: typeof args.target === "string" ? args.target : null,
        process: typeof args.process === "string" ? args.process : null,
      });

      if (signal.aborted) {
        throw new DOMException("Действие отменено.", "AbortError");
      }

      onStep?.({
        id,
        kind,
        status: "done",
        title,
        detail,
        sources: [],
      });

      return result;
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }

      const reason = error instanceof Error ? error.message : String(error);

      onStep?.({
        id,
        kind,
        status: "failed",
        title,
        detail,
        sources: [],
        reason,
      });

      return `Не удалось выполнить действие: ${reason}`;
    }
  },
};