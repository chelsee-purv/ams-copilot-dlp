/* Shared, dependency-free logic. Loaded as a classic script in both content-script worlds. */
(function (root) {
  "use strict";
  if (root.AmsCopilotDlp) return;

  const RS = "\x1e";
  // Copilot chat hubs (docs/PROTOCOL.md), used by both Microsoft 365 Copilot and consumer
  // Copilot (copilot.com, personal accounts). Lowercase host and path prefix.
  const HUBS = [
    ["substrate.office.com", "/m365copilot/chathub"],
    ["substrate.office.com", "/m365copilot/streamhub"],
  ];
  // Appended to every instrumented hub URL. Gateway blocks hub connections without it.
  const MARKER_NAME = "amsdlp";
  const MARKER_VALUE = "1";
  // Client-to-server invocations that never carry user content.
  const TELEMETRY_TARGETS = new Set(["metrics"]);
  const SIGNALR = { INVOCATION: 1, STREAM_ITEM: 2, COMPLETION: 3, STREAM_INVOCATION: 4 };
  const MESSAGES = {
    blocked: "Your message wasn't sent because it contains sensitive data. Remove it and try again.",
    unverified: "Your message wasn't sent because it couldn't be checked for sensitive data. Try again, or contact the IT service desk.",
  };

  function toUrl(value) {
    try {
      return new URL(String(value), root.location && root.location.href);
    } catch (_) {
      return null;
    }
  }

  function isHub(value) {
    const url = value instanceof URL ? value : toUrl(value);
    if (!url || (url.protocol !== "wss:" && url.protocol !== "https:")) return false;
    const host = url.hostname.toLowerCase();
    const path = url.pathname.toLowerCase();
    return HUBS.some(([h, p]) => host === h && path.startsWith(p));
  }

  function markUrl(value) {
    const url = toUrl(value);
    if (!url || !isHub(url)) return value;
    url.searchParams.set(MARKER_NAME, MARKER_VALUE);
    return url.toString();
  }

  function collectStrings(value, out) {
    const stack = [value];
    while (stack.length) {
      const v = stack.pop();
      if (typeof v === "string") out.push(v);
      else if (Array.isArray(v)) for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
      else if (v && typeof v === "object") {
        const values = Object.values(v);
        for (let i = values.length - 1; i >= 0; i--) stack.push(values[i]);
      }
    }
    return out;
  }

  /**
   * Classify one outgoing hub frame.
   *  pass          - no user content (handshake, ping, telemetry)
   *  check         - text to send for a DLP decision, plus invocation IDs to fail if blocked
   *  uninspectable - binary or malformed; must not be sent
   */
  function analyze(data) {
    if (typeof data !== "string") return { kind: "uninspectable" };
    const records = data.split(RS).filter((r) => r.trim());
    const strings = [];
    const invocationIds = [];
    let needsCheck = false;
    for (const record of records) {
      let msg;
      try {
        msg = JSON.parse(record);
      } catch (_) {
        return { kind: "uninspectable" };
      }
      if (!msg || typeof msg !== "object") return { kind: "uninspectable" };
      const isInvocation = msg.type === SIGNALR.INVOCATION || msg.type === SIGNALR.STREAM_INVOCATION;
      if (!isInvocation || TELEMETRY_TARGETS.has(String(msg.target).toLowerCase())) continue;
      needsCheck = true;
      collectStrings(msg.arguments, strings);
      if (typeof msg.invocationId === "string") invocationIds.push(msg.invocationId);
    }
    return needsCheck ? { kind: "check", text: strings.join("\n"), invocationIds } : { kind: "pass" };
  }

  /**
   * End only the blocked invocations, the way the Copilot service ends a failed turn: a StreamItem
   * whose result is an error, then a plain Completion. The Copilot web client renders result.message
   * inline with "Try again" and the conversation stays usable. (A bare Completion with an `error`
   * is ignored by the client and leaves the turn spinning.)
   */
  function completion(invocationIds, message) {
    return invocationIds
      .map((id) =>
        JSON.stringify({ type: SIGNALR.STREAM_ITEM, invocationId: id, item: { result: { value: "InvalidRequest", message } } }) + RS +
        JSON.stringify({ type: SIGNALR.COMPLETION, invocationId: id }) + RS)
      .join("");
  }

  root.AmsCopilotDlp = Object.freeze({
    RS, MARKER_NAME, MARKER_VALUE, MESSAGES, EVENTS: Object.freeze({
      CHECK: "ams-copilot-dlp:check",
      VERDICT: "ams-copilot-dlp:verdict",
      BLOCKED: "ams-copilot-dlp:blocked",
    }),
    isHub, markUrl, analyze, completion,
  });
})(globalThis);
