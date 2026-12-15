import { test } from "node:test";
import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { build } from "esbuild";

// Workers-only API.
crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b));

const out = await build({ entryPoints: ["src/index.ts"], bundle: true, write: false, format: "esm", platform: "neutral" });
const { default: worker, MAX_BYTES } = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
const check = (body, headers = {}, init = {}) =>
  new Request("https://copilot-dlp.example.com/v1/check", { method: "POST", body, headers: { "content-type": "text/plain", ...headers }, ...init });

test("allows and echoes the exact byte count", async () => {
  const body = "Summarize Q3 results ✓";
  const res = await worker.fetch(check(body), {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-ams-dlp-decision"), "allow");
  assert.equal(res.headers.get("x-ams-dlp-bytes"), String(Buffer.byteLength(body)));
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("never logs content", async () => {
  const logs = [];
  const original = console.log;
  console.log = (m) => logs.push(m);
  try {
    await worker.fetch(check("secret prompt text 078-05-1120"), {});
  } finally {
    console.log = original;
  }
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /secret|078-05-1120/);
});

test("rejects wrong path, method and oversized bodies", async () => {
  assert.equal((await worker.fetch(new Request("https://h/other", { method: "POST", body: "x" }), {})).status, 404);
  assert.equal((await worker.fetch(new Request("https://h/v1/check"), {})).status, 405);
  const big = await worker.fetch(check("a".repeat(MAX_BYTES + 1)), {});
  assert.equal(big.status, 413);
  assert.equal(big.headers.get("x-ams-dlp-decision"), "deny;too-large");
});

test("enforces the Gateway header when GATEWAY_SECRET is set", async () => {
  const env = { GATEWAY_SECRET: "s3cret-value" };
  const missing = await worker.fetch(check("hi"), env);
  assert.equal(missing.status, 403);
  assert.equal(missing.headers.get("x-ams-dlp-decision"), "deny;not-via-gateway");
  assert.equal((await worker.fetch(check("hi", { "x-ams-gateway": "wrong" }), env)).status, 403);
  assert.equal((await worker.fetch(check("hi", { "x-ams-gateway": "s3cret-value" }), env)).status, 200);
});

test("health check", async () => {
  assert.equal((await worker.fetch(new Request("https://h/healthz"), {})).status, 200);
});
