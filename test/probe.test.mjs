import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { build } from "esbuild";

registerHooks({
  resolve(s, c, n) {
    if (s === "cloudflare:workers") return { url: "data:text/javascript,export class WorkerEntrypoint{}", shortCircuit: true };
    return n(s, c);
  },
});
const out = await build({ entryPoints: ["src/index.ts"], bundle: false, write: false, format: "esm", platform: "neutral", loader: { ".ts": "ts" } });
const { GatewayMiddleware } = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));

test("probe forwards the original body once, preserves response and does not log secrets", async () => {
  const worker = new GatewayMiddleware();
  const request = new Request("https://example.com/private-id?token=secret", {
    method: "POST", body: 'sensitive prompt', headers: { "content-type": "application/json", authorization: "Bearer secret" },
  });
  let calls = 0;
  const logs = [];
  const oldLog = console.log;
  console.log = (message) => logs.push(message);
  try {
    const response = await worker.handle(request, {}, async (forwarded) => {
      calls++;
      assert.equal(forwarded, request);
      assert.equal(await forwarded.text(), "sensitive prompt");
      return new Response("upstream response", { status: 201, headers: { "x-upstream": "preserved" } });
    });
    assert.equal(calls, 1);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("x-upstream"), "preserved");
    assert.equal(response.headers.get("x-copilot-forward-probe"), "invoked;no-dlp-inspection");
    assert.equal(await response.text(), "upstream response");
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0], /secret|sensitive prompt|private-id/);
    assert.equal(JSON.parse(logs[0]).contentType, "application/json");
  } finally {
    console.log = oldLog;
  }
});
