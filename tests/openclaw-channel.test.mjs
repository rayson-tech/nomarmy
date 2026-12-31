import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openclawChannel, setOpenclawChannel, resolveOpenclawTarget, modelsToCheck, upgradeOpenclaw, skippedReleases, newerOpenclawNote } from "../lib/openclaw-channel.mjs";
import { PINNED_OPENCLAW_VERSION } from "../lib/openclaw-pin.mjs";

const tmp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-channel-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const NEWER = "2099.1.1";

test("openclaw channel: defaults to latest, is set in limits.yml beside max_jobs, and refuses anything else", (t) => {
  const filePath = path.join(tmp(t), "limits.yml");
  assert.equal(openclawChannel({ filePath }), "latest");
  fs.writeFileSync(filePath, "# keep me\nmax_jobs: 8\n");
  assert.equal(openclawChannel({ filePath }), "latest");
  assert.equal(setOpenclawChannel("tested", { filePath }), "tested");
  assert.equal(openclawChannel({ filePath }), "tested");
  assert.equal(fs.readFileSync(filePath, "utf8"), "# keep me\nmax_jobs: 8\nopenclaw: tested\n");
  assert.throws(() => setOpenclawChannel("nightly", { filePath }), /openclaw must be tested or latest/);
  fs.writeFileSync(filePath, "openclaw: nightly\n");
  assert.equal(openclawChannel({ filePath }), "latest");
});

test("resolveOpenclawTarget: the pin for tested; npm's latest, never below the pin, and never a rolled-back release", () => {
  const npm = (stdout, ok = true) => () => ({ ok, stdout, stderr: "" });
  assert.deepEqual(resolveOpenclawTarget("tested", { run: () => assert.fail("tested never asks npm") }), { target: PINNED_OPENCLAW_VERSION, note: null });
  assert.deepEqual(resolveOpenclawTarget("latest", { run: npm(`${NEWER}\n`) }), { target: NEWER, note: null });
  assert.equal(resolveOpenclawTarget("latest", { run: npm("2020.1.1\n") }).target, PINNED_OPENCLAW_VERSION);
  assert.match(resolveOpenclawTarget("latest", { run: npm("", false) }).note, /couldn't read npm's latest OpenClaw/);
  const skipped = resolveOpenclawTarget("latest", { run: npm(NEWER), skipped: [NEWER], installed: "2098.1.1" });
  assert.equal(skipped.target, "2098.1.1");
  assert.match(skipped.note, /broke a model here and was rolled back/);
});

// 2026-12-31: OpenClaw 2026.12.25 was on npm, its Codex plugin never reached ClawHub.
function registries({ latest = "2026.12.25", versions = ["2026.11.36", "2026.12.17", "2026.12.23", "2026.12.24-beta.3", "2026.12.24", "2026.12.25"], onClawhub = ["2026.12.23", "2026.12.24"], clawhub = null } = {}) {
  const asked = [];
  const run = (command, args) => {
    if (command === "curl") {
      const url = args.at(-1); asked.push(url);
      return clawhub ?? { ok: true, stdout: onClawhub.some((v) => url.endsWith(`/versions/${v}`)) ? "200" : "404", stderr: "" };
    }
    if (args[1] === "openclaw@latest") return { ok: true, stdout: `${latest}\n`, stderr: "" };
    if (args.join(" ") === "view openclaw versions --json") return versions ? { ok: true, stdout: JSON.stringify(versions), stderr: "" } : { ok: false, stdout: "", stderr: "" };
    return assert.fail(`${command} ${args.join(" ")}`);
  };
  return { run, asked };
}

test("resolveOpenclawTarget: a release ClawHub lacks the vendor's plugin for is passed over for the newest complete one", () => {
  const pick = (options, extra = {}) => { const f = registries(options); return { ...resolveOpenclawTarget("latest", { run: f.run, vendors: ["codex"], installed: "2026.12.17", ...extra }), asked: f.asked }; };
  const found = pick();
  assert.equal(found.target, "2026.12.24");
  assert.equal(found.note, "OpenClaw 2026.12.25 is out, but ClawHub doesn't have @openclaw/codex 2026.12.25 yet; using 2026.12.24");
  assert.equal(found.asked[0], "https://clawhub.ai/api/v1/packages/%40openclaw%2Fcodex/versions/2026.12.25");
  // Complete: nothing to say.
  assert.deepEqual((({ target, note }) => ({ target, note }))(pick({ onClawhub: ["2026.12.25"] })), { target: "2026.12.25", note: null });
  // Already on the newest complete one, or nothing complete is newer: stay.
  assert.match(pick({}, { installed: "2026.12.24" }).note, /staying on 2026\.12\.24$/);
  assert.equal(pick({ onClawhub: [] }).target, "2026.12.17");
  assert.equal(pick({ versions: null }).target, "2026.12.17");
  // Never one that was rolled back, a prerelease, or anything below the pin.
  assert.equal(pick({}, { skipped: ["2026.12.24"] }).target, "2026.12.23");
  assert.equal(pick({ onClawhub: ["2026.12.24-beta.3"] }).target, "2026.12.17");
  assert.equal(pick({ onClawhub: [] }, { installed: "2026.9.5" }).target, PINNED_OPENCLAW_VERSION);
  // Already on it: OpenClaw doesn't move, so there's nothing to look up.
  const ahead = pick({}, { installed: "2026.12.25" });
  assert.equal(ahead.target, "2026.12.25");
  assert.deepEqual(ahead.asked, []);
});

test("resolveOpenclawTarget: an unreachable ClawHub, or no vendor plugin from it, doesn't hold a release back", () => {
  for (const clawhub of [{ ok: false, stdout: "000", stderr: "" }, { ok: true, stdout: "503", stderr: "" }, { ok: true, stdout: "429", stderr: "" }]) {
    assert.equal(resolveOpenclawTarget("latest", { run: registries({ clawhub }).run, vendors: ["codex"], installed: "2026.12.17" }).target, "2026.12.25");
  }
  const f = registries();
  assert.equal(resolveOpenclawTarget("latest", { run: f.run, vendors: ["claude", "meta"], installed: "2026.12.17" }).target, "2026.12.25");
  assert.deepEqual(f.asked, []);
});

test("modelsToCheck: role and default models on api and subscription agents; never auto or the local model", () => {
  const agents = { codex: { kind: "subscription", provider: "openai", model: "gpt-6-astra" }, muse: { kind: "subscription", provider: "meta" }, local: { kind: "local" } };
  const roles = { "sr-dev": { agent: "codex", model: "gpt-6.1-sol" }, ui: { agent: "codex", model: "auto", modelIsAuto: true }, data: { agent: "muse", model: "muse-spark-1.3" }, jr: { agent: "local", model: "x" } };
  assert.deepEqual(modelsToCheck({ agents, roles, providerOf: (a) => a.provider }), ["meta/muse-spark-1.3", "openai/gpt-6-astra", "openai/gpt-6.1-sol"]);
});

function fakeUpgrade(t, { channel = "latest", broken = [], failedBefore = [], flakyOnce = [], failUpgrade = false, migrates = false, refusesRollback = false } = {}) {
  const repairs = [], probes = [], printed = [];
  let installed = PINNED_OPENCLAW_VERSION;
  // migrates: the newer release moves the state to a schema the older can't read.
  let migrated = false;
  const run = (command, args) => {
    if (command === "npm") return { ok: true, stdout: NEWER };
    if (args[0] === "--version") return { ok: true, stdout: `OpenClaw ${installed} (abc)` };
    if (args[0] === "plugins" && args[1] === "list" && migrated && installed !== NEWER) return { ok: false, stdout: "", stderr: `OpenClaw state schema 22 is newer than OpenClaw ${installed}. Use a build that supports schema 22 or newer with this state directory.` };
    return { ok: false, stdout: "", stderr: "" };
  };
  const repair = async (opts) => {
    repairs.push({ target: opts.target, exact: opts.exact ?? false, yes: opts.yes });
    // failUpgrade: OpenClaw itself is replaced, then a plugin install fails.
    if (migrates && opts.target === NEWER) migrated = true;
    // refusesRollback: OpenClaw's updater won't go back, and changes nothing.
    if (refusesRollback && opts.exact && opts.target !== NEWER) return { ok: false, changed: [], failed: "roll back", checks: [] };
    if (failUpgrade && opts.target === NEWER && !opts.exact) { installed = opts.target; return { ok: false, changed: [`to ${opts.target}`], failed: "plugin", checks: [] }; }
    installed = opts.target; return { ok: true, changed: [`to ${opts.target}`], checks: [] };
  };
  const flaky = new Set(flakyOnce);
  const probe = async ({ provider, model }) => {
    const id = `${provider}/${model}`; probes.push([installed, id]);
    const once = installed === NEWER && flaky.delete(id);
    const bad = once || (installed === NEWER ? broken.includes(id) : failedBefore.includes(id));
    return { ok: !bad, refused: bad, reason: bad ? "model_not_found" : null };
  };
  const skipFile = path.join(tmp(t), "skipped.json");
  return { repairs, probes, printed, skipFile, go: () => upgradeOpenclaw({ channel, run, repair, probe, skipFile, models: ["meta/muse-spark-1.3", "openai/gpt-6.1-sol"], print: (line) => printed.push(line), yes: true }) };
}

test("upgradeOpenclaw latest: checks the models before and after, and keeps a release that breaks none", async (t) => {
  const f = fakeUpgrade(t);
  const result = await f.go();
  assert.equal(result.ok, true);
  assert.deepEqual(f.repairs, [{ target: NEWER, exact: false, yes: true }]);
  assert.deepEqual(f.probes.map(([v]) => v), [PINNED_OPENCLAW_VERSION, PINNED_OPENCLAW_VERSION, NEWER, NEWER]);
  assert.deepEqual(skippedReleases(f.skipFile), []);
});

test("upgradeOpenclaw latest: a model that answered before and fails after rolls back exactly, and the release is skipped", async (t) => {
  const f = fakeUpgrade(t, { broken: ["meta/muse-spark-1.3"] });
  const result = await f.go();
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.deepEqual(result.broke, [{ model: "meta/muse-spark-1.3", reason: "model_not_found" }]);
  assert.deepEqual(f.repairs, [{ target: NEWER, exact: false, yes: true }, { target: PINNED_OPENCLAW_VERSION, exact: true, yes: true }]);
  assert.deepEqual(skippedReleases(f.skipFile), [NEWER]);
  assert.ok(f.printed.some((line) => line.includes(`Rolled back to OpenClaw ${PINNED_OPENCLAW_VERSION}`)));
});

test("upgradeOpenclaw: a model that failed before and answers on the new release is reported as fixed", async (t) => {
  const f = fakeUpgrade(t, { failedBefore: ["meta/muse-spark-1.3"] });
  const result = await f.go();
  assert.equal(result.ok, true);
  assert.deepEqual(result.fixed, ["meta/muse-spark-1.3"]);
  assert.ok(f.printed.some((line) => line.includes(`Now answering on OpenClaw ${NEWER}`) && line.includes("meta/muse-spark-1.3")));
});

test("upgradeOpenclaw: a model that already failed before isn't the upgrade's fault, and tested never probes", async (t) => {
  const f = fakeUpgrade(t, { broken: ["meta/muse-spark-1.3"], failedBefore: ["meta/muse-spark-1.3"] });
  const result = await f.go();
  assert.equal(result.ok, true);
  assert.deepEqual(f.probes.filter(([v]) => v === NEWER).map(([, id]) => id).sort(), ["meta/muse-spark-1.3", "openai/gpt-6.1-sol"], "the failed model is tested again, but its failure doesn't roll back");
  assert.equal(result.fixed, undefined);
  assert.equal(result.rolledBack, undefined);
  const tested = fakeUpgrade(t, { channel: "tested" });
  await tested.go();
  assert.deepEqual(tested.probes, []);
  assert.deepEqual(tested.repairs, [{ target: PINNED_OPENCLAW_VERSION, exact: false, yes: true }]);
});

test("upgradeOpenclaw latest: a model that fails once after the upgrade and answers on its own retry doesn't roll back", async (t) => {
  // Seen live: five sandboxes started at once and one hit crun's "mount devpts".
  const f = fakeUpgrade(t, { flakyOnce: ["openai/gpt-6.1-sol"] });
  const result = await f.go();
  assert.equal(result.ok, true);
  assert.equal(result.rolledBack, undefined);
  assert.deepEqual(f.probes.filter(([v, id]) => v === NEWER && id === "openai/gpt-6.1-sol").length, 2);
  assert.deepEqual(f.repairs, [{ target: NEWER, exact: false, yes: true }]);
  assert.deepEqual(skippedReleases(f.skipFile), []);
});

test("upgradeOpenclaw latest: an upgrade that fails part-way puts back the exact earlier release, without skipping the new one", async (t) => {
  const f = fakeUpgrade(t, { failUpgrade: true });
  const result = await f.go();
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.deepEqual(f.repairs, [{ target: NEWER, exact: false, yes: true }, { target: PINNED_OPENCLAW_VERSION, exact: true, yes: true }]);
  assert.deepEqual(skippedReleases(f.skipFile), []);
  assert.ok(f.printed.some((line) => line.includes(`Back on OpenClaw ${PINNED_OPENCLAW_VERSION}`)));
});

test("upgradeOpenclaw latest: when the new release migrated the state, a rollback goes forward again instead of leaving OpenClaw unable to start", async (t) => {
  // From a real update: 2026.11.1 broke muse-cli, the rollback to 2026.10.5
  // couldn't read the migrated state, and OpenClaw stopped for every session.
  const f = fakeUpgrade(t, { broken: ["meta/muse-spark-1.3"], migrates: true });
  const result = await f.go();
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, false);
  assert.equal(result.keptNewer, true);
  assert.deepEqual(result.broke, [{ model: "meta/muse-spark-1.3", reason: "model_not_found" }]);
  assert.deepEqual(f.repairs.map((r) => r.target), [NEWER, PINNED_OPENCLAW_VERSION, NEWER]);
  assert.ok(f.printed.some((line) => line.includes(`can't read it. Reinstalling ${NEWER}`)));
  assert.ok(f.printed.some((line) => line.includes("move the roles on meta/muse-spark-1.3")));
  // Part-way failure, same state problem: forward again too.
  const partway = fakeUpgrade(t, { failUpgrade: true, migrates: true });
  const r2 = await partway.go();
  assert.equal(r2.keptNewer, true);
  assert.deepEqual(partway.repairs.map((r) => r.target), [NEWER, PINNED_OPENCLAW_VERSION, NEWER]);
});

test("upgradeOpenclaw latest: when OpenClaw refuses to go back, the new release's update is finished instead", async (t) => {
  // 2026-12-22: "agent database (agent main) has schema 48; target supports 47".
  const partway = fakeUpgrade(t, { failUpgrade: true, refusesRollback: true });
  const r = await partway.go();
  assert.deepEqual([r.ok, r.rolledBack, r.keptNewer], [true, false, true]);
  assert.deepEqual(partway.repairs.map((x) => x.target), [NEWER, PINNED_OPENCLAW_VERSION, NEWER]);
  assert.ok(partway.printed.some((line) => line.includes(`couldn't go back to ${PINNED_OPENCLAW_VERSION}, so ${NEWER} is still installed`)));
  const broke = fakeUpgrade(t, { broken: ["meta/muse-spark-1.3"], refusesRollback: true });
  const b = await broke.go();
  assert.deepEqual([b.ok, b.rolledBack, b.keptNewer], [false, false, true]);
  assert.ok(broke.printed.some((line) => line.includes("move the roles on meta/muse-spark-1.3")));
});

test("newerOpenclawNote: a model OpenClaw doesn't list may need a newer OpenClaw", () => {
  assert.match(newerOpenclawNote({ installed: "OpenClaw 2026.11.3 (847611d)\n", latest: "2026.11.13\n" }), /OpenClaw 2026\.11\.3 may not know this model yet, and 2026\.11\.13 is out\. Run nomarmy doctor --fix/);
  assert.equal(newerOpenclawNote({ installed: "OpenClaw 2026.11.13", latest: "2026.11.13" }), null);
  assert.equal(newerOpenclawNote({ installed: "OpenClaw 2026.11.13", latest: "" }), null, "npm unreachable says nothing");
  assert.equal(newerOpenclawNote({ installed: "", latest: "2026.11.13" }), null);
});
