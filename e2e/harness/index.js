/**
 * End-to-end harness: a stand-in for Copilot Chat that speaks the same SignalR JSON
 * hub protocol on /m365Copilot/Chathub/ (docs/PROTOCOL.md). Lets the extension, Gateway
 * DLP, the decision Worker and the protected-client policy be tested without Microsoft.
 */
const RS = "\x1e";

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Copilot DLP test harness</title>
<style>
  body{font:15px/1.5 "Segoe UI",system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px;color:#222}
  #log{border:1px solid #ddd;border-radius:8px;padding:12px;min-height:240px;background:#fafafa}
  .user{color:#0b5cad}.bot{color:#1b6e2e}.err{color:#a4262c;font-weight:600}.sys{color:#777;font-size:13px}
  form{display:flex;gap:8px;margin-top:12px} input{flex:1;padding:8px} button{padding:8px 16px}
  code{background:#eee;padding:1px 4px;border-radius:3px}
</style></head><body>
<h1>Copilot DLP test harness</h1>
<p class="sys">Speaks the Copilot Chat SignalR protocol. Status: <span id="status">connecting…</span></p>
<div id="log"></div>
<form id="f"><input id="q" autocomplete="off" placeholder="Message"><button>Send</button></form>
<p class="sys">Try: <code>What is the capital of France?</code> · <code>My SSN is 078-05-1120</code> · <code>Card 4111 1111 1111 1111</code></p>
<script>
const RS = "\\x1e";
const log = (cls, text) => { const p = document.createElement("div"); p.className = cls; p.textContent = text; document.getElementById("log").appendChild(p); };
const status = (t) => document.getElementById("status").textContent = t;
let ws, nextId = 0;
const pending = new Map();
function connect() {
  ws = new WebSocket("wss://" + location.host + "/m365Copilot/Chathub/harness-user@harness-tenant?access_token=harness");
  ws.onopen = () => ws.send(JSON.stringify({ protocol: "json", version: 1 }) + RS);
  ws.onmessage = (e) => {
    for (const rec of String(e.data).split(RS).filter(Boolean)) {
      const m = JSON.parse(rec);
      if (!m.type) { status("connected · " + new URL(ws.url).search.replace("access_token=harness", "access_token=…")); continue; }
      if (m.type === 1 && m.target === "update") { const b = pending.get(m.arguments[0].invocationId); if (b) b.textContent = m.arguments[0].text; }
      // A failed turn, as the Copilot service reports it: StreamItem with an error result.
      if (m.type === 2 && m.item && m.item.result && m.item.result.value !== "Success") {
        const b = pending.get(m.invocationId); pending.delete(m.invocationId);
        if (b) b.remove(); log("err", "Copilot error: " + (m.item.result.message || m.item.result.value));
      }
      if (m.type === 3) {
        const b = pending.get(m.invocationId); pending.delete(m.invocationId);
        if (m.error) { if (b) b.remove(); log("err", "Copilot error: " + m.error); }
      }
    }
  };
  ws.onclose = (e) => { status("closed (" + e.code + ")"); };
  ws.onerror = () => status("connection failed: blocked or unreachable");
}
document.getElementById("f").onsubmit = (e) => {
  e.preventDefault();
  const q = document.getElementById("q"); const text = q.value.trim(); if (!text) return; q.value = "";
  const id = String(nextId++);
  log("user", "You: " + text);
  const b = document.createElement("div"); b.className = "bot"; b.textContent = "…"; document.getElementById("log").appendChild(b);
  pending.set(id, b);
  ws.send(JSON.stringify({ type: 4, target: "chat", invocationId: id, arguments: [{
    source: "harness", sessionId: "harness-session", isStartOfSession: id === "0",
    message: { author: "user", inputMethod: "Keyboard", text, locale: "en-us", messageType: "Chat" } }] }) + RS);
};
setInterval(() => ws && ws.readyState === 1 && ws.send(JSON.stringify({ type: 6 }) + RS), 15000);
connect();
</script></body></html>`;

function hub(request) {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (event) => {
    for (const record of String(event.data).split(RS).filter(Boolean)) {
      let msg;
      try { msg = JSON.parse(record); } catch { continue; }
      if (msg.protocol) { server.send("{}" + RS); continue; }
      if (msg.type === 6) { server.send(JSON.stringify({ type: 6 }) + RS); continue; }
      if (msg.type === 4 && msg.target === "chat") {
        // Echo shows exactly what reached the "Microsoft" side.
        const text = `Harness received: "${msg.arguments?.[0]?.message?.text ?? ""}"`;
        server.send(JSON.stringify({ type: 1, target: "update", arguments: [{ invocationId: msg.invocationId, text }] }) + RS);
        server.send(JSON.stringify({ type: 3, invocationId: msg.invocationId }) + RS);
      }
    }
  });
  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.toLowerCase().startsWith("/m365copilot/chathub/")) {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      return hub(request);
    }
    if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    return new Response("Not found", { status: 404 });
  },
};
