# Option 2: Local DLP proxy (no browser extension)

Option 2 does the same job as the extension without installing anything in the browser. A small proxy runs on each device, built on the open-source [mitmproxy](https://mitmproxy.org/) (MIT license). A PAC file sends **only** the Copilot hub host to it. The proxy reads each prompt the same way the extension does and checks it with the same Gateway DLP policy and decision Worker.

> [!IMPORTANT]
> **Option 2 also covers desktop apps.** The extension only sees prompts typed in Edge or Chrome. The proxy sits at the network layer, so it sees prompts from any app that sends Copilot traffic through the system proxy and trusts the system certificate store. That includes Teams, Outlook, Word, Excel, PowerPoint, the Microsoft 365 Copilot app, the Windows Copilot app, and any browser. Copilot isn't limited to the browser. See [Desktop app coverage](#desktop-app-coverage) for what to confirm per app in the pilot.

## When to choose it

| | Option 1: Browser extension | Option 2: Local DLP proxy |
|---|---|---|
| Installs | Edge extension (Intune force-install) | Proxy service + device CA certificate + PAC setting (Intune) |
| Copilot in Edge/Chrome | Inline DLP | Inline DLP |
| Copilot in desktop apps (Teams, Outlook, Office, Microsoft 365 Copilot app, Windows Copilot) | Blocked by Gateway; users use Edge | **Inline DLP**, for apps that use the system proxy and trust store |
| Other browsers (Firefox, Safari) | Blocked by Gateway | Inline DLP, if the browser uses the system proxy and trust store |
| DLP engine and logs | Gateway DLP profiles and logs | Same |
| Blocked prompt UX | Copilot's inline message with **Try again**, plus a red banner | Copilot's inline message with **Try again** (no banner) |
| Fails closed | Yes | Yes |
| Bypass protection | Gateway protected-client policy (Policy 3) | Same policy, same marker |
| Extra TLS interception | None on the device | A device-local CA decrypts `substrate.office.com` only |
| Moving parts on the device | One extension | A service, a CA, a PAC setting |

The options can run together. For example, the extension in Edge for its banner, and the proxy for desktop apps. Prompts from Edge are then checked twice, which adds one more round trip but changes no results.

## How it works

```mermaid
flowchart LR
    A["Edge, Teams, Outlook, Office,<br/>Microsoft 365 Copilot app"] -- "PAC: substrate.office.com only" --> P["AMS Copilot DLP proxy<br/>127.0.0.1:8080"]
    P -- "prompt text" --> G{"Cloudflare Gateway<br/>DLP profiles"}
    G -- "match: block" --> P
    G -- "clean" --> W["Decision Worker"] --> P
    P -- "allowed prompt, hub tagged amsdlp=1" --> M["Microsoft Copilot"]
    X["App that ignores the proxy,<br/>or proxy not running"] -. "no marker: blocked by Gateway Policy 3" .-x M
```

1. The PAC file sends `substrate.office.com` to the local proxy. All other traffic is untouched, and everything still goes through the Cloudflare One Client.
2. The proxy decrypts only that host, using a CA that is unique to the device. It adds `amsdlp=1` to Copilot hub connections, so Gateway's protected-client policy lets them through.
3. Each outgoing prompt frame is held. Its text goes to the decision endpoint through Gateway, exactly as with the extension ([ARCHITECTURE.md](ARCHITECTURE.md#decision-rules)), with the same decision rules, `failMode` and messages.
4. Clean prompts go to Microsoft. For a blocked prompt, the frame is dropped and Copilot is told the turn failed, so it shows the block message inline with **Try again** and the conversation continues.
5. If an app ignores the PAC setting, or the proxy is stopped, the hub connection arrives at Gateway without the marker and Policy 3 blocks it. Copilot stops working; prompts never go out unchecked.

The proxy is `proxy/copilot_dlp_proxy.py`. It shares its hub list, marker, messages and decision rules with the extension, and a unit test keeps them in step.

## Desktop app coverage

Most Microsoft 365 desktop apps draw the Copilot pane with an embedded web view (WebView2 on Windows, WKWebView on macOS). Embedded web views use the system proxy (including PAC) and the system certificate store. So the proxy is expected to see their Copilot traffic the same way it sees the browser's.

| App | Expected | Confirm in the pilot |
|---|---|---|
| Edge, Chrome | Inline DLP | Tested end to end with real Copilot ([TESTING.md](TESTING.md#results-2026-12-15-option-2-proxy)) |
| Microsoft 365 Copilot app (Windows, macOS) | Inline DLP | Prompts checked; Gateway log shows the hub with `amsdlp=1` |
| New Teams, new Outlook | Inline DLP | Same, plus Teams calls and Outlook search work normally |
| Word, Excel, PowerPoint (Copilot pane) | Inline DLP | Same |
| Windows Copilot app (consumer) | Inline DLP, or block it as unsanctioned | Same |
| Any app that pins certificates, ignores the system proxy, or uses a different Copilot endpoint | **Blocked** by Policy 3 (never unchecked) | Gateway Policy 3 log shows the app; capture its traffic ([PROTOCOL.md](PROTOCOL.md#re-capturing-after-a-microsoft-change)) and add its hub to the proxy |

> [!NOTE]
> Desktop apps haven't been tested in this repository's test environment yet (no Microsoft 365 desktop apps were installed there). The browser path has been tested with real Copilot. Desktop apps are a **pilot exit criterion**: run the [pilot checks](#5-pilot-validation) in each app AMS uses before rolling out.

## Deployment

Sections 1–3 of [DEPLOYMENT.md](DEPLOYMENT.md) (decision Worker, Gateway decryption, Gateway Policies 1–3) are the same for both options. Option 2 replaces sections 4–6 (build, publish and install the extension) with the steps below.

### 1. Package the proxy

- **Runtime:** mitmproxy 12 or later. Windows and macOS have standalone builds (no Python install needed), or install it with `pip install mitmproxy`.
- **Files:** `copilot_dlp_proxy.py`, and a CA bundle file: the OS root certificates **plus the Cloudflare Gateway root** that is already on managed devices. The proxy needs this bundle because its connections go through Gateway, which re-signs TLS.
- **Command:**

  ```bash
  mitmdump -q -s copilot_dlp_proxy.py \
    --listen-host 127.0.0.1 --listen-port 8080 \
    --allow-hosts '^substrate\.office\.com(:443)?$' \
    --set copilot_dlp_endpoint=https://copilot-dlp.ams.example/v1/check \
    --set copilot_dlp_ca_bundle=/path/ca-bundle.pem \
    --set ssl_verify_upstream_trusted_ca=/path/ca-bundle.pem
  ```

  `--allow-hosts` makes sure only `substrate.office.com` is ever decrypted, even if the PAC file is changed. Anything else the proxy receives is passed through untouched.

| Option | Default | Meaning |
|---|---|---|
| `copilot_dlp_endpoint` | (none: every prompt is withheld as unverified) | Decision endpoint |
| `copilot_dlp_fail_mode` | `closed` | `open` sends prompts that can't be checked. A DLP match always blocks |
| `copilot_dlp_timeout` | `4` | Seconds to wait for a verdict |
| `copilot_dlp_ca_bundle` | OS default | PEM bundle for the decision call (must include the Gateway root) |
| `COPILOT_DLP_PROXY_LOG` (env) | `~/copilot-dlp-proxy.jsonl` | Decision log: reason codes only, never prompt text or tokens |

### 2. Run it as a service

| Platform | How |
|---|---|
| Windows | Install with an Intune Win32 app. Register `mitmdump` as a service with a service wrapper such as [WinSW](https://github.com/winsw/winsw) (MIT license), running as a dedicated low-privilege account, start automatic, restart on failure |
| macOS | Install with an Intune PKG and a LaunchDaemon (`KeepAlive` true) running as a dedicated service user |

### 3. Device CA

mitmproxy creates its CA on first start (`~/.mitmproxy/` of the service account). The install script:

1. Starts the service once so it creates the CA, which is **unique to that device**.
2. Adds the public certificate (`mitmproxy-ca-cert.pem`) to the machine trust store: `certutil -addstore Root` on Windows, `security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain` on macOS.
3. Restricts the private key file to the service account.

Don't distribute one shared CA to all devices. With a per-device CA, a key taken from one device can't be used to intercept traffic on any other.

### 4. PAC setting

Host `proxy/copilot-dlp.pac` on an internal web server or a static Cloudflare site, and set it as the automatic proxy configuration script:

| Platform | Intune setting |
|---|---|
| Windows | Settings catalog: **Network Proxy → Setup Script Address** (or the per-user **Proxy Settings** policy) |
| macOS | **Global HTTP Proxy** payload with `ProxyType` Auto and `ProxyPACURL` (supervised devices), or the proxy settings in the Wi-Fi and Ethernet payloads |

The PAC file falls back to `DIRECT`, so other `substrate.office.com` services (Outlook, Teams, search) keep working if the proxy is down. Copilot chat still can't skip the check, because Policy 3 blocks hub connections without the marker.

### 5. Pilot validation

Run the [DEPLOYMENT.md §8](DEPLOYMENT.md#8-pilot-validation) checks, with these differences:

| # | Test | Expected |
|---|---|---|
| 3 | SSN prompt | Copilot shows the block message inline with **Try again**. No red banner (that comes from the extension). Proxy log: `copilot-dlp-decision` `block` `sensitive-data` |
| 7 | Stop the proxy service, then open Copilot | Copilot Chat can't connect. Gateway log: Policy 3 block. Start the service again: Copilot works |
| 11 | Repeat tests 2–5 in **each desktop app** AMS uses (Teams, Outlook, Word, Excel, PowerPoint, Microsoft 365 Copilot app) | Same results as in the browser |
| 12 | Teams calls and meetings, Outlook search, OneDrive sync, on pilot devices for the pilot period | Normal behavior |

### 6. Rollback

1. Set Policy 3 to Allow or disable it: Copilot works from every client again.
2. Remove the PAC setting: traffic stops going to the proxy.
3. Uninstall the service and remove the device CA from the trust store.

## Operational considerations

- **Device-local TLS interception.** The device trusts a local CA, limited by `--allow-hosts` to `substrate.office.com`. Security teams should review the key's protection (service-account-only access, per-device uniqueness) as they would any interception CA.
- **Apps that pin certificates or ignore the proxy** don't get inline DLP. They're blocked by Policy 3, so they show up as "Copilot won't connect" in that app. The pilot finds these.
- **Service health is user-visible.** If the proxy stops, Copilot stops working (by design). Monitor the service with Intune remediation scripts, and alert on Policy 3 blocks from devices that have the proxy installed.
- **Decision host settings.** Cloudflare's Browser Integrity Check rejects requests without a normal user agent (error 1010). The proxy sends `AMS-Copilot-DLP-Proxy/1.0` and treats any Cloudflare edge error as "couldn't be checked", never as a DLP match. Keep WAF and bot rules on the decision hostname from blocking that agent.
- **Never routes through itself.** The proxy's decision call ignores system and PAC proxy settings and goes directly through the Cloudflare One Client.
- **Same Microsoft protocol dependency** as the extension ([ARCHITECTURE.md](ARCHITECTURE.md#operational-considerations)). Proxy and extension share the hub list and the frame handling, so a protocol update is made once and released to both.
- **Latency.** Same as the extension: one HTTPS round trip through Gateway per prompt, plus a local TLS hop.
