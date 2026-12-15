# Copilot Chat prompt transport

This is the protocol the extension is built against, taken from Microsoft 365 Copilot web client captures (`copilot.cloud.microsoft`, new conversation, typed prompt). No HAR files, session identifiers, credentials or customer content are stored in this repository.

## Summary

| Property | Observed value |
|---|---|
| Connection | `GET wss://substrate.office.com/m365Copilot/Chathub/{userId}@{tenantId}?…` → `101 Switching Protocols` |
| Protocol | ASP.NET Core SignalR, JSON hub protocol (`{"protocol":"json","version":1}`), records terminated by `0x1E` |
| Auth | Access token in the WebSocket URL query string |
| Prompt | SignalR **StreamInvocation** (`type: 4`), `target: "chat"`, with an `invocationId` |
| Prompt text | `arguments[0].message.text` |
| Response | Server sends `type: 1` `target: "update"` records (about 26 per answer), a `type: 2` stream item, then a `type: 3` completion |
| Other client frames | Handshake, `type: 6` pings, and `type: 1` `target: "Metrics"` telemetry (timings only) |

Sanitized prompt record (values replaced by type; many fields omitted):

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

## Why this drives the design

- The prompt never appears in an HTTP request body. Gateway sees the WebSocket upgrade (`GET`, no body) but not the frames, and [Gateway Forward Workers aren't invoked for WebSockets](https://developers.cloudflare.com/cloudflare-one/traffic-controls/integrate-workers/forward-traffic/#known-limitations). The prompt has to be intercepted before it enters the socket, which is what the extension does.
- The upgrade request *is* visible to Gateway once decrypted, including its URL query. That's how the enforcement policy confirms the extension opened the connection (`amsdlp=1`).
- The prompt is a StreamInvocation with an `invocationId`. The extension can end just that invocation with a SignalR `Completion` error. The user sees a failed message, and the connection and conversation stay usable.
- Telemetry (`Metrics`), pings and the handshake carry no user content and skip the DLP round trip.

## Validation against the capture

`extension/src/core.js` was run locally against every client-sent frame in the capture:

| Check | Result |
|---|---|
| Hub URL recognized | Yes (both connections) |
| 9 client frames classified | 8 `pass` (handshake, pings, metrics), 1 `check` (the prompt) |
| Prompt text extracted for DLP | Yes (synthetic marker present; 2.8 KB sent to the check endpoint) |
| Invocation ID found | Yes (1) |

The unit tests use a synthetic frame with this shape (`test/extension.test.mjs`).

## Re-capturing after a Microsoft change

Use this when the compatibility checks in [OPERATIONS.md](OPERATIONS.md#compatibility-monitoring) flag a change, or to validate a new surface (Teams web, Office web apps).

1. Open the Copilot surface in a browser **without** the extension. DevTools → **Network** → **Preserve log**, clear, reload.
2. Send a synthetic prompt such as `CF_DLP_PROBE_4829` and wait for the full answer.
3. Check **Fetch/XHR** for the marker in request bodies, then the **WS** filter. Open each WebSocket's **Messages** tab.
4. Record host, path template, protocol, message type and the field holding the prompt. Update `HUBS` / `TELEMETRY_TARGETS` in `extension/src/core.js`, the enforcement policy regex, and this document.

Treat any HAR export as a credential: it contains access tokens and chat content.
