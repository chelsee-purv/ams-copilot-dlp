# Operations

## Where to look

| Question | Source | Filter |
|---|---|---|
| Who tried to send sensitive data to Copilot, and which profile matched? | Gateway HTTP logs | Host `copilot-dlp.ams.example`, action Block (Policy 1) |
| Which clients are connecting to Copilot without the extension? | Gateway HTTP logs | Policy *Copilot DLP: require protected client* |
| Is the decision service healthy? | Workers Logs / `npx wrangler tail ams-copilot-dlp-check` | `event: copilot-dlp-check`, `decision` and `reason` |
| Why did one user's prompt fail? | Edge on that device: `edge://extensions` → AMS Copilot DLP → **service worker** → Console | `ams-copilot-dlp <action> <reason> <detail>` |

Send Gateway HTTP logs to the SIEM with [Logpush](https://developers.cloudflare.com/cloudflare-one/insights/logs/logpush/) for alerting and retention.

### Suggested alerts

| Alert | Condition | Likely cause |
|---|---|---|
| Decision service errors | Worker `deny` responses or Worker errors above baseline | Missing `GATEWAY_SECRET` header policy, deployment problem |
| Protected-client blocks spike | Policy 3 blocks jump for many users at once | Microsoft client change: the hook isn't running or the hub moved (see below) |
| No checks | Zero Worker `allow` events during business hours | Extension not running or Gateway path broken; users are probably seeing "couldn't be checked" |
| Repeated DLP blocks | One user over N Policy 1 blocks per day | Coaching or investigation |

## Troubleshooting

| Symptom | Check | Fix |
|---|---|---|
| Every prompt says "couldn't be checked" | Service worker console `detail`: `network`, `timeout`, `status-…`, `worker-deny;…`, `integrity`, `no-endpoint` | `network`/`timeout`: device not on Gateway, or the endpoint is excluded or not decrypted. `worker-deny;not-via-gateway`: Policy 2 header missing or secret mismatch. `integrity`: something between device and Worker altered the body. `no-endpoint`: build or managed config missing |
| Copilot Chat won't connect at all | Gateway logs for Policy 3 on that user | Extension not installed or not running in that browser or profile. Check `edge://extensions` and Intune assignment |
| Sensitive prompt was **not** blocked | Gateway logs for that `copilot-dlp` request | Profile didn't match (tune the DLP profile), or Policy 1 identity scope doesn't include the user |
| Clean prompt blocked as sensitive | Gateway log: matched DLP profile | Tune the profile (confidence threshold, context keywords, exclusions) |
| Copilot shows a generic error, no banner | Banner may be hidden under a Copilot overlay | Expected. The Gateway OS notification (Policy 1) also tells the user |
| Outlook or Teams problems after go-live | Gateway logs for `substrate.office.com` | Decryption compatibility: scope Do Not Inspect more narrowly. Policy 3 needs only the hub upgrade to be decrypted |

## Compatibility monitoring

The extension depends on how Copilot's web client talks to `substrate.office.com` ([PROTOCOL.md](PROTOCOL.md)). Microsoft can change this without notice. The design keeps a change visible:

| Change | What happens | Detected by |
|---|---|---|
| Hook no longer runs (for example the socket moves into a Web Worker) | Connection lacks `amsdlp=1`, so **Policy 3 blocks it** | Policy 3 block spike |
| New message format on the same hub | Frames that can't be parsed are **withheld** (`uninspectable`); unrecognized invocations are still checked | User reports, "couldn't be checked" volume |
| Prompt moves to a **new host or path** not in `HUBS` or Policy 3 | Not inspected | **Monthly synthetic test** (below) and an alert on new `substrate.office.com` WebSocket paths in Gateway logs |

**Monthly synthetic test (and after major Copilot releases):** on a production device, run pilot tests 2–5 from [DEPLOYMENT.md §8](DEPLOYMENT.md#8-pilot-validation). If test 3 isn't blocked, re-capture ([PROTOCOL.md](PROTOCOL.md#re-capturing-after-a-microsoft-change)), then update `HUBS` in `extension/src/core.js` and the Policy 3 regex together.

## Releasing an update

1. Change code. Update tests (`test/extension.test.mjs` for the extension, `test/check.test.mjs` for the Worker).
2. `npm run check`
3. Bump the version: `npm run build:extension -- --endpoint https://copilot-dlp.ams.example/v1/check --version 1.0.1`
4. Load unpacked on a test device and run pilot tests 1–6.
5. Publish (Edge Add-ons update, or a new CRX + update manifest signed with the same key). Edge picks it up automatically, within hours.
6. Worker changes: `npx wrangler deploy`. The Worker contract (`x-ams-dlp-decision`, `x-ams-dlp-bytes`) must stay backward compatible with extension versions still in the field.

## Configuration reference

| Setting | Where | Notes |
|---|---|---|
| Hub hosts and paths, marker, telemetry targets | `extension/src/core.js` (`HUBS`, `MARKER_*`, `TELEMETRY_TARGETS`) | Keep `HUBS` in step with the Policy 3 regex |
| Endpoint, fail mode, timeout, messages | Build flag and Intune managed config | See [DEPLOYMENT.md §6](DEPLOYMENT.md#6-deploy-with-intune) |
| Max prompt size | 1 MiB (`MAX_BYTES` in `src/index.ts`, `maxBytes` in `extension/src/verdict.js`) | Larger prompts are treated as unverified |
| Gateway-path secret | `wrangler secret put GATEWAY_SECRET`, and the Policy 2 custom header | Rotate both back to back. Checks in between fail as unverified |
| Detection | Cloudflare DLP profiles in Policy 1 | No detection logic in code |
