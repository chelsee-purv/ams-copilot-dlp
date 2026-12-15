# AMS Copilot DLP

Inline data loss prevention for **Microsoft 365 Copilot Chat**. Prompts are checked against AMS's Cloudflare DLP profiles before they leave the device. Sensitive prompts are stopped, and the user can keep working in the same conversation.

## How it works

Copilot sends prompts over a WebSocket ([PROTOCOL.md](docs/PROTOCOL.md)), which network proxies can't inspect message by message. This solution checks each prompt in the browser, before it enters the socket, and uses Cloudflare Gateway for the DLP decision and for enforcement:

```mermaid
flowchart LR
    U["User in Edge<br/>Copilot Chat"] --> E["AMS Copilot DLP<br/>extension"]
    E -- "prompt text" --> G{"Cloudflare Gateway<br/>DLP profiles"}
    G -- "match: block" --> E
    G -- "clean" --> W["Decision Worker<br/>confirms receipt"] --> E
    E -- "allowed prompt" --> M["Microsoft Copilot"]
    D["Desktop apps / other browsers /<br/>extension missing"] -. "blocked by Gateway<br/>enforcement policy" .-x M
```

1. **Managed Edge extension** (Intune force-install) holds each outgoing Copilot prompt and sends its text to a Cloudflare-hosted decision endpoint.
2. **Gateway DLP** scans that request with AMS's DLP profiles and blocks matches, logging the user, device and profile.
3. **Decision Worker** confirms clean prompts. The extension then releases the prompt to Microsoft, or withholds it and shows a block message.
4. **Gateway enforcement** blocks any Copilot Chat connection that wasn't opened through the extension, so there's no route around it.

The design fails closed, uses the same DLP engine and logs as the rest of AMS's Cloudflare DLP program, and stores no prompt content. See [ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Repository

| Path | Contents |
|---|---|
| `extension/` | Manifest V3 extension: page hook (`src/hook.js`), shared logic (`src/core.js`), bridge and block banner (`src/bridge.js`), decision call (`src/verdict.js`), service worker, managed-policy schema |
| `src/index.ts` | Decision Worker (`ams-copilot-dlp-check`) |
| `scripts/build-extension.mjs` | Builds the extension bound to AMS's decision endpoint |
| `test/` | Worker tests and extension tests (frame classification, hook behavior, verdict rules) |
| `docs/ARCHITECTURE.md` | Components, flows, decision rules, coverage, security model |
| `docs/DEPLOYMENT.md` | Worker, Gateway policies, decryption, packaging, Intune, pilot validation, rollout and rollback |
| `docs/OPERATIONS.md` | Logs, alerts, troubleshooting, compatibility monitoring, releases, configuration |
| `docs/PROTOCOL.md` | Copilot Chat transport details and how to re-capture them |
| `docs/TESTING.md` | Unit tests, end-to-end test with the harness, latest results |
| `e2e/` | Copilot stand-in harness Worker, Gateway test-policy script, browser test driver |

## Quick start

```bash
npm ci
npm run check                                   # typecheck + 19 tests
npx wrangler deploy                             # after setting the hostname in wrangler.jsonc
npm run build:extension -- --endpoint https://copilot-dlp.ams.example/v1/check
```

Then follow [DEPLOYMENT.md](docs/DEPLOYMENT.md) from section 2.
