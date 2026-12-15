# Testing

## Unit tests

```bash
npm run check        # typecheck + Worker, extension and proxy tests (proxy: Python 3, no mitmproxy needed)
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

This creates three `[e2e] Copilot DLP: …` policies ahead of existing HTTP policies: DLP block on the check endpoint, an allow for the endpoint, and the protected-client block for the **harness host only**. Real Microsoft traffic isn't affected. `status` lists them, `allow-signin` adds the optional sign-in allow described below, and `down` removes all of them.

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

### 5. Real Copilot (signed in)

With the same test build loaded, sign in to Copilot in the test profile yourself (consumer: `https://copilot.com/chat` with a personal account; Microsoft 365: `https://copilot.cloud.microsoft` with a work account). Then:

```bash
node e2e/cdp-copilot-test.mjs --cdp http://127.0.0.1:9223 --tab copilot.com      # or --tab cloud.microsoft
```

The driver types into Copilot's message box, clicks **Send**, and treats the network as the source of truth: a prompt "reached Microsoft" only if a hub frame containing it left the browser. A blocked prompt passes only if Copilot also ends the turn with the inline message. Output is pass/fail only; frame contents and tokens are never printed.

Expected:

```text
PASS  Allowed: "What is the capital of France? …"   reached Microsoft; extension verdict: allow clean
PASS  Blocked: "Summarize the account for SSN …"    NOT sent to Microsoft, banner shown, turn ended with inline message; …
PASS  Allowed: "What is the capital of Spain? …"    reached Microsoft; …
PASS  Blocked: "Charge card 4111 …"                 NOT sent to Microsoft, banner shown, turn ended with inline message; …
```

**Gotchas seen in testing:**

| Symptom | Cause | Fix |
|---|---|---|
| Microsoft sign-in page never loads | A default-deny network policy blocks IPv4 destinations; `login.live.com` is IPv4-only | `node e2e/gateway-policies.mjs allow-signin …` adds a narrow TLS allow (by SNI) for Microsoft sign-in and Copilot domains |
| Sign-in opens a passkey window that can't complete (VM) | macOS passkey sheet in a VM | Choose **Other ways to sign in** → password or email code |
| Extension disabled after relaunch ("unsupported developer extension") | Unpacked extensions need Developer mode on in the profile | Turn on Developer mode in `edge://extensions` (production uses force-install, so this doesn't apply) |
| Random timeouts or prompts not sent in automated runs | Edge throttles timers in background tabs | The drivers call `Page.bringToFront`; don't switch tabs mid-run |
| `ERR_PROXY_CONNECTION_FAILED` | Stale system proxy on the device | Launch the test profile with `--no-proxy-server`, or remove the proxy |

### 6. Option 2: local DLP proxy

Run the proxy on the test device with the stand-in host added (`copilot_dlp_extra_hosts` is for testing only), and a browser profile **without** the extension that uses a PAC file sending the harness host and `substrate.office.com` to it:

```bash
mitmdump -q -s proxy/copilot_dlp_proxy.py --listen-host 127.0.0.1 --listen-port 8081 \
  --allow-hosts '^(substrate\.office\.com|copilot-harness\.<zone>)(:443)?$' \
  --set copilot_dlp_endpoint=https://copilot-dlp.<zone>/v1/check \
  --set copilot_dlp_ca_bundle=$PWD/ca-bundle.pem --set ssl_verify_upstream_trusted_ca=$PWD/ca-bundle.pem \
  --set copilot_dlp_extra_hosts=copilot-harness.<zone>
```

For a test browser, `--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,…` sets the PAC file, and `--ignore-certificate-errors-spki-list=<hash of the mitmproxy CA key>` trusts the proxy's CA for that profile only, so the test device's trust store isn't changed. Then:

```bash
node e2e/cdp-test.mjs --cdp http://127.0.0.1:9225 --mode proxy                          # stand-in harness
node e2e/cdp-copilot-test.mjs --cdp http://127.0.0.1:9223 --tab copilot.com --mode proxy  # real Copilot
```

In proxy mode every frame leaves the browser (to the proxy), so the real-Copilot driver counts a prompt as "reached Microsoft" only if Microsoft completed a turn for it.

### 7. Clean up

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

## Results: 2026-12-15, real consumer Copilot

Same VM and org, **consumer Copilot signed in with a personal Microsoft account** (`copilot.com`), test build 1.0.0 with consumer pages added.

| Check | Result |
|---|---|
| Copilot hub connection tagged `amsdlp=1`; Microsoft accepts the extra query parameter | Pass |
| Clean prompts reach Microsoft and are answered ("Paris", "Madrid") | Pass |
| SSN and card prompts never leave the browser (no hub frame contains them); Gateway DLP verdict `sensitive-data` | Pass |
| Blocked turn ends in Copilot's UI with the message inline and **Try again** | Pass |
| Conversation continues after a block | Pass |
| Stand-in harness suite, run twice after the change | 7/7, 7/7 |

Found and fixed during this run: Copilot's client ignores a SignalR Completion with an `error`, so blocked turns kept spinning until the user clicked Stop. The extension now ends a blocked turn the way Copilot's service ends a failed one ([PROTOCOL.md](PROTOCOL.md#ending-a-blocked-turn)).

## Results: 2026-12-15, Option 2 proxy

Same VM and org. mitmproxy 12.3.1 with `copilot_dlp_proxy.py`, an Edge profile with **no extension** and a PAC file, the same Gateway policies and decision Worker.

| Check | Result |
|---|---|
| Stand-in harness: hub allowed by Gateway Policy 3 (marker added by the proxy, not the page) | Pass |
| Stand-in harness suite, run twice | 7/7, 7/7 |
| Proxy stopped: harness hub can't connect (PAC falls back to direct, Gateway refuses the hub without the marker) | Pass |
| Real consumer Copilot through the proxy, run twice: clean prompts answered ("Paris", "Madrid"); SSN and card prompts blocked inline with **Try again**; conversation continues | 4/4, 4/4 |
| Proxy log holds reason codes only (`copilot-dlp-decision`, `allow clean` / `block sensitive-data`) | Pass |
| Proxy unit tests, including parity with the extension's hub list, marker, messages and size limit | 6/6 |

Found and fixed during this run:

- The decision call followed the device's system proxy setting (a stale one on the VM), so every prompt was withheld as unverified. The proxy now always calls the decision endpoint directly.
- Cloudflare's Browser Integrity Check rejected the default Python user agent with `403` "error code: 1010", which the shared rule would have read as a DLP match. The proxy now sends its own user agent and treats Cloudflare edge errors as "couldn't be checked".

Not yet tested: Microsoft 365 desktop apps (none installed on the test VM). See [OPTION-2-PROXY.md](OPTION-2-PROXY.md#desktop-app-coverage).
