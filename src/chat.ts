import "./chat.css";
import {
  normalizeTrace,
  providerFor,
  ProviderError,
  type ChatMessage,
  type ToolStep,
} from "./llm";
import { getSettings, updateSettings, onSettings, type ThinkingLevel } from "./settings";
import { describeError, log } from "./log";
import { createTraceBlock, type TraceBlock } from "./trace";
import * as store from "./store";
import { enableShell, initShell, onView, refreshProfile, showView, type ShellHooks } from "./shell";
import { initRail } from "./rail";
import { renderMarkdown } from "./markdown";
import { attachmentsView, initAttachments } from "./attach-ui";
import { setToolApprovalHandler } from "./tools/registry";
import type { ToolApprovalRequest } from "./tools/types";
import { mountDropdown } from "./ui/dropdown";
import { createTTSStream } from "./tts/stream";

// ---------- Элементы ----------

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} не найден в index.html`);
  return el as T;
}

const stage = document.querySelector<HTMLElement>(".stage");
const app = byId<HTMLElement>("app");
const chatEl = byId<HTMLElement>("chat");

const emptyTitle = byId<HTMLElement>("empty-title");
const emptySub = byId<HTMLElement>("empty-sub");
const scroller = byId<HTMLElement>("scroller");
const thread = byId<HTMLElement>("thread");
const input = byId<HTMLTextAreaElement>("composer-input");
const sendBtn = byId<HTMLButtonElement>("send");
const thinkingControl = byId<HTMLElement>("thinking-control");
const thinkingRange = byId<HTMLInputElement>("thinking-level");
const thinkingCurrent = byId<HTMLElement>("thinking-current");
const thinkingWarning = byId<HTMLElement>("thinking-warning");
const thinkingToggle = byId<HTMLButtonElement>("thinking-toggle");
const thinkingPanel = byId<HTMLElement>("thinking-panel");

// ---------- Thinking Level ----------

const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "normal",
  "high",
  "xhigh",
  "persistent",
];

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  normal: "Normal",
  high: "High",
  xhigh: "XHigh",
  persistent: "Persistent",
};

function renderThinkingLevel(level: ThinkingLevel): void {
  const index = THINKING_LEVELS.indexOf(level);
  const safeIndex = index < 0 ? 0 : index;

  thinkingRange.value = String(safeIndex);
  thinkingRange.setAttribute("aria-valuetext", THINKING_LABELS[level]);

  thinkingCurrent.textContent = THINKING_LABELS[level];
  thinkingControl.dataset.level = level;

  thinkingControl.style.setProperty(
    "--thinking-progress",
    `${(safeIndex / 3) * 100}%`,
  );

  thinkingWarning.hidden = level !== "persistent";
}

// Закрытие панели
function closeThinkingPanel(): void {
  thinkingToggle.setAttribute("aria-expanded", "false");
}

// Открытие и закрытие по кнопке
thinkingToggle.addEventListener("click", () => {
  const isOpen = thinkingToggle.getAttribute("aria-expanded") === "true";

  thinkingToggle.setAttribute("aria-expanded", String(!isOpen));
});

// Закрытие при клике за пределами Thinking Control
document.addEventListener("click", (event) => {
  const target = event.target;

  if (!(target instanceof Node)) return;

  if (!thinkingControl.contains(target)) {
    closeThinkingPanel();
  }
});

// Закрытие при начале ввода текста
input.addEventListener("input", () => {
  closeThinkingPanel();
});

// Закрытие клавишей Escape
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeThinkingPanel();
  }
});

// Изменение уровня размышления
thinkingRange.addEventListener("input", () => {
  const index = Math.max(0, Math.min(3, Number(thinkingRange.value)));

  updateSettings({
    thinkingLevel: THINKING_LEVELS[index],
  });
});

// Обновление интерфейса при изменении настроек
onSettings((settings) => {
  renderThinkingLevel(settings.thinkingLevel);
});

renderThinkingLevel(getSettings().thinkingLevel);


// Скрепка: кнопка, полоска превью, вставка из буфера и перетаскивание (src/attach-ui.ts).
const attach = initAttachments({ chatEl, input, onChange: () => updateUi() });

const accessOptions = [
  {
    id: "safe",
    label: "Безопасный",
    sub: "Подтверждение действий",
  },
  {
    id: "restricted",
    label: "Ограниченный",
    sub: "Автоматически — поиск и чтение страниц",
  },
  {
    id: "expanded",
    label: "Расширенный",
    sub: "Автоматически — инструменты чтения",
  },
  {
    id: "brave",
    label: "Полный доступ",
    sub: "Brave Mode — без запросов подтверждения",
  },
];

type AccessLevel = (typeof accessOptions)[number]["id"];

let accessLevel: AccessLevel = "safe";

try {
  const saved = localStorage.getItem("orpheus.access.level");
  if (accessOptions.some((option) => option.id === saved)) {
    accessLevel = saved as AccessLevel;
  }
} catch {
  // Остаёмся в безопасном режиме.
}

const accessHost = document.createElement("div");
accessHost.className = "tool-access-dropdown tool-access-dropdown--chat";

const accessDropdown = mountDropdown(accessHost, {
  ariaLabel: "Режим доступа Орфеи",
  options: accessOptions,
  value: accessLevel,
  onChange: (id) => {
    accessLevel = id as AccessLevel;
    accessHost.dataset.mode = accessLevel;

    try {
      localStorage.setItem("orpheus.access.level", accessLevel);
    } catch {
      // Настройка действует до перезапуска.
    }
  },
});

accessHost.dataset.mode = accessLevel;

byId<HTMLButtonElement>("attach-btn").after(accessHost);


function createApprovalElement(
  tag: string,
  className: string,
  text?: string,
): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;

  if (text !== undefined) element.textContent = text;

  return element;
}

// Разрешения «до конца чата» хранятся только в памяти.
const approvedInThisChat = new Set<string>();

const approvalCard = createApprovalElement("section", "tool-approval-card");
approvalCard.setAttribute("aria-label", "Запрос разрешения на действие");

const approvalHeader = createApprovalElement("div", "tool-approval-header");

const approvalHeaderIcon = createApprovalElement(
  "span",
  "tool-approval-header-icon",
  "⌘",
);

const approvalHeaderLabel = createApprovalElement(
  "span",
  "tool-approval-header-label",
  "Действие",
);

approvalHeader.append(approvalHeaderIcon, approvalHeaderLabel);

const approvalActionTitle = createApprovalElement(
  "div",
  "tool-approval-action-title",
);

const approvalPayload = document.createElement("pre");
approvalPayload.className = "tool-approval-payload";

const approvalActions = createApprovalElement(
  "div",
  "tool-approval-actions",
);

const approvalReject = createApprovalElement(
  "button",
  "tool-approval-reject",
  "Отклонить",
) as HTMLButtonElement;
approvalReject.type = "button";

const approvalSplit = createApprovalElement(
  "div",
  "tool-approval-split",
);

const approvalApprove = createApprovalElement(
  "button",
  "tool-approval-approve",
  "Разрешить один раз",
) as HTMLButtonElement;
approvalApprove.type = "button";

const approvalMenuToggle = createApprovalElement(
  "button",
  "tool-approval-menu-toggle",
  "⌄",
) as HTMLButtonElement;
approvalMenuToggle.type = "button";
approvalMenuToggle.setAttribute("aria-label", "Другие варианты разрешения");
approvalMenuToggle.setAttribute("aria-expanded", "false");

const approvalMenu = createApprovalElement(
  "div",
  "tool-approval-menu",
);
approvalMenu.hidden = true;

const approvalChatOption = createApprovalElement(
  "button",
  "tool-approval-menu-option",
  "Разрешить в этом чате",
) as HTMLButtonElement;
approvalChatOption.type = "button";

approvalMenu.append(approvalChatOption);
approvalSplit.append(approvalApprove, approvalMenuToggle, approvalMenu);
approvalActions.append(approvalReject, approvalSplit);

const approvalWhy = document.createElement("details");
approvalWhy.className = "tool-approval-why";

const approvalWhySummary = document.createElement("summary");
approvalWhySummary.textContent = "Почему Орфея спрашивает?";

const approvalWhyText = createApprovalElement(
  "p",
  "tool-approval-why-text",
);

approvalWhy.append(approvalWhySummary, approvalWhyText);

approvalCard.append(
  approvalHeader,
  approvalActionTitle,
  approvalPayload,
  approvalActions,
  approvalWhy,
);

let closeApprovalMenu = (): void => {};

function setApprovalMenuOpen(open: boolean): void {
  approvalMenu.hidden = !open;
  approvalMenuToggle.setAttribute("aria-expanded", String(open));
}

closeApprovalMenu = () => setApprovalMenuOpen(false);

approvalMenuToggle.addEventListener("click", () => {
  setApprovalMenuOpen(approvalMenu.hidden !== false);
});

type ApprovalChoice = "once" | "chat";

function requestToolApproval(
  request: ToolApprovalRequest,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) {
    return Promise.reject(
      new DOMException("Действие отменено.", "AbortError"),
    );
  }

  // Brave Mode убирает только диалог подтверждения.
  // Ограничения самих инструментов и Rust-команд остаются в силе.
  if (accessLevel === "brave") {
    return Promise.resolve(true);
  }

  if (approvedInThisChat.has(request.toolName)) {
    return Promise.resolve(true);
  }

  const readOnlyTools = [
    "web_search",
    "read_page",
    "read_file",
    "list_files",
  ];

  if (
    accessLevel === "restricted" &&
    ["web_search", "read_page"].includes(request.toolName)
  ) {
    return Promise.resolve(true);
  }

  if (
    accessLevel === "expanded" &&
    readOnlyTools.includes(request.toolName)
  ) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve, reject) => {
    let settled = false;

    const finish = (approved: boolean, choice: ApprovalChoice = "once") => {
      if (settled) return;
      settled = true;

      signal.removeEventListener("abort", onAbort);
      approvalCard.remove();
      closeApprovalMenu();

      if (approved && choice === "chat") {
        approvedInThisChat.add(request.toolName);
      }

      resolve(approved);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;

      signal.removeEventListener("abort", onAbort);
      approvalCard.remove();
      closeApprovalMenu();

      reject(
        new DOMException("Действие отменено.", "AbortError"),
      );
    };

    approvalActionTitle.textContent =
      `Выполнить инструмент: ${request.toolName}`;

    approvalPayload.textContent = JSON.stringify(
      request.args,
      null,
      2,
    );

    approvalWhyText.textContent =
      request.intent.trim() ||
      "Модель не предоставила объяснение. Проверь название инструмента и параметры действия перед разрешением.";

    approvalReject.onclick = () => finish(false);
    approvalApprove.onclick = () => finish(true);
    approvalChatOption.onclick = () => finish(true, "chat");

    signal.addEventListener("abort", onAbort, { once: true });

    closeApprovalMenu();
    approvalWhy.open = false;

    thread.append(approvalCard);
    approvalCard.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
    });

    approvalApprove.focus();
  });
}


// ---------- Состояние ----------

export type ChatHooks = ShellHooks;

let hooks: ChatHooks = { getNickname: () => "", getAbout: () => "", onEditProfile: () => {} };
let controller: AbortController | null = null;

function makeTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 40 ? `${oneLine.slice(0, 40)}…` : oneLine;
}

// ---------- Приветствие на стартовом экране ----------

const SUBTITLES = [
  "О чём поговорим?",
  "С чего начнём?",
  "Работаем или прокрастинируем?",
  "Что сегодня ломаем и чиним?",
  "Есть идея или будем искать?",
  "Один маленький фикс на пять минут?",
  "Кодим, болтаем или залипаем на звёзды?",
  "Дедлайн горит или пока только тлеет?",
  "Что у тебя на уме?",
  "Я тут. Рассказывай.",
];

const GREETINGS = {
  night: ["Доброй ночи", "Опять не спится", "Ночная смена"],
  morning: ["Доброе утро", "Утро доброе", "С пробуждением"],
  day: ["Добрый день", "Привет", "Рада видеть"],
  evening: ["Добрый вечер", "Привет", "Вечер в хату"],
};

function pick<T>(items: T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

function dayPart(): string {
  const h = new Date().getHours();
  if (h < 5) return pick(GREETINGS.night);
  if (h < 12) return pick(GREETINGS.morning);
  if (h < 18) return pick(GREETINGS.day);
  return pick(GREETINGS.evening);
}

function refreshGreeting(): void {
  const nick = hooks.getNickname().trim();
  emptyTitle.textContent = nick ? `${dayPart()}, ${nick}` : dayPart();
  emptySub.textContent = SUBTITLES[Math.floor(Math.random() * SUBTITLES.length)];
}

// ---------- Сообщения ----------

type MessageView = {
  root: HTMLElement;
  setText: (text: string) => void;
  setStreaming: (on: boolean) => void;
  setTrace: (steps: readonly ToolStep[], ms?: number) => void;
  collapseTrace: () => void;
};

function typingDots(): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "typing";
  wrap.setAttribute("aria-label", "Орфея пишет");
  for (let i = 0; i < 3; i++) wrap.append(document.createElement("i"));
  return wrap;
}

function appendMessage(m: ChatMessage, animate: boolean): MessageView {
  const root = document.createElement("div");
  root.className = `msg ${m.role === "user" ? "msg-user" : "msg-bot"}`;
  if (!animate) root.classList.add("no-anim");

  let trace: TraceBlock | null = null; // лента шагов инструментов есть только у ответов модели

  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (m.role === "assistant") renderMarkdown(bubble, m.content);
  else bubble.textContent = m.content;

  if (m.role === "user") {
    const files = attachmentsView(m.attachments);
    if (files) {
      root.classList.add("has-attachments"); // вложения над пузырём, а не в ряд с ним (chat.css)
      root.append(files);
    }
    if (m.content || !files) root.append(bubble); // только файлы без текста: пустой пузырь не нужен
  } else {
    const ava = document.createElement("span");
    ava.className = "spark";
    ava.setAttribute("aria-hidden", "true");
    // Четырёхконечная звезда: вверх, вниз, влево, вправо.
    ava.innerHTML =
      '<svg viewBox="0 0 24 24"><path d="M12 2C12.8 8.2 15.8 11.2 22 12C15.8 12.8 12.8 15.8 12 22C11.2 15.8 8.2 12.8 2 12C8.2 11.2 11.2 8.2 12 2Z" /></svg>';

    const body = document.createElement("div");
    body.className = "body";

    const actions = document.createElement("div");
    actions.className = "msg-actions";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "mini-btn";
    copy.textContent = "Копировать";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(m.content);
        copy.textContent = "Скопировано";
      } catch {
        copy.textContent = "Не вышло";
      }
      window.setTimeout(() => (copy.textContent = "Копировать"), 1500);
    });
    actions.append(copy);

    trace = createTraceBlock();
    body.append(trace.el, bubble, actions);
    root.append(ava, body);
  }

  thread.append(root);

  // Сохранённое сообщение: показываем ленту шагов уже свёрнутой.
  if (trace && m.role === "assistant") {
    const saved = normalizeTrace(m.trace);
    if (saved.length > 0) {
      trace.update(saved, m.traceMs);
      trace.collapse();
    }
  }

  // Ответы ИИ рисуем как Markdown, но не чаще раза за кадр: при стриме куски приходят очень часто.
  let pending: string | null = null;
  let frame = 0;

  return {
    root,
    setText(text) {
      if (m.role !== "assistant") {
        bubble.textContent = text;
        return;
      }
      pending = text;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (pending !== null) renderMarkdown(bubble, pending);
        pending = null;
      });
    },
    setTrace(steps, ms) {
      trace?.update(steps, ms);
    },
    collapseTrace() {
      trace?.collapse();
    },
    setStreaming(on) {
      root.classList.toggle("is-streaming", on);
      if (on && !bubble.textContent) bubble.replaceChildren(typingDots());
    },
  };
}

function isNearBottom(): boolean {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140;
}

function scrollToBottom(smooth = false): void {
  scroller.scrollTo({
    top: scroller.scrollHeight,
    behavior: smooth ? "smooth" : "auto",
  });
}

function renderThread(): void {
  thread.replaceChildren();
  const chat = store.getActive();

  let shown = 0;
  for (const m of chat?.messages ?? []) {
    // Пустой ответ ассистента: оборванная генерация, её не показываем.
    if (m.role === "assistant" && !m.content) continue;
    appendMessage(m, false);
    shown++;
  }
  chatEl.classList.toggle("is-empty", shown === 0);
  if (shown === 0) refreshGreeting();
  scrollToBottom();
}

// Открытый чат сменился (из истории, «Новый чат», удаление): перерисовываем.
store.subscribe((e) => {
  if (e !== "active") return;

  approvedInThisChat.clear();
  closeApprovalMenu();
  accessDropdown.close();

  stop();
  renderThread();
});

// ---------- Ввод и отправка ----------

function autosize(): void {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
}

function updateUi(): void {
  const streaming = controller !== null;
  sendBtn.classList.toggle("is-stop", streaming);
  sendBtn.setAttribute("aria-label", streaming ? "Остановить" : "Отправить");
  sendBtn.disabled = !streaming && ((input.value.trim() === "" && !attach.hasAny()) || attach.isBusy());
}

function stop(): void {
  controller?.abort();
}

async function send(raw: string): Promise<void> {
  const text = raw.trim();
  const files = attach.getReady();
  // Можно отправить только файлы без текста, но не пока они ещё читаются или сжимаются.
  if ((!text && files.length === 0) || controller || attach.isBusy()) return;

  // Новый чат создаём только с первым сообщением, пустых чатов не копится.
  const chat = store.getActive() ?? store.createChat(makeTitle(text || files[0].name));

  const userMsg: ChatMessage = { role: "user", content: text };
  if (files.length > 0) userMsg.attachments = files;
  const reply: ChatMessage = { role: "assistant", content: "" };
  chat.messages.push(userMsg, reply);

  input.value = "";
  autosize();
  attach.clear(); // файлы уже лежат в сообщении, полоску над полем очищаем

  chatEl.classList.remove("is-empty");
  appendMessage(userMsg, true);
  const bot = appendMessage(reply, true);
  bot.setStreaming(true);
  scrollToBottom(true);
  store.commit(chat);

  const ctrl = new AbortController();
  controller = ctrl;
  updateUi();

  const ttsStream = createTTSStream(ctrl.signal);

  // Тексты прошлых ошибок модели не отправляем: это не её реплики.
  const ERROR_MARK = "⚠️ Ошибка: ";
  const history = chat.messages
    .slice(0, -1)
    .map((m) => (m.role === "assistant" ? { ...m, content: m.content.split(ERROR_MARK)[0].trim() } : m))
    .filter((m) => m.role !== "assistant" || m.content !== "");

  // Сторож зависшего ответа, чтобы чат не застревал навсегда. Пока работает инструмент, не считаем.
  let idleTimer = 0;
  let timedOut = false;
  const armIdle = (): void => {
    window.clearTimeout(idleTimer);
    if (stepStarted.size > 0) return;
    idleTimer = window.setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, 120_000);
  };
  const provider = providerFor(getSettings().provider);
  const startedAt = performance.now();
  log(
    "chat",
    "info",
    `Отправлено сообщение (${text.length} симв.), отвечает: ${provider.name}.`,
    `Реплик в истории, включая новую: ${history.length}`,
  );

  // Шаги инструментов: добавляем или обновляем по id, считаем время работы.
  const stepStarted = new Map<string, number>();
  const onStep = (step: ToolStep): void => {
    const stick = isNearBottom();
    const trace = (reply.trace ??= []);
    const i = trace.findIndex((s) => s.id === step.id);
    if (i >= 0) trace[i] = step;
    else trace.push(step);

    const now = performance.now();
    if (step.status === "running") stepStarted.set(step.id, now);
    else {
      reply.traceMs = (reply.traceMs ?? 0) + (now - (stepStarted.get(step.id) ?? now));
      stepStarted.delete(step.id);
    }
    armIdle();

    bot.setTrace(trace, reply.traceMs);
    if (stick) scrollToBottom();
  };

  try {
    armIdle();
    for await (const chunk of provider.stream(history, ctrl.signal, onStep)) {
      armIdle();
      const stick = isNearBottom();
      if (!reply.content) bot.collapseTrace(); // ответ пошёл: ленту сворачиваем
      reply.content += chunk;
      ttsStream?.push(chunk);
      bot.setText(reply.content);
      if (stick) scrollToBottom();
    }
    const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
    log("chat", "info", `Ответ получен: ${reply.content.length} симв. за ${seconds} с.`);
    // Дожидаемся, пока очередь TTS озвучит оставшиеся фразы.
    if (ttsStream) {
      try {
        await ttsStream.finish();
      } catch (error) {
        if (!ctrl.signal.aborted) {
          log(
            "chat",
            "warn",
            "Ошибка потоковой озвучки.",
            describeError(error),
          );
        }
      }
    }
  } catch (err) {
    ttsStream?.cancel();
    const aborted = err instanceof DOMException && err.name === "AbortError";
    if (aborted && !timedOut) {
      log("chat", "info", "Ответ остановлен пользователем.");
    } else {
      console.warn("Orpheus: ошибка провайдера", err);
      const reason = timedOut
        ? "Модель слишком долго не отвечает. Проверь интернет и попробуй ещё раз."
        : err instanceof ProviderError
          ? err.message
          : "Не удалось получить ответ.";
      log("chat", "error", reason, describeError(err));
      // Ошибку видно и после частичного ответа.
      reply.content += `${reply.content ? "\n\n" : ""}${ERROR_MARK}${reason}`;
      bot.setText(reply.content);
    }
  } finally {
    window.clearTimeout(idleTimer);
    controller = null;
    bot.setStreaming(false);
    if (!reply.content) {
      // Остановили до первого символа: убираем пустой ответ.
      chat.messages = chat.messages.filter((m) => m !== reply);
      bot.root.remove();
    }
    store.commit(chat);
    updateUi();
    if (document.body.classList.contains("is-chat")) input.focus({ preventScroll: true });
  }
}

// ---------- События ----------

input.addEventListener("input", () => {
  autosize();
  updateUi();
});

input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!controller) void send(input.value);
  }
});

sendBtn.addEventListener("click", () => {
  if (controller) stop();
  else void send(input.value);
});

// Вернулись в раздел «Чат»: ставим курсор в поле ввода.
onView((v) => {
  if (v !== "chat") return;
  window.setTimeout(() => {
    if (document.body.classList.contains("is-chat")) input.focus({ preventScroll: true });
  }, 450);
});

// ---------- Публичный API ----------

export function initChat(h: ChatHooks): void {
  hooks = h;

  setToolApprovalHandler(requestToolApproval);

  initShell(h);
  initRail();
  renderThread();
  updateUi();
}

export function openChat(): void {
  refreshProfile();
  if (!store.getActive()) refreshGreeting();
  document.body.classList.add("is-chat");
  app.inert = false;
  app.setAttribute("aria-hidden", "false");
  enableShell(true);
  if (stage) stage.inert = true;
  window.setTimeout(() => {
    if (document.body.classList.contains("is-chat")) {
      // Возвращаемся в раздел, где были; в чате сразу можно печатать.
      if (chatEl.closest(".view")?.classList.contains("is-active")) {
        input.focus({ preventScroll: true });
      }
    }
  }, 700);
}

export function closeChat(): void {
  document.body.classList.remove("is-chat");
  app.inert = true;
  app.setAttribute("aria-hidden", "true");
  enableShell(false);
  if (stage) stage.inert = false;
}

// Для кнопок из других разделов.
export { showView };