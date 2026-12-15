/** JSON-only, request-side Gateway Forward DLP proof of concept.
 * A Copilot endpoint and its payload have not yet been validated. */
import { WorkerEntrypoint } from "cloudflare:workers";
import type { GatewayMiddlewareContext, GatewayMiddlewareNext } from "@cloudflare/zt-types";

interface Env {
  TARGET_HOST?: string;
  TARGET_PATH?: string;
}

const LIMIT = 8 * 1024 * 1024;

function luhn(value: string): boolean {
  const digits = value.replace(/[\s-]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = digits.length - 1, alternate = false; i >= 0; i--, alternate = !alternate) {
    let n = Number(digits[i]);
    if (alternate && (n *= 2) > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

const patterns: { name: string; regex: RegExp; validate?: (value: string) => boolean }[] = [
  { name: "US SSN", regex: /\b(?:\d{3}-\d{2}-\d{4}|\d{9})\b/g, validate: value => {
    const digits = value.replace(/-/g, "");
    const area = Number(digits.slice(0, 3));
    return area !== 0 && area !== 666 && area < 900 && Number(digits.slice(3, 5)) !== 0 && Number(digits.slice(5)) !== 0;
  } },
  { name: "Credit Card Number", regex: /\b(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6(?:011|5\d{2}))[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{0,4}\b/g, validate: luhn },
  { name: "US Bank Routing Number", regex: /\b[0-3]\d{8}\b/g, validate: value => {
    const d = [...value].map(Number);
    return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + d[2] + d[5] + d[8]) % 10 === 0;
  } },
  { name: "AWS Access Key", regex: /\b(?:AKIA|ABIA|ACCA|ASIA)[A-Z0-9]{16}\b/g },
  { name: "API Key/Secret", regex: /(?:api[_-]?key|api[_-]?secret|access[_-]?token|secret[_-]?key|private[_-]?key)["']?\s*[:=]\s*["']?([a-zA-Z0-9_\-/.+=]{32,})/gi },
];

function scan(text: string, found: Set<string>): void {
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern.regex)) {
      if (!pattern.validate || pattern.validate(match[0])) {
        found.add(pattern.name);
        break;
      }
    }
  }
}

/** Scan decoded string values (including escaped strings), keys, and raw JSON. */
export function scanJson(text: string, payload: unknown): string[] {
  const found = new Set<string>();
  scan(text, found);
  const stack: unknown[] = [payload];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === "string") scan(value, found);
    else if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        scan(key, found);
        if (typeof item === "string") scan(`${key}=${item}`, found);
        stack.push(item);
      }
    }
  }
  return [...found];
}

async function readLimited(stream: ReadableStream<Uint8Array>): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

function block(reason: string, status = 400): Response {
  console.log(JSON.stringify({ event: "copilot-dlp-block", reason }));
  const message = reason === "pattern-match"
    ? "This request contains sensitive data. Remove it from the prompt or included context and try again."
    : "This request could not be inspected. Contact your administrator.";
  return new Response(JSON.stringify({ error: "Request blocked by DLP inspection", reason, message }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-dlp-decision": `block;${reason}` },
  });
}

export class GatewayMiddleware extends WorkerEntrypoint<Env> {
  async handle(request: Request, _context: GatewayMiddlewareContext, next: GatewayMiddlewareNext): Promise<Response> {
    const url = new URL(request.url);
    // Both values must be explicitly set after observing the real endpoint.
    // A mismatched Forward policy fails closed rather than silently bypassing.
    if (!this.env.TARGET_HOST || !this.env.TARGET_PATH ||
        request.method !== "POST" || url.hostname !== this.env.TARGET_HOST || url.pathname !== this.env.TARGET_PATH) {
      return block("scope-mismatch", 503);
    }
    if (!request.body) return block("empty-body");
    if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") ?? "")) return block("unsupported-content-type");
    const encoding = (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
    if (!["identity", "gzip", "deflate"].includes(encoding)) return block("unsupported-encoding");

    let encoded: Uint8Array | null;
    let decoded: Uint8Array | null;
    try {
      encoded = await readLimited(request.body);
      if (!encoded) return block("encoded-too-large", 413);
      if (encoding === "identity") decoded = encoded;
      else {
        const stream = new Response(encoded).body!;
        decoded = await readLimited(stream.pipeThrough(new DecompressionStream(encoding as "gzip" | "deflate")));
      }
      if (!decoded) return block("decoded-too-large", 413);
    } catch {
      return block("decode-error");
    }

    let text: string;
    let payload: unknown;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(decoded);
      payload = JSON.parse(text);
      if (!payload || typeof payload !== "object") return block("invalid-json-shape");
    } catch {
      return block("invalid-json");
    }
    const findings = scanJson(text, payload);
    if (findings.length) {
      console.log(JSON.stringify({ event: "copilot-dlp-findings", patterns: findings }));
      return block("pattern-match");
    }
    // Recreate the request with the original wire bytes, not decompressed bytes.
    const forward = new Request(request, { body: encoded });
    const response = await next(forward);
    const headers = new Headers(response.headers);
    headers.set("x-dlp-decision", "pass;request-json-scanned;response-uninspected");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}
