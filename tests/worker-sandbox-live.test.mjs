// The worker sandbox as OpenClaw itself sees it. A throwaway OpenClaw profile
// with no sandbox section stands in for a second account that
// scripts/setup-sandbox.sh never ran on; the real `openclaw` binary then
// explains the policy a job's config gives it (`openclaw sandbox explain`
// loads the config and resolves the session's policy: no model, no Podman,
// no change to the real profile). Skipped where OpenClaw isn't installed;
// tests/worker-contract.test.mjs and tests/openclaw-gateway-route.test.mjs
// check the same settings without it.

import "./helpers/isolate-global-config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createOpenClawRunner } from "../lib/openclaw-run.mjs";
import { gatewayAgentSettings } from "../lib/openclaw-gateway-route.mjs";
import { DEFAULT_AGENT_IMAGE } from "../lib/verify.mjs";

let openclawMissing = false;
try { execFileSync("openclaw", ["--version"], { stdio: "ignore", timeout: 30000 }); }
catch { openclawMissing = "openclaw is not installed"; }

function throwawayProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-sandbox-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "openclaw.json");
  fs.writeFileSync(configPath, "{}\n");
  return { dir, configPath };
}

// What OpenClaw resolves for a session under `config` (explained under its
// own state dir, so nothing outside `profile` is read or written).
function explain(profile, config, agent = null) {
  const file = path.join(profile.dir, `explain-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(config));
  const out = execFileSync("openclaw", ["sandbox", "explain", "--json", ...(agent ? ["--agent", agent] : [])], {
    encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, OPENCLAW_STATE_DIR: profile.dir, OPENCLAW_CONFIG_PATH: file, OPENCLAW_PROFILE: "" },
  });
  return JSON.parse(out);
}

function jobConfig(profile, image = DEFAULT_AGENT_IMAGE) {
  const runtimeDir = fs.mkdtempSync(path.join(profile.dir, "runtime-"));
  const { resolveWorkerSandboxOverride } = createOpenClawRunner({ projectDir: profile.dir });
  const written = resolveWorkerSandboxOverride("/repo", runtimeDir, {
    loadConfigFn: () => ({ found: false }), resolveSandboxImageFn: () => image,
    ambientConfigPathFn: () => profile.configPath, modelRef: "openai/gpt-6-astra",
  });
  return JSON.parse(fs.readFileSync(written, "utf8"));
}

test("live: a profile setup-sandbox.sh never ran on runs tools unsandboxed in OpenClaw (the reported bug)", { skip: openclawMissing }, (t) => {
  const profile = throwawayProfile(t);
  const policy = explain(profile, JSON.parse(fs.readFileSync(profile.configPath, "utf8")));
  assert.equal(policy.sandbox.mode, "off");
  assert.equal(policy.sandbox.sessionIsSandboxed, false);
});

test("live: a job's config on that profile is sandboxed in OpenClaw, in /workspace, with elevated tools off", { skip: openclawMissing }, (t) => {
  const profile = throwawayProfile(t);
  for (const image of [DEFAULT_AGENT_IMAGE, "openclaw-nomarmy-coder-go:bookworm"]) {
    const policy = explain(profile, jobConfig(profile, image));
    assert.equal(policy.sandbox.mode, "all", image);
    assert.equal(policy.sandbox.backend, "podman");
    assert.equal(policy.sandbox.sessionIsSandboxed, true);
    assert.equal(policy.sandbox.runtimeWorkdir, "/workspace");
    assert.equal(policy.elevated.enabled, false);
  }
});

test("live: a Gateway job's agent is sandboxed in OpenClaw even though the Gateway's profile is not", { skip: openclawMissing }, (t) => {
  const profile = throwawayProfile(t);
  const agentId = "nomarmy-job-live-check";
  // The Gateway's profile as a real one has it: its own main agent, no sandbox.
  const config = { agents: { ownership: "explicit", entries: { main: {}, [agentId]: {} } } };
  // Apply the operations as `openclaw config set --batch-json` would.
  for (const { path: dotted, value } of gatewayAgentSettings(agentId, jobConfig(profile))) {
    const keys = dotted.split(".");
    let at = config;
    for (const k of keys.slice(0, -1)) at = (at[k] ??= {});
    at[keys.at(-1)] = value;
  }
  const policy = explain(profile, config, agentId);
  assert.equal(policy.agentId, agentId);
  assert.equal(policy.sandbox.mode, "all");
  assert.equal(policy.sandbox.sessionIsSandboxed, true);
  assert.equal(policy.elevated.enabled, false);
  // The Gateway's own default agent on the same profile stays as it was.
  assert.equal(explain(profile, config, "main").sandbox.sessionIsSandboxed, false);
});
