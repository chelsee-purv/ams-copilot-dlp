# Copilot DLP: what covers what

## Coverage by product

| Product | Gateway DLP / Forward Worker | AI Gateway | What works today |
|---|---|---|---|
| **Microsoft 365 Copilot Chat** (web, Teams, Office apps) | **No.** The prompt is sent over a WebSocket ([evidence](FINDINGS.md)). Gateway doesn't inspect WebSocket messages, and the Forward Worker never receives them. | **No.** The client has no setting to change its endpoint, and Microsoft calls its models from inside its own cloud. | **Microsoft Purview DLP for Copilot** (preview) restricts processing of sensitive prompts inside Microsoft. **Cloudflare CASB** reports DLP matches in prompts, responses and referenced files after the fact. |
| **Consumer Copilot** (copilot.microsoft.com) | **No.** Same WebSocket chat transport (`/c/api/chat`). | **No.** Same reason as above. | Block or isolate it with Gateway HTTP policies, and steer users to the sanctioned tenant. Browser Isolation can block paste and uploads but can't evaluate content. |
| **GitHub Copilot** (IDE) | Built-in models go directly to GitHub; coverage not validated. | **Partial, to verify.** Only bring-your-own-key models added through an OpenAI-compatible endpoint can be routed through AI Gateway. Copilot's built-in models can't. | Evaluate GitHub's own content exclusion and policy controls for built-in models. |
| **The customer's own apps on Azure OpenAI / Foundry** | Works if the traffic is decrypted HTTP. | **Yes.** Point the app's base URL at AI Gateway (Azure OpenAI provider) to apply DLP profiles, logging and guardrails. | AI Gateway is the recommended path. |
| **Files feeding Copilot** (OneDrive, SharePoint, Outlook) | **Yes.** Gateway DLP on uploads and downloads (Request Body phase). | N/A | Gateway DLP inline, plus CASB for files already at rest. |

## Why the Claude Code approach does not carry over

The Claude Code solution works for two reasons. Microsoft 365 Copilot fails both.

| | Claude Code | Microsoft 365 Copilot |
|---|---|---|
| **Who chooses the endpoint** | The customer. `ANTHROPIC_BASE_URL` can point the client at AI Gateway, and managed settings (`allowedProviders: ["customEndpoint"]`) lock it in. | Microsoft. There's no endpoint setting to redirect, and model calls happen inside Microsoft's cloud. |
| **How the prompt travels** | An ordinary HTTPS `POST` to `api.anthropic.com/v1/messages` with a JSON body. Gateway can decrypt it, and a Forward Worker can read and block it before it leaves. | A message sent over a live WebSocket connection to `substrate.office.com/m365Copilot/Chathub/` (SignalR). Gateway doesn't inspect WebSocket messages, and Forward Workers are bypassed for WebSockets. |
| **Result** | Two working options: AI Gateway (preferred) and the Forward Worker (backstop for enrolled devices). | Neither option can see the prompt. |

In short, Claude Code lets the customer choose where its traffic goes and sends prompts as normal web requests. Microsoft 365 Copilot does neither.

## Recommended approach for Microsoft 365 Copilot

1. **Purview DLP for Copilot** as the prompt-level control. Confirm licensing and tenant availability. Note that it [doesn't scan files uploaded directly into prompts](https://learn.microsoft.com/en-us/purview/dlp-microsoft365-copilot-location-learn-about) and acts inside Microsoft after submission.
2. **Cloudflare CASB for Microsoft 365 Copilot** ([docs](https://developers.cloudflare.com/cloudflare-one/integrations/cloud-and-saas/microsoft-365/m365-copilot/)) for visibility and audit of prompts, responses and referenced files.
3. **Gateway DLP on OneDrive, SharePoint and Outlook** to stop sensitive files where they enter Microsoft 365. See [DEPLOY.md §5](DEPLOY.md#5-microsoft-365-file-dlp).
4. **Browser Isolation or block policies** for high-risk groups or unsanctioned Copilot use.

## Lab-only: inline WebSocket DLP proxy

[ws-proxy/](ws-proxy/README.md) is a mitmproxy addon that intercepts the Copilot hub WebSocket, scans each prompt, and drops matching prompts before they reach Microsoft. It answers the "is inline blocking technically possible?" question with a yes. But it needs a second TLS-intercepting proxy on every endpoint, it depends on an undocumented Microsoft protocol, and it isn't a Cloudflare product. **Use it for demos, not as a customer recommendation.**

## Unproven experiment

SignalR can normally fall back from WebSockets to HTTP (Server-Sent Events or long polling). Blocking the WebSocket upgrade for a single test user might force Copilot onto HTTP requests that Gateway DLP or the Forward Worker could inspect. This hasn't been tested. Microsoft may disable the fallback, it may break Copilot, and it can change without notice. Treat it as a lab experiment only.
