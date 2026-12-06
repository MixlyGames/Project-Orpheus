// Sidecar с Playwright: ОДИН общий браузер для всех моделей приложения (Gemini, потом Орфея, Claude, Grok и т.д.).
// Модели про Playwright ничего не знают: они зовут инструменты из src/tools, те идут в src/browser/client.ts,
// клиент через Rust (src-tauri/src/browser.rs) шлёт сюда строки JSON.
//
// Протокол: одна строка JSON на сообщение, stdin и stdout.
//   запрос:  {"id": 1, "method": "page.text", "params": {"url": "https://example.com"}}
//   ответ:   {"id": 1, "ok": true, "result": {...}}  или  {"id": 1, "ok": false, "error": {"code": "timeout", "message": "..."}}
//   событие: {"event": "captcha", "state": "waiting" | "solved" | "failed"}  (без id)
//
// Методы: ping, page.html, page.text, close.
//
// Браузер: установленный в системе Edge или Chrome (скачивать ничего не нужно), иначе Chromium от Playwright,
// если он был установлен отдельно. Профиль постоянный (ORPHEUS_BROWSER_PROFILE), поэтому cookies и решённая
// капча сохраняются между запусками.
//
// Капча: по умолчанию браузер работает без окна. Если страница просит капчу, он тут же открывается с окном на
// той же странице, ты решаешь её сам, и поиск продолжается. Капчу скрипт НЕ обходит и сам не решает.
//
// Безопасность: открываются только http и https, адреса локальной сети и localhost блокируются (в том числе
// для картинок и скриптов на странице, и после редиректов). Модель получает текст страницы как данные.

import dns from "node:dns/promises";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { chromium } from "playwright-core";

const PROFILE_DIR = process.env.ORPHEUS_BROWSER_PROFILE || path.join(process.cwd(), ".browser-profile");
/** Порядок: системные Edge и Chrome, потом Chromium от Playwright (undefined). */
const CHANNELS = ["msedge", "chrome", undefined];
// Явный выбор пользователя: если задан ORPHEUS_BROWSER_CHANNEL, пробуем сначала его,
// потом обычный порядок (на случай, если выбранного браузера нет в системе).
const WANTED_CHANNEL = process.env.ORPHEUS_BROWSER_CHANNEL;
// Явный выбор = только он, без отката. Если его нет в системе — честная ошибка no_browser.
const LAUNCH_ORDER = WANTED_CHANNEL
  ? [WANTED_CHANNEL === "chromium" ? undefined : WANTED_CHANNEL]
  : CHANNELS;

const NAV_TIMEOUT_MS = 20_000;
const SELECTOR_TIMEOUT_MS = 8_000;
const IDLE_CLOSE_MS = 3 * 60_000;
const DEFAULT_HUMAN_MS = 120_000;
const MAX_HTML_CHARS = 2_000_000;
const DEFAULT_TEXT_CHARS = 12_000;
const MAX_TEXT_CHARS = 40_000;
/** Без окна экономим трафик и время: картинки, видео и шрифты не грузим. С окном (капча) грузим всё. */
const LIGHT_BLOCKED_TYPES = new Set(["image", "media", "font"]);

const log = (...args) => console.error("[browser]", ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

class CodedError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
process.stdout.on("error", () => process.exit(0)); // приложение закрылось

// ---------- Защита от доступа к локальной сети ----------

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === "::" || v === "::1") return true;
    if (v.startsWith("::ffff:")) {
      const rest = v.slice(7);
      return net.isIPv4(rest) ? isPrivateIp(rest) : true; // в шестнадцатеричной записи не разбираем: блокируем
    }
    return /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  }
  return true; // не похоже на адрес: на всякий случай блокируем
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa"];
const hostCache = new Map(); // хост -> { blocked, at }
const HOST_CACHE_MS = 60_000;

async function isBlockedHost(rawHost) {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host)) return isPrivateIp(host);
  if (host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return true;

  const cached = hostCache.get(host);
  if (cached && Date.now() - cached.at < HOST_CACHE_MS) return cached.blocked;
  let blocked = false;
  try {
    const records = await dns.lookup(host, { all: true });
    blocked = records.some((r) => isPrivateIp(r.address));
  } catch {
    blocked = false; // не резолвится: страница всё равно не откроется
  }
  hostCache.set(host, { blocked, at: Date.now() });
  return blocked;
}

async function assertPublicUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new CodedError("bad_request", "некорректный адрес");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new CodedError("blocked_url", "только http и https");
  if (await isBlockedHost(url.hostname)) throw new CodedError("blocked_url", "адрес локальной сети");
}

// ---------- Браузер ----------

let context = null;
let visible = false;
let usedChannel = null;
let idleTimer = null;
let closing = false;

async function routeGuard(route, isVisible) {
  const request = route.request();
  try {
    const url = new URL(request.url());
    if (url.protocol === "http:" || url.protocol === "https:") {
      if (await isBlockedHost(url.hostname)) return await route.abort("blockedbyclient");
      if (!isVisible && LIGHT_BLOCKED_TYPES.has(request.resourceType())) return await route.abort();
    }
  } catch {
    return await route.abort().catch(() => {});
  }
  return await route.continue().catch(() => {});
}

async function launch(wantVisible) {
  let lastError;
  for (const channel of LAUNCH_ORDER) {
    try {
      const created = await chromium.launchPersistentContext(PROFILE_DIR, {
        channel,
        headless: !wantVisible,
        locale: "ru-RU",
        viewport: wantVisible ? null : { width: 1280, height: 900 },
        serviceWorkers: "block",
        acceptDownloads: false,
        args: ["--no-first-run", "--no-default-browser-check"],
      });
      await created.route("**/*", (route) => routeGuard(route, wantVisible));
      created.on("close", () => {
        if (context === created) {
          context = null;
          visible = false;
        }
      });
      usedChannel = channel ?? "chromium";
      log("браузер запущен:", usedChannel, wantVisible ? "(с окном)" : "(без окна)");
      return created;
    } catch (err) {
      lastError = err;
    }
  }
  throw new CodedError("no_browser", String(lastError?.message ?? lastError).split("\n")[0]);
}

async function closeContext() {
  clearTimeout(idleTimer);
  const old = context;
  context = null;
  visible = false;
  if (old) await old.close().catch(() => {});
}

async function getContext(wantVisible) {
  clearTimeout(idleTimer);
  if (context && visible === wantVisible) return context;
  if (context) await closeContext();
  context = await launch(wantVisible);
  visible = wantVisible;
  return context;
}

function touchIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => void closeContext(), IDLE_CLOSE_MS);
  idleTimer.unref?.();
}

// ---------- Капча ----------

const CHALLENGE_URL = /\/sorry\/index|\/captcha|\/challenge|\/anomaly/i;
const CHALLENGE_TITLE = /just a moment|attention required|один момент|проверка безопасности/i;
const CHALLENGE_TEXT =
  /verify you are (a )?human|are you a robot|unusual traffic|bots use duckduckgo|select all squares|подтвердите,? что вы не робот|нестандартный трафик|подозрительный трафик/i;

/** Похожа ли страница на проверку «вы не робот». При сбое проверки считаем, что да (страница ещё грузится). */
async function hasChallenge(page) {
  try {
    if (CHALLENGE_URL.test(page.url())) return true;
    if (CHALLENGE_TITLE.test(await page.title())) return true;
    return await page.evaluate((textPattern) => {
      const frame = document.querySelector(
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], ' +
          '#challenge-form, #captcha-form, .anomaly-modal__modal, [name="g-recaptcha-response"]',
      );
      if (frame) return true;
      const text = (document.body?.innerText ?? "").slice(0, 3000);
      return new RegExp(textPattern, "i").test(text);
    }, CHALLENGE_TEXT.source);
  } catch {
    return true;
  }
}

async function waitForSolved(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (closing) throw new CodedError("sidecar_exit");
    if (page.isClosed()) throw new CodedError("captcha_closed");
    if (!(await hasChallenge(page))) return;
    await sleep(1000);
  }
  throw new CodedError("captcha_timeout");
}

// ---------- Загрузка страницы ----------

async function settle(page, waitFor) {
  if (waitFor) await page.waitForSelector(waitFor, { timeout: SELECTOR_TIMEOUT_MS }).catch(() => {});
  else await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
}

/** Открывает страницу, при необходимости проводит через капчу, отдаёт её в fn и закрывает. */
async function withPage(opts, fn) {
  await assertPublicUrl(opts.url);
  let wantVisible = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctx = await getContext(wantVisible);
    const page = await ctx.newPage();
    try {
      await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });

      let challenged = await hasChallenge(page);
      if (!challenged) {
        await settle(page, opts.waitFor);
        challenged = await hasChallenge(page);
      }

      if (challenged) {
        if (!opts.interactive) throw new CodedError("captcha");
        if (!wantVisible) {
          wantVisible = true; // повторяем то же самое, но уже в окне
          continue;
        }
        send({ event: "captcha", state: "waiting" });
        await page.bringToFront().catch(() => {});
        try {
          await waitForSolved(page, opts.humanTimeoutMs);
        } catch (err) {
          send({ event: "captcha", state: "failed" });
          throw err;
        }
        send({ event: "captcha", state: "solved" });
        await settle(page, opts.waitFor);
      }

      await assertPublicUrl(page.url()); // после редиректов
      return await fn(page);
    } finally {
      await page.close().catch(() => {});
      if (visible) await closeContext(); // окно с капчей больше не нужно, дальше работаем без окна
    }
  }
  throw new CodedError("captcha");
}

function readOpts(params) {
  const url = typeof params.url === "string" ? params.url.trim() : "";
  if (url === "" || url.length > 2000) throw new CodedError("bad_request", "не указан адрес");
  return {
    url,
    waitFor: typeof params.waitFor === "string" && params.waitFor !== "" ? params.waitFor.slice(0, 200) : undefined,
    interactive: params.interactive !== false,
    humanTimeoutMs: clamp(Number(params.humanTimeoutMs) || DEFAULT_HUMAN_MS, 10_000, 300_000),
  };
}

// ---------- Методы ----------

const methods = {
  async ping() {
    return { ok: true, browser: usedChannel, visible };
  },

  async "page.html"(params) {
    const opts = readOpts(params);
    return await withPage(opts, async (page) => {
      const html = await page.content();
      return { url: page.url(), title: await page.title(), html: html.slice(0, MAX_HTML_CHARS) };
    });
  },

  async "page.text"(params) {
    const opts = readOpts(params);
    const maxChars = clamp(Number(params.maxChars) || DEFAULT_TEXT_CHARS, 500, MAX_TEXT_CHARS);
    return await withPage(opts, async (page) => {
      const raw = await page.evaluate(() => {
        // Страница одноразовая: чистим её прямо на месте, чтобы innerText сохранил переносы строк.
        document
          .querySelectorAll("script,style,noscript,template,svg,nav,footer,aside,iframe,[aria-hidden=true],[hidden]")
          .forEach((el) => el.remove());
        const root = document.querySelector("article, main, [role=main]") ?? document.body;
        return root?.innerText ?? "";
      });
      const text = raw
        .replace(/[ \t\u00a0]+/g, " ")
        .replace(/ ?\n ?/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return {
        url: page.url(),
        title: await page.title(),
        text: text.slice(0, maxChars),
        truncated: text.length > maxChars,
      };
    });
  },

  async close() {
    await closeContext();
    return { ok: true };
  },
};

// ---------- Очередь и главный цикл ----------

/** Запросы идут по одному: профиль браузера общий, и параллельные окна только мешали бы друг другу. */
let chain = Promise.resolve();
function enqueue(job) {
  const run = chain.then(job, job);
  chain = run.catch(() => {});
  return run;
}

function toCode(err) {
  if (err && typeof err.code === "string" && /^[a-z_]+$/.test(err.code)) return err.code;
  const message = String(err?.message ?? err);
  if (err?.name === "TimeoutError") return "timeout";
  if (/ERR_BLOCKED_BY_CLIENT/.test(message)) return "blocked_url";
  if (/net::ERR_|NS_ERROR/.test(message)) return "nav_failed";
  if (/has been closed|Target (page|context|browser)/i.test(message)) return "browser_closed";
  return "internal";
}

async function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    log("не JSON:", line.slice(0, 100));
    return;
  }
  const { id, method } = request;
  const params = request.params && typeof request.params === "object" ? request.params : {};
  const fn = methods[method];
  if (id === undefined) return;
  if (!fn) {
    send({ id, ok: false, error: { code: "bad_request", message: `нет метода ${method}` } });
    return;
  }
  try {
    const result = method === "ping" ? await fn(params) : await enqueue(() => fn(params));
    send({ id, ok: true, result });
  } catch (err) {
    log(method, "ошибка:", err?.message ?? err);
    send({ id, ok: false, error: { code: toCode(err), message: String(err?.message ?? err).split("\n")[0] } });
  } finally {
    if (method !== "ping") touchIdle();
  }
}

async function shutdown() {
  if (closing) return;
  closing = true;
  await Promise.race([chain, sleep(3000)]);
  await closeContext();
  process.exit(0);
}

process.on("unhandledRejection", (err) => log("необработанная ошибка:", err));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => void handle(line));
rl.on("close", () => void shutdown()); // приложение закрылось: закрываем и браузер
