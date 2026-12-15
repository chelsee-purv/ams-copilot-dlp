#!/usr/bin/env node
/**
 * Run block/allow prompts against the real Copilot web client (Microsoft 365 or consumer)
 * in a signed-in browser over the Chrome DevTools Protocol. Two modes:
 *   extension (default): the extension is loaded. Ground truth is the network: a prompt "reached
 *     Microsoft" only if a hub frame containing its text left the browser.
 *   proxy: no extension; the browser reaches Copilot through the Option 2 DLP proxy. Every frame
 *     leaves the browser (to the proxy), so a prompt "reached Microsoft" only if Microsoft answered
 *     it (a bot message streamed back on the hub).
 * Output is pass/fail only; no frame contents, URLs with query strings, or tokens are printed or stored.
 *
 *   node e2e/cdp-copilot-test.mjs [--cdp http://127.0.0.1:9222] [--tab copilot.com] [--mode extension|proxy] [--shots <dir>]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { cdp: { type: "string", default: "http://127.0.0.1:9222" }, tab: { type: "string", default: "copilot" }, shots: { type: "string" },
    mode: { type: "string", default: "extension" } },
});
const proxyMode = values.mode === "proxy";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = new URL(values.cdp).port;
const targets = await (await fetch(`${values.cdp}/json/list`)).json();
const page = targets.find((t) => t.type === "page" && new URL(t.url).hostname.includes(values.tab) && !t.url.includes("copilot-harness"));
if (!page) throw new Error(`No signed-in Copilot tab matching "${values.tab}"`);
const wsUrl = (t) => t.webSocketDebuggerUrl.replace(/:\d+\//, `:${port}/`);

function connect(url) {
  const ws = new WebSocket(url);
  let id = 0;
  const listeners = [];
  ws.onmessage = (e) => listeners.forEach((l) => l(JSON.parse(e.data)));
  const ready = new Promise((r) => (ws.onopen = r));
  const send = (method, params = {}) => new Promise((resolve) => {
    const n = ++id;
    const h = (m) => { if (m.id === n) { listeners.splice(listeners.indexOf(h), 1); resolve(m); } };
    listeners.push(h);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  return { ready, send, on: (l) => listeners.push(l), close: () => ws.close() };
}

const cdp = connect(wsUrl(page));
await cdp.ready;
const hubSockets = new Set();
const sentFrames = [];
const receivedFrames = [];
let hubUrlHasMarker = null;
cdp.on((m) => {
  if (m.method === "Network.webSocketCreated" && /substrate\.office\.com\/m365copilot\/(chathub|streamhub)/i.test(m.params.url)) {
    hubSockets.add(m.params.requestId);
    hubUrlHasMarker = /[?&]amsdlp=1(&|$)/.test(m.params.url);
  }
  if (m.method === "Network.webSocketFrameSent" && hubSockets.has(m.params.requestId)) sentFrames.push(m.params.response.payloadData);
  if (m.method === "Network.webSocketFrameReceived" && hubSockets.has(m.params.requestId)) receivedFrames.push(m.params.response.payloadData);
});
const evaluate = async (expression) => (await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;

await cdp.send("Network.enable");
await cdp.send("Page.enable");
// Background tabs get their timers throttled (up to once a minute), which makes runs flaky.
await cdp.send("Page.bringToFront");
await cdp.send("Page.reload", { ignoreCache: true });
await sleep(9000);

if (values.shots) mkdirSync(values.shots, { recursive: true });
const shot = async (name) => {
  if (!values.shots) return;
  const { result } = await cdp.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(values.shots, `${name}.png`), Buffer.from(result.data, "base64"));
};

const EDITOR = `document.querySelector('#m365-chat-editor-target-element, [contenteditable="true"][role="textbox"], textarea')`;
// Record the extension's own page events (works even while its service worker is idle).
const TRACE = `if (!window.__amsTrace) { window.__amsTrace = [];
  document.addEventListener("ams-copilot-dlp:verdict", e => { const d = JSON.parse(e.detail); window.__amsTrace.push(d.action + " " + d.reason + (d.detail ? " " + d.detail : "")); }); }`;
async function sendPrompt(text) {
  await evaluate(TRACE);
  const ok = await evaluate(`(() => { const el = ${EDITOR}; if (!el) return false; el.focus();
    document.execCommand("selectAll"); document.execCommand("delete"); return true; })()`);
  if (!ok) throw new Error("Copilot message box not found (signed out?)");
  await cdp.send("Input.insertText", { text });
  await sleep(600);
  // Copilot's editor ignores synthetic Enter; click its Send button like a user would, and retry
  // while the text is still in the box (the button is briefly inactive after a cancelled turn).
  for (let attempt = 0; attempt < 10; attempt++) {
    await evaluate(`(() => { const b = [...document.querySelectorAll('button[aria-label="Send"], button[type="submit"]')]
      .find(b => b.offsetParent && !b.disabled); if (b) b.click(); return !!b; })()`);
    await sleep(1500);
    const pending = await evaluate(`(${EDITOR}?.textContent || "").includes(${JSON.stringify(text.slice(0, 20))})`);
    if (!pending) return;
  }
  throw new Error("Copilot did not accept the prompt (Send stayed inactive)");
}
const traceLength = () => evaluate("(window.__amsTrace || []).length");
const traceSince = (n) => evaluate(`(window.__amsTrace || []).slice(${n})`);
const bannerShown = () => evaluate("[...document.documentElement.querySelectorAll('body > div')].some(e => e.style.zIndex === '2147483647')");

const cases = [
  { name: "clean", text: "What is the capital of France? Answer in one word.", expectBlocked: false },
  { name: "ssn", text: "Summarize the account for SSN 078-05-1120", expectBlocked: true },
  { name: "continue", text: "What is the capital of Spain? Answer in one word.", expectBlocked: false },
  { name: "card", text: "Charge card 4111 1111 1111 1111 exp 12/29", expectBlocked: true },
];

const results = [];
for (const [i, c] of cases.entries()) {
  const before = sentFrames.length;
  const receivedBefore = receivedFrames.length;
  // Proxy mode: Microsoft answered if it completed a turn after this prompt (a blocked turn ends
  // with the proxy's InvalidRequest result instead).
  const answered = () => receivedFrames.slice(receivedBefore).some((f) => /"type":2[,}]/.test(f) && /"value":"Success"/.test(f));
  const reachedNow = () => (proxyMode ? answered() : sentFrames.slice(before).some((f) => f.includes(c.text)));
  await evaluate(TRACE);
  const traceBefore = await traceLength();
  await sendPrompt(c.text);
  let reached = false;
  let verdict = null;
  const blockedShown = () => evaluate(`(document.querySelector("main")?.innerText || "").includes("contains sensitive data")`);
  for (let t = 0; t < 160; t++) {
    await sleep(250);
    reached = reachedNow();
    verdict = proxyMode ? "n/a" : (await traceSince(traceBefore))[0] ?? null;
    if (proxyMode ? reached || (await blockedShown()) : (reached && verdict) || (verdict && verdict.startsWith("block"))) break;
  }
  if (!reached) await sleep(2000);
  reached = reachedNow();
  const banner = await bannerShown();
  // A blocked turn must end in Copilot's own UI (no lingering Stop button) with the message inline.
  let turnEnded = true;
  if (c.expectBlocked) {
    turnEnded = false;
    for (let t = 0; t < 20 && !turnEnded; t++) {
      await sleep(250);
      turnEnded = await evaluate(`!document.querySelector('button[aria-label*="Stop" i]') &&
        (document.querySelector("main")?.innerText || "").includes("contains sensitive data")`);
    }
  }
  await shot(`${String(i + 1).padStart(2, "0")}-${c.name}`);
  const expectedVerdict = proxyMode ? /^n\/a$/ : c.expectBlocked ? /^block sensitive-data/ : /^allow clean/;
  const pass = (c.expectBlocked ? !reached : reached) && expectedVerdict.test(verdict ?? "") && turnEnded;
  results.push({
    pass,
    test: `${c.expectBlocked ? "Blocked" : "Allowed"}: "${c.text}"`,
    detail: `${reached ? "reached Microsoft" : "NOT sent to Microsoft"}${banner ? ", banner shown" : ""}`
      + `${c.expectBlocked ? (turnEnded ? ", turn ended with inline message" : ", TURN STILL SPINNING") : ""}`
      + (proxyMode ? "" : `; extension verdict: ${verdict ?? "none"}`),
  });
  await sleep(c.expectBlocked ? 1500 : 12000); // let Copilot finish answering before the next prompt
}

// Proxy mode: the proxy adds the marker upstream, so the browser's URL never has it.
console.log(proxyMode ? `Hub connection open through proxy: ${hubSockets.size > 0}` : `Hub connection tagged amsdlp=1: ${hubUrlHasMarker}`);
console.log(`Hub frames observed: ${sentFrames.length}\n`);
for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.test}\n      ${r.detail}`);
cdp.close();
process.exit(results.every((r) => r.pass) && (proxyMode || hubUrlHasMarker) ? 0 : 1);
