# Microsoft Copilot DLP: investigation and POCs

## Bottom line

**Cloudflare Gateway cannot inline-block sensitive prompts typed into Microsoft 365 Copilot Chat.** The prompt travels inside a WebSocket message (SignalR) to `substrate.office.com/m365Copilot/Chathub/`. Gateway does not inspect WebSocket messages, and [Gateway Forward Workers are bypassed for WebSockets](https://developers.cloudflare.com/cloudflare-one/traffic-controls/integrate-workers/forward-traffic/#known-limitations). AI Gateway doesn't help either, because Copilot has no setting to change its endpoint.

The recommended production approach for Microsoft 365 Copilot:

1. **Microsoft Purview DLP for Copilot** as the prompt-level control.
2. **Cloudflare CASB for Microsoft 365 Copilot** for visibility into prompts, responses and referenced files after the fact.
3. **Gateway DLP** on OneDrive, SharePoint and Outlook uploads, to stop sensitive files where they enter Microsoft 365.
4. **Gateway block or Browser Isolation** for consumer Copilot and high-risk groups.

[COVERAGE.md](COVERAGE.md) has the full product-by-product breakdown. [FINDINGS.md](FINDINGS.md) has the capture evidence.

## What's in this repo

| Component | Path | Status | Use it for |
|---|---|---|---|
| Coverage matrix | [COVERAGE.md](COVERAGE.md) | Current | Customer conversation: what covers what, and why the Claude Code approach doesn't carry over |
| Capture findings | [FINDINGS.md](FINDINGS.md) | Current | Evidence that the prompt goes over a WebSocket, plus the sanitized message shape |
| Forward probe Worker | `src/index.ts`, `wrangler.jsonc` | Works, diagnostic only | Confirms which Copilot **HTTP** requests reach a Forward Worker. Logs metadata only, never content |
| Forward enforcement Worker | `src/enforce.ts`, `wrangler.enforce.jsonc` | POC, **not applicable to Copilot Chat** | JSON request DLP for any prompt endpoint that turns out to be plain HTTP. Unconfigured by default (fails closed) |
| WebSocket DLP proxy | [ws-proxy/](ws-proxy/README.md) | **Lab demo only** | Shows that inline blocking of Copilot Chat prompts is technically possible with a TLS-intercepting proxy, and why that isn't a supportable production design |
| Forward Worker runbook | [DEPLOY.md](DEPLOY.md) | Current | Gateway routing checks, probe and enforcement deployment, Microsoft 365 file DLP |

## Quick start

```bash
npm ci
npm run test:all      # typecheck, Worker tests, proxy tests (python3, no mitmproxy needed)
```

- Forward Workers: follow [DEPLOY.md](DEPLOY.md).
- Lab WebSocket proxy: follow [ws-proxy/README.md](ws-proxy/README.md).

## Shared detection patterns

The enforcement Worker and the WebSocket proxy use the same example patterns: US SSN (with area, group and serial checks), credit card (Luhn), US bank routing number (ABA checksum), AWS access key ID, and generic `api_key=`/`secret_key=` style secrets. They are illustrative regexes, **not** Cloudflare DLP profiles. Expect false positives and false negatives. If you change one, change the other: `src/enforce.ts` (`patterns`) and `ws-proxy/copilot_ws_dlp.py` (`PATTERNS`).

## Data handling

- Neither component logs prompt text, matched values, URLs with query strings, tokens, or user identity. Logs record decision, reason and pattern names only. Correlate identity using Gateway HTTP logs.
- HAR files can contain session tokens and chat content. Keep them out of this repo (`*.har` is git-ignored) and don't share them.
- Test only with synthetic values such as SSN `078-05-1120` and card `4111 1111 1111 1111`.

## Origin

This repo is adapted from the Claude Code Forward Worker ([ams-claude-dlp](https://github.com/chelsee-purv/ams-claude-dlp)). That approach works for Claude Code because the customer controls the endpoint and prompts are plain HTTPS JSON. Microsoft 365 Copilot meets neither condition. See [COVERAGE.md](COVERAGE.md#why-the-claude-code-approach-does-not-carry-over).
