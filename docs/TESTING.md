# Testing

## Unit tests

```bash
npm run check        # typecheck + Worker and extension tests
```

## End-to-end test (no Microsoft account needed)

This tests the extension, Gateway DLP, the decision Worker and the protected-client policy together in a real browser. It uses a **harness**: a Worker that serves a Copilot stand-in page and speaks the same SignalR hub protocol on `/m365Copilot/Chathub/` ([PROTOCOL.md](PROTOCOL.md)).

### Requirements

- A Cloudflare account with a zone, Gateway HTTP filtering and TLS decryption.
- A test device (a VM works) running the Cloudflare One Client **enrolled in that account**, with Edge or Chrome.
- An API token with **Zero Trust: Edit** for the Gateway policies.

### 1. Deploy the decision Worker and harness

Set hostnames on your zone in copies of the configs. `*.local.jsonc` files are git-ignored.

```bash
sed 's/copilot-dlp.example.com/copilot-dlp.<zone>/' wrangler.jsonc > wrangler.local.jsonc
sed 's/copilot-harness.example.com/copilot-harness.<zone>/' e2e/harness/wrangler.jsonc > e2e/harness/wrangler.local.jsonc
npx wrangler deploy -c wrangler.local.jsonc
npx wrangler deploy -c e2e/harness/wrangler.local.jsonc
```

### 2. Create the test Gateway policies

```bash
CLOUDFLARE_API_TOKEN=… node e2e/gateway-policies.mjs up \
  --account <account-id> --check-host copilot-dlp.<zone> --harness-host copilot-harness.<zone>
```

This creates three `[e2e] Copilot DLP: …` policies ahead of existing HTTP policies: DLP block on the check endpoint, an allow for the endpoint, and the protected-client block for the **harness host only**. Real Microsoft traffic isn't affected. `status` lists them and `down` removes them.

### 3. Build a test extension and load it

```bash
npm run build:extension -- --endpoint https://copilot-dlp.<zone>/v1/check --extra-hub copilot-harness.<zone>
```

`--extra-hub` makes the harness count as a Copilot hub and labels the build **TEST BUILD**. Never distribute it.

On the test device, open `edge://extensions`, turn on **Developer mode**, then **Load unpacked** `dist/extension`. To drive the test automatically, start Edge with remote debugging on a separate profile:

```bash
open -na "Microsoft Edge" --args --user-data-dir="$HOME/edge-dlp-test" \
  --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 \
  https://copilot-harness.<zone>/
```

If the device has a system HTTP proxy that shouldn't apply, add `--no-proxy-server`.

### 4. Run

Manually: send the prompts listed on the harness page. Or automatically, from a machine that can reach the debugging port (for example through `ssh -L 9223:127.0.0.1:9222 <device>`):

```bash
node e2e/cdp-test.mjs --cdp http://127.0.0.1:9223 --shots ./e2e-shots
```

Expected:

```text
PASS  Hub connection carries amsdlp=1 and is allowed
PASS  Allowed: "What is the capital of France?"            reached server
PASS  Blocked: "Summarize the account for SSN 078-05-1120"  NOT sent, Copilot error shown, banner
PASS  Allowed: "What is the capital of Spain?"              reached server
PASS  Blocked: "Charge card 4111 1111 1111 1111 exp 12/29"  NOT sent, Copilot error shown, banner
PASS  Blocked: "Use key AKIAIOSFODNN7EXAMPLE secret …"      NOT sent, Copilot error shown, banner
PASS  Connection stayed open through blocks
```

Check enforcement from the device without the extension:

```bash
for q in "" "&amsdlp=1"; do
  curl -s -m 8 -o /dev/null -w '%{http_code}\n' --http1.1 \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    "https://copilot-harness.<zone>/m365Copilot/Chathub/u@t?access_token=x$q"
done
# Expected: 403 (no marker), then 101 (marker)
```

### 5. Clean up

```bash
CLOUDFLARE_API_TOKEN=… node e2e/gateway-policies.mjs down --account <id> --check-host copilot-dlp.<zone> --harness-host copilot-harness.<zone>
npx wrangler delete -c e2e/harness/wrangler.local.jsonc
```

## Results: 2026-12-14

Chelsee Demo Org, macOS 26.6 VM (UTM), Cloudflare One Client enrolled, Microsoft Edge 159, test build 1.0.0.

| Check | Result |
|---|---|
| Hub connection tagged `amsdlp=1`, allowed by Gateway | Pass |
| Clean prompts reach the server | Pass (533 ms first, then about 260 ms) |
| SSN, card number, AWS key blocked by Gateway DLP (Credentials and Secrets, Credit Card Number, Financial Information, SSN/Identifier profiles) | Pass (`sensitive-data`, about 257 ms; nothing reaches the server) |
| Conversation continues after a block | Pass |
| Gateway block identifies policy, user and device | Pass (302 to the block page with `rule_id`, `user_id`, `device_id`) |
| Socket without marker blocked / with marker allowed | Pass (403 / 101) |

Found and fixed during this run: listing `core.js` in both content-script entries meant Edge injected it only into the page world, so the bridge never started and every prompt failed closed as unverified. The bridge is now self-contained, and a unit test checks that no file appears in two entries and that the bridge's constants match the core's.
