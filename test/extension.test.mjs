import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { checkText, resolveConfig, DEFAULTS } from "../extension/src/verdict.js";

const RS = "\x1e";
const HUB = "wss://substrate.office.com/m365Copilot/Chathub/user@tenant?access_token=abc";

/** Synthetic frame shaped like the captured Copilot prompt (docs/PROTOCOL.md). */
const chat = (text, invocationId = "0") => JSON.stringify({
  type: 4, target: "chat", invocationId,
  arguments: [{ source: "officeweb", sessionId: "8a4e2c90-3b6f-4d21", message: { author: "user", text, locale: "en-us" } }],
}) + RS;

/** Load core.js + hook.js into a fake page with a fake WebSocket and an in-test "bridge". */
function page(decide) {
  class FakeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor(url) {
      super();
      this.url = String(url);
      this.readyState = 1;
      this.sent = [];
      this.closed = null;
      sockets.push(this);
    }
    send(data) { this.sent.push(data); }
    close(code, reason) { this.closed = { code, reason }; }
  }
  const sockets = [];
  const document = new EventTarget();
  const checks = [];
  const blocks = [];
  const context = vm.createContext({
    WebSocket: FakeWebSocket, document, CustomEvent, MessageEvent, EventTarget, URL, setTimeout, clearTimeout,
    JSON, Promise, Map, Set, Object, Array, String, Date, Reflect, Proxy,
    location: { href: "https://m365.cloud.microsoft/chat" },
  });
  context.globalThis = context;
  for (const file of ["core.js", "hook.js"]) vm.runInContext(readFileSync(`extension/src/${file}`, "utf8"), context);
  const events = context.AmsCopilotDlp.EVENTS;
  document.addEventListener(events.CHECK, (e) => {
    const { id, text } = JSON.parse(e.detail);
    checks.push(text);
    Promise.resolve(decide(text)).then((v) => document.dispatchEvent(new CustomEvent(events.VERDICT, { detail: JSON.stringify({ ...v, id }) })));
  });
  document.addEventListener(events.BLOCKED, (e) => blocks.push(JSON.parse(e.detail)));
  return { context, sockets, checks, blocks, open: (url = HUB) => new context.WebSocket(url) };
}

const flush = () => new Promise((r) => setTimeout(r, 10));
const ssnPolicy = (text) => (/078-05-1120/.test(text) ? { action: "block", reason: "sensitive-data", message: "blocked msg" } : { action: "allow", reason: "clean" });

test("core: classifies captured frame types", () => {
  const { context } = page(ssnPolicy);
  const core = context.AmsCopilotDlp;
  assert.equal(core.analyze('{"protocol":"json","version":1}' + RS).kind, "pass");
  assert.equal(core.analyze('{"type":6}' + RS).kind, "pass");
  assert.equal(core.analyze(JSON.stringify({ type: 1, target: "Metrics", arguments: [{ t: 1 }] }) + RS).kind, "pass");
  const result = core.analyze('{"type":6}' + RS + chat("hello 078\u002d05-1120", "7"));
  assert.equal(result.kind, "check");
  assert.deepEqual([...result.invocationIds], ["7"]);
  assert.match(result.text, /hello 078-05-1120/);
  // Consumer Copilot (copilot.com) sends the prompt as an Invocation with target "send".
  const consumer = core.analyze(JSON.stringify({ type: 1, target: "send", arguments: [{ message: { text: "card 4111 1111 1111 1111" } }] }) + RS);
  assert.equal(consumer.kind, "check");
  assert.match(consumer.text, /4111/);
  assert.equal(core.analyze("{bad" + RS).kind, "uninspectable");
  assert.equal(core.analyze(new Uint8Array([1])).kind, "uninspectable");
});

test("core: hub matching and marker", () => {
  const { context } = page(ssnPolicy);
  const core = context.AmsCopilotDlp;
  assert.ok(core.isHub("wss://SUBSTRATE.office.com/M365COPILOT/CHATHUB/x"));
  assert.ok(!core.isHub("wss://substrate.office.com/other"));
  assert.ok(!core.isHub("wss://evil.example/m365Copilot/Chathub/"));
  const marked = new URL(core.markUrl(HUB));
  assert.equal(marked.searchParams.get("amsdlp"), "1");
  assert.equal(marked.searchParams.get("access_token"), "abc");
  assert.equal(core.markUrl("wss://example.com/socket"), "wss://example.com/socket");
});

test("hook: marks hub sockets and leaves other sockets untouched", async () => {
  const p = page(ssnPolicy);
  const hub = p.open();
  const other = p.open("wss://example.com/socket");
  assert.match(hub.url, /amsdlp=1/);
  other.send(chat("078-05-1120"));
  assert.equal(other.sent.length, 1, "non-hub socket is not instrumented");
  assert.equal(p.checks.length, 0);
});

test("hook: subclasses of WebSocket keep their prototype and are instrumented", async () => {
  const p = page(ssnPolicy);
  const Sub = vm.runInContext("(class Sub extends WebSocket { hello() { return 'hi'; } })", p.context);
  const ws = new Sub(HUB);
  assert.equal(ws.hello(), "hi");
  assert.match(ws.url, /amsdlp=1/);
  ws.send(chat("078-05-1120"));
  await flush();
  assert.equal(ws.sent.length, 0);
});

test("hook: clean prompt is sent; handshake and pings skip the check", async () => {
  const p = page(ssnPolicy);
  const ws = p.open();
  ws.send('{"protocol":"json","version":1}' + RS);
  ws.send('{"type":6}' + RS);
  ws.send(chat("What is the capital of France?"));
  await flush();
  assert.equal(ws.sent.length, 3);
  assert.equal(p.checks.length, 1);
});

test("hook: sensitive prompt is withheld, only its invocation fails, and the conversation continues", async () => {
  const p = page(ssnPolicy);
  const ws = p.open();
  const received = [];
  ws.addEventListener("message", (e) => received.push(e.data));
  ws.send(chat("SSN 078-05-1120", "3"));
  await flush();
  assert.equal(ws.sent.length, 0, "prompt never reached the network");
  assert.equal(ws.closed, null, "connection stays open");
  assert.equal(received.length, 1);
  const [item, completion] = received[0].split(RS).filter(Boolean).map((r) => JSON.parse(r));
  assert.deepEqual(JSON.parse(JSON.stringify(item)), { type: 2, invocationId: "3", item: { result: { value: "InvalidRequest", message: "blocked msg" } } });
  assert.deepEqual({ ...completion }, { type: 3, invocationId: "3" });
  assert.equal(p.blocks[0].reason, "sensitive-data");

  ws.send(chat("What is the capital of Spain?", "4"));
  await flush();
  assert.equal(ws.sent.length, 1);
});

test("hook: preserves frame order while a verdict is pending", async () => {
  const p = page(async (text) => {
    await new Promise((r) => setTimeout(r, 20));
    return ssnPolicy(text);
  });
  const ws = p.open();
  ws.send(chat("first", "1"));
  ws.send('{"type":6}' + RS);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ws.sent.length, 2);
  assert.match(ws.sent[0], /first/);
  assert.equal(ws.sent[1], '{"type":6}' + RS);
});

test("hook: uninspectable frame is dropped and the socket closed", async () => {
  const p = page(ssnPolicy);
  const ws = p.open();
  ws.send(new Uint8Array([0x93, 1]));
  await flush();
  assert.equal(ws.sent.length, 0);
  assert.equal(ws.closed.code, 3000);
});

test("manifest: each content-script file is injected once, and the bridge matches core's constants", () => {
  const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));
  const files = manifest.content_scripts.flatMap((s) => s.js);
  assert.equal(new Set(files).size, files.length, "browsers inject a file only once per frame, so no file may appear in two entries");

  const { context } = page(ssnPolicy);
  const bridgeContext = vm.createContext({ document: new EventTarget(), chrome: {}, JSON, CustomEvent });
  bridgeContext.globalThis = bridgeContext;
  vm.runInContext(readFileSync("extension/src/bridge.js", "utf8"), bridgeContext);
  const bridge = bridgeContext.__amsCopilotDlpBridge;
  assert.deepEqual({ ...bridge.EVENTS }, { ...context.AmsCopilotDlp.EVENTS });
  assert.deepEqual({ ...bridge.MESSAGES }, { ...context.AmsCopilotDlp.MESSAGES });
});

// verdict.js: the call through Gateway to the decision Worker.
const cfg = resolveConfig({ checkEndpoint: "https://copilot-dlp.example.com/v1/check" });
const reply = (status, headers = {}, type = "basic") => async () => ({ status, type, headers: new Headers(headers) });

test("verdict: allow only with Worker decision and matching byte count", async () => {
  const text = "hello ✓";
  const n = String(Buffer.byteLength(text));
  assert.equal((await checkText(text, cfg, reply(200, { "x-ams-dlp-decision": "allow", "x-ams-dlp-bytes": n }))).action, "allow");
  const short = await checkText(text, cfg, reply(200, { "x-ams-dlp-decision": "allow", "x-ams-dlp-bytes": "1" }));
  assert.deepEqual([short.action, short.reason, short.detail], ["block", "unverified", "integrity"]);
});

test("verdict: Gateway block (403 or block-page redirect) is sensitive-data and never fails open", async () => {
  const open = resolveConfig(cfg, { failMode: "open" });
  for (const fetchImpl of [reply(403), reply(0, {}, "opaqueredirect"), reply(302)]) {
    const v = await checkText("x", open, fetchImpl);
    assert.deepEqual([v.action, v.reason, v.message], ["block", "sensitive-data", DEFAULTS.blockMessage]);
  }
});

test("verdict: failures block by default and follow failMode=open", async () => {
  const failures = [
    async () => { throw new TypeError("Failed to fetch"); },
    async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); },
    reply(500),
    reply(403, { "x-ams-dlp-decision": "deny;not-via-gateway" }),
  ];
  for (const fetchImpl of failures) {
    assert.equal((await checkText("x", cfg, fetchImpl)).reason, "unverified");
    assert.equal((await checkText("x", resolveConfig(cfg, { failMode: "open" }), fetchImpl)).action, "allow");
  }
  assert.equal((await checkText("x", resolveConfig({}), reply(200))).detail, "no-endpoint");
  assert.equal((await checkText("a".repeat(DEFAULTS.maxBytes + 1), cfg, reply(200))).detail, "too-large");
});

test("verdict: sends the prompt as text/plain without credentials or redirects", async () => {
  let seen;
  await checkText("prompt", cfg, async (url, init) => {
    seen = { url, ...init };
    return { status: 200, type: "basic", headers: new Headers() };
  });
  assert.equal(seen.url, cfg.checkEndpoint);
  assert.equal(seen.method, "POST");
  assert.equal(seen.credentials, "omit");
  assert.equal(seen.redirect, "manual");
  assert.equal(new TextDecoder().decode(seen.body), "prompt");
});

test("config: managed values override build defaults and are clamped", () => {
  const c = resolveConfig({ checkEndpoint: "https://a/v1/check" }, { checkEndpoint: "https://b/v1/check", timeoutMs: 99999, failMode: "weird" });
  assert.equal(c.checkEndpoint, "https://b/v1/check");
  assert.equal(c.timeoutMs, 10000);
  assert.equal(c.failMode, "closed");
});
