/**
 * Microsoft Copilot Gateway Forward diagnostic probe.
 *
 * This is NOT a DLP enforcement Worker. It records only request metadata and
 * does not consume request or response bodies. Gateway WebSocket and CONNECT
 * traffic bypasses Forward Workers entirely.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import type { GatewayMiddlewareContext, GatewayMiddlewareNext } from "@cloudflare/zt-types";

export class GatewayMiddleware extends WorkerEntrypoint {
  async handle(
    request: Request,
    _context: GatewayMiddlewareContext,
    next: GatewayMiddlewareNext,
  ): Promise<Response> {
    // Restrict values to known media types and encodings. Do not log the URL,
    // headers, body, identity, or query parameters: they may contain secrets.
    const mediaType = (request.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    const encoding = (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
    const safeMediaTypes = ["application/json", "text/plain", "multipart/form-data", "application/octet-stream", "application/x-www-form-urlencoded"];
    const safeEncodings = ["identity", "gzip", "deflate", "br"];

    const response = await next(request);
    console.log(JSON.stringify({
      event: "copilot-forward-probe",
      method: ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(request.method) ? request.method : "other",
      contentType: safeMediaTypes.includes(mediaType) ? mediaType : mediaType ? "other" : "absent",
      contentEncoding: safeEncodings.includes(encoding) ? encoding : "other",
      bodyPresent: request.body !== null,
      upstreamStatus: response.status,
    }));

    const headers = new Headers(response.headers);
    headers.set("x-copilot-forward-probe", "invoked;no-dlp-inspection");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
