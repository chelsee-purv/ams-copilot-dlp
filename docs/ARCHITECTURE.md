# Architecture

## Goal

Stop sensitive data typed into Microsoft 365 Copilot Chat **before it leaves the device**, using AMS's Cloudflare DLP profiles, with user identity in Cloudflare logs. Any client that can't be inspected must not be able to reach Copilot Chat.

## Components

| # | Component | Where | Role |
|---|---|---|---|
| 1 | **AMS Copilot DLP extension** | Edge (and Chrome), force-installed by Intune | Holds each outgoing Copilot prompt, gets a DLP verdict, then sends or withholds it. Tags the Copilot chat connection with `amsdlp=1`. |
| 2 | **Gateway DLP policy** | Cloudflare Gateway | Scans the prompt with AMS's DLP profiles on its way to the decision endpoint, and blocks matches. |
| 3 | **Decision Worker** (`ams-copilot-dlp-check`) | Cloudflare Workers, custom domain | Confirms that Gateway forwarded the complete prompt, which means DLP allowed it. Stores and logs no content. |
| 4 | **Protected-client enforcement policy** | Cloudflare Gateway | Blocks any Copilot chat connection without `amsdlp=1`: desktop apps, unmanaged browsers, InPrivate, or a disabled extension. |
| 5 | **Cloudflare One Client** | Every device (already deployed) | Routes traffic through Gateway with TLS decryption and identity. |

**Option 2** replaces component 1 with a local DLP proxy (open-source mitmproxy plus the AMS addon) that does the same checks at the network layer, which also covers desktop apps. Components 2–5 are unchanged. See [OPTION-2-PROXY.md](OPTION-2-PROXY.md).

## Prompt flow

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant P as Copilot page<br/>(extension hook)
    participant X as Extension<br/>service worker
    participant G as Cloudflare Gateway<br/>(DLP profiles)
    participant W as Decision Worker
    participant M as Microsoft<br/>substrate.office.com

    Note over P,M: Connect: hook adds amsdlp=1, Gateway enforcement policy allows it
    P->>G: WebSocket upgrade …/Chathub/…?amsdlp=1
    G->>M: permitted
    U->>P: Types prompt, presses Send
    P->>P: Copilot calls socket.send(frame), hook holds it
    P->>X: Prompt text
    X->>G: POST /v1/check (text/plain)
    alt No DLP match
        G->>W: forwarded
        W-->>X: 200, x-ams-dlp-decision: allow, x-ams-dlp-bytes: n
        X-->>P: allow
        P->>M: Original frame sent
    else DLP match
        G-->>X: Block (403 / block page)
        X-->>P: block: sensitive-data
        P->>P: Frame discarded, failed turn returned to Copilot (inline message + Try again), banner shown
    end
```

## Decision rules

The extension allows a prompt **only** when the decision Worker answers `200` with `x-ams-dlp-decision: allow` **and** `x-ams-dlp-bytes` equal to the number of bytes sent. That answer can only arrive if Gateway forwarded the whole prompt, so its DLP inspection permitted it.

| Outcome | Cause | Action | Affected by `failMode` |
|---|---|---|---|
| `clean` | Worker confirmed full receipt | Send | No |
| `sensitive-data` | Gateway blocked (403, block-page redirect) | Withhold, show block message | **No, always blocks** |
| `unverified` | Timeout, network error, Worker deny, byte mismatch, no endpoint configured, prompt > 1 MiB, extension fault | Withhold, show "couldn't be checked" message | Yes (`closed` default: block; `open`: send) |
| `uninspectable` | Binary or malformed frame on the hub | Withhold, close socket | No |

Handshake, ping and telemetry frames carry no user content and are sent without a check. Frames are serialized per connection, so ordering is preserved while a verdict is pending.

## Coverage

| Surface | Result |
|---|---|
| Copilot Chat in Edge/Chrome (`copilot.cloud.microsoft`, `m365.cloud.microsoft`) | **Inline DLP** |
| Copilot in Teams web and Office web apps, if they use the same hub | **Inline DLP**. Content scripts run in all Microsoft 365 frames; confirm per surface during the pilot |
| Copilot in Teams/Office **desktop** apps and the Microsoft 365 Copilot app | **Option 1:** blocked from connecting by the enforcement policy; users use Copilot in Edge. **Option 2:** inline DLP for apps that use the system proxy and certificate store ([confirm per app in the pilot](OPTION-2-PROXY.md#desktop-app-coverage)) |
| InPrivate, other browsers, extension disabled or proxy stopped | **Blocked** from connecting by the enforcement policy (Option 2 also covers other browsers that use the system proxy) |
| Files attached to a Copilot prompt | Uploaded over HTTP: add a Gateway DLP policy on the upload endpoint (pilot task, [DEPLOYMENT.md §7](DEPLOYMENT.md#7-attachments)) |
| Files Copilot reads from OneDrive/SharePoint/Outlook | Cloud-side; [Cloudflare CASB for Microsoft 365 Copilot](https://developers.cloudflare.com/cloudflare-one/integrations/cloud-and-saas/microsoft-365/m365-copilot/) gives findings, and Gateway DLP on OneDrive/SharePoint uploads stops sensitive files at entry |
| Consumer Copilot (`copilot.com`, personal accounts) | **Inline DLP**. It uses the same hub and message format (tested end to end). Alternatively, block it as unsanctioned with a Gateway policy on `copilot.com` and `copilot.microsoft.com` |

## Security model

- **Fails closed.** Every failure (Worker down, Gateway path missing, extension broken, unknown frame format) withholds the prompt by default. A Gateway DLP block never fails open, even with `failMode: open`.
- **Bypass resistant.** The enforcement policy means only connections opened by the extension reach Copilot Chat. If Microsoft changes the client so the hook no longer runs, connections lose the marker and are blocked, so a change shows up as an outage rather than silent leakage.
- **Real DLP engine.** Detection uses the same Cloudflare DLP profiles (predefined, custom, EDM, AI context analysis) and Gateway logging as the rest of AMS's DLP program. There's no separate regex set to maintain.
- **Identity.** Each check is a normal Gateway HTTP request from the user's device, so Gateway logs record user, device and matched DLP profile.
- **No content at rest.** The Worker counts bytes and discards the body. The extension logs reason codes only. Gateway DLP payload logging follows AMS's existing Gateway settings.
- **Proof of Gateway path (optional).** With `GATEWAY_SECRET` set, the Worker rejects requests that lack a header injected by a Gateway Allow policy. That stops the endpoint from being used outside Gateway.
- **Threat model.** The design prevents accidental and casual exfiltration by managed users. It doesn't defend against a local administrator who tampers with the browser, or a compromised Microsoft page script.

## Operational considerations

- **Microsoft protocol dependency.** The hub path and SignalR message format are Microsoft implementation details, not a published API. The extension is built to fail closed when they change, and [OPERATIONS.md](OPERATIONS.md#compatibility-monitoring) defines the monitoring and update process.
- **TLS decryption of `substrate.office.com`.** The enforcement policy needs to see the upgrade URL, so this host must be decrypted. Microsoft 365 is often excluded from inspection, so the pilot must confirm Outlook, Teams and search behave normally with it decrypted ([DEPLOYMENT.md §2](DEPLOYMENT.md#2-gateway-routing-and-decryption)).
- **Latency.** One extra HTTPS round trip per prompt through Gateway (typically tens of milliseconds), before Copilot starts generating.
