"""AMS Copilot DLP proxy (Option 2): a mitmproxy addon for clients that can't run the browser extension.

Runs on each device as a local service. A PAC file sends only the Copilot hub host to it, so
desktop apps (Teams, Outlook, Office, Windows Copilot) and any browser are covered without a
browser extension. Shares the extension's design (docs/ARCHITECTURE.md):

- Each outgoing prompt is sent to the decision endpoint through the device's Cloudflare One Client.
  Gateway DLP (AMS's profiles) blocks matches; the decision Worker confirms clean prompts.
- Blocked prompts are dropped before they reach Microsoft, and Copilot is told the turn failed
  (inline message + Try again). Anything that can't be checked is withheld (fail closed).
- The upstream hub connection is tagged amsdlp=1, so Gateway's protected-client policy applies.

Run:
    mitmdump -s copilot_dlp_proxy.py --listen-host 127.0.0.1 --listen-port 8080 \\
        --allow-hosts '^substrate\\.office\\.com(:443)?$' \\
        --set copilot_dlp_endpoint=https://copilot-dlp.example.com/v1/check \\
        --set copilot_dlp_ca_bundle=/path/to/ca-bundle-with-cloudflare-root.pem \\
        --set ssl_verify_upstream_trusted_ca=/path/to/ca-bundle-with-cloudflare-root.pem
"""
from __future__ import annotations

import asyncio
import json
import os
import ssl
import time
import urllib.error
import urllib.request
from pathlib import Path

from mitmproxy import ctx, http

RS = "\x1e"
# Keep in step with extension/src/core.js (unit-tested).
HUBS = (
    ("substrate.office.com", "/m365copilot/chathub"),
    ("substrate.office.com", "/m365copilot/streamhub"),
)
MARKER_NAME = "amsdlp"
MARKER_VALUE = "1"
TELEMETRY_TARGETS = {"metrics"}
INVOCATION, STREAM_ITEM, COMPLETION, STREAM_INVOCATION = 1, 2, 3, 4
MAX_BYTES = 1024 * 1024
USER_AGENT = "AMS-Copilot-DLP-Proxy/1.0"  # Cloudflare's Browser Integrity Check rejects the default Python agent.
MESSAGES = {
    "blocked": "Your message wasn't sent because it contains sensitive data. Remove it and try again.",
    "unverified": "Your message wasn't sent because it couldn't be checked for sensitive data. Try again, or contact the IT service desk.",
}


def is_hub(host: str, path: str, extra_hosts: tuple = ()) -> bool:
    host, path = host.lower(), path.lower()
    if any(host == h and path.startswith(p) for h, p in HUBS):
        return True
    # Test builds only: the same hub paths on a stand-in host.
    return host in extra_hosts and any(path.startswith(p) for _, p in HUBS)


def collect_strings(value, out: list) -> list:
    stack = [value]
    while stack:
        v = stack.pop()
        if isinstance(v, str):
            out.append(v)
        elif isinstance(v, list):
            stack.extend(reversed(v))
        elif isinstance(v, dict):
            stack.extend(reversed(list(v.values())))
    return out


def analyze(data) -> dict:
    """Same classification as core.js: pass | check (text, invocation_ids) | uninspectable."""
    if not isinstance(data, str):
        return {"kind": "uninspectable"}
    strings: list = []
    invocation_ids: list = []
    needs_check = False
    for record in (r for r in data.split(RS) if r.strip()):
        try:
            msg = json.loads(record)
        except json.JSONDecodeError:
            return {"kind": "uninspectable"}
        if not isinstance(msg, dict):
            return {"kind": "uninspectable"}
        if msg.get("type") not in (INVOCATION, STREAM_INVOCATION) or str(msg.get("target")).lower() in TELEMETRY_TARGETS:
            continue
        needs_check = True
        collect_strings(msg.get("arguments"), strings)
        if isinstance(msg.get("invocationId"), str):
            invocation_ids.append(msg["invocationId"])
    if not needs_check:
        return {"kind": "pass"}
    return {"kind": "check", "text": "\n".join(strings), "invocation_ids": invocation_ids}


def failed_turn(invocation_ids: list, message: str) -> bytes:
    """End only the blocked invocations, the way Copilot's service ends a failed turn (docs/PROTOCOL.md)."""
    out = ""
    for i in invocation_ids:
        out += json.dumps({"type": STREAM_ITEM, "invocationId": i, "item": {"result": {"value": "InvalidRequest", "message": message}}}) + RS
        out += json.dumps({"type": COMPLETION, "invocationId": i}) + RS
    return out.encode()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # A redirect means Gateway's block page; report it, don't follow it.


def make_opener(ca_bundle: str = ""):
    """The decision call goes through Gateway, which re-signs TLS: trust the Cloudflare root (ca_bundle)."""
    context = ssl.create_default_context(cafile=ca_bundle or None)
    # Go direct (through the Cloudflare One Client), never via a system or PAC proxy, which could be this proxy.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect, urllib.request.HTTPSHandler(context=context))


def check_text(text: str, endpoint: str, fail_mode: str, timeout: float, opener=None) -> dict:
    """Same decision rules as extension/src/verdict.js."""
    body = text.encode("utf-8")

    def unverified(detail: str) -> dict:
        if fail_mode == "open":
            return {"action": "allow", "reason": "unverified-fail-open", "detail": detail}
        return {"action": "block", "reason": "unverified", "detail": detail, "message": MESSAGES["unverified"]}

    if not endpoint:
        return unverified("no-endpoint")
    if len(body) > MAX_BYTES:
        return unverified("too-large")
    request = urllib.request.Request(endpoint, data=body, method="POST",
                                     headers={"content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
                                              "user-agent": USER_AGENT})
    body_start = b""
    try:
        response = (opener or make_opener()).open(request, timeout=timeout)
        status, headers = response.status, response.headers
        response.read()
    except urllib.error.HTTPError as error:
        status, headers = error.code, error.headers
        body_start = error.read(64)
    except Exception as error:  # noqa: BLE001 - any transport failure is "unverified"
        return unverified("timeout" if "timed out" in str(error).lower() else "network")

    decision = headers.get("x-ams-dlp-decision")
    if status == 200 and decision == "allow":
        return {"action": "allow", "reason": "clean"} if headers.get("x-ams-dlp-bytes") == str(len(body)) else unverified("integrity")
    if status == 403 and body_start.startswith(b"error code:"):
        return unverified("edge-error")  # A Cloudflare edge rule (WAF, bot check), not a DLP match.
    if not decision and (status == 403 or 300 <= status < 400):
        return {"action": "block", "reason": "sensitive-data", "message": MESSAGES["blocked"]}
    return unverified(f"worker-{decision}" if decision else f"status-{status}")


def log(event: dict) -> None:
    """Decision metadata only. Never prompt text, URLs with query strings, or tokens."""
    path = Path(os.environ.get("COPILOT_DLP_PROXY_LOG", Path.home() / "copilot-dlp-proxy.jsonl"))
    event["ts"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a") as f:
        f.write(json.dumps(event) + "\n")


class CopilotDlpProxy:
    def __init__(self):
        self.opener = None
        self.extra_hosts: tuple = ()

    def load(self, loader):
        loader.add_option("copilot_dlp_endpoint", str, "", "Decision endpoint, https://<host>/v1/check")
        loader.add_option("copilot_dlp_fail_mode", str, "closed", "closed (default) or open")
        loader.add_option("copilot_dlp_timeout", float, 4.0, "Decision timeout in seconds")
        loader.add_option("copilot_dlp_ca_bundle", str, "", "PEM bundle that includes the Cloudflare Gateway root")
        loader.add_option("copilot_dlp_extra_hosts", str, "", "Test only: comma-separated stand-in hub hosts")

    def configure(self, updated):
        if "copilot_dlp_ca_bundle" in updated or self.opener is None:
            self.opener = make_opener(ctx.options.copilot_dlp_ca_bundle)
        if "copilot_dlp_extra_hosts" in updated:
            self.extra_hosts = tuple(h.strip().lower() for h in ctx.options.copilot_dlp_extra_hosts.split(",") if h.strip())

    def _hub(self, flow: http.HTTPFlow) -> bool:
        return is_hub(flow.request.pretty_host, flow.request.path, self.extra_hosts)

    def request(self, flow: http.HTTPFlow):
        # Tag the hub connection so Gateway's protected-client policy lets it through.
        if self._hub(flow):
            flow.request.query[MARKER_NAME] = MARKER_VALUE

    def websocket_start(self, flow: http.HTTPFlow):
        if self._hub(flow):
            log({"event": "hub-open", "host": flow.request.pretty_host, "path": flow.request.path.split("?")[0][:60]})

    async def websocket_message(self, flow: http.HTTPFlow):
        if not self._hub(flow):
            return
        message = flow.websocket.messages[-1]
        if not message.from_client:
            return
        analysis = analyze(message.text if message.is_text else None)
        if analysis["kind"] == "pass":
            return
        if analysis["kind"] == "check":
            verdict = await asyncio.to_thread(
                check_text, analysis["text"], ctx.options.copilot_dlp_endpoint,
                ctx.options.copilot_dlp_fail_mode, ctx.options.copilot_dlp_timeout, self.opener)
        else:
            verdict = {"action": "block", "reason": "uninspectable", "message": MESSAGES["unverified"]}
        log({"event": "copilot-dlp-decision", "action": verdict["action"], "reason": verdict["reason"],
             "detail": verdict.get("detail", ""), "invocations": len(analysis.get("invocation_ids", []))})
        if verdict["action"] == "allow":
            return

        message.drop()
        if analysis["kind"] == "check" and analysis["invocation_ids"]:
            ctx.master.commands.call("inject.websocket", flow, True,
                                     failed_turn(analysis["invocation_ids"], verdict.get("message", MESSAGES["blocked"])))
        elif analysis["kind"] == "uninspectable":
            flow.kill()


addons = [CopilotDlpProxy()]
