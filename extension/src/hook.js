/* Page-world hook (world: MAIN, run_at: document_start).
 * Wraps WebSocket so Copilot hub frames are held until a DLP verdict arrives. */
(function (root) {
  "use strict";
  const core = root.AmsCopilotDlp;
  if (!core || root.__amsCopilotDlpHooked) return;
  Object.defineProperty(root, "__amsCopilotDlpHooked", { value: true });

  const NativeWebSocket = root.WebSocket;
  const nativeSend = NativeWebSocket.prototype.send;
  const doc = root.document;
  // Longer than the background check timeout, so this only fires if the extension itself is broken.
  const VERDICT_TIMEOUT_MS = 15000;
  const pending = new Map();
  let sequence = 0;

  doc.addEventListener(core.EVENTS.VERDICT, (event) => {
    let verdict;
    try {
      verdict = JSON.parse(event.detail);
    } catch (_) {
      return;
    }
    const resolve = pending.get(verdict && verdict.id);
    if (resolve) {
      pending.delete(verdict.id);
      resolve(verdict);
    }
  });

  function requestVerdict(text) {
    return new Promise((resolve) => {
      const id = `${Date.now().toString(36)}-${++sequence}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ action: "block", reason: "unverified", message: core.MESSAGES.unverified });
      }, VERDICT_TIMEOUT_MS);
      pending.set(id, (verdict) => {
        clearTimeout(timer);
        resolve(verdict);
      });
      doc.dispatchEvent(new CustomEvent(core.EVENTS.CHECK, { detail: JSON.stringify({ id, text }) }));
    });
  }

  function announceBlock(verdict) {
    doc.dispatchEvent(new CustomEvent(core.EVENTS.BLOCKED, {
      detail: JSON.stringify({ reason: verdict.reason, message: verdict.message }),
    }));
  }

  async function process(socket, data) {
    const analysis = core.analyze(data);
    if (analysis.kind === "pass") return nativeSend.call(socket, data);

    const verdict = analysis.kind === "check"
      ? await requestVerdict(analysis.text)
      : { action: "block", reason: "uninspectable", message: core.MESSAGES.unverified };
    if (verdict.action === "allow") return nativeSend.call(socket, data);

    const message = verdict.message || core.MESSAGES.blocked;
    announceBlock({ reason: verdict.reason, message });
    if (analysis.kind === "check" && analysis.invocationIds.length) {
      // Fail only this prompt; the connection and conversation stay open.
      socket.dispatchEvent(new MessageEvent("message", { data: core.completion(analysis.invocationIds, message) }));
    } else if (analysis.kind === "uninspectable") {
      socket.close(3000, "Blocked by DLP");
    }
  }

  function instrument(socket) {
    let queue = Promise.resolve();
    Object.defineProperty(socket, "send", {
      configurable: true,
      writable: true,
      value(data) {
        // Keep native errors (for example InvalidStateError while CONNECTING) synchronous.
        if (socket.readyState === NativeWebSocket.CONNECTING) return nativeSend.call(socket, data);
        // Serialize per socket so frame order is preserved while a verdict is pending.
        queue = queue.then(() => process(socket, data)).catch(() => {});
      },
    });
  }

  const WrappedWebSocket = new Proxy(NativeWebSocket, {
    construct(target, args, newTarget) {
      if (args.length) args[0] = core.markUrl(args[0]);
      // Honor subclasses (class X extends WebSocket); plain `new WebSocket()` gets the native prototype.
      const socket = Reflect.construct(target, args, newTarget === WrappedWebSocket ? target : newTarget);
      if (core.isHub(socket.url)) instrument(socket);
      return socket;
    },
  });
  root.WebSocket = WrappedWebSocket;
})(globalThis);
