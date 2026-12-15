// AMS Copilot DLP (Option 2): send only the Copilot hub host to the local DLP proxy.
// Everything else keeps its normal path (the Cloudflare One Client still applies to all traffic).
// DIRECT fallback keeps other substrate.office.com services (Outlook, Teams, search) working if the
// proxy is down. Copilot chat still can't bypass DLP: without the proxy, the hub connection has no
// amsdlp=1 marker and Gateway's protected-client policy refuses it.
function FindProxyForURL(url, host) {
  host = host.toLowerCase();
  if (host === "substrate.office.com") return "PROXY 127.0.0.1:8080; DIRECT";
  return "DIRECT";
}
