// Проверка sidecar без приложения: `npm run browser:test`.
// Запускает sidecar, проверяет браузер, чтение страницы, защиту от localhost и поиск DuckDuckGo.
// Если DuckDuckGo попросит капчу, откроется окно: реши её, как в приложении (ждёт до 2 минут).

import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawn(process.execPath, [path.join(here, "browser.mjs")], {
  env: { ...process.env, ORPHEUS_BROWSER_PROFILE: path.join(here, "..", ".browser-profile-test") },
  stdio: ["pipe", "pipe", "inherit"],
});

const waiting = new Map();
let nextId = 1;
readline.createInterface({ input: child.stdout }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.event) return console.log("   событие:", msg.event, msg.state);
  waiting.get(msg.id)?.(msg);
});

function call(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
}

function report(name, reply, describe) {
  if (reply.ok) console.log(`OK    ${name}: ${describe(reply.result)}`);
  else console.log(`FAIL  ${name}: ${reply.error.code} (${reply.error.message})`);
}

const started = Date.now();
report("ping", await call("ping"), (r) => `браузер ещё не запущен: ${r.browser ?? "нет"}`);

report("page.text example.com", await call("page.text", { url: "https://example.com" }), (r) =>
  `«${r.title}», ${r.text.length} симв., браузер запущен`,
);

const local = await call("page.text", { url: "http://127.0.0.1:1420" });
console.log(local.ok ? "FAIL  localhost открылся, защита не работает!" : `OK    localhost заблокирован: ${local.error.code}`);

const search = await call("page.html", {
  url: "https://html.duckduckgo.com/html/?q=playwright&kl=wt-wt",
  waitFor: ".result",
  humanTimeoutMs: 120000,
});
report("поиск DuckDuckGo", search, (r) => `${(r.html.match(/result__a/g) ?? []).length} результатов в HTML`);

console.log(`Готово за ${Math.round((Date.now() - started) / 1000)} с.`);
child.stdin.end();
