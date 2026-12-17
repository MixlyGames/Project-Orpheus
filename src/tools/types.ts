// Общий слой инструментов для облачных провайдеров (аналог @tool из tools.py у Орфеи).
// Инструмент описывается один раз: имя, описание для модели, параметры и функция запуска.
// Под формат конкретного провайдера (Gemini, OpenAI-совместимые и т.д.) его переводит адаптер провайдера.
//
// Орфея (Qwen) этим слоем не пользуется: у неё свои инструменты на стороне сервера.

import type { ToolStep } from "../llm";

/** Что инструмент получает при запуске. */
export interface ToolContext {
  signal: AbortSignal;
  /** Показать шаг в ленте над ответом (поиск, файлы, чтение страниц). Можно вызывать много раз с одним id. */
  onStep?: (step: ToolStep) => void;
}

export interface ToolParam {
  type: "string" | "number" | "boolean";
  description: string;
  enum?: string[];
}

export interface ToolDef {
  /** Имя для модели: латиница, цифры и подчёркивание. */
  name: string;
  /** Когда и зачем вызывать. По этому тексту модель решает, нужен ли ей инструмент. */
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, ToolParam>;
    required: string[];
  };
  /**
   * Выполняет инструмент и возвращает текст для модели.
   * Ошибки возвращай текстом («Ошибка инструмента: …»), а не бросай: модель должна честно сказать о сбое.
   * Бросать можно только отмену пользователем (AbortError), её ловит провайдер.
   */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export interface ToolApprovalRequest {
  toolName: string;
  description: string;
  intent: string;
  args: Record<string, unknown>;
}