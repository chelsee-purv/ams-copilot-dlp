# Capture findings: how Microsoft 365 Copilot Chat sends a prompt

These findings cover the observed client and mode only: the Microsoft 365 Copilot web client at `copilot.cloud.microsoft`, in a new conversation, typing a prompt. They are not evidence for every Copilot surface (Teams, Office apps, file uploads, agents). No HAR files, session identifiers, credentials or customer content are stored in this repository.

## Captures examined

| Capture | Date | What it showed |
|---|---|---|
| `copilot.cloud.microsoft.har` | 2026-11-30 | Page load and history only: `GET /chat/conversation/{id}` (NDJSON with user and bot messages) and `POST /events` telemetry. No prompt submission captured. |
| `copilot.cloud.microsoft (1).har` | 2026-11-30 | The synthetic marker `CF_DLP_PROBE_4829` in a **sent WebSocket frame**. The prompt goes over a WebSocket, not HTTP. |

## Prompt transport

| Property | Observed value |
|---|---|
| Connection | `GET wss://substrate.office.com/m365Copilot/Chathub/{userId}@{tenantId}?…` → `101 Switching Protocols` |
| Protocol | ASP.NET Core SignalR, JSON hub protocol (`{"protocol":"json","version":1}`), records terminated by `0x1E` |
| Auth | Access token in the WebSocket URL query string (so never log query strings) |
| Prompt message | SignalR **StreamInvocation** (`type: 4`), `target: "chat"`, with an `invocationId` |
| Prompt location | `arguments[0].message.text` |
| Response | Server sends `type: 1` `target: "update"` records (about 26 per answer), then a `type: 2` stream item and a `type: 3` completion |
| Other client frames | `type: 6` pings, and `type: 1` `target: "Metrics"` fire-and-forget records (timings, no prompt text) |

Sanitized shape of the prompt record (values replaced by type; many fields omitted):

```json
{
  "type": 4,
  "target": "chat",
  "invocationId": "str",
  "arguments": [{
    "source": "str", "clientCorrelationId": "str", "sessionId": "str",
    "optionsSets": ["str"], "streamingMode": "str", "isStartOfSession": "bool",
    "clientInfo": { "clientPlatform": "str", "clientAppName": "str", "...": "..." },
    "message": {
      "author": "str", "inputMethod": "str", "text": "<PROMPT>",
      "locale": "str", "messageType": "str", "experienceType": "str", "...": "..."
    }
  }]
}
```

## What this means

- **Gateway HTTP policies and Gateway DLP** see only the upgrade request (`GET`, no body). They never see the frames.
- **Gateway Forward Workers** are not invoked at all. The [Forward docs](https://developers.cloudflare.com/cloudflare-one/traffic-controls/integrate-workers/forward-traffic/#known-limitations) say: "Gateway does not invoke a Worker for CONNECT tunnels, WebSocket connections, protocol upgrades, or HTTP trailers."
- **Blocking the whole WebSocket** with a Gateway HTTP policy on `substrate.office.com` + path `/m365Copilot/Chathub` blocks Copilot Chat entirely. That's an all-or-nothing control, not DLP.
- **A TLS-intercepting WebSocket proxy** can see and drop the frame. Because the prompt is a StreamInvocation with an `invocationId`, the proxy can fail *only that prompt* with a SignalR completion error and leave the conversation connected. See [ws-proxy/](ws-proxy/README.md). It's a lab demo, not a production control.

## Validation of the lab proxy against this capture

The WebSocket proxy's `inspect()` function was run locally against every client-sent frame in the second capture. Nothing from the capture was written to disk or printed beyond the results:

| Test | Result |
|---|---|
| All 9 real client frames (handshake, pings, prompt, metrics) | 0 findings, 0 uninspectable (no false positives) |
| Real prompt frame identified as an invocation | 1 `invocationId` found |
| Real prompt frame with `078-05-1120` inserted into `message.text` | `US SSN` detected |

## Taking another capture

Only needed for a different client, mode or surface (Teams, Word, file upload, agents).

1. Open the Copilot tab, open DevTools → **Network**, turn on **Preserve log**, clear the list and reload.
2. Send a synthetic prompt such as `CF_DLP_PROBE_4829` and wait for the full answer.
3. Check **Fetch/XHR** for the marker in request payloads, then the **WS** filter. Select each WebSocket and open its **Messages** tab. HAR export can omit frame contents, so check in the UI too.
4. Export the HAR only if needed. Treat it as a credential: it contains access tokens and chat content. Don't commit it or send it unredacted.

Record: host, path template (IDs replaced), method, transport, content type/encoding, and the sanitized message shape.
