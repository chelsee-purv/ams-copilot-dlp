import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { gzipSync, gunzipSync } from "node:zlib";
import { build } from "esbuild";

registerHooks({ resolve(s, c, n) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class WorkerEntrypoint{constructor(c,e){this.ctx=c;this.env=e}}", shortCircuit: true };
  return n(s, c);
} });
const out = await build({ entryPoints: ["src/enforce.ts"], bundle: false, write: false, format: "esm", platform: "neutral" });
const { GatewayMiddleware } = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
const url = "https://example.com/observed-prompt";
const env = { TARGET_HOST: "example.com", TARGET_PATH: "/observed-prompt" };
const worker = () => new GatewayMiddleware({}, env);
const request = (body, headers = {}) => new Request(url, { method: "POST", body, headers: { "content-type": "application/json", ...headers } });

test("blocks escaped SSN in nested JSON before next", async () => {
  let called = false;
  const req = request('{"message":{"text":"078\\u002d05\\u002d1120"}}');
  const res = await worker().handle(req, {}, async () => { called = true; return new Response(); });
  assert.equal(res.headers.get("x-dlp-decision"), "block;pattern-match");
  assert.equal(called, false);
});

test("a block does not persist, but a later request retaining sensitive history is still blocked", async () => {
  const w = worker();
  let calls = 0;
  const next = async () => { calls++; return new Response("ok"); };
  const history = [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi" }];
  const sensitive = { role: "user", content: "Test SSN 078-05-1120" };
  const clean = { role: "user", content: "What is the capital of France?" };
  const makeBody = messages => JSON.stringify({ messages });

  const blocked = await w.handle(request(makeBody([...history, sensitive])), {}, next);
  assert.equal(blocked.headers.get("x-dlp-decision"), "block;pattern-match");
  assert.match((await blocked.json()).message, /included context/);
  assert.equal(calls, 0);

  const retained = await w.handle(request(makeBody([...history, sensitive, clean])), {}, next);
  assert.equal(retained.headers.get("x-dlp-decision"), "block;pattern-match");
  assert.equal(calls, 0);

  const resumed = await w.handle(request(makeBody([...history, clean])), {}, next);
  assert.equal(resumed.headers.get("x-dlp-decision"), "pass;request-json-scanned;response-uninspected");
  assert.equal(calls, 1);
  assert.equal(await resumed.text(), "ok");
});

test("forwards clean gzip wire bytes and response unchanged", async () => {
  const bytes = gzipSync(Buffer.from('{"message":"hello"}'));
  const req = request(bytes, { "content-encoding": "gzip" });
  let calls = 0;
  const res = await worker().handle(req, {}, async forwarded => {
    calls++;
    assert.equal(forwarded.headers.get("content-encoding"), "gzip");
    assert.deepEqual(Buffer.from(await forwarded.arrayBuffer()), bytes);
    return new Response("stream response", { status: 200 });
  });
  assert.equal(calls, 1);
  assert.equal(res.headers.get("x-dlp-decision"), "pass;request-json-scanned;response-uninspected");
  assert.equal(await res.text(), "stream response");
  assert.equal(gunzipSync(bytes).toString(), '{"message":"hello"}');
});

test("blocks gzip SSN, unsupported bodies, invalid JSON, and scope mismatch", async () => {
  const cases = [
    [request(gzipSync(Buffer.from('{"text":"078-05-1120"}')), { "content-encoding": "gzip" }), "pattern-match"],
    [request("anything", { "content-type": "multipart/form-data" }), "unsupported-content-type"],
    [request("anything", { "content-encoding": "br" }), "unsupported-encoding"],
    [request("bad"), "invalid-json"],
    [new Request("https://example.com/other", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }), "scope-mismatch"],
  ];
  for (const [req, reason] of cases) {
    const res = await worker().handle(req, {}, async () => { assert.fail("blocked request reached origin"); });
    assert.equal(res.headers.get("x-dlp-decision"), `block;${reason}`);
  }
});

test("blocks compressed bodies whose decoded bytes exceed the limit", async () => {
  const bytes = gzipSync(Buffer.from(JSON.stringify({ text: "a".repeat(8 * 1024 * 1024) })));
  const res = await worker().handle(request(bytes, { "content-encoding": "gzip" }), {}, async () => { assert.fail("oversized request reached origin"); });
  assert.equal(res.status, 413);
  assert.equal(res.headers.get("x-dlp-decision"), "block;decoded-too-large");
});
