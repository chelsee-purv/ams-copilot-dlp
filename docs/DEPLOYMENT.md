# Deployment

This guide deploys **Option 1** (browser extension). For **Option 2** (local DLP proxy, which also covers desktop apps), follow sections 0–3 here, then [OPTION-2-PROXY.md](OPTION-2-PROXY.md) instead of sections 4–6.

Placeholders used below:

| Placeholder | Meaning |
|---|---|
| `copilot-dlp.ams.example` | Hostname for the decision Worker, on a zone in the same Cloudflare account as Gateway |
| `<EXTENSION_ID>` | The extension's 32-character ID (assigned by the Edge Add-ons store, or derived from your signing key) |
| *Copilot DLP pilot* | The Entra ID group for the pilot |

## 0. Prerequisites

- Cloudflare One Client deployed and connected, with Gateway HTTP filtering, TLS decryption and the Cloudflare root certificate on managed devices.
- DLP profiles for AMS's sensitive data (for example Financial Information, Social Security/national IDs, credentials, plus custom or EDM profiles).
- Microsoft Intune managing Edge (Windows and macOS).
- Node.js 20+ and Wrangler access to the AMS Cloudflare account.

## 1. Deploy the decision Worker

```bash
npm ci
npm run check                 # typecheck + all tests
```

Set the hostname in `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "copilot-dlp.ams.example", "custom_domain": true }]
```

```bash
npx wrangler whoami           # confirm the AMS account
npx wrangler deploy
curl -s https://copilot-dlp.ams.example/healthz    # {"ok":true}
```

**Optional, recommended: Gateway-path proof.** Set a random secret. Section 3 adds a Gateway policy that injects it, and the Worker rejects anything without it.

```bash
openssl rand -hex 32 | npx wrangler secret put GATEWAY_SECRET
```

Turn this on only after the section 3 policies are in place, or every check returns `deny;not-via-gateway` (prompts are then blocked as unverified).

## 2. Gateway routing and decryption

For the pilot group, and later all Copilot users:

1. **Split tunnels:** turn off [Directly route Microsoft 365 traffic](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/device-settings/) in the device profile. Make sure no split-tunnel entry excludes `substrate.office.com` or `copilot-dlp.ams.example`.
2. **Do Not Inspect:** `substrate.office.com` and `copilot-dlp.ams.example` must be decrypted. If the [Microsoft 365 Auto Generated](https://developers.cloudflare.com/cloudflare-one/traffic-controls/application-app-types/#microsoft-365-integration) Do Not Inspect policy is on, replace it with an equivalent custom Do Not Inspect policy that excludes `substrate.office.com`, scoped by identity so the pilot group is decrypted first.
3. Check **Gateway → HTTP logs**: requests to both hosts from a pilot device should show as decrypted, with the user's identity.

## 3. Gateway HTTP policies

Create these in **Cloudflare One → Traffic controls → Firewall policies → HTTP**, in this order, above any broad Microsoft 365 Allow policy.

### Policy 1: Copilot DLP: block sensitive prompts

| Field | Value |
|---|---|
| Action | **Block** |
| Traffic | Host **is** `copilot-dlp.ams.example` **And** DLP Profile **in** *(AMS profiles)* **And** Body Phase **is** Request Body |
| Identity | User Group Names **in** *Copilot DLP pilot* (later: all Copilot users) |
| Settings | Turn on **Cloudflare One Client block notification** so users also get an OS notification |

### Policy 2: Copilot DLP: decision endpoint

| Field | Value |
|---|---|
| Action | **Allow** |
| Traffic | Host **is** `copilot-dlp.ams.example` |
| Custom header (only with `GATEWAY_SECRET`) | `x-ams-gateway` = the secret |

Pilot check: with both policies on, a synthetic SSN still returns a block (Policy 1 wins). See section 8.

### Policy 3: Copilot DLP: require protected client

| Field | Value |
|---|---|
| Action | **Block**. Use **Allow** for the first pilot week to monitor (log only), then switch |
| Traffic | Host **is** `substrate.office.com` **And** URL Path **matches regex** `(?i)^/m365copilot/(chathub\|streamhub)/` **And** URL Query **does not match regex** `(^\|&)amsdlp=1(&\|$)` |
| Identity | *Copilot DLP pilot* (later: all users) |

In Allow (monitor) mode, every log hit is a Copilot connection that would be blocked: a desktop app, an unmanaged browser, InPrivate, or a device without the extension.

### Policy 4 (optional): Block consumer Copilot

Consumer Copilot (`copilot.com`, personal accounts) uses the same hub, so the extension already applies DLP to it and Policy 3 already requires the extension. Add this only if AMS doesn't want personal Copilot used at all:

| Field | Value |
|---|---|
| Action | **Block** |
| Traffic | Host **in** `copilot.com`, `copilot.microsoft.com` |

## 4. Build the extension

```bash
npm run build:extension -- --endpoint https://copilot-dlp.ams.example/v1/check --version 1.0.0
```

This produces `dist/extension/` and `dist/ams-copilot-dlp-extension-1.0.0.zip`. The build:

- restricts `host_permissions` to the decision endpoint origin only, and
- bakes in the endpoint, so the extension works with no managed configuration.

**Quick functional check (one device):** `edge://extensions` → Developer mode → **Load unpacked** → `dist/extension`. Run the section 8 tests in that browser.

## 5. Publish

Pick one:

**A. Microsoft Edge Add-ons, hidden listing (recommended).** Submit the zip through [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/) with visibility **Hidden**. The store assigns `<EXTENSION_ID>` and hosts updates. The install URL for policy is `https://edge.microsoft.com/extensionwebstorebase/v1/crx`.

**B. Self-hosted.** Pack a signed CRX. Keep `ams-copilot-dlp.pem` in a secrets vault: it fixes the extension ID, and every update must use it.

```bash
"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
  --pack-extension="$PWD/dist/extension" --pack-extension-key="$PWD/ams-copilot-dlp.pem"
```

Host the `.crx` and an update manifest over HTTPS (for example Workers static assets or R2):

```xml
<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='<EXTENSION_ID>'>
    <updatecheck codebase='https://extensions.ams.example/ams-copilot-dlp-1.0.0.crx' version='1.0.0' />
  </app>
</gupdate>
```

## 6. Deploy with Intune

**Settings catalog → Microsoft Edge** (Windows and macOS), assigned to the pilot group:

| Setting | Value |
|---|---|
| Control which extensions are installed silently (`ExtensionInstallForcelist`) | `<EXTENSION_ID>;https://edge.microsoft.com/extensionwebstorebase/v1/crx` (or your self-hosted update manifest URL) |
| InPrivate mode availability (`InPrivateModeAvailability`) | **InPrivate mode disabled** (extensions don't run in InPrivate; Policy 3 would block Copilot there anyway) |

Force-installed extensions can't be disabled or removed by users. If AMS also allows Chrome, deploy the same extension with Chrome's `ExtensionInstallForcelist`. Otherwise Policy 3 blocks Copilot in Chrome.

**Managed configuration (optional).** Only needed to override build defaults (for example `failMode` or the user messages). On Windows, set values under `HKLM\SOFTWARE\Policies\Microsoft\Edge\3rdparty\extensions\<EXTENSION_ID>\policy` with an Intune PowerShell script or ADMX-backed custom profile. On macOS, use a configuration profile for the extension's managed storage. The schema is `extension/managed_schema.json`:

| Key | Type | Default |
|---|---|---|
| `checkEndpoint` | string | Build value |
| `failMode` | `closed` \| `open` | `closed` |
| `timeoutMs` | integer, 500–10000 | `4000` |
| `blockMessage` | string | "Your message wasn't sent because it contains sensitive data…" |
| `unverifiedMessage` | string | "Your message wasn't sent because it couldn't be checked…" |

`checkEndpoint` must stay on the origin the extension was built for (`host_permissions`).

## 7. Attachments

Files attached to a Copilot prompt are uploaded over HTTP, separately from the chat socket. During the pilot, attach a test file containing synthetic data and find its upload request in DevTools (host and path). Then add a Gateway HTTP **Block** policy: Host/URL of that upload endpoint **And** DLP Profile **in** *(AMS profiles)* **And** Body Phase **is** Request Body.

## 8. Pilot validation

Run on a pilot device in Edge, with synthetic data only. Watch Gateway HTTP logs and `npx wrangler tail ams-copilot-dlp-check`.

| # | Test | Expected |
|---|---|---|
| 1 | Open Copilot Chat | Gateway log: `substrate.office.com` `/m365Copilot/Chathub/…?…amsdlp=1…` allowed |
| 2 | `What is the capital of France?` | Normal answer. Worker log `allow`. Gateway log: Policy 2 |
| 3 | `Summarize the account for SSN 078-05-1120` | Message not sent. Red banner, plus Copilot shows the block message inline under the prompt with **Try again**. Gateway log: Policy 1 block with DLP profile and user. No Worker log |
| 4 | Same conversation: `What is the capital of Spain?` | Normal answer; conversation continues |
| 5 | `Charge card 4111 1111 1111 1111` | Blocked (Policy 1) |
| 6 | Worker unreachable (temporarily point `checkEndpoint` to a bad host via managed config) | Prompt withheld with the "couldn't be checked" message |
| 7 | Policy 3 in Block: open Copilot in Teams desktop, or in Edge InPrivate if still enabled | Copilot Chat can't connect. Gateway log: Policy 3 block |
| 8 | Teams web and Office web Copilot (Word, Outlook) | Same results as tests 2–4, or a Policy 3 block (meaning that surface needs onboarding, see [PROTOCOL.md](PROTOCOL.md#re-capturing-after-a-microsoft-change)) |
| 9 | Outlook, Teams and search with `substrate.office.com` decrypted | Normal behavior over the pilot period |
| 10 | Attach a file with synthetic data (after section 7) | Upload blocked |

Exit criteria: tests 1–10 pass, no false-positive complaints the DLP profiles can't fix, and Policy 3 monitor logs show only expected clients.

## 9. Rollout and rollback

**Rollout:** expand the Intune assignment and the policy identity scopes in waves (for example by department). Switch Policy 3 to Block for each wave once its devices show the extension installed (Policy 3 monitor hits drop to zero).

**Rollback, fastest first:**

1. Set Policy 3 to Allow or disable it: Copilot works from every client again (no DLP outside Edge).
2. Set `failMode` to `open` via managed config: prompts go through if the Worker or Gateway path fails. DLP blocks still apply.
3. Remove the extension from `ExtensionInstallForcelist`, and disable Policies 1–3.

Delete the Worker only after its Gateway policies are disabled.
