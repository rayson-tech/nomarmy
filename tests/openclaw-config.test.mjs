import "./helpers/isolate-global-config.mjs";
// Tests for lib/openclaw-config.mjs, with a fake OpenClaw home and a fake
// plugin shaped like the Meta plugin's dist/onboard.js.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { ensureProviderConfig, providerConfigured, withBedrockUsage } from "../lib/openclaw-config.mjs";
import { providerConfigIssues, providerModelIssues } from "../lib/health.mjs";

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function fakeHome({ config, plugin }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-oc-")); dirs.push(home);
  fs.writeFileSync(path.join(home, "openclaw.json"), JSON.stringify(config));
  if (plugin) { fs.mkdirSync(path.join(home, "extensions", "meta", "dist"), { recursive: true }); fs.writeFileSync(path.join(home, "extensions", "meta", "dist", "onboard.js"), plugin); }
  return home;
}
// A vendor whose OpenClaw plugin writes its own provider entry: Meta's API
// route had one, before Meta refused Muse Code's key outside its own client
// (Muse now runs through muse-cli). The mechanism is generic, so it is
// tested on that real shape.
const VENDORS = { meta: { provider: "meta", plugin: { id: "meta", providerConfig: { module: "dist/onboard.js", exportName: "applyMetaConfig" } } } };
const META = { provider: "meta", pluginId: "meta", ...VENDORS.meta.plugin.providerConfig };
const REAL_SHAPE = `export function applyMetaConfig(c) { return { ...c, models: { ...c.models, providers: { ...(c.models?.providers ?? {}), meta: { baseUrl: "https://api.meta.ai/v1", api: "openai-responses", models: [{ id: "muse-spark-1.3" }] } } } }; }`;

test("ensureProviderConfig: adds the missing Meta entry with the plugin's own step, keeps everything else, backs up first", async () => {
  const before = { models: { providers: { ollama: { baseUrl: "x" } } }, agents: { defaults: {} } };
  const home = fakeHome({ config: before, plugin: REAL_SHAPE });
  const out = await ensureProviderConfig({ ...META, home });
  assert.equal(out.changed, true);
  const after = JSON.parse(fs.readFileSync(path.join(home, "openclaw.json"), "utf8"));
  assert.deepEqual(Object.keys(after.models.providers), ["ollama", "meta"]);
  assert.equal(after.models.providers.meta.baseUrl, "https://api.meta.ai/v1");
  assert.deepEqual(after.agents, before.agents);
  assert.deepEqual(JSON.parse(fs.readFileSync(out.backup, "utf8")), before);
});

test("ensureProviderConfig: an existing entry is left alone when the plugin can't be asked", async () => {
  const config = { models: { providers: { meta: { baseUrl: "mine" } } } };
  const home = fakeHome({ config, plugin: "throw new Error('must not load')" });
  assert.deepEqual(await ensureProviderConfig({ ...META, home }), { changed: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "openclaw.json"), "utf8")), config);
});

test("ensureProviderConfig: an existing entry gets only the models a newer plugin lists, and a dry run writes nothing", async () => {
  const WONDER = `export function applyMetaConfig(c) { return { ...c, gateway: { port: 9 }, models: { ...c.models, providers: { ...c.models.providers, meta: { baseUrl: "theirs", models: [{ id: "muse-spark-1.3" }, { id: "muse-wonder-1.0", name: "Muse Wonder" }] } } } }; }`;
  const config = { models: { providers: { meta: { baseUrl: "mine", models: [{ id: "muse-spark-1.3", note: "kept" }] }, ollama: { baseUrl: "x" } } }, gateway: { port: 1 } };
  const home = fakeHome({ config, plugin: WONDER });
  assert.deepEqual(await ensureProviderConfig({ ...META, home, dryRun: true }), { changed: false, wouldChange: true, added: ["muse-wonder-1.0"] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "openclaw.json"), "utf8")), config);
  const out = await ensureProviderConfig({ ...META, home });
  assert.deepEqual(out.added, ["muse-wonder-1.0"]);
  assert.match(out.backup, /before-nomarmy-meta-models$/);
  const after = JSON.parse(fs.readFileSync(path.join(home, "openclaw.json"), "utf8"));
  assert.deepEqual(after, { ...config, models: { providers: { ...config.models.providers,
    meta: { baseUrl: "mine", models: [{ id: "muse-spark-1.3", note: "kept" }, { id: "muse-wonder-1.0", name: "Muse Wonder" }] } } } });
  assert.deepEqual(await ensureProviderConfig({ ...META, home }), { changed: false }, "nothing left to add");
  const noList = fakeHome({ config: { models: { providers: { meta: { baseUrl: "mine" } } } }, plugin: WONDER });
  assert.deepEqual(await ensureProviderConfig({ ...META, home: noList }), { changed: false }, "an entry without its own list already allows every model");
});

test("ensureProviderConfig: refuses, and writes nothing, when the step would drop a section or add no entry", async () => {
  const config = { models: { providers: {} }, gateway: { port: 1 } };
  const dropping = fakeHome({ config, plugin: `export const applyMetaConfig = () => ({ models: { providers: { meta: {} } } });` });
  assert.match((await ensureProviderConfig({ ...META, home: dropping })).error, /would remove gateway/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dropping, "openclaw.json"), "utf8")), config);
  const noop = fakeHome({ config, plugin: `export const applyMetaConfig = (c) => c;` });
  assert.match((await ensureProviderConfig({ ...META, home: noop })).error, /didn't add a meta provider entry/);
  const missing = fakeHome({ config });
  assert.match((await ensureProviderConfig({ ...META, home: missing })).error, /couldn't load the meta plugin's config step/);
});

test("providerConfigIssues: a Meta subscription agent with no provider entry is flagged; configured or unused is not", () => {
  const agents = { meta: { kind: "subscription", provider: "meta" }, codex: { kind: "subscription", provider: "openai" } };
  const issues = providerConfigIssues({ agents, openclawConfig: { models: { providers: {} } }, vendors: VENDORS });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].id, "provider-config:meta");
  assert.match(issues[0].fix, /nomarmy agents add subscription meta/);
  assert.equal(providerConfigIssues({ agents, openclawConfig: { models: { providers: { meta: {} } } }, vendors: VENDORS }).length, 0);
  assert.equal(providerConfigIssues({ agents: { codex: agents.codex }, openclawConfig: {}, vendors: VENDORS }).length, 0);
  assert.equal(providerConfigured({ models: { providers: { meta: {} } } }, "meta"), true);
});

test("providerModelIssues: flags models a plugin lists that the configured entry lacks, only for vendors in use", async () => {
  const agents = { muse: { kind: "subscription", provider: "meta" } };
  const configured = { models: { providers: { meta: { models: [] } } } };
  const asked = [];
  const check = async (spec) => { asked.push(spec.provider); return { changed: false, wouldChange: true, added: ["muse-wonder-1.0"] }; };
  const issues = await providerModelIssues({ agents, openclawConfig: configured, vendors: VENDORS, check });
  assert.deepEqual(issues.map((i) => [i.id, i.severity]), [["provider-models:meta:muse-wonder-1.0", "info"]]);
  assert.match(issues[0].fix, /^nomarmy doctor --fix/);
  assert.deepEqual(asked, ["meta"]);
  assert.deepEqual(await providerModelIssues({ agents: {}, openclawConfig: configured, vendors: VENDORS, check }), []);
  assert.deepEqual(await providerModelIssues({ agents, openclawConfig: { models: { providers: {} } }, vendors: VENDORS, check }), [], "a missing entry is providerConfigIssues' job");
  assert.deepEqual(await providerModelIssues({ agents, openclawConfig: configured, vendors: VENDORS, check: async () => ({ changed: false }) }), []);
});

test("withBedrockUsage: asks Bedrock for token counts, by address, and touches nothing else", () => {
  const url = (host) => ({ baseUrl: `https://${host}/openai/v1`, models: [{ id: "m" }, { id: "n", compat: { supportsUsageInStreaming: false, maxTokensField: "x" } }] });
  const config = { models: { mode: "merge", providers: { mine: url("bedrock-runtime.us-east-1.amazonaws.com"), other: url("example.com"), fake: url("bedrock-runtime.us-east-1.amazonaws.com.evil.test"), odd: { baseUrl: "https://bedrock-runtime.eu-west-2.amazonaws.com" } } }, tools: {} };
  const before = structuredClone(config);
  const out = withBedrockUsage(config);
  assert.deepEqual(out.models.providers.mine.models.map((m) => m.compat), [{ supportsUsageInStreaming: true }, { supportsUsageInStreaming: false, maxTokensField: "x" }], "an operator's own setting wins");
  for (const id of ["other", "fake", "odd"]) assert.deepEqual(out.models.providers[id], before.models.providers[id], id);
  assert.deepEqual(config, before, "the ambient config isn't mutated");
  for (const c of [{}, null, { models: {} }]) assert.equal(withBedrockUsage(c), c);
});
