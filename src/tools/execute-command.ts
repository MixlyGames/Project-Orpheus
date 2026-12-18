
import { invoke } from "@tauri-apps/api/core";
import type { ToolDef } from "./types";
import type { ToolKind } from "../llm";

const TITLES: Record<string, string> = {
  launch_app: "Запуск приложения",
  open_url: "Открытие ссылки",
  open_file: "Открытие файла",
  open_folder: "Открытие папки",
  get_system_info: "Информация о системе",
  get_cpu_usage: "Загрузка процессора",
  get_memory_info: "Информация о памяти",
  get_disk_info: "Информация о дисках",
  get_network_info: "Информация о сети",
  list_processes: "Список процессов",
  move_file: "Перемещение файла",
  copy_file: "Копирование файла",
};

function buildDetail(
  operation: string,
  args: Record<string, unknown>,
): string | undefined {
  if (operation === "launch_app" && typeof args.app_name === "string") {
    return args.app_name;
  }

  if (operation === "open_url" && typeof args.app_name === "string") {
    return args.app_name;
  }

  if (typeof args.path === "string") {
    return typeof args.root === "string"
      ? `${args.root}\\${args.path}`
      : args.path;
  }

  return undefined;
}

export const executeCommandTool: ToolDef = {
  name: "execute_command",

  description:
    "Инструмент управления локальным компьютером Windows. " +
    "Поддерживаемые операции: " +
    "launch_app — запуск установленного приложения; " +
    "open_url — открытие HTTP/HTTPS ссылки в браузере; " +
    "open_file — открытие файла; " +
    "open_folder — открытие папки; " +
    "get_system_info — сведения о Windows и компьютере; " +
    "get_cpu_usage — загрузка процессора; " +
    "get_memory_info — сведения о памяти; " +
    "get_disk_info — сведения о дисках; " +
    "get_network_info — сведения о сетевых адаптерах; " +
    "list_processes — список процессов; " +
    "move_file и copy_file — перемещение и копирование отдельных файлов " +
    "внутри профиля пользователя. " +
    "Произвольные команды терминала, PowerShell и cmd НЕ поддерживаются. " +
    "Удаление файлов, запуск произвольных EXE из профиля и принудительное " +
    "завершение процессов отключены. " +
    "Для запуска приложения используй app_name. " +
    "Для открытия ссылки также используй app_name. " +
    "Для файловых операций используй path и root. " +
    "Для перемещения и копирования укажи target.",

  parameters: {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: [
          "launch_app",
          "open_url",
          "open_file",
          "open_folder",
          "get_system_info",
          "get_cpu_usage",
          "get_memory_info",
          "get_disk_info",
          "get_network_info",
          "list_processes",
          "move_file",
          "copy_file",
        ],
        description: "Конкретное действие, которое нужно выполнить.",
      },

      path: {
        type: "string",
        description: "Относительный путь к файлу или папке.",
      },

      root: {
        type: "string",
        description:
          "Папка внутри профиля пользователя, например Desktop, Documents или Downloads.",
      },

      app_name: {
        type: "string",
        description:
          "Имя установленного приложения для launch_app или HTTP/HTTPS ссылка для open_url.",
      },

      arguments_json: {
        type: "string",
        description:
          "Необязательный JSON-массив аргументов запуска приложения.",
      },

      target: {
        type: "string",
        description:
          "Относительный целевой путь для move_file и copy_file.",
      },
    },

    required: ["operation"],
  },

  async run(args, { signal, onStep }) {
    if (signal.aborted) {
      throw new DOMException("Действие отменено.", "AbortError");
    }

    const operation =
      typeof args.operation === "string" ? args.operation : "";

    if (!operation) {
      return "Ошибка: не указана операция.";
    }

    const id = crypto.randomUUID();
    const kind = operation as ToolKind;
    const title = TITLES[operation] ?? "Действие";
    const detail = buildDetail(
      operation,
      args as Record<string, unknown>,
    );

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
        appName:
          typeof args.app_name === "string" ? args.app_name : null,
        argumentsJson:
          typeof args.arguments_json === "string"
            ? args.arguments_json
            : null,
        target:
          typeof args.target === "string" ? args.target : null,
        process: null,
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
      if (
        error instanceof DOMException &&
        error.name === "AbortError"
      ) {
        throw error;
      }

      const reason =
        error instanceof Error ? error.message : String(error);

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
