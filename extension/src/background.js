import { checkText, resolveConfig } from "./verdict.js";
import { BUILD_DEFAULTS } from "./build-config.js";

const CHECK = "ams-copilot-dlp:check";

async function loadConfig() {
  let managed = {};
  try {
    managed = await chrome.storage.managed.get(null);
  } catch (_) {
    // Not managed (for example a developer install): build defaults apply.
  }
  return resolveConfig(BUILD_DEFAULTS, managed);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || message.type !== CHECK || typeof message.text !== "string") return;
  (async () => {
    const verdict = await checkText(message.text, await loadConfig());
    // Reason codes only; prompt text is never logged.
    console.info("ams-copilot-dlp", verdict.action, verdict.reason, verdict.detail || "");
    sendResponse(verdict);
  })();
  return true;
});
