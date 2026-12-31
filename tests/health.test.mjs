import "./helpers/isolate-global-config.mjs";
// Tests for lib/health.mjs. Run: node --test tests/health.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { armyIssues, leftoverIssues, unknownModelIssues, loginExpiryIssues, recordHealth, runHealthChecks, versionIssues, recentModelRefusal, recordProbeSuccess, refusedModelIn, recordModelRefusal, clearModelRefusal, modelRefusals, parseOpenclawAuthProfiles, baseImageIssues } from "../lib/health.mjs";

const dirs = [];
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-health-")); dirs.push(d); return d; }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

// The real `openclaw models auth list --json` shape, ids shortened.
const AUTH = { profiles: [
  { id: "meta:subscription", provider: "meta", type: "api_key" },
  { id: "openai:account-1", provider: "openai", type: "oauth", expiresAt: "2026-10-03T21:10:37.000Z" },
] };

const CODEX_RECOVERY = "nomarmy login codex";

test("loginExpiryIssues: quiet 9 days out, a warning inside 7, an error once expired", () => {
  assert.deepEqual(loginExpiryIssues(AUTH, { now: Date.parse("2026-09-24T12:00:00Z") }), []);
  const soon = loginExpiryIssues(AUTH, { now: Date.parse("2026-09-28T12:00:00Z") });
  assert.deepEqual(Object.keys(soon[0]).sort(), ["detail", "fix", "id", "severity", "short", "title"]);
  assert.deepEqual(soon[0], {
    id: "login-expiring:openai:account-1",
    severity: "warn",
    title: "Codex (ChatGPT plan) login expires in 5 days: openai:account-1",
    detail: "Auth profile openai:account-1 expires 2026-10-03.",
    fix: CODEX_RECOVERY,
    short: "openai login 5d",
  });
  assert.doesNotMatch(soon[0].fix, /agents add/);
  const expired = loginExpiryIssues(AUTH, { now: Date.parse("2026-10-04T00:00:00Z") })[0];
  assert.equal(expired.severity, "error");
  assert.equal(expired.detail, "Auth profile openai:account-1 expired 2026-10-03; every job on it will fail.");
  assert.equal(expired.fix, CODEX_RECOVERY);
});

test("loginExpiryIssues: an OAuth sign-in OpenClaw refreshes itself (xai) isn't flagged for its hours-long access token", () => {
  const now = Date.parse("2026-11-09T19:00:00Z");
  const xai = { id: "xai:me@example.com", provider: "xai", type: "oauth", expiresAt: "2026-11-10T01:00:00.000Z" };
  assert.deepEqual(loginExpiryIssues({ profiles: [xai] }, { now }), []);
  assert.deepEqual(loginExpiryIssues({ profiles: [{ ...xai, expiresAt: "2026-11-09T18:00:00.000Z" }] }, { now }), []);
  // A static token with an expiry is still tracked.
  const token = { id: "x:token", provider: "x", type: "token", expiresAt: "2026-11-10T01:00:00.000Z" };
  assert.deepEqual(loginExpiryIssues({ profiles: [token] }, { now }).map((i) => i.id), ["login-expiring:x:token"]);
});

function authRun(profiles) {
  return async (_cmd, args) => {
    if (args?.[0] === "models" && args[1] === "auth") return { ok: true, stdout: `note\n${JSON.stringify({ profiles })}` };
    return { ok: false, stdout: "" };
  };
}

test("runHealthChecks names an expired Codex import beside a valid profile and gives the exact migrate recovery", async () => {
  const expired = { id: "openai:codex-import", provider: "openai", type: "oauth", label: "(Codex import)", expiresAt: "2020-01-02T00:00:00.000Z" };
  const valid = { id: "openai:working", provider: "openai", type: "oauth", expiresAt: "2099-01-01T00:00:00.000Z" };
  const { issues } = await runHealthChecks({ now: Date.parse("2026-06-01T00:00:00Z"), run: authRun([expired, valid]) });
  assert.equal(issues.length, 1);
  assert.deepEqual(Object.keys(issues[0]).sort(), ["detail", "fix", "id", "severity", "short", "title"]);
  assert.deepEqual(issues[0], {
    id: "login-expired:openai:codex-import",
    severity: "error",
    title: "Codex (ChatGPT plan) login has expired: openai:codex-import (Codex import)",
    detail: "Auth profile openai:codex-import (Codex import) expired 2020-01-02. OpenClaw may still pick it.",
    fix: CODEX_RECOVERY,
    short: "openai login expired",
  });
  assert.doesNotMatch(`${issues[0].title} ${issues[0].detail} ${issues[0].fix}`, /every job on it will fail|agents add/);
});

test("runHealthChecks with only an expired Codex import gives the exact migrate fix", async () => {
  const expired = { id: "openai:codex-import", provider: "openai", type: "oauth", label: "(Codex import)", expiresAt: "2020-01-02T00:00:00.000Z" };
  const { issues } = await runHealthChecks({ now: Date.parse("2026-06-01T00:00:00Z"), run: authRun([expired]) });
  assert.equal(issues.length, 1);
  assert.deepEqual(Object.keys(issues[0]).sort(), ["detail", "fix", "id", "severity", "short", "title"]);
  assert.deepEqual(issues[0], {
    id: "login-expired:openai:codex-import",
    severity: "error",
    title: "Codex (ChatGPT plan) login has expired: openai:codex-import (Codex import)",
    detail: "Auth profile openai:codex-import (Codex import) expired 2020-01-02; every job on it will fail.",
    fix: CODEX_RECOVERY,
    short: "openai login expired",
  });
  assert.doesNotMatch(issues[0].fix, /auth logout|agents add/);
});

test("versionIssues: OpenClaw behind npm, and a plugin behind OpenClaw -- the real 2026.9.5/2026.9.6 cases", () => {
  const behind = versionIssues({ installed: "OpenClaw 2026.9.5 (ec9c1a1)", latest: "2026.9.6\n" });
  assert.equal(behind[0].id, "openclaw-update:2026.9.6");
  assert.equal(behind[0].fix, "nomarmy doctor --fix  (installs the tested OpenClaw release, when no nomArmy jobs are running)");
  assert.deepEqual(versionIssues({ installed: "OpenClaw 2026.9.6", latest: "2026.9.6" }), []);
  assert.match(versionIssues({ installed: "OpenClaw 2026.10.3", latest: "2026.10.4", channel: "tested" })[0].fix, /^No automatic upgrade: nomArmy keeps the tested release\. `nomarmy config openclaw latest` follows npm's latest/);
  assert.match(versionIssues({ installed: "OpenClaw 2026.10.3", latest: "2026.10.4" })[0].fix, /^Nothing to do: nomArmy updates it about once a day when no jobs run/);
  assert.match(versionIssues({ installed: "OpenClaw 2026.10.3", latest: "2026.10.4", auto: false })[0].fix, /^nomarmy doctor --fix  \(checks your roles' models and rolls back if one breaks/);
  assert.deepEqual(versionIssues({ installed: "OpenClaw 2026.10.3", latest: "2026.10.4", skipped: ["2026.10.4"] }), [], "a rolled-back release isn't offered again");
  const skew = versionIssues({ installed: "OpenClaw 2026.9.6", latest: "2026.9.6", plugins: [{ id: "codex", version: "2026.9.5" }] });
  assert.equal(skew[0].id, "plugin-skew:codex:2026.9.5");
  assert.equal(skew[0].severity, "info");
  assert.deepEqual(versionIssues({ installed: "OpenClaw 2026.9.6", latest: null }), [], "offline: no guess");
});

test("armyIssues and leftoverIssues: unusable roles and piled-up storage", () => {
  const army = armyIssues({ general: { problem: null }, roles: { pm: { problem: 'agent "ghost" is not defined in your agents.yml' }, "sr-dev": { problem: null } } });
  assert.deepEqual(army.map((i) => i.title), ["Role pm can't be dispatched"]);
  const left = leftoverIssues({ retainedWorktrees: 42, jobsBytes: 2.4 * 1024 ** 3, staleRunning: 1 });
  assert.deepEqual(left.map((i) => i.severity), ["info", "warn", "info"]);
  assert.match(left[1].title, /Job storage is 2\.4 GB/);
  assert.deepEqual(leftoverIssues({ retainedWorktrees: 3, jobsBytes: 100e6, staleRunning: 0 }), []);
});

test("armyIssues warns only in hosted mode when roles use the built-in local agent", () => {
  const summary = { general: { problem: null }, roles: { pm: { agent: "local", problem: null }, reviewer: { agent: "codex", problem: null } } };
  assert.deepEqual(armyIssues(summary, "local"), []);
  assert.deepEqual(armyIssues(summary, "remote"), []);
  assert.deepEqual(armyIssues(summary, "bedrock"), []);
  assert.deepEqual(armyIssues(summary, "hosted"), [{
    id: "army:hosted-local:pm",
    severity: "warn",
    title: "Role pm uses the local agent in hosted mode",
    detail: "Hosted installs have no local model, so jobs for this role will be refused.",
    fix: "nomarmy army assign pm <agent> [model] or nomarmy army init --agent <name>",
    short: "pm uses local",
  }]);
});

test("runHealthChecks accepts hosted mode as an injected parameter for army checks", async () => {
  const run = async () => ({ ok: false, stdout: "" });
  const armySummary = { general: { problem: null }, roles: { "jr-dev": { agent: "local", problem: null } } };
  const hosted = await runHealthChecks({ mode: "hosted", run, armySummary });
  assert.deepEqual(hosted.issues.map((issue) => issue.id), ["army:hosted-local:jr-dev"]);
  const local = await runHealthChecks({ mode: "local", run, armySummary });
  assert.deepEqual(local.issues, []);
});

test("runHealthChecks offers a newer OpenClaw only once ClawHub has the configured vendors' plugins", async () => {
  const offered = async (code, agents = { codex: { kind: "subscription", provider: "openai", owner: "dev@example.com" } }) => {
    const run = async (command, args) => {
      if (command === "curl") return { ok: true, stdout: code, stderr: "" };
      if (command === "npm" && args[1] === "openclaw") return { ok: true, stdout: "2099.1.2\n", stderr: "" };
      if (args[0] === "--version") return { ok: true, stdout: "OpenClaw 2099.1.1 (abc)", stderr: "" };
      return { ok: false, stdout: "", stderr: "" };
    };
    const { issues } = await runHealthChecks({ mode: "hosted", run, agents });
    return issues.some((issue) => issue.id === "openclaw-update:2099.1.2");
  };
  assert.equal(await offered("404"), false);
  assert.equal(await offered("200"), true);
  assert.equal(await offered("503"), true);
  assert.equal(await offered("404", {}), true);
});

test("runHealthChecks emits exact usage warnings for high and over snapshots, but not ok", async () => {
  const now = Date.parse("2026-09-25T12:00:00Z"), reset = now + 3600000;
  const label = new Date(reset).toLocaleString("en-US", { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  const snapshot = (usedPercent, observedAt = now) => ({ source: "codex", plan: null, limitReached: false, observedAt,
    windows: [{ name: "week", usedPercent, windowMinutes: 10080, resetsAt: reset }] });
  const { issues } = await runHealthChecks({ now, run: async () => ({ ok: false, stdout: "" }), usageSnapshots: {
    quiet: snapshot(79), codex: snapshot(85, now - 120000),
    full: { source: "codex", plan: null, limitReached: true, observedAt: now, windows: [] },
  } });
  assert.deepEqual(issues, [
    { id: "usage:codex:high", severity: "warn", title: "codex usage is 85% wk", detail: `85% of week, resets ${label} (reading 2 minutes old).`, fix: "plan remaining work or move its roles with nomarmy army assign", short: "codex 85% wk" },
    { id: "usage:full:over", severity: "warn", title: "full is at its usage limit", detail: "limit reached, reset unknown (reading 0 minutes old).", fix: "wait for the reset, or move its roles with nomarmy army assign", short: "full limit" },
  ]);
});

test("runHealthChecks: gathers every check with bounded commands, errors first", async () => {
  const jobsRoot = tmp();
  fs.mkdirSync(path.join(jobsRoot, "old-job"));
  fs.writeFileSync(path.join(jobsRoot, "old-job", "status.json"), JSON.stringify({ state: "running", serverPid: 99999999 }));
  const run = async (cmd, args) => {
    if (cmd === "npm") return { ok: true, stdout: "2026.9.6\n" };
    if (args[0] === "--version") return { ok: true, stdout: "OpenClaw 2026.9.6 (eb377ac)" };
    if (args[0] === "plugins") return { ok: true, stdout: "Codex\nStatus: enabled\nVersion: 2026.9.5\n" };
    if (args[0] === "models") return { ok: true, stdout: `[openclaw] note\n${JSON.stringify(AUTH)}` };
    if (cmd === "du") return { ok: true, stdout: "100\t/x" };
    return { ok: false, stdout: "" };
  };
  const { issues } = await runHealthChecks({ now: Date.parse("2026-10-04T00:00:00Z"), run, agentsError: "agents.yml is writable by other accounts", jobsRoot, pidAlive: () => false });
  assert.deepEqual(issues.map((i) => i.severity), ["error", "error", "info", "info"]);
  assert.ok(issues.some((i) => i.id.startsWith("login-expired:")));
  assert.ok(issues.some((i) => i.id.startsWith("config:agents:")));
  assert.ok(issues.some((i) => i.id === "plugin-skew:codex:2026.9.5"));
  assert.ok(issues.some((i) => i.id === "leftovers:stale:1"));
});

test("recordHealth: notifies a warning once a day across every session's server, never an info", () => {
  const file = path.join(tmp(), "health.json");
  const issues = [{ id: "login-expiring:openai", severity: "warn" }, { id: "plugin-skew:codex", severity: "info" }];
  const t0 = Date.parse("2026-09-28T12:00:00Z");
  assert.deepEqual(recordHealth(file, { checkedAt: new Date(t0).toISOString(), issues }, { now: t0 }).map((i) => i.id), ["login-expiring:openai"]);
  assert.deepEqual(recordHealth(file, { checkedAt: "x", issues }, { now: t0 + 3600000 }), [], "a second session, an hour later: already notified");
  assert.equal(recordHealth(file, { checkedAt: "x", issues }, { now: t0 + 25 * 3600000 }).length, 1, "reminded after a day");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).issues.length, 2, "every issue is saved for the status line and `nomarmy health`");
});

test("unknownModelIssues: a model that failed \"Unknown model\" on a real job today -- the Muse case", () => {
  const now = Date.parse("2026-09-24T15:00:00Z");
  const records = [
    { finishedAt: "2026-09-24T14:19:16Z", workerError: "Error: openclaw exited 1\nSTDERR:\n[diagnostic] lane task error: error=\"Unknown model: meta/muse-spark-1.3. Run ...\"" },
    { finishedAt: "2026-09-22T10:00:00Z", workerError: "Unknown model: openai/gpt-6-sol" },
    { finishedAt: "2026-09-24T14:50:00Z", workerError: null },
  ];
  const issues = unknownModelIssues(records, { now });
  assert.equal(issues.length, 1, "yesterday's is stale; a clean job is nothing");
  assert.equal(issues[0].id, "unknown-model:meta/muse-spark-1.3");
  assert.equal(issues[0].short, "muse-spark-1.3 not running");
});

test("unknownModelIssues: the Codex ChatGPT-plan refusal (model_not_found), old raw record and new tagged line alike", () => {
  const now = Date.parse("2026-09-24T15:00:00Z");
  const raw = "Error: openclaw exited 1\nSTDERR:\n\u001b[33m[agent/embedded]\u001b[39m embedded run failover decision: runId=c3 stage=prompt decision=surface_error reason=model_not_found attempt=1 from=openai/gpt-6-sol profile=sha256:10 rawError={\"type\":\"error\",\"status\":400,\"error\":{\"message\":\"The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account.\"}}";
  const issues = unknownModelIssues([
    { finishedAt: "2026-09-24T14:17:38Z", workerError: raw },
    { finishedAt: "2026-09-24T14:30:00Z", workerError: "model_not_found: openai/gpt-6-sol: The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account. It may..." },
  ], { now });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].id, "unknown-model:openai/gpt-6-sol");
  assert.match(issues[0].title, /failed as an unknown or unsupported model on 2 jobs today/);
});

test("unknownModelIssues: a failure is cleared by a later successful job or test call, or when no role uses the model", () => {
  const now = Date.parse("2026-09-24T18:00:00Z");
  const fail = { finishedAt: "2026-09-24T14:19:16Z", workerError: "Unknown model: meta/muse-spark-1.3." };
  assert.equal(unknownModelIssues([fail], { now }).length, 1);
  assert.equal(unknownModelIssues([fail, { finishedAt: "2026-09-24T15:00:00Z", worker: { provider: "meta", model: "muse-spark-1.3" } }], { now }).length, 0, "a later job ran on it");
  assert.equal(unknownModelIssues([fail, { finishedAt: "2026-09-24T13:00:00Z", worker: { provider: "meta", model: "muse-spark-1.3" } }], { now }).length, 1, "an earlier success doesn't clear a later failure");
  assert.equal(unknownModelIssues([fail], { now, probedOk: { "meta/muse-spark-1.3": Date.parse("2026-09-24T17:30:00Z") } }).length, 0, "army assign's test call passed since");
  assert.equal(unknownModelIssues([fail], { now, inUse: new Set(["xai/grok-4.7"]) }).length, 0, "no role uses it any more");
});

test("recentModelRefusal: a model refused on a job today is refused at admission until something works on it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-refusal-"));
  try {
    const job = (id, record) => { fs.mkdirSync(path.join(root, "jobs", id), { recursive: true }); fs.writeFileSync(path.join(root, "jobs", id, "metadata.json"), JSON.stringify(record)); };
    const now = Date.now();
    job("a", { finishedAt: new Date(now - 3600000).toISOString(), workerError: "model_not_found: openai/gpt-6-sol: The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account." });
    assert.equal(recentModelRefusal(root, "openai/gpt-6-sol", { now }).id, "unknown-model:openai/gpt-6-sol");
    assert.equal(recentModelRefusal(root, "openai/gpt-6-astra", { now }), null);
    recordProbeSuccess(root, "openai/gpt-6-sol", { now });
    assert.equal(recentModelRefusal(root, "openai/gpt-6-sol", { now }), null, "a passing army assign test clears it");
    assert.equal(recentModelRefusal(path.join(root, "none"), "x/y", { now }), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("model refusals are kept past a day, until a test call or a job on the model works", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-refusals-"));
  try {
    const record = { workerError: "model_not_found: openai/gpt-6-luna: The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account." };
    assert.equal(refusedModelIn(record), "openai/gpt-6-luna");
    assert.equal(refusedModelIn({ workerError: "tests failed" }), null);
    const then = Date.parse("2026-09-20T12:00:00Z");
    recordModelRefusal(root, "openai/gpt-6-luna", "not supported with a ChatGPT account", { now: then });
    // A week later, with no job records at all, it's still refused.
    const issue = recentModelRefusal(root, "openai/gpt-6-luna", { now: then + 7 * 86400000 });
    assert.equal(issue.id, "unknown-model:openai/gpt-6-luna");
    assert.match(issue.title, /2026-09-20/);
    assert.equal(recentModelRefusal(root, "openai/gpt-6-astra"), null);
    // A passing test call clears it; so does clearModelRefusal (a job that ran on it).
    recordProbeSuccess(root, "openai/gpt-6-luna");
    assert.equal(recentModelRefusal(root, "openai/gpt-6-luna"), null);
    recordModelRefusal(root, "openai/gpt-6-sol");
    clearModelRefusal(root, "openai/gpt-6-sol");
    assert.deepEqual(modelRefusals(root), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("apiKeyIssues flags api agents whose provider has no saved OpenClaw key", async () => {
  const { apiKeyIssues, apiKeyProvider } = await import("../lib/health.mjs");
  const agents = {
    grok: { kind: "api", provider: "xai", auth_env: "NOMARMY_XAI_API_KEY" },
    gen: { kind: "api", provider: "openclaw", openclaw_provider: "deepseek", auth_env: "DS_KEY" },
    custom: { kind: "api", provider: "openai-compatible", base_url: "https://x/v1", auth_env: "C_KEY" },
    codex: { kind: "subscription", provider: "openai", owner: "a@b.c" },
    local: { kind: "local", slot: "coder" },
  };
  assert.equal(apiKeyProvider("gen", agents.gen), "deepseek");
  assert.equal(apiKeyProvider("custom", agents.custom), "custom", "a custom endpoint is registered under the agent's own name");
  const issues = apiKeyIssues([{ provider: "deepseek" }, { provider: "openai" }], agents);
  assert.deepEqual(issues.map((i) => i.id), ["api-key:grok", "api-key:custom"]);
  assert.equal(issues[0].fix, "export NOMARMY_XAI_API_KEY=<key>, then nomarmy agents register grok");
  assert.match(issues[0].detail, /No API key found/);
  assert.deepEqual(apiKeyIssues(null, agents), [], "unreadable profiles: no claim either way");
});

test("subscriptionKeyIssues flags an OpenClaw sign-in subscription whose provider also has a saved API key", async () => {
  const { subscriptionKeyIssues } = await import("../lib/health.mjs");
  const { competingProviderProfiles, OPENCLAW_SIGN_IN_PRESETS } = await import("../lib/subscription-setup.mjs");
  const profiles = [
    { id: "xai:nomarmy", provider: "xai", type: "api_key" }, { id: "xai:default", provider: "xai", type: "oauth" },
    { id: "meta:subscription", provider: "meta", type: "api_key" }, { id: "qwen:plan", provider: "qwen", type: "token" },
  ];
  assert.deepEqual(competingProviderProfiles(profiles, "xai").map((p) => p.id), ["xai:nomarmy"]);
  assert.deepEqual(competingProviderProfiles(profiles, "qwen"), [], "a token plan's token isn't a competing key");
  assert.equal(OPENCLAW_SIGN_IN_PRESETS.grok.provider, "xai");
  const agents = {
    grok: { kind: "subscription", provider: "xai", owner: "me@example.com" },
    muse: { kind: "subscription", provider: "muse-cli", owner: "me@example.com" },
    qwen: { kind: "subscription", provider: "qwen", owner: "me@example.com" },
    key: { kind: "api", provider: "xai", auth_env: "K" },
  };
  const issues = subscriptionKeyIssues(profiles, agents);
  assert.deepEqual(issues.map((i) => [i.id, i.fix]), [["subscription-key:grok", "openclaw models auth logout xai:nomarmy"]]);
  assert.deepEqual(subscriptionKeyIssues(null, agents), []);
});

test("auth profile JSON is found after a log line that contains a brace", () => {
  const json = JSON.stringify({ profiles: [{ id: "openai:account-1", provider: "openai" }] }, null, 2);
  assert.deepEqual(parseOpenclawAuthProfiles(json), [{ id: "openai:account-1", provider: "openai" }]);
  assert.deepEqual(parseOpenclawAuthProfiles(`[plugins] loaded {codex}\n${json}`), [{ id: "openai:account-1", provider: "openai" }]);
  assert.equal(parseOpenclawAuthProfiles("Gateway is not running."), null);
  assert.equal(parseOpenclawAuthProfiles('{"profiles":"none"}'), null);
});

test("an expired Codex import with no expiry left is reported, not read as usable", async () => {
  const now = Date.parse("2026-11-23T12:00:00Z");
  const stale = { id: "openai:account-old", provider: "openai", type: "oauth", label: "openai:account-old (Codex import)", status: "expired" };
  const fresh = { id: "openai:account-new", provider: "openai", type: "oauth", label: "openai:account-new (Codex import)", status: "ok", expiresAt: "2026-12-03T12:00:00.000Z" };
  // Alone, "Codex import missing" reports it (runtime-recovery tests); here, nothing claims it's fine.
  assert.deepEqual(loginExpiryIssues({ profiles: [stale] }, { now }), []);
  const beside = loginExpiryIssues({ profiles: [stale, fresh] }, { now });
  assert.deepEqual(beside.map((i) => [i.id, i.severity, i.fix]), [["login-expired:openai:account-old", "warn", "nomarmy login codex"]]);
  assert.match(beside[0].detail, /OpenClaw may still pick this one/);
  const { usableCodexImport, staleCodexImports } = await import("../lib/openclaw-runtime-health.mjs");
  assert.equal(usableCodexImport([stale], now), false);
  assert.equal(usableCodexImport([stale, fresh], now), true);
  assert.deepEqual(staleCodexImports([stale, fresh], now).map((p) => p.id), ["openai:account-old"]);
});

test("baseImageIssues: a missing sandbox image is an error; a Podman that isn't running is not this check's to report", async () => {
  const calls = [];
  const podman = (result) => async (cmd, args) => { calls.push([cmd, ...args].join(" ")); return result; };
  const missing = await baseImageIssues({ env: {}, run: podman({ ok: false, stdout: "", stderr: 'Error: unable to inspect "openclaw-nomarmy-coder:bookworm": failed to find image: image not known' }) });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].id, "sandbox-image:missing");
  assert.equal(missing[0].severity, "error");
  assert.match(missing[0].fix, /^podman build -t openclaw-nomarmy-coder:bookworm /);
  assert.equal(calls[0], "podman image inspect --format {{.Id}} openclaw-nomarmy-coder:bookworm");
  assert.deepEqual(await baseImageIssues({ env: {}, run: podman({ ok: true, stdout: "b92ce70ed6cb\n", stderr: "" }) }), []);
  assert.deepEqual(await baseImageIssues({ env: {}, run: podman({ ok: false, stdout: "", stderr: "Cannot connect to Podman. Please verify your connection" }) }), []);
  const own = await baseImageIssues({ env: { NOMARMY_AGENT_IMAGE: "localhost/mine:1" }, run: podman({ ok: false, stdout: "", stderr: "image not known" }) });
  assert.match(own[0].title, /localhost\/mine:1/);
  assert.match(own[0].fix, /unset NOMARMY_AGENT_IMAGE/);
});

test("kept worktrees: a note at first, a warning once there are enough to slow jobs down", () => {
  assert.equal(leftoverIssues({ retainedWorktrees: 20 })[0].severity, "info");
  const [many] = leftoverIssues({ retainedWorktrees: 2662 });
  assert.equal(many.severity, "warn"); assert.match(many.title, /2662/);
  assert.equal(many.id, leftoverIssues({ retainedWorktrees: 2700 })[0].id, "a changing count notifies once");
});
