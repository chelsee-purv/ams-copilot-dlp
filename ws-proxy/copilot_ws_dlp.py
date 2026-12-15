"""mitmproxy addon: inline DLP for Microsoft Copilot WebSocket prompts.

Lab proof of concept, not a production control. Gateway does not inspect
WebSocket frames, so this proxy terminates TLS for the Copilot chat hub hosts only,
parses each client->server SignalR record (JSON terminated by 0x1E), scans
every string key and value, and drops the frame before it reaches Microsoft
when a pattern matches or the frame cannot be inspected.

Run (bind to loopback; see ws-proxy/README.md):
    mitmdump -s copilot_ws_dlp.py --listen-host 127.0.0.1 --listen-port 8080 \
        --allow-hosts '^(substrate\\.office\\.com|copilot\\.microsoft\\.com)(:443)?$'
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path

from mitmproxy import ctx, http

RS = "\x1e"
LOG = Path(os.environ.get("COPILOT_WS_DLP_LOG", Path.home() / "copilot-ws-dlp.jsonl"))
# (host, lowercase path prefix). Paths observed in captures; see FINDINGS.md.
HUBS = (
    ("substrate.office.com", "/m365copilot/chathub"),
    ("substrate.office.com", "/m365copilot/streamhub"),
    ("copilot.microsoft.com", "/c/api/chat"),
)
# SignalR message types: https://github.com/dotnet/aspnetcore/blob/main/src/SignalR/docs/specs/HubProtocol.md
SIGNALR_COMPLETION = 3
SIGNALR_CLOSE = 7
BLOCK_MESSAGE = "Blocked by DLP: this prompt contains sensitive data ({}). Remove it and try again."
UNINSPECTABLE_MESSAGE = "Blocked by DLP: this message could not be inspected. Contact your administrator."


def luhn(value: str) -> bool:
    digits = re.sub(r"[\s-]", "", value)
    if not 13 <= len(digits) <= 19:
        return False
    total = 0
    for i, ch in enumerate(reversed(digits)):
        n = int(ch)
        if i % 2:
            n = n * 2 - 9 if n * 2 > 9 else n * 2
        total += n
    return total % 10 == 0


def ssn_ok(value: str) -> bool:
    d = value.replace("-", "")
    area = int(d[:3])
    return area not in (0, 666) and area < 900 and int(d[3:5]) != 0 and int(d[5:]) != 0


def aba_ok(value: str) -> bool:
    d = [int(c) for c in value]
    return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + d[2] + d[5] + d[8]) % 10 == 0


# Same example set as src/enforce.ts. Illustrative only; not Cloudflare DLP profiles.
PATTERNS = [
    ("US SSN", re.compile(r"\b(?:\d{3}-\d{2}-\d{4}|\d{9})\b"), ssn_ok),
    ("Credit Card Number", re.compile(r"\b(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6(?:011|5\d{2}))[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{0,4}\b"), luhn),
    ("US Bank Routing Number", re.compile(r"\b[0-3]\d{8}\b"), aba_ok),
    ("AWS Access Key", re.compile(r"\b(?:AKIA|ABIA|ACCA|ASIA)[A-Z0-9]{16}\b"), None),
    ("API Key/Secret", re.compile(r"(?i)(?:api[_-]?key|api[_-]?secret|access[_-]?token|secret[_-]?key|private[_-]?key)[\"']?\s*[:=]\s*[\"']?[A-Za-z0-9_\-/.+=]{32,}"), None),
]


def scan_text(text: str, found: set) -> None:
    for name, regex, validate in PATTERNS:
        for m in regex.finditer(text):
            if validate is None or validate(m.group(0)):
                found.add(name)
                break


def walk(value, found: set) -> None:
    stack = [value]
    while stack:
        v = stack.pop()
        if isinstance(v, str):
            scan_text(v, found)
        elif isinstance(v, list):
            stack.extend(v)
        elif isinstance(v, dict):
            for key, item in v.items():
                scan_text(key, found)
                if isinstance(item, str):
                    scan_text(f"{key}={item}", found)
                stack.append(item)


def inspect(text: str) -> tuple[list, list, bool]:
    """Return (pattern names, SignalR invocation IDs, uninspectable) for one client frame."""
    found: set = set()
    invocation_ids: list = []
    uninspectable = False
    scan_text(text, found)
    records = [r for r in text.split(RS) if r.strip()] if RS in text else [text]
    for record in records:
        try:
            parsed = json.loads(record)
        except json.JSONDecodeError:
            uninspectable = True
            continue
        walk(parsed, found)
        if isinstance(parsed, dict) and isinstance(parsed.get("invocationId"), str):
            invocation_ids.append(parsed["invocationId"])
    return sorted(found), invocation_ids, uninspectable


def signalr_replies(invocation_ids: list, reason: str) -> list:
    """Fail only the blocked invocations so the hub connection, and the conversation, stay usable.
    With no invocation to answer (fire-and-forget records), nothing is sent back."""
    return [(json.dumps({"type": SIGNALR_COMPLETION, "invocationId": i, "error": reason}) + RS).encode()
            for i in invocation_ids]


def is_hub(flow: http.HTTPFlow) -> bool:
    host = flow.request.pretty_host.lower()
    path = flow.request.path.lower()
    return any(host == h and path.startswith(p) for h, p in HUBS)


def log(event: dict) -> None:
    # Never log message content, matched values, URLs with query strings, or tokens.
    event["ts"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    fd = os.open(LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a") as f:
        f.write(json.dumps(event) + "\n")


class CopilotWsDlp:
    def websocket_start(self, flow: http.HTTPFlow):
        if is_hub(flow):
            # Path only: the query string carries the access token.
            log({"event": "hub-open", "host": flow.request.pretty_host, "path": flow.request.path.split("?")[0][:60]})

    def websocket_message(self, flow: http.HTTPFlow):
        if not is_hub(flow):
            return
        msg = flow.websocket.messages[-1]
        if not msg.from_client:
            return
        if not msg.is_text:
            patterns, invocation_ids, uninspectable = [], [], True
            signalr = False
        else:
            text = msg.text
            patterns, invocation_ids, uninspectable = inspect(text)
            signalr = RS in text
        if not patterns and not uninspectable:
            return

        msg.drop()
        reason = BLOCK_MESSAGE.format(", ".join(patterns)) if patterns else UNINSPECTABLE_MESSAGE
        decision = "pattern-match" if patterns else "uninspectable"
        log({"event": "copilot-ws-dlp-block", "host": flow.request.pretty_host, "decision": decision,
             "patterns": patterns, "invocations": len(invocation_ids)})
        ctx.log.warn(f"DLP BLOCK on {flow.request.pretty_host}: {decision} {patterns}")

        if signalr:
            for reply in signalr_replies(invocation_ids, reason):
                ctx.master.commands.call("inject.websocket", flow, True, reply)
        else:
            # Consumer Copilot (not SignalR) or a binary frame: no safe in-band error, so close the socket.
            flow.kill()


addons = [CopilotWsDlp()]
