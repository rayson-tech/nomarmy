import "./helpers/isolate-global-config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { linkCodex } from "../lib/codex-link.mjs";
import { runHealthChecks } from "../lib/health.mjs";
import { runDoctor } from "../lib/doctor.mjs";

const now = Date.parse("2026-10-01T12:00:00Z");
const imported = { id: "openai:account-123", provider: "openai", type: "oauth", label: "(Codex import)", expiresAt: "2099-01-01T00:00:00.000Z" };
const email = { id: "openai:person@example.com", provider: "openai", type: "oauth", expiresAt: "2099-01-01T00:00:00.000Z" };
const migrate = "mkdir -p -m 700 ~/.openclaw-codex-backups && openclaw migrate apply codex --from ~/.codex --agent main --include-secrets --item auth:openai --backup-output ~/.openclaw-codex-backups --overwrite --yes";
const fix = "nomarmy login codex --remove-email-profiles";
const list = ["models", "auth", "list", "--json"];
const backupDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-test-openclaw-")), "backups");
const migration = ["migrate", "apply", "codex", "--from", "/sandbox/codex", "--agent", "main", "--include-secrets", "--item", "auth:openai", "--backup-output", backupDir, "--overwrite", "--yes"];
function linkRunner(initial, final = [imported], fail = null) {
  let profiles = initial;
  const calls = [];
  return { calls, run: async (cmd, args) => {
    assert.equal(cmd, "stub"); calls.push(args);
    if (args.join(" ") === list.join(" ")) return { ok: true, stdout: `note\n${JSON.stringify({ profiles })}` };
    if (args[2] === "logout" && fail !== "logout") profiles = profiles.filter((p) => p.id !== args[3]);
    if (args[0] === "migrate") profiles = final;
    return { ok: !(fail === "logout" && args[2] === "logout") && !(fail === "migrate" && args[0] === "migrate"), stdout: "SECRET_SENTINEL" };
  } };
}
const options = { command: "stub", codexDir: "/sandbox/codex", backupDir, now, importLogin: true };

test("Codex link removes capturing email before migration and confirms the account import without logging output", async () => {
  const r = linkRunner([email, imported]); const printed = []; const questions = [];
  assert.equal(await linkCodex({ ...options, run: r.run, isTTY: true, print: (s) => printed.push(s), confirm: async (...args) => { questions.push(args); return true; } }), true);
  assert.deepEqual(questions, [["Remove these email-keyed profiles before importing?", { defaultYes: true }]]);
  assert.deepEqual(r.calls, [list, ["models", "auth", "logout", email.id], list, migration, list]);
  assert.deepEqual(printed, [`Email-keyed profiles will capture the Codex import: ${email.id}.`, `Linking OpenClaw: ${migrate}`, "Imported the ChatGPT credential stored by Codex into OpenClaw's auth store.", "Confirmed an unexpired openai:account- (Codex import) profile."]);
});

test("Codex link requires removal consent, with an explicit noninteractive flag", async () => {
  for (const isTTY of [true, false]) {
    const r = linkRunner([email]);
    assert.equal(await linkCodex({ ...options, run: r.run, isTTY, confirm: async () => false }), false);
    assert.deepEqual(r.calls, [list]);
  }
  const unapproved = linkRunner([]);
  assert.equal(await linkCodex({ ...options, run: unapproved.run, importLogin: false, removeEmailProfiles: true }), false);
  assert.deepEqual(unapproved.calls, [list]);
  const r = linkRunner([email]);
  assert.equal(await linkCodex({ ...options, run: r.run, removeEmailProfiles: true }), true);
  assert.deepEqual(r.calls, [list, ["models", "auth", "logout", email.id], list, migration, list]);
});

test("Codex link rejects missing, email, expired, and mislabeled imports and failed migrations", async () => {
  const unapproved = linkRunner([]);
  assert.equal(await linkCodex({ ...options, run: unapproved.run, importLogin: false }), false);
  assert.deepEqual(unapproved.calls, [list]);
  for (const final of [[], [email], [{ ...imported, expiresAt: "1970-01-01T00:00:00.000Z" }], [{ ...imported, label: "OAuth" }]]) {
    const r = linkRunner([], final);
    assert.equal(await linkCodex({ ...options, run: r.run }), false);
    assert.deepEqual(r.calls, [list, migration, list]);
  }
  for (const fail of ["logout", "migrate"]) {
    const r = linkRunner(fail === "logout" ? [email] : [], [imported], fail);
    assert.equal(await linkCodex({ ...options, run: r.run, removeEmailProfiles: true }), false);
    assert.deepEqual(r.calls, fail === "logout" ? [list, ["models", "auth", "logout", email.id]] : [list, migration]);
  }
});

test("Codex link names a running Gateway as the reason instead of blaming the database", async () => {
  const said = async (stderr) => {
    const printed = [];
    const run = async (cmd, args) => args[0] === "migrate" ? { ok: false, stdout: "SECRET_SENTINEL", stderr } : { ok: true, stdout: JSON.stringify({ profiles: [] }) };
    assert.equal(await linkCodex({ ...options, run, print: (s) => printed.push(s) }), false);
    assert.doesNotMatch(printed.join("\n"), /SECRET_SENTINEL/);
    return printed.at(-1);
  };
  assert.match(await said("Cannot admit migrate for codex: This operation requires exclusive offline state ownership."), /Gateway is running.*nomarmy login codex --skip-codex-login/);
  assert.match(await said("schema mismatch"), /openclaw doctor --fix/);
});

const agents = { codex: { kind: "subscription", provider: "openai", model: "gpt-6-astra" }, grok: { kind: "api", provider: "xai", model: "grok-4.7" } };
const facts = { nodeVersion: "v20.11.3", platform: "linux", gitFound: true, gitLongPaths: null, podmanFound: true, podmanInitFound: true, podmanDaemonReachable: true, podmanDaemonError: null, execution: "local", endpoint: { mode: "local", url: "http://127.0.0.1:8080/health", healthy: true, error: null } };
const grokKey = { id: "xai:nomarmy", provider: "xai", type: "api_key" };
const paths = ["agents.entries.main.modelPolicy.allow", "agents.defaults.modelPolicy.allow"];
async function checks(kind, profiles, allows = [null, null], armySummary = null) {
  const calls = [];
  const run = async (_cmd, args) => {
    calls.push(args);
    // grok's api key is saved; api-key issues are tested in health.test.mjs.
    if (args.join(" ") === list.join(" ")) return { ok: true, stdout: `note\n${JSON.stringify({ profiles: [...profiles, grokKey] })}` };
    if (args[0] === "config") return { ok: true, stdout: JSON.stringify(allows[paths.indexOf(args[2])]) };
    return { ok: false, stdout: "" };
  };
  const runtime = { run, agents, armySummary, now };
  let issues;
  if (kind === "health") issues = (await runHealthChecks(runtime)).issues;
  else {
    const old = console.log; console.log = () => {};
    try {
      const result = await runDoctor({ facts, runtime });
      assert.deepEqual(result.checks.find((c) => c.id === "podman-init"), {
        id: "podman-init", ok: true, message: "Podman init helper is available.",
      });
      issues = result.checks.filter((c) => !c.ok);
      assert.deepEqual(Object.keys(result).sort(), ["checks", "ok"]);
      assert.equal(result.ok, issues.length === 0);
      for (const c of issues) assert.deepEqual(Object.keys(c).sort(), ["fix", "id", "message", "ok"]);
    } finally { console.log = old; }
  }
  assert.deepEqual(calls.filter((a) => a[0] === "config"), paths.map((p) => ["config", "get", p, "--json"]));
  return issues;
}
for (const kind of ["health", "doctor"]) {
  test(`${kind} flags absent, expired and shadowed Codex imports with ordered exact recovery`, async () => {
    for (const [profiles, ids, recovery] of [
      [[], ["codex-import:missing"], "nomarmy login codex"],
      [[email], ["codex-import:missing", "codex-import:shadowed"], fix],
      [[imported, email], ["codex-import:shadowed"], fix],
      [[{ ...imported, expiresAt: "1970-01-01T00:00:00.000Z" }, email], ["login-expired:openai:account-123", "codex-import:missing", "codex-import:shadowed"], fix],
      [[imported], [], "nomarmy login codex"],
    ]) {
      const issues = await checks(kind, profiles);
      assert.deepEqual(issues.map((i) => i.id), ids);
      assert.deepEqual(issues.map((i) => i.fix), ids.map(() => recovery));
      if (kind === "health") for (const i of issues) {
        assert.deepEqual(Object.keys(i).sort(), ["detail", "fix", "id", "severity", "short", "title"]);
        assert.equal(i.severity, "error");
      }
    }
  });
  test(`${kind} names excluded agent and role models in entry and default allowlists`, async () => {
    const summary = { roles: { reviewer: { agent: "grok", model: "grok-review" }, pm: { agent: "codex", model: "auto", modelIsAuto: true } } };
    const issues = await checks(kind, [imported], [["openai/gpt-6-astra"], ["xai/grok-4.7", "xai/grok-review"]], summary);
    assert.deepEqual(issues.map((i) => i.id), paths.map((p) => `model-policy:${p}`));
    assert.deepEqual(issues.map((i) => i.fix), paths.map((p) => `openclaw config unset ${p.replace(/\.allow$/, "")} (or add the missing models to ${p})`));
    const titles = ["OpenClaw model policy excludes: xai/grok-4.7, xai/grok-review", "OpenClaw model policy excludes: openai/gpt-6-astra"];
    assert.deepEqual(issues.map((i) => kind === "health" ? i.title : i.message), kind === "health" ? titles : titles.map((t, i) => `${t}. ${paths[i]} refuses models used by nomArmy agents or roles.`));
    assert.deepEqual(await checks(kind, [imported], [["openai/gpt-6-astra", "xai/grok-4.7", "xai/grok-review"], null], summary), []);
    assert.deepEqual((await checks(kind, [imported], [[], null])).map((i) => i.id), ["model-policy:agents.entries.main.modelPolicy.allow"]);
  });
}

test("the Codex import's backup goes inside OpenClaw's state, never the current directory", async () => {
  const r = linkRunner([]);
  assert.equal(await linkCodex({ ...options, run: r.run }), true);
  const args = r.calls.find((call) => call[0] === "migrate");
  assert.equal(args[args.indexOf("--backup-output") + 1], backupDir);
  assert.equal(fs.statSync(backupDir).mode & 0o777, process.platform === "win32" ? fs.statSync(backupDir).mode & 0o777 : 0o700);
});

test("Codex link removes expired imports once the new one is confirmed, and an unusable status counts as expired", async () => {
  const stale = { id: "openai:account-old", provider: "openai", type: "oauth", label: "(Codex import)", status: "expired" };
  const r = linkRunner([stale], [stale, imported]); const printed = [];
  assert.equal(await linkCodex({ ...options, run: r.run, removeStale: true, print: (s) => printed.push(s) }), true);
  assert.deepEqual(r.calls.slice(-1), [["models", "auth", "logout", stale.id, "--yes"]]);
  assert.equal(printed.at(-1), `Removed the expired Codex login ${stale.id}.`);
  // Without removeStale (setup's path) nothing else is logged out.
  const kept = linkRunner([stale], [stale, imported]);
  assert.equal(await linkCodex({ ...options, run: kept.run }), true);
  assert.equal(kept.calls.some((c) => c[2] === "logout"), false);
  // An "expired" import with no expiry isn't the usable one.
  assert.equal(await linkCodex({ ...options, run: linkRunner([], [stale]).run }), false);
});

test("Codex link retries a logout without --yes on an OpenClaw that doesn't know it", async () => {
  const stale = { id: "openai:account-old", provider: "openai", type: "oauth", label: "(Codex import)", expiresAt: "2000-01-01T00:00:00.000Z" };
  let profiles = [stale];
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args.join(" "));
    if (args.join(" ") === list.join(" ")) return { ok: true, stdout: JSON.stringify({ profiles }) };
    if (args[0] === "migrate") { profiles = [stale, imported]; return { ok: true }; }
    if (args.at(-1) === "--yes" && args[2] === "logout") return { ok: false, out: "error: unknown option '--yes'" };
    if (args[2] === "logout") { profiles = [imported]; return { ok: true }; }
    return { ok: true };
  };
  assert.equal(await linkCodex({ ...options, run, removeStale: true }), true);
  assert.deepEqual(calls.filter((c) => c.includes("logout")), [`models auth logout ${stale.id} --yes`, `models auth logout ${stale.id}`]);
});
