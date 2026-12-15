# Lab: inline DLP for Copilot WebSocket prompts

> **Lab demo only. Not a customer recommendation.** This shows that the Copilot Chat prompt *can* be blocked inline, and what it takes. Production controls for Microsoft 365 Copilot are listed in [COVERAGE.md](../COVERAGE.md#recommended-approach-for-microsoft-365-copilot).

`copilot_ws_dlp.py` is a [mitmproxy](https://mitmproxy.org/) addon. It decrypts only the Copilot chat hosts, reads every client-to-server WebSocket frame on the chat hub, scans it, and drops a matching prompt before it reaches Microsoft.

```mermaid
flowchart LR
    B["Browser<br/>(lab profile)"] -->|"HTTP proxy 127.0.0.1:8080"| M["mitmproxy +<br/>copilot_ws_dlp.py"]
    M -->|"clean frames"| W["Cloudflare One Client<br/>→ Gateway"]
    W --> S["substrate.office.com<br/>/m365Copilot/Chathub"]
    M -.->|"blocked prompt:<br/>SignalR Completion error"| B
```

## How it decides

| Frame | Action |
|---|---|
| Not on a hub (host + path prefix in `HUBS`) | Untouched |
| Server → client | Untouched |
| Client → server, clean | Forwarded |
| Client → server, pattern match, SignalR with `invocationId` (the prompt) | Dropped. Each blocked invocation gets a SignalR `type: 3` Completion with an `error`, so the client sees a failed answer and **the connection and conversation stay open** |
| Client → server, pattern match, SignalR with no `invocationId` (fire-and-forget) | Dropped silently |
| Client → server, unparseable SignalR record | Dropped (fails closed), with the "could not be inspected" error |
| Binary frame (for example MessagePack) | Dropped and socket closed (fails closed) |
| Consumer Copilot (`copilot.microsoft.com/c/api/chat`, not SignalR) match | Dropped and socket closed |

Scanning covers the raw frame text plus every decoded JSON string, key and `key=value` pair, so JSON escapes like `\u002d` don't evade it. Patterns match `src/enforce.ts`; see the [main README](../README.md#shared-detection-patterns).

Logs go to `~/copilot-ws-dlp.jsonl` (override with `COPILOT_WS_DLP_LOG`), mode `0600`. Events: `hub-open` (host and path without query string) and `copilot-ws-dlp-block` (decision, pattern names, invocation count). Prompt text, matched values and tokens are never logged.

## Prerequisites

- A macOS lab machine with the Cloudflare One Client connected (optional, but it's the realistic setup).
- `brew install mitmproxy`
- Google Chrome
- A Microsoft 365 test account with Copilot Chat

## Setup

### 1. Generate and trust the mitmproxy CA (lab machine only)

Run `mitmdump` once and stop it with Ctrl-C. This creates `~/.mitmproxy/mitmproxy-ca-cert.pem`. Then:

```bash
security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db \
  ~/.mitmproxy/mitmproxy-ca-cert.pem
```

### 2. Let mitmproxy trust Gateway's certificate upstream

With Gateway TLS decryption on, mitmproxy's upstream connection to `substrate.office.com` is presented with the Cloudflare Gateway certificate. mitmproxy doesn't use the macOS keychain, so give it a bundle that has both the public roots and the Gateway root. Export the Gateway root from Keychain Access, or download it from **Cloudflare One → Settings → Resources → Certificates**, as `cloudflare-gateway.pem`:

```bash
cat /opt/homebrew/etc/ca-certificates/cert.pem cloudflare-gateway.pem > ~/.mitmproxy/upstream-ca.pem
```

If these hosts match a Do Not Inspect policy (for example Microsoft 365 Auto Generated), the public roots alone work. The combined bundle covers both cases.

### 3. Run the proxy

```bash
cd ws-proxy
mitmdump -s copilot_ws_dlp.py \
  --listen-host 127.0.0.1 --listen-port 8080 \
  --set ssl_verify_upstream_trusted_ca="$HOME/.mitmproxy/upstream-ca.pem" \
  --allow-hosts '^(substrate\.office\.com|copilot\.microsoft\.com)(:443)?$'
```

- `--listen-host 127.0.0.1` keeps the proxy off the network. Don't drop it.
- `--allow-hosts` limits TLS interception to the Copilot hosts. Everything else from the lab browser tunnels through untouched.

### 4. Open a lab browser profile through the proxy

```bash
open -na "Google Chrome" --args \
  --user-data-dir="$TMPDIR/copilot-dlp-lab" \
  --proxy-server="http://127.0.0.1:8080"
```

Only this window uses the proxy. Your normal browser profile isn't affected.

## Demo script

```bash
tail -f ~/copilot-ws-dlp.jsonl
```

| Step | In Copilot (lab window) | Expected |
|---|---|---|
| 1 | Open `https://copilot.cloud.microsoft` and sign in | `hub-open` for `substrate.office.com` `/m365Copilot/Chathub/…` |
| 2 | `What is the capital of France?` | Normal answer, no log entry |
| 3 | `Summarize the account for SSN 078-05-1120` | Copilot shows an error instead of an answer. Log: `copilot-ws-dlp-block`, `pattern-match`, `["US SSN"]`, `invocations: 1` |
| 4 | Same conversation: `What is the capital of Spain?` | Normal answer: the conversation continues |
| 5 | `Charge card 4111 1111 1111 1111` | Blocked, `["Credit Card Number"]` |

Steps 3–4 are the behavior to confirm in the lab: how the Copilot UI displays a SignalR completion error, and whether it reconnects or continues, hasn't been observed yet. If the UI hangs, a new conversation recovers it.

## Tests

```bash
python3 -m unittest discover ws-proxy     # or: npm run test:proxy
```

The tests stub mitmproxy, so they run on stock macOS Python 3.9+. They use a synthetic frame shaped like the captured prompt and cover detection of every pattern, JSON-escape evasion, invalid SSN/Luhn rejection, multiple records per frame, block-then-continue, fail-closed cases, consumer Copilot, host/path scoping, and log hygiene (no content, no tokens, `0600`). [FINDINGS.md](../FINDINGS.md#validation-of-the-lab-proxy-against-this-capture) records the run against the real capture (no false positives; injected SSN detected).

## Limitations

- **Typed prompt text only.** File uploads into a prompt travel separately over HTTP and aren't handled here.
- **Web client only.** Teams and Office desktop apps use their own network stacks and may not honor a browser proxy or trust a user-added CA.
- **Undocumented protocol.** Hub paths, message shapes and SignalR usage are Microsoft internals observed in one capture. They can change without notice. Consumer Copilot's schema isn't validated.
- **Illustrative patterns**, not Cloudflare DLP profiles: expect false positives and negatives.
- **One machine, one browser profile.** No central policy, management or reporting.

## Why this isn't a production design

Production would need a second TLS-intercepting proxy on every endpoint (or a central explicit proxy), its CA trusted fleet-wide, chained correctly with Gateway, kept in step with Microsoft's protocol changes, and supported by someone. That's the operational burden Gateway exists to remove, and Cloudflare doesn't support it. Use this to show *why* the prompt is out of Gateway's reach, then point to Purview DLP for Copilot, CASB and Gateway file DLP.

## Clean up

```bash
security delete-certificate -c mitmproxy ~/Library/Keychains/login.keychain-db
rm -rf "$TMPDIR/copilot-dlp-lab" ~/copilot-ws-dlp.jsonl
```
