// Реестр инструментов для облачных провайдеров. Новый инструмент: написать ToolDef (как web-search.ts)
// и добавить его в ALL ниже. Провайдеры берут список через enabledTools() и ничего не знают о конкретных инструментах.

import type { ToolApprovalRequest, ToolContext, ToolDef } from "./types";
import { readPageTool } from "./read-page";
import { webSearchTool } from "./web-search";
import { createFileTool } from "./create-file";
import { readFileTool } from "./read-file";
import { listFilesTool } from "./list-files";
import { executeCommandTool } from "./execute-command";

const ALL: ToolDef[] = [
  webSearchTool,
  readPageTool,
  createFileTool,
  readFileTool,
  listFilesTool,
  executeCommandTool,
];

// Храним только отключённые: новый инструмент по умолчанию включён.
const DISABLED_KEY = "orpheus.tools.disabled";

function loadDisabled(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(DISABLED_KEY) ?? "[]") as unknown;
    return new Set(Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

/** Все известные инструменты (для настроек). */
export function allTools(): ToolDef[] {
  return ALL;
}

export function isToolEnabled(name: string): boolean {
  return !loadDisabled().has(name);
}

export function setToolEnabled(name: string, on: boolean): void {
  const disabled = loadDisabled();
  if (on) disabled.delete(name);
  else disabled.add(name);
  try {
    localStorage.setItem(DISABLED_KEY, JSON.stringify([...disabled]));
  } catch {
    // Не сохранилось: настройка подействует до перезапуска.
  }
}

/** Инструменты, которые сейчас можно отдавать модели. */
export function enabledTools(): ToolDef[] {
  const disabled = loadDisabled();
  return ALL.filter((t) => !disabled.has(t.name));
}

/**
 * Запускает инструмент по имени. Любые сбои возвращает текстом для модели; наружу уходит только отмена
 * пользователем (AbortError).
 */
type ToolApprovalHandler = (
  request: ToolApprovalRequest,
  signal: AbortSignal,
) => Promise<boolean>;

let approvalHandler: ToolApprovalHandler | null = null;

export function setToolApprovalHandler(handler: ToolApprovalHandler): void {
  approvalHandler = handler;
}

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const tool = enabledTools().find((t) => t.name === name);

  if (!tool) {
    return `Ошибка: инструмента «${name}» нет или он выключен.`;
  }

  const missing = tool.parameters.required.filter(
    (p) => args[p] === undefined || args[p] === "",
  );

  if (missing.length > 0) {
    return `Ошибка: не указан параметр ${missing.join(", ")}.`;
  }

  // intent — объяснение модели для интерфейса, а не аргумент самого инструмента.
  const intent =
    typeof args.intent === "string" ? args.intent.slice(0, 1000) : "";

  const { intent: _ignored, ...toolArgs } = args;

  try {
    if (ctx.signal.aborted) {
      throw new DOMException("Действие отменено.", "AbortError");
    }

    // Если интерфейс подтверждения не подключён — запрещаем выполнение.
    if (!approvalHandler) {
      return "Действие отменено: система подтверждения не подключена.";
    }

    const approved = await approvalHandler(
      {
        toolName: tool.name,
        description: tool.description,
        intent,
        args: toolArgs,
      },
      ctx.signal,
    );

    if (!approved) {
      return "Пользователь отклонил действие. Не пытайся выполнять его повторно без нового разрешения.";
    }

    if (ctx.signal.aborted) {
      throw new DOMException("Действие отменено.", "AbortError");
    }

    return await tool.run(toolArgs, ctx);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw err;
    }

    return `Ошибка инструмента: ${
      err instanceof Error ? err.message : "неизвестный сбой"
    }.`;
  }
}
