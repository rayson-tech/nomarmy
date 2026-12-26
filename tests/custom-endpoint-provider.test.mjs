import "./helpers/isolate-global-config.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { agentModelProvider, agentProviderId, agentsAsDispatchConfig, apiAgentAsPoolEntry } from "../lib/agents.mjs";
import { openclawProviderId } from "../lib/dispatch-schema.mjs";
import { apiKeyProvider } from "../lib/health.mjs";
import { runJudge } from "../lib/judge.mjs";
import { judgeSettings, pickJudge } from "../lib/validators.mjs";
import { vendorOf } from "../lib/vendor.mjs";

// Setup registers a custom endpoint with OpenClaw under the agent's name. A
// live Bedrock job on an agent not named "bedrock" failed "Unknown model:
// bedrock/qwen..." because dispatch used the type instead.
const custom = (provider) => ({ kind: "api", provider, model: "m", auth_env: "K", base_url: "https://x/v1", max_concurrent: 2, thinking: true });

test("a custom endpoint launches under the name its key was registered under", () => {
  for (const type of ["bedrock", "azure-openai", "openai-compatible"]) {
    const agent = custom(type);
    assert.equal(openclawProviderId(apiAgentAsPoolEntry("mine", agent)), "mine", type);
    assert.equal(agentModelProvider("mine", agent), "mine", type);
    assert.equal(agentModelProvider("mine", agent), apiKeyProvider("mine", agent), `${type}: launch and key must agree`);
  }
  assert.equal(agentModelProvider("bedrock", custom("bedrock")), "bedrock", "an agent named after its type is unchanged");
});

test("native, generic, subscription and local agents keep their provider's id", () => {
  assert.equal(agentModelProvider("g", { kind: "api", provider: "xai" }), "xai");
  assert.equal(agentModelProvider("d", { kind: "api", provider: "openclaw", openclaw_provider: "deepseek" }), "deepseek");
  assert.equal(agentModelProvider("c", { kind: "subscription", provider: "claude-cli" }), "claude-cli");
  assert.equal(agentModelProvider("local", { kind: "local" }), null);
  assert.equal(agentModelProvider("gone", undefined), null);
});

test("an agent's name never decides its vendor", () => {
  const agent = custom("bedrock"); // named "openai" by its operator
  assert.equal(agentModelProvider("openai", agent), "openai");
  assert.equal(agentProviderId(agent), "bedrock");
  assert.equal(vendorOf(agentProviderId(agent), agent.model), "unknown");
});

test("a judge on a custom endpoint is called by its name and judged by its type", async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-judge-"));
  try {
    fs.writeFileSync(path.join(configDir, "validators.yml"), "judge:\n  enabled: true\n  agent: mine\n  model: main\n  checks: [acceptance]\n  alternates:\n    - agent: grok\n      model: grok-4.7\n");
    const agents = { mine: custom("azure-openai"), grok: { kind: "api", provider: "xai", model: "grok-4.7", auth_env: "K" } };
    const settings = judgeSettings({ configDir, agents, providerOf: agentProviderId, runsOnHost: () => false });
    assert.equal(settings.problem, undefined);
    assert.equal(settings.provider, "azure-openai");
    const asked = [];
    const ask = async (a) => { asked.push(`${a.provider}/${a.model}`); return { answer: null, error: "stop" }; };
    const run = (s) => runJudge({ settings: s, task: "t", acceptance: ["a"], report: {}, diff: "diff", stateRoot: configDir, ask });
    await run(pickJudge(settings, { workerVendor: "anthropic" }).settings);
    await run(pickJudge(settings, { workerVendor: "openai" }).settings);
    assert.deepEqual(asked, ["mine/main", "xai/grok-4.7"], "an alternate must not inherit the main judge's name");
  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }
});

test("two endpoints of one type stay apart in dispatch", () => {
  const { config } = agentsAsDispatchConfig({ found: true, path: "x", agents: { a: custom("openai-compatible"), b: custom("openai-compatible") } });
  assert.deepEqual(Object.values(config.pools).flat().map(openclawProviderId), ["a", "b"]);
});
