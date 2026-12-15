/* DLP decision call. Pure module: imported by the service worker and by tests. */

export const DEFAULTS = Object.freeze({
  checkEndpoint: "",
  failMode: "closed",
  timeoutMs: 4000,
  maxBytes: 1024 * 1024,
  blockMessage: "Your message wasn't sent because it contains sensitive data. Remove it and try again.",
  unverifiedMessage: "Your message wasn't sent because it couldn't be checked for sensitive data. Try again, or contact the IT service desk.",
});

export function resolveConfig(...layers) {
  const config = { ...DEFAULTS };
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer || {})) {
      if (key in DEFAULTS && value !== undefined && value !== null && value !== "") config[key] = value;
    }
  }
  config.failMode = config.failMode === "open" ? "open" : "closed";
  config.timeoutMs = Math.min(Math.max(Number(config.timeoutMs) || DEFAULTS.timeoutMs, 500), 10000);
  return config;
}

/**
 * Returns { action: "allow" | "block", reason, message? }.
 *  clean          - Gateway forwarded the full prompt and the Worker confirmed it
 *  sensitive-data - Gateway blocked the request (DLP match); never fails open
 *  unverified     - no trustworthy answer; follows failMode
 */
export async function checkText(text, config, fetchImpl = fetch) {
  const body = new TextEncoder().encode(text);
  const unverified = (detail) => config.failMode === "open"
    ? { action: "allow", reason: "unverified-fail-open", detail }
    : { action: "block", reason: "unverified", detail, message: config.unverifiedMessage };

  if (!config.checkEndpoint) return unverified("no-endpoint");
  if (body.byteLength > config.maxBytes) return unverified("too-large");

  let response;
  try {
    response = await fetchImpl(config.checkEndpoint, {
      method: "POST",
      body,
      headers: { "content-type": "text/plain; charset=utf-8" },
      redirect: "manual",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    return unverified(error && error.name === "TimeoutError" ? "timeout" : "network");
  }

  const decision = response.headers.get("x-ams-dlp-decision");
  if (response.status === 200 && decision === "allow") {
    return response.headers.get("x-ams-dlp-bytes") === String(body.byteLength)
      ? { action: "allow", reason: "clean" }
      : unverified("integrity");
  }
  // No Worker decision header: the response came from Gateway (block page or block-page redirect).
  const gatewayBlock = !decision && (response.status === 403 || response.type === "opaqueredirect"
    || (response.status >= 300 && response.status < 400));
  if (gatewayBlock) return { action: "block", reason: "sensitive-data", message: config.blockMessage };
  return unverified(decision ? `worker-${decision}` : `status-${response.status}`);
}
