// nomArmy health checks: the mechanical problems that have actually bitten
// a real run, found before they fail one. Deterministic, no model, cheap;
// every external command is async and time-limited, so a check can never
// stall the server that runs it.
//
//   login-expiry     an OAuth login (the ChatGPT plan's Codex import) about
//                    to expire or already expired. The import is a copy of
//                    Codex's own login; re-import it, don't run agents add.
//   openclaw-update  OpenClaw older than npm's latest (a stale 2026.9.5
//                    catalog made gpt-6-sol look unavailable)
//   plugin-skew      an OpenClaw plugin older than OpenClaw itself
//   api-key          an api agent whose key OpenClaw never saved
//   army             a role or the General pointing at something unusable
//   config           agents.yml unloadable or unsafe
//   leftovers        retained worktrees, job storage, stale "running" jobs
//   nomarmy-update   a newer nomArmy on npm; nomarmy-copy: coordinators run
//                    an older copy than the installed CLI (install-freshness.mjs)
//
// Each issue: { id, severity: "error"|"warn"|"info", title, detail, fix,
// short }. `id` is stable across runs, so a notification goes out once per
// issue rather than on every check; `short` is what the status line shows.

import { WORKTREE_WARN } from "./worktree-cleanup.mjs";
import { jevEndpoint, jevSettings, loadValidators } from "./validators.mjs";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { codexImportRecovery, codexImportIssues, modelPolicyIssues } from "./openclaw-runtime-health.mjs";
import { executionMode } from "./execution.mjs";
import { gatewayOwnsState, openclawErrorLine, profilesFromModelsStatus, serialOpenclawRun } from "./openclaw-busy.mjs";
import { modelRejection } from "./openclaw-errors.mjs";
import { providerConfigured, readOpenclawConfig, ensureProviderConfig } from "./openclaw-config.mjs";
import { workerSandboxGaps } from "./worker-sandbox.mjs";
import { readUsageSnapshots, usageStatus, usageDisplayText, usageReadingIsStale, refreshStaleOverLimitReadings } from "./usage-limits.mjs";
import { PORTABLE_SERVER } from "./connect.mjs";
import { freshnessIssues, readInstallVersions } from "./install-freshness.mjs";

import { PINNED_OPENCLAW_VERSION, clawhubLookupArgs, clawhubPackages, clawhubSaysMissing, configuredSubscriptionVendors } from "./openclaw-install.mjs";
import { DEFAULT_AGENT_IMAGE } from "./verify.mjs";
import { leftoverGatewayAgents, openclawSignInCommand, parseGatewayStatus } from "./openclaw-gateway-route.mjs";
import { liveLeases } from "./slots.mjs";
import { SUBSCRIPTION_VENDORS, competingProviderProfiles } from "./subscription-setup.mjs";
import { isNativeProviderType, openclawProviderId } from "./dispatch-schema.mjs";

const DAY = 86400000;

/** Run a command asynchronously, bounded; resolves { ok, stdout, stderr }. Never rejects. */
export function runBounded(cmd, args, { timeoutMs = 20000, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs, cwd, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ ok: !error, stdout: stdout ?? "", stderr: stderr ?? "" }));
  });
}

const versionOf = (text) => /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""))?.slice(1, 4).map(Number) ?? null;
const older = (a, b) => { for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] < b[i]; } return false; };

/** Read OpenClaw's auth-list JSON, tolerating text before the JSON envelope. */
export function parseOpenclawAuthProfiles(stdout) {
  // The JSON starts at the first "{", or, after a log line that has one, at
  // the first line that starts with "{".
  const lineStart = stdout.search(/^\{/m);
  for (const start of new Set([stdout.indexOf("{"), lineStart].filter((i) => i >= 0))) {
    try {
      const profiles = JSON.parse(stdout.slice(start)).profiles;
      if (Array.isArray(profiles)) return profiles;
    } catch { /* try the next start */ }
  }
  return null;
}

/**
 * OpenClaw's saved auth profiles: `models auth list`, or, when OpenClaw
 * 2026.11 refuses that while its Gateway runs, `models status`, which reads
 * the same profiles. `run` resolves { ok, stdout, stderr }; null = unreadable.
 * @returns {Promise<{ profiles: object[]|null, result: object }>}
 */
export async function readOpenclawAuthProfiles(run, command) {
  const listed = await run(command, ["models", "auth", "list", "--json"]);
  const profiles = listed.ok ? parseOpenclawAuthProfiles(listed.stdout) : null;
  if (profiles || !gatewayOwnsState(`${listed.stderr ?? ""}\n${listed.stdout ?? ""}\n${listed.out ?? ""}`)) return { profiles, result: listed };
  const status = await run(command, ["models", "status", "--json"]);
  return { profiles: status.ok ? profilesFromModelsStatus(status.stdout) : null, result: status.ok ? status : listed };
}

export { CODEX_IMPORT_RECOVERY, codexImportRecovery } from "./openclaw-runtime-health.mjs";

function profileUsable(profile, now) {
  if (profile?.status === "expired") return false;
  if (profile?.expiresAt == null || profile.expiresAt === "") return true;
  const expires = Date.parse(profile.expiresAt);
  return Number.isFinite(expires) && expires > now;
}

function profileName(profile) {
  const id = String(profile.id ?? profile.provider ?? "unknown");
  const raw = [profile.label, profile.name, profile.displayName].find((value) => typeof value === "string" && value.trim());
  if (!raw) return id;
  const label = raw.trim();
  if (label === id || label.startsWith(`${id} `)) return label;
  return label.startsWith("(") ? `${id} ${label}` : `${id} (${label})`;
}

/** OAuth profiles near or past expiry, from `openclaw models auth list --json`. */
export function loginExpiryIssues(authJson, { now = Date.now(), warnDays = 7 } = {}) {
  const profiles = authJson?.profiles ?? [];
  const issues = [];
  for (const p of profiles) {
    // An OAuth sign-in OpenClaw made itself (xai, openrouter, ...) carries a
    // short-lived access token that OpenClaw refreshes on use, so its expiry
    // is hours away every day and says nothing about the login. The Codex
    // import (openai) is refreshed by Codex, not OpenClaw: that one we track.
    // When that refresh fails, though, OpenClaw marks the profile expired
    // (status "expired", often with no expiry left to read): every job on it
    // fails, so that is reported.
    if (p.type === "oauth" && p.provider !== "openai") {
      if (p.status === "expired" && !profiles.some((other) => other !== p && other.provider === p.provider && other.type === "oauth" && other.status && other.status !== "expired")) {
        const name = profileName(p);
        issues.push({ id: `login-expired:${p.id}`, severity: "error", title: `${p.provider} sign-in has expired: ${name}`,
          detail: `OpenClaw couldn't refresh ${name}, so every job on ${p.provider} fails (a Gateway-route job says "No API key found for provider").`,
          fix: openclawSignInCommand(p.provider), short: `${p.provider} login expired` });
      }
      continue;
    }
    const at = Date.parse(p.expiresAt ?? "");
    if (!Number.isFinite(at)) {
      // A Codex import OpenClaw couldn't refresh: "expired", no expiry left.
      // With no valid import beside it, "Codex import missing" reports it
      // (lib/openclaw-runtime-health.mjs); beside one, OpenClaw may still pick it.
      if (p.provider === "openai" && p.status === "expired" && profiles.some((other) => other !== p && other.provider === "openai" && Number.isFinite(Date.parse(other.expiresAt ?? "")) && profileUsable(other, now))) {
        const name = profileName(p);
        issues.push({ id: `login-expired:${p.id}`, severity: "warn", title: `An expired Codex login is still saved: ${name}`,
          detail: `OpenClaw marks ${name} expired. A newer Codex import is valid, but OpenClaw may still pick this one.`,
          fix: codexImportRecovery({ profiles }), short: "stale openai login" });
      }
      continue;
    }
    const days = Math.floor((at - now) / DAY);
    const who = p.provider === "openai" ? "Codex (ChatGPT plan)" : p.provider;
    const name = profileName(p);
    const expired = at <= now;
    const siblingValid = profiles.some((other) => other !== p && other.provider === p.provider && other.id !== p.id && profileUsable(other, now));
    const fix = p.provider === "openai" ? codexImportRecovery({ profiles }) : `openclaw models auth login --provider ${p.provider}`;
    if (expired) {
      const detail = siblingValid
        ? `Auth profile ${name} expired ${new Date(at).toISOString().slice(0, 10)}. OpenClaw may still pick it.`
        : `Auth profile ${name} expired ${new Date(at).toISOString().slice(0, 10)}; every job on it will fail.`;
      issues.push({ id: `login-expired:${p.id}`, severity: "error", title: `${who} login has expired: ${name}`, detail, fix, short: `${p.provider} login expired` });
    } else if (at - now <= warnDays * DAY) issues.push({ id: `login-expiring:${p.id}`, severity: "warn", title: `${who} login expires in ${days} day${days === 1 ? "" : "s"}: ${name}`, detail: `Auth profile ${name} expires ${new Date(at).toISOString().slice(0, 10)}.`, fix, short: `${p.provider} login ${days}d` });
  }
  return issues;
}

/** Shared runtime preconditions for doctor and health. */
export async function runtimeIssues({ run = runBounded, openclawCmd = process.env.NOMARMY_OPENCLAW_CMD || "openclaw", openclawAgent = "main", agents = {}, armySummary = null, modelsInUse = null, now = Date.now(), runningJobIds = [] } = {}) {
  const paths = [`agents.entries.${openclawAgent}.modelPolicy.allow`, "agents.defaults.modelPolicy.allow"];
  // One at a time, retried while OpenClaw's state is busy (lib/openclaw-busy.mjs).
  run = serialOpenclawRun(run, openclawCmd);
  const [{ profiles, result: auth }, ...policies] = await Promise.all([
    readOpenclawAuthProfiles(run, openclawCmd),
    ...paths.map((p) => run(openclawCmd, ["config", "get", p, "--json"])),
  ]);
  const issues = profiles ? loginExpiryIssues({ profiles }, { now }) : [];
  // Unread profiles aren't missing ones: "Codex import missing" here sent a
  // user into repeated credential imports.
  if (!profiles && Object.values(agents ?? {}).some((a) => a?.kind === "subscription" || a?.kind === "api")) {
    const why = openclawErrorLine(auth);
    issues.push({ id: "openclaw-auth:unreadable", severity: "warn", title: "Couldn't read OpenClaw's auth profiles",
      detail: `\`openclaw models auth list --json\` ${auth.ok ? "returned no profile list" : "failed"}${why ? `: ${why}` : ""}. Login, Codex import and API key checks were skipped; this says nothing about whether they're set up.`,
      fix: "Run nomarmy health again; if it keeps failing, run openclaw models auth list --json to see why", short: "auth unreadable" });
  } else if (Object.values(agents ?? {}).some((a) => a.kind === "subscription" && a.provider === "openai")) {
    issues.push(...codexImportIssues(profiles, { now }));
  }
  issues.push(...apiKeyIssues(profiles, agents));
  issues.push(...subscriptionKeyIssues(profiles, agents));
  issues.push(...museRouteIssues(agents));
  issues.push(...modelPolicyIssues({ policies, paths, agents, armySummary, modelsInUse }));
  issues.push(...await gatewayRouteIssues({ run, openclawCmd, agents, runningJobIds }));
  return issues;
}

/**
 * For agents on route: gateway (lib/openclaw-gateway-route.mjs): OpenClaw
 * must not seed starter files into job worktrees, and a temporary agent a
 * crashed job left behind is reported, with how to remove it safely
 * (`openclaw agents delete` trashes the agent's workspace).
 */
export async function gatewayRouteIssues({ run, openclawCmd, agents = {}, runningJobIds = [] }) {
  const onGateway = Object.entries(agents ?? {}).filter(([, a]) => a?.kind === "subscription" && a.route === "gateway").map(([name]) => name);
  if (!onGateway.length) return [];
  const issues = [];
  const skip = await run(openclawCmd, ["config", "get", "agents.defaults.skipBootstrap", "--json"]);
  if (!(skip.ok && String(skip.stdout).trim() === "true")) {
    issues.push({ id: "gateway-route:bootstrap", severity: "error", title: `Jobs on ${onGateway.join(", ")} are refused: OpenClaw would seed its starter files into their worktrees`,
      detail: "agents.defaults.skipBootstrap isn't set in OpenClaw's config, so a new agent's workspace (a Gateway job's worktree) gets AGENTS.md, SOUL.md, BOOTSTRAP.md and a persona prompt.",
      fix: "openclaw config set agents.defaults.skipBootstrap true --strict-json", short: "gateway: skipBootstrap off" });
  }
  // Every Gateway-route job runs through the Gateway, so a stopped one fails them all.
  const status = await run(openclawCmd, ["gateway", "status", "--json", "--no-probe"]);
  const gateway = status.ok ? parseGatewayStatus(status.stdout) : null;
  if (gateway && !gateway.running) {
    issues.push({ id: `gateway-route:down:${gateway.installed ? "stopped" : "not-installed"}`, severity: "error",
      title: `The OpenClaw Gateway isn't running, so jobs on ${onGateway.join(", ")} fail`,
      detail: gateway.installed ? "It's installed as a service but stopped." : "It isn't installed as a service, so it doesn't start on its own (at login or after an update).",
      fix: gateway.installed ? "openclaw gateway start" : "openclaw gateway install", short: "gateway down" });
  }
  const listed = await run(openclawCmd, ["agents", "list", "--json"]);
  let rows = [];
  try { const text = String(listed.stdout ?? ""); rows = JSON.parse(text.slice(text.indexOf("["))); } catch { /* unreadable: nothing to report */ }
  const left = leftoverGatewayAgents(rows, runningJobIds);
  if (left.length) {
    issues.push({ id: `gateway-route:leftover:${left.map((r) => r.id).sort().join(",")}`, severity: "warn",
      title: `${left.length} temporary OpenClaw agent${left.length === 1 ? "" : "s"} left by Gateway jobs: ${left.map((r) => r.id).join(", ")}`,
      detail: `Each points at a job worktree (${left.map((r) => r.workspace).filter(Boolean).join(", ")}). \`openclaw agents delete\` moves an agent's workspace to the Trash, so move it to an empty folder first. The next Gateway-route job also tries this; while any is left, OpenClaw refuses a sign-in that doesn't name --agent main.`,
      fix: left.map((r) => `mkdir -p /tmp/${r.id} && openclaw config set agents.entries.${r.id}.workspace '"/tmp/${r.id}"' --strict-json && openclaw agents delete ${r.id} --force`).join("; "),
      short: `${left.length} leftover gateway agent${left.length === 1 ? "" : "s"}` });
  }
  return issues;
}

/** The OpenClaw provider an api agent's key is saved under (registerProviderWithOpenClaw's choice). */
export function apiKeyProvider(name, agent) {
  return isNativeProviderType(agent.provider) ? openclawProviderId(agent) : name;
}

/** Api agents with no saved OpenClaw key. auth_env alone passes dispatch's check, so an agents.yml written by hand reads as ready while every job fails with "No API key found". */
export function apiKeyIssues(profiles, agents) {
  if (!profiles) return [];
  const saved = new Set(profiles.map((p) => p?.provider).filter(Boolean));
  return Object.entries(agents ?? {}).filter(([name, a]) => a?.kind === "api" && !saved.has(apiKeyProvider(name, a))).map(([name, a]) => ({
    id: `api-key:${name}`, severity: "warn",
    title: `Agent ${name}'s API key isn't registered with OpenClaw`,
    detail: `OpenClaw has no saved key for provider ${apiKeyProvider(name, a)}, so its jobs fail with "No API key found".`,
    fix: `export ${a.auth_env}=<key>, then nomarmy agents register ${name}`,
    short: `${name} key missing`,
  }));
}

// Subscriptions with a setup of their own (Muse saves its plan as an API-key
// profile on purpose); the check below is for OpenClaw sign-in subscriptions.
const VENDOR_SETUP_PROVIDERS = new Set(Object.values(SUBSCRIPTION_VENDORS).map((v) => v.provider));

/** Subscription agents whose provider also has a saved API key OpenClaw may run jobs on instead of the plan. */
export function subscriptionKeyIssues(profiles, agents) {
  if (!profiles) return [];
  return Object.entries(agents ?? {}).filter(([, a]) => a?.kind === "subscription" && !VENDOR_SETUP_PROVIDERS.has(a.provider)).flatMap(([name, a]) => {
    const keys = competingProviderProfiles(profiles, a.provider);
    return keys.length ? [{
      id: `subscription-key:${name}`, severity: "warn",
      title: `Agent ${name}'s jobs may run on an API key instead of the subscription`,
      detail: `OpenClaw also has an API key saved for ${a.provider} (${keys.map((p) => p.id).join(", ")}), and a job runs on whichever profile it picks.`,
      fix: `openclaw models auth logout ${keys[0].id}`,
      short: `${name} may use a key`,
    }] : [];
  });
}

/**
 * Muse Code subscription agents set up before muse-cli: OpenClaw's Meta
 * plugin sends the key `muse login` minted, and Meta refuses it from
 * anything but Muse Code's client ("This API key is billed to a Muse Code
 * subscription. Muse Code subscriptions cover requests from the Muse Code
 * client only"), so every job on one fails with a 403.
 */
export function museRouteIssues(agents) {
  return Object.entries(agents ?? {}).filter(([, a]) => a?.kind === "subscription" && a.provider === "meta").map(([name]) => ({
    id: `muse-route:${name}`, severity: "error",
    title: `Agent ${name} uses a Muse Code route Meta now refuses`,
    detail: "It sends Muse Code's key to Meta's API through OpenClaw's Meta plugin, and Meta only accepts that key from Muse Code's own client, so its jobs fail with a 403. nomArmy now runs Muse Code through its CLI (provider muse-cli).",
    fix: `nomarmy agents remove ${name} && nomarmy agents add subscription meta  (then openclaw models auth logout meta:subscription removes the old key copy)`,
    short: `${name}: Muse route refused`,
  }));
}

/**
 * OpenClaw behind npm's latest, and plugins behind OpenClaw. A release an
 * upgrade rolled back (`skipped`) isn't offered again; the rollback's own
 * issue says why.
 */
export function versionIssues({ installed, latest, plugins = [], channel = "latest", auto = true, skipped = [] }) {
  const issues = [];
  const have = versionOf(installed), want = versionOf(latest);
  if (have && want && older(have, want) && !skipped.includes(want.join("."))) {
    issues.push({ id: `openclaw-update:${want.join(".")}`, severity: "info", title: `OpenClaw ${want.join(".")} is out (you have ${have.join(".")})`,
      detail: "Its bundled model catalog lags new models; an old one made a working model look unavailable and budgeted new ones at the 32k fallback.",
      fix: older(have, versionOf(PINNED_OPENCLAW_VERSION)) ? "nomarmy doctor --fix  (installs the tested OpenClaw release, when no nomArmy jobs are running)"
        : channel === "latest" && auto ? "Nothing to do: nomArmy updates it about once a day when no jobs run, checking your roles' models and rolling back if one breaks. `nomarmy doctor --fix` does it now"
        : channel === "latest" ? "nomarmy doctor --fix  (checks your roles' models and rolls back if one breaks; `nomarmy config openclaw-auto on` does this daily)"
        : "No automatic upgrade: nomArmy keeps the tested release. `nomarmy config openclaw latest` follows npm's latest, with a rollback if it breaks a model", short: "openclaw update" });
  }
  for (const p of plugins) {
    const pv = versionOf(p.version);
    if (have && pv && older(pv, have)) {
      issues.push({ id: `plugin-skew:${p.id}:${pv.join(".")}`, severity: "info", title: `OpenClaw's ${p.id} plugin (${pv.join(".")}) is older than OpenClaw (${have.join(".")})`,
        detail: "OpenClaw tries to upgrade it on its own and warns while no matching version is published; the installed one keeps working meanwhile.",
        fix: `openclaw update repair  (once @openclaw/${p.id} ${have.join(".")} is published)`, short: null });
    }
  }
  return issues;
}

/** Roles, and the General, pointing at something unusable (from describeArmy's summary). */
export function armyIssues(summary, mode = "local") {
  const issues = [];
  if (summary?.general?.problem) issues.push({ id: "army:general", severity: "warn", title: "The General's agent isn't set up", detail: summary.general.problem, fix: "nomarmy army general <agent>", short: null });
  for (const [role, r] of Object.entries(summary?.roles ?? {})) {
    if (r.problem) issues.push({ id: `army:role:${role}:${r.problem}`, severity: "warn", title: `Role ${role} can't be dispatched`, detail: r.problem, fix: `nomarmy army assign ${role} <agent> [model|auto]`, short: `${role} unusable` });
    else if (mode === "hosted" && r.agent === "local") issues.push({ id: `army:hosted-local:${role}`, severity: "warn",
      title: `Role ${role} uses the local agent in hosted mode`,
      detail: "Hosted installs have no local model, so jobs for this role will be refused.",
      fix: `nomarmy army assign ${role} <agent> [model] or nomarmy army init --agent <name>`, short: `${role} uses local` });
    else if (r.hostTools?.implementRole && !r.hostTools.allowed) issues.push({ id: `army:host-tools:${role}:${r.agent}`, severity: "warn",
      title: `Role ${role} builds on ${r.agent}, whose tools run on this machine`,
      detail: `${r.agent}'s worker runs its own shell on your machine, with your files and the network, outside nomArmy's sandbox, so nomArmy refuses implement jobs on it.`,
      fix: `nomarmy army assign ${role} <a sandboxed agent> [model], or set allow_host_tools: true on ${r.agent} in agents.yml to accept it`, short: `${role} unsandboxed` });
  }
  return issues;
}

/**
 * Models the provider refused (model_not_found, "Unknown model") on a real job in the last day,
 * from job records. A listed model isn't proof it runs: Muse was listed
 * while every job on it failed this way (a real Senti review).
 */
/** The "<provider>/<model>" a job record says its vendor refused, or null. */
export function refusedModelIn(record) {
  const text = `${record?.workerError ?? ""} ${record?.worker?.error ?? ""}`;
  // A job's own model_not_found line first (mcp/server.mjs names the model
  // it attempted), then any raw vendor wording in older records.
  const tagged = /model_not_found: ([\w.-]+\/[\w.:-]+)/.exec(text)?.[1];
  return (tagged ?? modelRejection(text)?.model)?.replace(/[.:]+$/, "") ?? null; // the sentence's own trailing period isn't part of the name
}

export function unknownModelIssues(jobRecords, { now = Date.now(), inUse = null, probedOk = {} } = {}) {
  const failed = new Map(), lastOk = new Map(Object.entries(probedOk));
  for (const m of jobRecords) {
    const at = Date.parse(m.finishedAt ?? "");
    if (now - at > DAY) continue;
    const model = refusedModelIn(m);
    if (model) { const f = failed.get(model) ?? { n: 0, last: 0 }; f.n++; f.last = Math.max(f.last, at); failed.set(model, f); }
    else if (m.worker?.provider && m.worker?.model && !m.workerError) {
      const ran = `${m.worker.provider}/${m.worker.model}`;
      lastOk.set(ran, Math.max(lastOk.get(ran) ?? 0, at));
    }
  }
  // Fixed since: a later job on it ran, or no role uses it any more.
  return [...failed].filter(([model, f]) => !(lastOk.get(model) > f.last) && !(inUse && !inUse.has(model))).map(([model, { n }]) => ({ id: `unknown-model:${model}`, severity: "warn",
    title: `${model} failed as an unknown or unsupported model on ${n} job${n === 1 ? "" : "s"} today`,
    detail: "OpenClaw or the provider won't run it (it may still be listed in the catalog), so every role on it fails.",
    fix: "nomarmy agents list (see which roles use it), then nomarmy army assign <role> <another agent> [model]", short: `${model.split("/").pop()} not running` }));
}

/**
 * Subscription agents whose provider has no entry in OpenClaw's config,
 * for vendors whose plugin writes one (lib/openclaw-config.mjs): every
 * model on them is listed but fails "Unknown model".
 */
export function providerConfigIssues({ agents = {}, openclawConfig = null, vendors = {} }) {
  if (!openclawConfig) return [];
  const issues = [];
  for (const [vendorKey, vendor] of Object.entries(vendors)) {
    if (!vendor.plugin?.providerConfig) continue;
    const users = Object.entries(agents).filter(([, a]) => a?.kind === "subscription" && a.provider === vendor.provider).map(([n]) => n);
    if (!users.length || providerConfigured(openclawConfig, vendor.provider)) continue;
    issues.push({ id: `provider-config:${vendor.provider}`, severity: "warn",
      title: `OpenClaw has no ${vendor.provider} provider entry, so ${users.join(", ")} can't run`,
      detail: `Its models are listed (the catalog asks ${vendor.provider} directly) but every job fails "Unknown model": the key is linked, the provider's config isn't.`,
      fix: `nomarmy agents add subscription ${vendorKey}  (adds it with the plugin's own setup step)`, short: `${vendor.provider} not set up` });
  }
  return issues;
}

/**
 * An OpenClaw profile without nomArmy's sandbox: one scripts/setup-sandbox.sh
 * never ran on (a second account, an org profile). nomArmy's jobs set the
 * sandbox themselves (lib/worker-sandbox.mjs), so this doesn't reach a job;
 * it does reach anything else on the profile, nomArmy's model test calls
 * included, which run their tools on the host with the network.
 */
export function sandboxProfileIssues(openclawConfig) {
  if (!openclawConfig) return [];
  const gaps = workerSandboxGaps(openclawConfig);
  if (!gaps.length) return [];
  return [{ id: "sandbox-profile", severity: "warn",
    title: "This OpenClaw profile has no worker sandbox: outside nomArmy's jobs, its tools run on your machine with the network",
    detail: `nomArmy's jobs still run sandboxed (each sets its own sandbox), but model test calls and anything else on this profile don't. Not set: ${gaps.join("; ")}.`,
    fix: "scripts/setup-sandbox.sh, run with this profile's OPENCLAW_PROFILE / OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH", short: "profile unsandboxed" }];
}

/**
 * The base sandbox image every job and every dependency image starts from.
 * Found missing on 2026-12-20 (removed outside nomArmy): every model test
 * call failed, and a Python project's dependency image couldn't be rebuilt,
 * while doctor said nothing. Only Podman's own "image not known" counts; a
 * Podman that isn't running or installed is another check's business.
 */
export async function baseImageIssues({ run = runBounded, env = process.env } = {}) {
  const image = env.NOMARMY_AGENT_IMAGE || DEFAULT_AGENT_IMAGE;
  const r = await run("podman", ["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: 15000 });
  if (r.ok || !/image not known|no such image/i.test(`${r.stderr}\n${r.stdout}`)) return [];
  return [{ id: "sandbox-image:missing", severity: "error",
    title: `The sandbox image ${image} is missing, so jobs and model test calls can't start`,
    detail: "Every job runs in it, and each project's dependency image is built on it.",
    fix: env.NOMARMY_AGENT_IMAGE ? `rebuild ${image}, or unset NOMARMY_AGENT_IMAGE` : `podman build -t ${DEFAULT_AGENT_IMAGE} -f docker/Dockerfile docker  (from nomArmy's install directory)`,
    short: "sandbox image missing" }];
}

/**
 * A provider entry that predates its plugin's model list: a plugin update
 * added models (Meta 2026.10.3: muse-wonder-1.0) that stay "Unknown model"
 * until the entry is refreshed. Asks the plugin's own config step, dry run.
 */
export async function providerModelIssues({ agents = {}, openclawConfig = null, vendors = {}, check = (spec) => ensureProviderConfig({ ...spec, dryRun: true }) }) {
  if (!openclawConfig) return [];
  const issues = [];
  for (const vendor of Object.values(vendors)) {
    if (!vendor.plugin?.providerConfig || !providerConfigured(openclawConfig, vendor.provider)) continue;
    if (!Object.values(agents).some((a) => a?.kind === "subscription" && a.provider === vendor.provider)) continue;
    let result;
    try { result = await check({ provider: vendor.provider, pluginId: vendor.plugin.id, ...vendor.plugin.providerConfig }); } catch { continue; }
    if (!result?.added?.length) continue;
    issues.push({ id: `provider-models:${vendor.provider}:${result.added.join(",")}`, severity: "info",
      title: `OpenClaw's ${vendor.provider} provider is missing ${result.added.join(", ")}`,
      detail: `The ${vendor.plugin.id} plugin lists ${result.added.length === 1 ? "it" : "them"}, but OpenClaw's config was written by an older plugin, so ${result.added.length === 1 ? "it fails" : "they fail"} "Unknown model".`,
      fix: "nomarmy doctor --fix  (adds the missing models with the plugin's own config step; backs up openclaw.json first)", short: `${vendor.provider} models to add` });
  }
  return issues;
}

/**
 * A real test call that worked (`army assign`, `agents update --probe`), in
 * the shared probe-ok.json: it clears a model's earlier failure warning the
 * same way a later successful job does.
 */
export function recordProbeSuccess(stateRoot, model, { now = Date.now() } = {}) {
  const file = path.join(stateRoot, "probe-ok.json");
  let seen = {};
  try { seen = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first */ }
  seen[model] = new Date(now).toISOString();
  try { fs.writeFileSync(file, JSON.stringify(seen, null, 2)); } catch { /* best-effort */ }
  clearModelRefusal(stateRoot, model);
}

// Models a vendor refused on a job, kept until a job or test call on them
// works. A plan's model limit doesn't expire overnight (gpt-6-luna was
// refused again days after the first time), so this isn't a 24-hour memory.
// <stateRoot>/model-refusals.json: { "<provider>/<model>": { at, reason, retriedAt? } }.
export const REFUSAL_RETRY_MS = 24 * 60 * 60 * 1000;
const REFUSALS_FILE = "model-refusals.json";
export function modelRefusals(stateRoot) {
  try { const data = JSON.parse(fs.readFileSync(path.join(stateRoot, REFUSALS_FILE), "utf8")); return data && typeof data === "object" && !Array.isArray(data) ? data : {}; } catch { return {}; }
}
function writeRefusals(stateRoot, data) {
  try { fs.mkdirSync(stateRoot, { recursive: true }); fs.writeFileSync(path.join(stateRoot, REFUSALS_FILE), JSON.stringify(data, null, 2)); } catch { /* best-effort */ }
}
export function recordModelRefusal(stateRoot, model, reason = null, { now = Date.now() } = {}) {
  writeRefusals(stateRoot, { ...modelRefusals(stateRoot), [model]: { at: new Date(now).toISOString(), reason } });
}
/** Claim a stale refusal before a retry so overlapping calls do not re-test it. */
export function claimModelRefusalRetry(stateRoot, model, { now = Date.now() } = {}) {
  const data = modelRefusals(stateRoot);
  const entry = data[model];
  if (!entry || now - Date.parse(entry.at) < REFUSAL_RETRY_MS ||
      (entry.retriedAt && now - Date.parse(entry.retriedAt) < REFUSAL_RETRY_MS)) return false;
  data[model] = { ...entry, retriedAt: new Date(now).toISOString() };
  writeRefusals(stateRoot, data);
  return true;
}
export function clearModelRefusal(stateRoot, model) {
  const data = modelRefusals(stateRoot);
  if (!(model in data)) return;
  delete data[model];
  writeRefusals(stateRoot, data);
}
/** Whether a test call or a finished job has worked on `model` ("provider/model"). */
export function modelProven(stateRoot, model) {
  return Object.hasOwn(readProbeSuccesses(stateRoot), model);
}
function readProbeSuccesses(stateRoot) {
  try { return Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(stateRoot, "probe-ok.json"), "utf8"))).map(([k, v]) => [k, Date.parse(v)])); } catch { return {}; }
}

/**
 * Whether `model` ("provider/model") was refused on a job in the last day
 * with nothing working on it since -- the admission check that stops a
 * second job going to a model the vendor already rejected (gpt-6-sol on a
 * ChatGPT plan failed job after job before health noticed). The issue, or null.
 */
export function recentModelRefusal(stateRoot, model, { now = Date.now() } = {}) {
  const kept = modelRefusals(stateRoot)[model];
  if (kept) return { id: `unknown-model:${model}`, severity: "warn", title: `${model} was refused on a job (${kept.at.slice(0, 10)}) and hasn't worked since`, detail: kept.reason ?? "The provider won't run it, though it may be listed in the catalog.", fix: "nomarmy army assign <role> <agent> <another model>", short: `${model.split("/").pop()} not running` };
  const jobsRoot = path.join(stateRoot, "jobs");
  const records = [];
  let names = [];
  try { names = fs.readdirSync(jobsRoot); } catch { return null; }
  for (const name of names) {
    const file = path.join(jobsRoot, name, "metadata.json");
    try { if (now - fs.statSync(file).mtimeMs < DAY) records.push(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { /* unfinished */ }
  }
  return unknownModelIssues(records, { now, probedOk: readProbeSuccesses(stateRoot) }).find((i) => i.id === `unknown-model:${model}`) ?? null;
}

/** Job storage and leftovers. */
export function leftoverIssues({ retainedWorktrees = 0, jobsBytes = 0, staleRunning = 0 }) {
  const issues = [];
  // A warning names a step of 500, so a slowly changing count notifies once.
  const many = retainedWorktrees >= WORKTREE_WARN.count;
  if (retainedWorktrees >= 15) issues.push({ id: many ? `leftovers:worktrees:many:${Math.floor(retainedWorktrees / 500)}` : `leftovers:worktrees:${Math.floor(retainedWorktrees / 15)}`, severity: many ? "warn" : "info",
    title: `${retainedWorktrees} job worktrees are being kept`, detail: many ? "That many slow down starting jobs. Finished jobs' worktrees go on their own after the keep-worktrees setting, unless that's off or something in them needs you." : "Finished jobs keep their worktree for a while, for review.",
    fix: "local_worker_sweep with dry_run: true (says what can go and why the rest stays); nomarmy config keep-worktrees", short: many ? `${retainedWorktrees} worktrees` : null });
  if (jobsBytes >= 2 * 1024 ** 3) issues.push({ id: `leftovers:storage:${Math.floor(jobsBytes / 1024 ** 3)}`, severity: "warn", title: `Job storage is ${(jobsBytes / 1024 ** 3).toFixed(1)} GB`, detail: "Mostly per-job runtime directories (npm caches, harness state).", fix: "nomarmy jobs --prune --older-than 0  (removes runtime data from every finished job now; records and reports stay, only saved transcripts go). Finished jobs older than a day are pruned on their own, so what's left is recent jobs and kept worktrees (local_worker_sweep / local_worker_cleanup).", short: `jobs ${(jobsBytes / 1024 ** 3).toFixed(0)}GB` });
  if (staleRunning > 0) issues.push({ id: `leftovers:stale:${staleRunning}`, severity: "info", title: `${staleRunning} job${staleRunning === 1 ? "" : "s"} still marked running by a server that's gone`, detail: "Its outcome is unknown; its worktree may hold work.", fix: "nomarmy jobs (shows them as orphaned), then review or clean up", short: null });
  return issues;
}

/** Check repository registrations against the same launch command connect writes. */
export function projectRegistrationIssues(projectDir) {
  if (!projectDir) return [];
  const issues = [];
  // Codex connect supports user scope only, so it has no project equivalent.
  for (const [target, relative] of [["claude", ".mcp.json"], ["cursor", ".cursor/mcp.json"]]) {
    const file = path.join(projectDir, relative);
    let entry;
    try { entry = JSON.parse(fs.readFileSync(file, "utf8"))?.mcpServers?.["nomarmy-local-worker"]; }
    catch (error) { if (error.code === "ENOENT") continue; entry = {}; }
    if (entry === undefined) continue;
    if (entry?.command === PORTABLE_SERVER.command && Array.isArray(entry.args)
      && entry.args.length === PORTABLE_SERVER.args.length && entry.args.every((arg, i) => arg === PORTABLE_SERVER.args[i])) continue;
    issues.push({ id: `project-mcp:${target}`, severity: "warn",
      title: `Unexpected project MCP registration in ${relative}`,
      detail: `${file} is executable repository configuration; its command and args do not match what nomarmy connect writes today.`,
      fix: `nomarmy connect ${target} --scope project (rewrite it), or review ${file} by hand`, short: "project MCP changed" });
  }
  return issues;
}

/** Reachability only: never send repository data or ask for a model verdict. */
export async function localValidatorIssues({ configDir, env = process.env, fetchFn = fetch, timeoutMs = 3000 } = {}) {
  let config;
  try { config = loadValidators(configDir).jev; }
  catch (error) {
    return [{ id: "config:validators", severity: "warn", title: "validators.yml can't be loaded",
      detail: error.message, fix: "nomarmy validators list", short: "validators.yml broken" }];
  }
  if (!config?.enabled) return [];
  const { endpoint, local } = jevEndpoint(config.endpoint);
  if (!local) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const settings = jevSettings({ configDir, env });
    const response = await fetchFn(endpoint, { method: "GET", redirect: "error", signal: controller.signal,
      headers: settings?.key ? { Authorization: `Bearer ${settings.key}` } : {} });
    // A POST-only route's 405 still proves the server is listening.
    await response.body?.cancel();
    if (response.ok || response.status === 405) return [];
    throw new Error(`HTTP ${response.status}`);
  } catch {
    const url = new URL(endpoint);
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return [{ id: `validator:local:${endpoint}`, severity: "warn", title: `Local Jev endpoint is unavailable: ${endpoint}`,
      detail: "Jev checks and trust judgments will be unavailable, never a pass.",
      fix: `Start your System One server at ${endpoint}; for Kev: python -m kev.serve --port ${port}`,
      short: "local Jev unavailable" }];
  } finally { clearTimeout(timer); }
}

/**
 * Run every check. `env` supplies what each needs, with real defaults;
 * tests pass their own.
 */
export async function runHealthChecks({ now = Date.now(), mode = "local", openclawCmd = process.env.NOMARMY_OPENCLAW_CMD || "openclaw", run = runBounded, armySummary = null, agentsError = null, jobsRoot = null, pidAlive = () => true, agents = null, openclawConfig = null, vendors = {}, modelsInUse = null, autoPruned = null, usageSnapshots = null, stateRoot = null, install = null, projectDir = null, configDir, env = process.env, fetchFn = fetch } = {}) {
  run = serialOpenclawRun(run, openclawCmd);
  const issues = projectRegistrationIssues(projectDir);
  issues.push(...await localValidatorIssues({ configDir, env, fetchFn }));
  if (autoPruned?.freedBytes) issues.push({ id: `auto-prune:${new Date(now).toISOString()}`, severity: "info",
    title: `Freed ${(autoPruned.freedBytes / 1024 ** 3).toFixed(2)} GB: ${[autoPruned.pruned ? `runtime data of ${autoPruned.pruned} finished job${autoPruned.pruned === 1 ? "" : "s"} older than ${autoPruned.olderThanHours}h` : null, autoPruned.scratchCleared ? `OpenClaw scratch files of ${autoPruned.scratchCleared} more` : null].filter(Boolean).join(", ")}`,
    detail: "Automatic; each job's record and report are kept. NOMARMY_AUTO_PRUNE_HOURS sets the age (0 turns it off).", fix: null, short: null });
  issues.push(...sandboxProfileIssues(openclawConfig));
  issues.push(...await baseImageIssues({ run, env }));
  if (agents) issues.push(...providerConfigIssues({ agents, openclawConfig, vendors }));
  if (agents && openclawConfig) issues.push(...await providerModelIssues({ agents, openclawConfig, vendors }));
  usageSnapshots ??= stateRoot ? readUsageSnapshots(stateRoot) : null;
  const staleOver = usageSnapshots && Object.values(usageSnapshots).some((snapshot) => usageReadingIsStale(usageStatus(snapshot, now)));
  const [runtime, version, latest, plugins, nomarmyLatest, refreshed] = await Promise.all([
    runtimeIssues({ run, openclawCmd, agents, armySummary, modelsInUse, now, runningJobIds: stateRoot ? liveLeases(path.join(stateRoot, "leases")).map((l) => l.jobId).filter(Boolean) : [] }),
    run(openclawCmd, ["--version"]),
    run("npm", ["view", "openclaw", "version"], { timeoutMs: 15000 }),
    run(openclawCmd, ["plugins", "inspect", "codex"]),
    install ? run("npm", ["view", "nomarmy", "dist-tags.latest"], { timeoutMs: 15000 }) : null,
    staleOver ? refreshStaleOverLimitReadings(stateRoot, { run, now, snapshots: usageSnapshots, openclawCmd }) : null,
  ]);
  const snapshots = refreshed?.snapshots ?? usageSnapshots;
  const failedProviders = new Set(refreshed?.failedProviders ?? []);
  if (snapshots) {
    for (const [provider, snapshot] of Object.entries(snapshots)) {
      const status = usageStatus(snapshot, now);
      if (status.level === "ok") continue;
      const short = `${provider} ${status.short}`;
      const stale = usageReadingIsStale(status);
      const detail = stale
        ? `${usageDisplayText(status)}.${failedProviders.has(provider) ? ` ${refreshed.error}.` : ""}`
        : `${status.text} (reading ${status.ageMinutes} minutes old).`;
      issues.push({ id: `usage:${provider}:${status.level}`, severity: "warn", title: status.level === "over" ? `${provider} is at its usage limit` : `${provider} usage is ${status.short}`,
        detail,
        fix: status.level === "over" ? "wait for the reset, or move its roles with nomarmy army assign" : "plan remaining work or move its roles with nomarmy army assign",
        short });
    }
  }
  if (install) issues.push(...freshnessIssues({ ...install, latestVersion: nomarmyLatest?.ok ? nomarmyLatest.stdout : null }));
  issues.push(...runtime);
  const pluginVersion = /Version:\s*(\S+)/.exec(plugins.stdout ?? "")?.[1];
  const { openclawChannel, skippedReleases } = await import("./openclaw-channel.mjs");
  const autoUpdate = await import("./openclaw-auto-update.mjs");
  // Not offered until ClawHub has its plugins: `doctor --fix` passes it over.
  const have = version.ok ? versionOf(version.stdout) : null, want = latest.ok ? versionOf(latest.stdout) : null;
  const lookups = have && want && older(have, want)
    ? await Promise.all(clawhubPackages(configuredSubscriptionVendors(agents ?? {})).map((name) => run("curl", clawhubLookupArgs(name, want.join(".")), { timeoutMs: 20000 }))) : [];
  const incomplete = lookups.some(clawhubSaysMissing) ? [want.join(".")] : [];
  if (version.ok) issues.push(...versionIssues({ installed: version.stdout, latest: latest.ok ? latest.stdout : null, plugins: pluginVersion ? [{ id: "codex", version: pluginVersion }] : [],
    channel: openclawChannel(), auto: autoUpdate.openclawAutoEnabled(), skipped: [...incomplete, ...(stateRoot ? skippedReleases(path.join(stateRoot, "openclaw-skipped.json")) : [])] }));
  if (stateRoot) issues.push(...autoUpdate.autoUpdateIssues(autoUpdate.readAutoUpdateState(stateRoot), { logPath: path.join(stateRoot, autoUpdate.AUTO_UPDATE_LOG) }));
  if (agentsError) issues.push({ id: `config:agents:${agentsError}`, severity: "error", title: "agents.yml can't be loaded", detail: agentsError, fix: "nomarmy agents list (shows the problem)", short: "agents.yml broken" });
  if (armySummary) issues.push(...armyIssues(armySummary, mode));
  if (jobsRoot) {
    let retainedWorktrees = 0, jobsBytes = 0, staleRunning = 0;
    const records = [];
    let names = [];
    try { names = fs.readdirSync(jobsRoot); } catch { /* none */ }
    for (const name of names) {
      const dir = path.join(jobsRoot, name);
      if (fs.existsSync(path.join(dir, "worktree"))) retainedWorktrees++;
      try { const st = fs.statSync(path.join(dir, "metadata.json")); if (now - st.mtimeMs < DAY) records.push(JSON.parse(fs.readFileSync(path.join(dir, "metadata.json"), "utf8"))); } catch { /* not finished */ }
      try {
        const status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
        if (status.state === "running" && !pidAlive(status.serverPid)) staleRunning++;
      } catch { /* no status */ }
    }
    const du = await run("du", ["-sk", jobsRoot], { timeoutMs: 30000 });
    if (du.ok) jobsBytes = (Number(du.stdout.split(/\s/)[0]) || 0) * 1024;
    issues.push(...unknownModelIssues(records, { now, inUse: modelsInUse, probedOk: readProbeSuccesses(path.dirname(jobsRoot)) }));
    issues.push(...leftoverIssues({ retainedWorktrees, jobsBytes, staleRunning }));
  }
  const rank = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { checkedAt: new Date(now).toISOString(), issues };
}

/**
 * Save results to the shared health.json, returning the issues that are new
 * enough to notify about: warn/error ones not notified in the last day by
 * any session's server (several sessions run checks; one notification each).
 */
export function recordHealth(file, result, { now = Date.now() } = {}) {
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first run */ }
  const notified = { ...(prev.notified ?? {}) };
  const toNotify = [];
  for (const issue of result.issues) {
    if (issue.severity === "info") continue;
    if (!notified[issue.id] || now - Date.parse(notified[issue.id]) > DAY) { toNotify.push(issue); notified[issue.id] = new Date(now).toISOString(); }
  }
  for (const id of Object.keys(notified)) if (now - Date.parse(notified[id]) > 7 * DAY) delete notified[id];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...result, notified }, null, 2));
  fs.renameSync(`${file}.tmp`, file);
  return toNotify;
}

/** Read versions and harnesses only from MCP registrations that launch nomArmy. */
export async function readRegisteredInstall({ projectDir, run = runBounded, installDir, cursorConfigPath, homeDir } = {}) {
  const { registeredMcpCopies } = await import("./connect.mjs");
  const { loadHarnesses } = await import("./harnesses.mjs");
  const registered = await registeredMcpCopies({ projectDir, run, installDir, cursorConfigPath, homeDir });
  if (!registered.length) return null;
  return { registrations: registered.map(({ target, scope, serverPath }) => {
    const copyDir = path.dirname(path.dirname(serverPath));
    return { target, scope, ...readInstallVersions(copyDir), copyHarnesses: Object.keys(loadHarnesses(path.join(copyDir, "harnesses")).harnesses).length };
  }) };
}

/**
 * Everything a check run needs, gathered the same way for the server's
 * periodic run and `nomarmy health`, then run and recorded to the shared
 * health.json. Returns { result, toNotify }.
 */
export async function checkAndRecordHealth({ projectDir, stateRoot, configDir, now = Date.now(), env = process.env }) {
  const { loadAgents, describeAgent, agentProviderId, agentModelProvider } = await import("./agents.mjs");
  const { generalIdentity, loadArmy, describeArmy } = await import("./army.mjs");
  const { pidAlive } = await import("./slots.mjs");
  let agents = null, agentsError = null, armySummary = null;
  try { agents = loadAgents(configDir).agents; } catch (error) { agentsError = String(error.message).split("\n")[0]; }
  if (agents) { try { armySummary = describeArmy(loadArmy({ projectDir }), { agents, describeAgent }); } catch (error) { agentsError = agentsError ?? `army: ${String(error.message).split("\n")[0]}`; } }
  const { SUBSCRIPTION_VENDORS } = await import("./subscription-setup.mjs");
  // provider/model each role runs on, so a failure on a model no role uses
  // any more (it was reassigned) stops warning.
  let modelsInUse = null;
  if (agents && armySummary) {
    modelsInUse = new Set();
    for (const r of Object.values(armySummary.roles ?? {})) {
      const a = agents[r.agent];
      if (!a || !r.model || r.modelIsAuto) continue;
      try { modelsInUse.add(`${agentModelProvider(r.agent, a)}/${r.model}`); } catch { /* unknown shape: skip */ }
    }
  }
  // Finished jobs' runtime data goes on its own (lib/prune.mjs): about
  // 100 MB a job, useful for a day at most, and no decision to make. Before
  // the checks, so the storage warning is about what's left.
  const { pruneJobRuntime, autoPruneAgeMs } = await import("./prune.mjs");
  const ageMs = autoPruneAgeMs();
  let autoPruned = null;
  if (ageMs !== null) { try { autoPruned = { ...pruneJobRuntime({ stateRoot, olderThanMs: ageMs, now }), olderThanHours: ageMs / 3600000 }; } catch { /* best-effort */ } }
  const mode = executionMode(env).mode;
  const install = await readRegisteredInstall({ projectDir });
  const result = await runHealthChecks({ now, mode, projectDir, configDir, env, armySummary, agentsError, jobsRoot: path.join(stateRoot, "jobs"), pidAlive,
    agents, openclawConfig: readOpenclawConfig(), vendors: SUBSCRIPTION_VENDORS, modelsInUse, autoPruned, usageSnapshots: readUsageSnapshots(stateRoot), stateRoot, install });
  try {
    const { loadJobRecords, agentLookup } = await import("./stats.mjs");
    const { recentSuggestions } = await import("./suggestions.mjs");
    for (const s of recentSuggestions(loadJobRecords(path.join(stateRoot, "jobs")), { projectDir, agentFor: agents ? agentLookup(agents, agentProviderId) : () => null, generalVendor: agents ? generalIdentity(loadArmy({ projectDir }).army, agents)?.vendor ?? null : null, now })) {
      if (s.level !== "warn" && s.level !== "act") continue;
      result.issues.push({ id: `suggestion:${s.key}`, severity: "warn", title: s.title, detail: s.evidence, fix: s.command ?? "nomarmy stats (routing suggestions)", short: s.level === "act" ? "review needed" : "routing tip" });
    }
  } catch { /* suggestions never break a health check */ }
  const toNotify = recordHealth(path.join(stateRoot, "health.json"), result, { now });
  return { result, toNotify };
}
