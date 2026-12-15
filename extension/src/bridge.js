/* Isolated-world bridge: relays page check requests to the service worker and shows block notices.
 * Self-contained on purpose: the browser injects a given file once per frame, so core.js (already in
 * the MAIN world) can't also be loaded here. Keep these values identical to core.js (unit-tested). */
(function () {
  "use strict";
  const core = {
    EVENTS: {
      CHECK: "ams-copilot-dlp:check",
      VERDICT: "ams-copilot-dlp:verdict",
      BLOCKED: "ams-copilot-dlp:blocked",
    },
    MESSAGES: {
      blocked: "Your message wasn't sent because it contains sensitive data. Remove it and try again.",
      unverified: "Your message wasn't sent because it couldn't be checked for sensitive data. Try again, or contact the IT service desk.",
    },
  };
  globalThis.__amsCopilotDlpBridge = core;

  function respond(verdict) {
    document.dispatchEvent(new CustomEvent(core.EVENTS.VERDICT, { detail: JSON.stringify(verdict) }));
  }

  document.addEventListener(core.EVENTS.CHECK, (event) => {
    let request;
    try {
      request = JSON.parse(event.detail);
    } catch (_) {
      return;
    }
    if (!request || typeof request.id !== "string" || typeof request.text !== "string") return;
    chrome.runtime.sendMessage({ type: core.EVENTS.CHECK, text: request.text })
      .then((verdict) => respond({ ...verdict, id: request.id }))
      .catch(() => respond({ id: request.id, action: "block", reason: "unverified", message: core.MESSAGES.unverified }));
  });

  let banner = null;
  let hideTimer = null;

  function showBanner(message) {
    if (!banner) {
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483647;";
      const shadow = host.attachShadow({ mode: "closed" });
      shadow.innerHTML = `
        <style>
          .b{font:14px/1.4 "Segoe UI",system-ui,sans-serif;background:#a4262c;color:#fff;padding:12px 16px;
             border-radius:6px;box-shadow:0 4px 16px rgba(0,0,0,.25);display:flex;gap:12px;align-items:center;max-width:560px}
          button{background:transparent;border:1px solid #fff;color:#fff;border-radius:4px;cursor:pointer;padding:2px 8px}
        </style>
        <div class="b" role="alert"><span></span><button type="button">Dismiss</button></div>`;
      shadow.querySelector("button").addEventListener("click", () => host.remove());
      banner = { host, text: shadow.querySelector("span") };
    }
    banner.text.textContent = message;
    (document.body || document.documentElement).appendChild(banner.host);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => banner.host.remove(), 12000);
  }

  document.addEventListener(core.EVENTS.BLOCKED, (event) => {
    try {
      showBanner(JSON.parse(event.detail).message || core.MESSAGES.blocked);
    } catch (_) {
      showBanner(core.MESSAGES.blocked);
    }
  });
})();
