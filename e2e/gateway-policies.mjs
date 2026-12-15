#!/usr/bin/env node
/**
 * Create, inspect or remove the Gateway HTTP policies for an end-to-end test against the harness.
 * Policies are scoped to the harness and check hostnames only and are named "[e2e] Copilot DLP: …".
 *
 *   CLOUDFLARE_API_TOKEN=… node e2e/gateway-policies.mjs up|status|down|allow-signin \
 *     --account <id> --check-host copilot-dlp.example.com --harness-host copilot-harness.example.com
 *
 * Token permission: Zero Trust Edit (and DLP read, included in Zero Trust Read/Edit).
 */
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { account: { type: "string" }, "check-host": { type: "string" }, "harness-host": { type: "string" } },
});
const [command] = positionals;
const token = process.env.CLOUDFLARE_API_TOKEN;
const { account } = values;
const checkHost = values["check-host"];
const harnessHost = values["harness-host"];
if (!["up", "status", "down", "allow-signin"].includes(command) || !token || !account || !checkHost || !harnessHost) {
  console.error("Usage: CLOUDFLARE_API_TOKEN=… node e2e/gateway-policies.mjs up|status|down --account <id> --check-host <host> --harness-host <host>");
  process.exit(1);
}

const PREFIX = "[e2e] Copilot DLP:";
const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;

async function api(path, init = {}) {
  const res = await fetch(base + path, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  });
  const body = await res.json();
  if (!body.success) throw new Error(`${init.method ?? "GET"} ${path}: ${JSON.stringify(body.errors)}`);
  return body.result;
}

async function dlpProfiles() {
  const profiles = await api("/dlp/profiles");
  const wanted = [/social security|identifier numbers/i, /^financial information$/i, /credentials and secrets/i, /credit card/i];
  const picked = profiles.filter((p) => wanted.some((w) => w.test(p.name)) && !/^AI Prompt/i.test(p.name)
    && (p.entries ?? []).some((e) => e.enabled));
  if (!picked.length) throw new Error(`No matching DLP profile found. Available: ${profiles.map((p) => p.name).join(", ")}`);
  return picked;
}

const ours = async () => (await api("/gateway/rules")).filter((r) => r.name.startsWith(PREFIX));

async function up() {
  if ((await ours()).length) {
    console.log("e2e policies already exist; run `down` first to recreate.");
    return status();
  }
  const profiles = await dlpProfiles();
  const profileSet = profiles.map((p) => JSON.stringify(p.id)).join(" ");
  // Place ours in unused precedence slots ahead of every existing HTTP policy.
  const http = (await api("/gateway/rules")).filter((r) => r.filters?.includes("http"));
  const lowest = Math.min(...http.map((r) => r.precedence), 10000);
  const slots = Array.from({ length: lowest }, (_, i) => i).slice(-3);

  const rules = [
    {
      name: `${PREFIX} block sensitive prompts`,
      action: "block",
      traffic: `http.request.host == "${checkHost}" and any(dlp.profiles[*] in {${profileSet}})`,
      rule_settings: { notification_settings: { enabled: true, msg: "Copilot prompt blocked: sensitive data" } },
    },
    {
      name: `${PREFIX} decision endpoint`,
      action: "allow",
      traffic: `http.request.host == "${checkHost}"`,
    },
    {
      name: `${PREFIX} require protected client`,
      action: "block",
      traffic: `http.request.host == "${harnessHost}" and http.request.uri.path matches "(?i)^/m365copilot/(chathub|streamhub)/" and not(http.request.uri.query matches "(^|&)amsdlp=1(&|$)")`,
    },
  ];
  if (slots.length < rules.length) throw new Error(`Only ${slots.length} free precedence slots below ${lowest}; reorder policies first.`);
  for (const [i, rule] of rules.entries()) {
    const created = await api("/gateway/rules", {
      method: "POST",
      body: JSON.stringify({ enabled: true, filters: ["http"], precedence: slots[i], description: "Created by ams-copilot-dlp e2e/gateway-policies.mjs", ...rule }),
    });
    console.log(`created  ${created.name}  (precedence ${created.precedence}, id ${created.id})`);
  }
  console.log(`DLP profiles: ${profiles.map((p) => p.name).join(", ")}`);
}

// Some test accounts run a default-deny network policy. This allows only TLS to Microsoft
// sign-in and Copilot domains, placed just ahead of the first network Block policy.
const SIGNIN_DOMAINS = [
  "live.com", "live.net", "microsoft.com", "microsoftonline.com", "msidentity.com", "msauth.net", "msftauth.net",
  "msauthimages.net", "msftauthimages.net", "office.com", "office.net", "cloud.microsoft", "copilot.com", "bing.com",
  "sfx.ms", "microsoftonline-p.com",
];

async function allowSignin() {
  const all = await api("/gateway/rules");
  if (all.some((r) => r.name === `${PREFIX} allow Microsoft sign-in`)) return console.log("Sign-in allow already exists.");
  const blocks = all.filter((r) => r.enabled && r.filters?.includes("l4") && r.action === "block");
  const firstBlock = Math.min(...blocks.map((r) => r.precedence), 50000);
  const used = new Set(all.map((r) => r.precedence));
  let precedence = firstBlock - 1;
  while (used.has(precedence) && precedence > 0) precedence--;
  const domains = SIGNIN_DOMAINS.map((d) => JSON.stringify(d)).join(" ");
  const created = await api("/gateway/rules", {
    method: "POST",
    body: JSON.stringify({
      name: `${PREFIX} allow Microsoft sign-in`,
      description: "Created by ams-copilot-dlp e2e/gateway-policies.mjs",
      enabled: true,
      action: "allow",
      filters: ["l4"],
      precedence,
      traffic: `any(net.sni.domains[*] in {${domains}})`,
    }),
  });
  console.log(`created  ${created.name}  (precedence ${created.precedence}, ahead of network block at ${firstBlock})`);
}

async function status() {
  const rules = await ours();
  if (!rules.length) return console.log("No e2e policies.");
  for (const r of rules.sort((a, b) => a.precedence - b.precedence)) {
    console.log(`${r.enabled ? "on " : "off"}  ${r.precedence}  ${r.action.padEnd(5)}  ${r.name}\n      ${r.traffic}`);
  }
}

async function down() {
  for (const r of await ours()) {
    await api(`/gateway/rules/${r.id}`, { method: "DELETE" });
    console.log(`deleted  ${r.name}`);
  }
}

await { up, status, down, "allow-signin": allowSignin }[command]();
