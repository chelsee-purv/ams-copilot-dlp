/**
 * Copilot DLP decision endpoint.
 *
 * The browser extension POSTs each Copilot prompt here. The request crosses
 * Cloudflare Gateway, where an HTTP policy scans the body with the
 * organization's DLP profiles and blocks matches. A request that reaches this
 * Worker was therefore permitted by Gateway DLP, so the Worker only has to
 * confirm receipt of the complete body. It never logs or stores content.
 */

interface Env {
  /** Optional. When set, requests must carry this value in x-ams-gateway (injected by a Gateway Allow policy). */
  GATEWAY_SECRET?: string;
}

export const MAX_BYTES = 1024 * 1024;

const baseHeaders = { "cache-control": "no-store", "content-type": "application/json" };

function deny(reason: string, status: number): Response {
  console.log(JSON.stringify({ event: "copilot-dlp-check", decision: "deny", reason }));
  return new Response(JSON.stringify({ decision: "deny", reason }), {
    status,
    headers: { ...baseHeaders, "x-ams-dlp-decision": `deny;${reason}` },
  });
}

async function secretMatches(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function bodyLength(stream: ReadableStream<Uint8Array>): Promise<number | null> {
  const reader = stream.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return size;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      void reader.cancel().catch(() => {});
      return null;
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return new Response(JSON.stringify({ ok: true }), { headers: baseHeaders });
    if (pathname !== "/v1/check") return deny("not-found", 404);
    if (request.method !== "POST") return deny("method-not-allowed", 405);
    if (env.GATEWAY_SECRET && !(await secretMatches(request.headers.get("x-ams-gateway") ?? "", env.GATEWAY_SECRET))) {
      return deny("not-via-gateway", 403);
    }
    // Read the whole body before answering: the reply then proves Gateway forwarded every byte.
    const bytes = request.body ? await bodyLength(request.body) : 0;
    if (bytes === null) return deny("too-large", 413);

    console.log(JSON.stringify({ event: "copilot-dlp-check", decision: "allow", bytes }));
    return new Response(JSON.stringify({ decision: "allow" }), {
      headers: { ...baseHeaders, "x-ams-dlp-decision": "allow", "x-ams-dlp-bytes": String(bytes) },
    });
  },
} satisfies ExportedHandler<Env>;
