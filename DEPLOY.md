# Forward Worker runbook

> **Neither Worker protects Microsoft 365 Copilot Chat prompts.** Those prompts go over a WebSocket ([FINDINGS.md](FINDINGS.md)), and Gateway doesn't invoke Forward Workers for WebSockets. Use this runbook to (a) confirm which Copilot **HTTP** requests a Worker can see, (b) enforce JSON DLP on a prompt endpoint that turns out to be plain HTTP, and (c) set up Gateway DLP for Microsoft 365 files.

| Worker | Name | Config | What it does |
|---|---|---|---|
| Probe | `ams-copilot-dlp-probe` | `wrangler.jsonc` | Passes traffic through unchanged. Adds `x-copilot-forward-probe: invoked;no-dlp-inspection` and logs metadata only (method, media-type category, encoding category, body present, upstream status). Never reads bodies. |
| Enforcement POC | `ams-copilot-dlp-enforcement-poc` | `wrangler.enforce.jsonc` | Buffers one JSON `POST` to an exact `TARGET_HOST` + `TARGET_PATH`, scans it, and blocks on a match before calling `next()`. Fails closed on everything it can't inspect. |

Gateway Forward is in public beta, and Workers usage is billed under [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/). Deploy the Worker to the same account as the Gateway policies. That account needs a Workers subdomain; neither Worker has a public route.

## 1. Check the Gateway path

Installing the Cloudflare CA doesn't route or decrypt traffic by itself. For the test user or device, confirm:

- The Cloudflare One Client is connected, Gateway HTTP filtering and TLS decryption are on, and the destination shows up in **Gateway HTTP logs**.
- [Directly route Microsoft 365 traffic](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/device-settings/) is off for the test device. If it's on, Microsoft 365 is split-tunnel excluded and bypasses Gateway.
- The [Microsoft 365 Auto Generated](https://developers.cloudflare.com/cloudflare-one/traffic-controls/application-app-types/#microsoft-365-integration) Do Not Inspect policy, and any other Do Not Inspect policy, doesn't match the test traffic. Gateway doesn't invoke Workers for Do Not Inspect traffic.

Scope any routing or decryption change to the pilot users or devices. Don't change the organization's Microsoft 365 configuration globally.

## 2. Build and test

```bash
npm ci
npm run test:all
npx wrangler whoami          # confirm the correct customer account
```

## 3. Deploy the probe (optional, diagnostic)

```bash
npx wrangler deploy --dry-run
npx wrangler deploy
```

In **Cloudflare One → Traffic controls → Firewall policies → HTTP**, add a **Forward** policy to `ams-copilot-dlp-probe`. Scope it to one observed HTTP host (and method and path if they can be scoped reliably) and to the test user or device. Never use a Microsoft-wide selector.

```bash
npx wrangler tail ams-copilot-dlp-probe
```

Use Copilot and look for the probe header in DevTools, plus `copilot-forward-probe` events in the tail. A header on an unrelated request doesn't mean the prompt was seen. The WebSocket chat traffic will never show up here.

Policy notes: only the first matching Forward policy runs. An earlier Block, Do Not Inspect policy, split-tunnel exclusion or missing TLS decryption prevents invocation.

## 4. Deploy the enforcement POC (only for a verified HTTP prompt endpoint)

Only proceed if a capture shows the prompt in a plain HTTP `POST` with an `application/json` body and the prompt as a readable string. For Microsoft 365 Copilot Chat, it doesn't.

1. Set `TARGET_HOST` and `TARGET_PATH` in `wrangler.enforce.jsonc` to the exact host and path (no query string).
2. Deploy:

   ```bash
   npx wrangler deploy --config wrangler.enforce.jsonc --dry-run
   npx wrangler deploy --config wrangler.enforce.jsonc
   ```

3. Replace the probe's Forward policy with a Forward policy to `ams-copilot-dlp-enforcement-poc`, scoped to the same host, path, `POST` and pilot users. Don't attach it anywhere else, because every request it receives outside its target is blocked.

### Decisions and status codes

| Situation | Status | `x-dlp-decision` |
|---|---|---|
| Clean JSON, forwarded | upstream | `pass;request-json-scanned;response-uninspected` |
| Pattern match | 400 | `block;pattern-match` |
| `TARGET_HOST`/`TARGET_PATH` unset, or request outside them | 503 | `block;scope-mismatch` |
| Empty body, non-JSON, unsupported encoding (only identity/gzip/deflate allowed), invalid UTF-8/JSON, non-object JSON | 400 | `block;<reason>` |
| Over 8 MiB encoded or decoded | 413 | `block;encoded-too-large` / `block;decoded-too-large` |

Clean requests are forwarded with their original wire bytes (still compressed). Responses aren't inspected.

### Test

1. Clean prompt: normal answer, `pass;…` on the **prompt-bearing** response.
2. Synthetic SSN `078-05-1120`: `block;pattern-match`, a `copilot-dlp-findings` event naming `US SSN` in the tail, and the prompt never reaches the service. The client UI may not show the Worker's message.
3. Repeat for existing conversations, other modes, clients and uploads. The POC doesn't handle multipart, binary, base64-embedded content, or a prompt split across requests.
4. Correlate each test with Gateway HTTP logs (for identity) and Workers logs (for decisions).

### Continuing after a block

The Worker keeps no state. Each request is judged on its own body. If the client resends earlier sensitive text as conversation history, the next request is blocked too. That's correct behavior. Edit the prompt out of the conversation or start a new one.

### Clean up

Disable or delete the Forward policy **before** deleting the Worker. A policy that points at a deleted Worker returns HTTP 500 for matching requests.

## 5. Microsoft 365 file DLP

This is the part of Microsoft 365 that Gateway inspects inline today. Create a Gateway HTTP **Block** policy with:

- Application: OneDrive / SharePoint / Outlook (or verified hosts)
- DLP profile(s): the customer's profiles
- **Body Phase: Request Body** for uploads
- Scope: pilot users first

Test each real application and file type. Chunked uploads and embedded content vary by client. See [Gateway DLP policies](https://developers.cloudflare.com/cloudflare-one/data-loss-prevention/dlp-policies/).

Copilot reading files that already sit in Microsoft 365 happens cloud-side and never crosses the device. Cover it with [CASB for Microsoft 365 Copilot](https://developers.cloudflare.com/cloudflare-one/integrations/cloud-and-saas/microsoft-365/m365-copilot/) (findings, not inline blocks) and Purview.
