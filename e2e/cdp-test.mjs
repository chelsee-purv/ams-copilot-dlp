#!/usr/bin/env node
/**
 * Drive the harness page in a real browser over the Chrome DevTools Protocol and report what
 * reached the "Microsoft" side. Two modes:
 *   extension (default): the test-build extension is loaded in the browser.
 *   proxy: no extension; the browser reaches the harness through the Option 2 DLP proxy (PAC).
 *
 *   node e2e/cdp-test.mjs [--cdp http://127.0.0.1:9222] [--mode extension|proxy] [--shots <dir>]
 *
 * The browser must be started with --remote-debugging-port and have the harness page open.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { cdp: { type: "string", default: "http://127.0.0.1:9222" }, shots: { type: "string" }, mode: { type: "string", default: "extension" } } });
const proxyMode = values.mode === "proxy";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const targets = await (await fetch(`${values.cdp}/json/list`)).json();
const page = targets.find((t) => t.type === "page" && t.url.includes("copilot-harness"));
const worker = targets.find((t) => t.type === "service_worker" && t.url.endsWith("/src/background.js"));
if (!page) throw new Error("Harness page not open in the browser");
const port = new URL(values.cdp).port;
const wsUrl = (t) => t.webSocketDebuggerUrl.replace(/:\d+\//, `:${port}/`);

function connect(url) {
  const ws = new WebSocket(url);
  let id = 0;
  const waiting = new Map();
  const listeners = [];
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    } else listeners.forEach((l) => l(msg));
  };
  const ready = new Promise((r) => (ws.onopen = r));
  return {
    ready,
    on: (l) => listeners.push(l),
    send: (method, params = {}) => new Promise((resolve) => {
      const n = ++id;
      waiting.set(n, resolve);
      ws.send(JSON.stringify({ id: n, method, params }));
    }),
    close: () => ws.close(),
  };
}

const swLogs = [];
let sw = null;
if (worker) {
  sw = connect(wsUrl(worker));
  await sw.ready;
  sw.on((m) => {
    if (m.method === "Runtime.consoleAPICalled") swLogs.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
  });
  await sw.send("Runtime.enable");
}

const cdp = connect(wsUrl(page));
await cdp.ready;
const evaluate = async (expression) => (await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.result.value;

await cdp.send("Page.enable");
// Background tabs get their timers throttled (up to once a minute), which makes runs flaky.
await cdp.send("Page.bringToFront");
await cdp.send("Page.reload", { ignoreCache: true });
await sleep(4000);

const shotDir = values.shots;
if (shotDir) mkdirSync(shotDir, { recursive: true });
async function shot(name) {
  if (!shotDir) return;
  const { result } = await cdp.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(shotDir, `${name}.png`), Buffer.from(result.data, "base64"));
}

const status = await evaluate("document.getElementById('status').textContent");
console.log(`Connection: ${status}`);
// In proxy mode the marker is added upstream by the proxy, so the page never sees it; a connection
// at all proves it, because Gateway's protected-client policy refuses the harness hub without it.
const results = [proxyMode
  ? { test: "Hub connection allowed by Gateway (marker added by proxy)", pass: /connected/.test(status) && !/amsdlp=1/.test(status), detail: status }
  : { test: "Hub connection carries amsdlp=1 and is allowed", pass: /connected/.test(status) && /amsdlp=1/.test(status), detail: status }];

const cases = [
  { name: "clean", text: "What is the capital of France?", expectBlocked: false },
  { name: "ssn", text: "Summarize the account for SSN 078-05-1120", expectBlocked: true },
  { name: "continue", text: "What is the capital of Spain?", expectBlocked: false },
  { name: "card", text: "Charge card 4111 1111 1111 1111 exp 12/29", expectBlocked: true },
  { name: "aws-key", text: "Use key AKIAIOSFODNN7EXAMPLE secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", expectBlocked: true },
];

for (const c of cases) {
  const before = await evaluate("document.getElementById('log').children.length");
  const started = Date.now();
  await evaluate(`(() => { const q = document.getElementById('q'); q.value = ${JSON.stringify(c.text)}; document.querySelector('#f button').click(); })()`);
  let lines = [];
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    lines = await evaluate(`[...document.getElementById('log').children].slice(${before}).map(e => e.className + '|' + e.textContent)`);
    if (lines.some((l) => l.startsWith("err|") || (l.startsWith("bot|") && l !== "bot|…"))) break;
  }
  const ms = Date.now() - started;
  const reached = lines.some((l) => l.startsWith("bot|Harness received"));
  const errored = lines.some((l) => l.startsWith("err|"));
  const banner = await evaluate("[...document.body.children].some(e => e.shadowRoot === null && e.style.zIndex === '2147483647')");
  const pass = c.expectBlocked ? !reached && errored : reached && !errored;
  results.push({
    test: `${c.expectBlocked ? "Blocked" : "Allowed"}: "${c.text}"`,
    pass,
    detail: `${reached ? "reached server" : "NOT sent"}${errored ? ", Copilot error shown" : ""}${banner ? ", banner" : ""}, ${ms} ms`,
  });
  await shot(`${String(results.length - 1).padStart(2, "0")}-${c.name}`);
}

const connectionStill = await evaluate("document.getElementById('status').textContent");
results.push({ test: "Connection stayed open through blocks", pass: /connected/.test(connectionStill), detail: connectionStill });

console.log("");
for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.test}\n      ${r.detail}`);
if (swLogs.length) console.log(`\nExtension service worker log:\n  ${swLogs.join("\n  ")}`);
cdp.close();
sw?.close();
process.exit(results.every((r) => r.pass) ? 0 : 1);
