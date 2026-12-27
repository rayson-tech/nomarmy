// Fixes from one day of nomArmy jobs on rayson-senti (33 jobs, 14 not clean).
// Each block names the reported symptom it covers.

import "./helpers/isolate-global-config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseTestFailures, compareBaseVerification } from "../lib/base-verification.mjs";
import { workerPrompt } from "../lib/worker-prompt.mjs";
import { nodeCacheTmpfs, NODE_MODULES_CACHE_DIRS } from "../lib/sandbox-images.mjs";
import { createOpenClawRunner, DEFAULT_SANDBOX_TMPFS, makeStopRequestTick, requestJobStop } from "../lib/openclaw-run.mjs";
import { gatewayAgentSettings } from "../lib/openclaw-gateway-route.mjs";
import { podmanDiskProblem, podmanFreeBytes, MIN_FREE_DISK_GIB } from "../lib/podman-health.mjs";
import { summarizeTranscriptEvents } from "../lib/transcript.mjs";
import { invalidContractLines, loadContracts } from "../lib/acceptance.mjs";
import { loadJobContract, contractAtBaseNote } from "../lib/job-contract.mjs";
import { DEFAULT_AGENT_IMAGE } from "../lib/verify.mjs";

const tmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ---------------------------------------------------------------------------
// 1. Base comparison: Vitest output, and a base that passes.
// Shapes copied from Vitest 4.1.12 run in nomArmy's dependency image.
const VITEST_FAIL = ` RUN  v4.1.12 /workspace

 ✓ src/ok.test.ts (1 test) 2ms
 ❯ src/math.test.ts (4 tests | 2 failed | 1 skipped) 6ms
     ✓ adds 1ms
     × subtracts wrongly 3ms
       × multiplies wrongly 0ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/math.test.ts > math > subtracts wrongly
AssertionError: expected 2 to be 5 // Object.is equality

⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯

 FAIL  src/math.test.ts > math > nested > multiplies wrongly
AssertionError: expected 4 to be 5 // Object.is equality

⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯

 Test Files  1 failed | 1 passed (2)
      Tests  2 failed | 2 passed | 1 skipped (5)
   Start at  03:44:40
   Duration  136ms
`;

test("1: Vitest failures are itemized with their first error line and the passed count", () => {
  const parsed = parseTestFailures(VITEST_FAIL);
  assert.deepEqual(parsed, { complete: true, format: "vitest", passedCount: 2, failures: [
    { id: "src/math.test.ts > math > nested > multiplies wrongly", reason: "AssertionError: expected 4 to be 5 // Object.is equality" },
    { id: "src/math.test.ts > math > subtracts wrongly", reason: "AssertionError: expected 2 to be 5 // Object.is equality" },
  ] });
  // With color codes, as Vitest prints them by default.
  const colored = VITEST_FAIL.replace(" FAIL  src/math.test.ts > math > subtracts", "\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m src/math.test.ts\x1b[2m > \x1b[22mmath\x1b[2m > \x1b[22msubtracts");
  assert.equal(parseTestFailures(colored).failures.length, 2);
});

test("1: Vitest output that can't be itemized is refused, never guessed", () => {
  const suite = VITEST_FAIL.replace("⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2", "⎯⎯⎯ Failed Suites 1 ⎯⎯⎯\n\n FAIL  src/broken.test.ts [ src/broken.test.ts ]\nError: Cannot find module './missing-module'\n\n⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2");
  assert.equal(parseTestFailures(suite).complete, false, "a file that failed to load isn't a test");
  assert.equal(parseTestFailures(VITEST_FAIL.replace("Tests  2 failed", "Tests  3 failed")).complete, false, "count mismatch");
  assert.equal(parseTestFailures(VITEST_FAIL.replace(/^ {6}Tests .*$/m, "")).complete, false, "no summary");
  // A pytest line in the same output is two formats at once.
  assert.equal(parseTestFailures(`${VITEST_FAIL}\nFAILED tests/a.py::test_x - boom\n`).complete, false);
});

test("1: a Vitest failure already on the base is pre-existing, not the job's", () => {
  const env = { fingerprint: "f", image: "i" };
  const evidence = { ...parseTestFailures(VITEST_FAIL), command: "npx vitest run", exitCode: 1 };
  const side = { status: "fail", environment: env, failureEvidence: evidence };
  const same = compareBaseVerification(side, side);
  assert.equal(same.classification, "preexisting");
  assert.deepEqual(same.preexistingFailures, evidence.failures.map((f) => f.id));
});

test("1: when the base passes, the job's failures are named as its own, not 'base: unknown'", () => {
  const evidence = { complete: true, format: "pytest", command: "pytest", exitCode: 1, passedCount: 68,
    failures: [{ id: "lambda/tests/test_bundle_asset_parity.py::test_parity", reason: "" }] };
  const result = compareBaseVerification({ status: "fail", failureEvidence: evidence }, { status: "pass" });
  assert.deepEqual(result, { classification: "failure", jobPassedCount: 68, basePassedCount: null, reason: null,
    preexistingFailures: [], newFailures: ["lambda/tests/test_bundle_asset_parity.py::test_parity"] });
  const unparsed = compareBaseVerification({ status: "fail", failureEvidence: null }, { status: "pass" });
  assert.equal(unparsed.reason, "the base passes, and the job's failing tests couldn't be itemized from its output");
  assert.doesNotMatch(unparsed.reason, /unknown/);
});

// ---------------------------------------------------------------------------
// 2. The worker brief carries the profile's exact commands.
const brief = (extra) => workerPrompt({ task: "t", acceptance: ["a"], mode: "implement", baseRef: "main", baseSha: "abc", workerId: "w", ...extra });

test("2: the brief lists the profile's commands, environment included, so its own runs behave as verification’s will", () => {
  const commands = ["cd ui && NODE_OPTIONS=--no-experimental-webstorage npx vitest run", 'export AWS_DEFAULT_REGION=us-east-1; python3 -m pytest $NOMARMY_CHANGED_TEST_FILES -q'];
  const text = brief({ verification: "ui", verificationCommands: commands });
  assert.match(text, /VERIFICATION PROFILE\nui: after you finish, nomArmy runs these exact commands, each from the repository root \(\/workspace\) in a fresh shell/);
  for (const c of commands) assert.ok(text.includes(`  ${c}\n`), c);
  assert.match(text, /\$NOMARMY_CHANGED_\* variables are set by nomArmy/);
  assert.doesNotMatch(text, /This is a profile name, not a command/);
});

test("2: without commands (unreadable profile, or too long to list) the brief keeps the profile name", () => {
  assert.match(brief({ verification: "ui" }), /VERIFICATION PROFILE\nui\nThis is a profile name, not a command/);
  assert.match(brief({ verification: "ui", verificationCommands: ["x".repeat(5000)] }), /This is a profile name, not a command/);
  assert.doesNotMatch(brief({}), /VERIFICATION PROFILE/);
});

// ---------------------------------------------------------------------------
// 3. Vite's cache folders inside the image's read-only node_modules.
function nodeRepo(t) {
  const dir = tmp(t, "senti-node-");
  for (const pkg of [".", "ui", "lambda/mcp_server/widgets"]) {
    fs.mkdirSync(path.join(dir, pkg), { recursive: true });
    fs.writeFileSync(path.join(dir, pkg, "package.json"), JSON.stringify({ name: pkg.replaceAll("/", "-") || "root" }));
    fs.writeFileSync(path.join(dir, pkg, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  }
  return dir;
}

test("3: every installed package gets a writable .vite and .vite-temp, nested ones included", (t) => {
  const mounts = nodeCacheTmpfs(nodeRepo(t));
  assert.deepEqual(NODE_MODULES_CACHE_DIRS, [".vite", ".vite-temp"]);
  for (const modules of ["/deps/node_modules", "/deps/ui/node_modules", "/deps/lambda/mcp_server/widgets/node_modules"]) {
    assert.ok(mounts.includes(`${modules}/.vite`), modules);
    assert.ok(mounts.includes(`${modules}/.vite-temp`), modules);
  }
  assert.deepEqual(nodeCacheTmpfs(tmp(t, "empty-")), []);
});

test("3: the job config adds them to OpenClaw's tmpfs list, without /run, and keeps a configured list", (t) => {
  const repo = nodeRepo(t);
  const read = (ambient, image = "openclaw-nomarmy-coder-deps-1234:bookworm") => {
    const { resolveWorkerSandboxOverride } = createOpenClawRunner({ projectDir: repo });
    const file = resolveWorkerSandboxOverride(repo, tmp(t, "rt-"), { loadConfigFn: () => ({ found: false }), resolveSandboxImageFn: () => image,
      ambientConfigPathFn: () => "/fake/openclaw.json", readAmbientConfig: () => ambient });
    return JSON.parse(fs.readFileSync(file, "utf8")).agents.defaults.sandbox.docker.tmpfs;
  };
  const fromDefault = read({});
  assert.deepEqual(fromDefault.slice(0, 2), [...DEFAULT_SANDBOX_TMPFS]);
  assert.ok(!fromDefault.includes("/run"), "/run would cover Podman's init and fail the sandbox");
  assert.ok(fromDefault.includes("/deps/lambda/mcp_server/widgets/node_modules/.vite-temp"));
  const configured = read({ agents: { defaults: { sandbox: { docker: { tmpfs: ["/tmp:size=2g", "/cache"] } } } } });
  assert.deepEqual(configured.slice(0, 2), ["/tmp:size=2g", "/cache"]);
  assert.equal(read({}, DEFAULT_AGENT_IMAGE), undefined, "no dependency image, no /deps to cover");
});

test("3: a Gateway job's agent gets the same tmpfs list", () => {
  const tmpfs = ["/tmp", "/var/tmp", "/deps/node_modules/.vite"];
  const ops = gatewayAgentSettings("nomarmy-job-x", { agents: { defaults: { sandbox: { docker: { tmpfs } } } } });
  assert.deepEqual(ops.find((op) => op.path === "agents.entries.nomarmy-job-x.sandbox.docker.tmpfs")?.value, tmpfs);
  assert.equal(gatewayAgentSettings("nomarmy-job-x", null).some((op) => op.path.endsWith(".tmpfs")), false);
});

// ---------------------------------------------------------------------------
// 4. Free disk where Podman writes, checked before a job starts.
const GIB = 1024 ** 3;
const vmRun = (availKib, status = 0) => (args) => args[0] === "info"
  ? { status: 0, stdout: "/var/home/core/.local/share/containers/storage\n" }
  : { status, stdout: `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda4 104266732 43512932 ${availKib} 42% /var\n/dev/vda4 104266732 43512932 ${availKib + 5} 42% /var\n` };

test("4: a VM with too little disk refuses the job with how to free space; enough, or unmeasurable, doesn't", () => {
  const low = podmanDiskProblem({ env: {}, platform: "darwin", run: vmRun(2 * 1024 * 1024) });
  assert.match(low, /^Podman has 2\.0 GB of disk free, under the 5 GB floor .*no job was sent/);
  assert.match(low, /podman system df/);
  assert.match(low, /podman image prune/);
  assert.equal(podmanDiskProblem({ env: {}, platform: "darwin", run: vmRun(58 * 1024 * 1024) }), null);
  assert.equal(podmanDiskProblem({ env: {}, platform: "darwin", run: vmRun(0, 255) }), null, "can't measure: don't block");
  assert.equal(MIN_FREE_DISK_GIB, 5);
});

test("4: NOMARMY_MIN_FREE_DISK_GB moves the floor; 0 turns the check off", () => {
  const run = vmRun(8 * 1024 * 1024);
  assert.match(podmanDiskProblem({ env: { NOMARMY_MIN_FREE_DISK_GB: "10" }, platform: "darwin", run }), /under the 10 GB floor/);
  assert.equal(podmanDiskProblem({ env: { NOMARMY_MIN_FREE_DISK_GB: "0" }, platform: "darwin", run: vmRun(1) }), null);
  assert.equal(podmanDiskProblem({ env: { NOMARMY_MIN_FREE_DISK_GB: "junk" }, platform: "darwin", run }), null, "a bad value keeps the default");
});

test("4: on Linux the host filesystems are read directly, the lower one wins", () => {
  const statfs = (p) => ({ bsize: 4096, bavail: (p === "/var/tmp" ? 1 : 100) * GIB / 4096 });
  const run = (args) => ({ status: 0, stdout: "/home/u/.local/share/containers/storage\n" });
  assert.equal(podmanFreeBytes({ platform: "linux", run, statfs }), 1 * GIB);
  assert.match(podmanDiskProblem({ env: {}, platform: "linux", run, statfs }), /Podman has 1\.0 GB/);
});

// ---------------------------------------------------------------------------
// 5. A model mid-response looks idle; its last word says it isn't done.
const msg = (role, content, extra = {}) => ({ type: "message", message: { role, content, ...extra } });

test("5: commentary without the four-line report means the model is still on its turn", () => {
  const working = summarizeTranscriptEvents([
    msg("assistant", [{ type: "toolCall", name: "exec", input: { command: "ls" } }], { stopReason: "toolUse" }),
    msg("toolResult", [{ type: "text", text: "a b" }]),
    msg("assistant", [{ type: "text", text: "I'll keep thumbnails in the editor's temporary conversation." }], { stopReason: "stop" }),
  ]);
  assert.equal(working.toolInFlight, false);
  assert.equal(working.modelTurnOpen, true);
  const reported = summarizeTranscriptEvents([msg("assistant", [{ type: "text", text: "STATUS: done\nTESTS: pass\nNOT_DONE: none\nNOTE: x" }], { stopReason: "stop" })]);
  assert.equal(reported.modelTurnOpen, false, "the report ends the turn");
  const waiting = summarizeTranscriptEvents([msg("assistant", [{ type: "toolCall", name: "exec", input: { command: "npm test" } }])]);
  assert.equal(waiting.modelTurnOpen, false, "a running tool is toolInFlight's case");
  assert.equal(summarizeTranscriptEvents([msg("assistant", [{ type: "text", text: "x" }], { stopReason: "aborted" })]).modelTurnOpen, false);
  assert.equal(summarizeTranscriptEvents([msg("toolResult", [{ type: "text", text: "x" }])]).modelTurnOpen, false);
});

// ---------------------------------------------------------------------------
// 6. One invalid contract file is one line, not a dump that fails every job.
test("6: invalid contract files are skipped with one line each; valid ones still load", (t) => {
  const repo = tmp(t, "contracts-");
  fs.mkdirSync(path.join(repo, "acceptance"));
  fs.writeFileSync(path.join(repo, "acceptance", "good.yml"), "feature: Good\ncriteria:\n  - id: G-1\n    text: works\n    proven_by:\n      - file: tests/a.test.mjs\n        test: works\n    status: met\n");
  fs.writeFileSync(path.join(repo, "acceptance", "bad.yml"), "feature: Bad\ncontract: x\ncriteria:\n  - id: B-1\n    text: works\n    status: unproven\n");
  fs.writeFileSync(path.join(repo, "acceptance", "worse.yml"), "feature: Worse\ncriteria:\n  - id: W-1\n    text: a\n    status: unproven\n    proven_by: [1, 2, 3]\n");
  const errors = [];
  const contracts = loadContracts(repo, { onError: (e) => errors.push(e.message) });
  assert.deepEqual(contracts.map((c) => path.basename(c.file)), ["good.yml"]);
  const lines = invalidContractLines(repo, errors);
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(lines[0], /^CONTRACT FILE INVALID: acceptance\/bad\.yml: .+\. Skipped; nomarmy acceptance check acceptance\/bad\.yml lists every problem\.$/);
  assert.match(lines[1], /^CONTRACT FILE INVALID: acceptance\/worse\.yml: .+ \(\+\d+ more\)\. Skipped;/);
  for (const line of lines) assert.doesNotMatch(line, /\n/);
});

// ---------------------------------------------------------------------------
// 7. A stop says why.
test("7: a requested stop carries its reason into the early-stop detail", (t) => {
  const root = tmp(t, "jobs-");
  const jobId = "worker-20261217-035409-567df0";
  fs.mkdirSync(path.join(root, jobId));
  fs.writeFileSync(path.join(root, jobId, "status.json"), JSON.stringify({ state: "running", phase: "worker", projectDir: "/p" }));
  return (async () => {
    assert.deepEqual(await makeStopRequestTick(path.join(root, jobId))(), { stop: false });
    assert.equal(requestJobStop({ jobsRoot: root, jobId, reason: "applying the fix directly" }).ok, true);
    assert.deepEqual(await makeStopRequestTick(path.join(root, jobId))(),
      { stop: true, reason: "stopped", detail: "stop requested: applying the fix directly" });
  })();
});

test("7: the early-stop error message includes the watcher's detail", async (t) => {
  const { createProcess } = await import("../lib/process.mjs");
  const { run } = createProcess({ jobsRoot: tmp(t, "proc-jobs-"), projectDir: process.cwd() });
  const error = await run(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { tickMs: 50, timeoutMs: 20000,
    onTick: async () => ({ stop: true, reason: "stopped", detail: "stop requested: applying the fix directly" }) }).then(() => null, (e) => e);
  assert.ok(error, "the run was stopped");
  assert.equal(error.message, `${process.execPath} stopped early: stopped (stop requested: applying the fix directly)`);
  assert.equal(error.stopReason, "stopped");
  assert.equal(error.timedOut, false, "a requested stop isn't a timeout");
});

// ---------------------------------------------------------------------------
// 8. A profile only in the checkout's uncommitted .nomarmy.yml.
const profiles = (...names) => `verification:\n${names.map((n) => `  ${n}:\n    environment: none\n    commands:\n      - "echo ${n}"\n`).join("")}`;

function contractRepo(t) {
  const dir = tmp(t, "uncommitted-profile-");
  const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "T"); g("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, ".nomarmy.yml"), profiles("unit"));
  g("add", "."); g("commit", "-q", "-m", "unit profile");
  const base = g("rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "x.txt"), "x");
  g("add", "."); g("commit", "-q", "-m", "later");
  const git = async (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  return { dir, g, base, git };
}

test("8: a profile only in the uncommitted .nomarmy.yml runs without a per-job note; admission says it once, accurately", async (t) => {
  const { dir, base, git } = contractRepo(t);
  fs.writeFileSync(path.join(dir, ".nomarmy.yml"), profiles("unit", "brief-delivery")); // not committed
  const picked = await loadJobContract({ projectDir: dir, baseSha: base, profile: "brief-delivery", git });
  assert.equal(picked.source, "checkout");
  assert.equal(picked.note, null);
  assert.equal(picked.uncommitted, true);
  assert.deepEqual(picked.loaded.config.verification["brief-delivery"].commands, ["echo brief-delivery"]);
  const note = await contractAtBaseNote({ projectDir: dir, baseSha: base, profile: "brief-delivery", git, label: "This job" });
  assert.equal(note, "Verification profile brief-delivery is only in the checkout's uncommitted .nomarmy.yml, so jobs verify with it as it is now. Commit it to keep the contract with the code");
});

test("8: a base that predates a committed profile keeps its note", async (t) => {
  const { dir, g, base, git } = contractRepo(t);
  fs.writeFileSync(path.join(dir, ".nomarmy.yml"), profiles("unit", "brief-delivery"));
  g("add", "."); g("commit", "-q", "-m", "brief-delivery profile");
  const picked = await loadJobContract({ projectDir: dir, baseSha: base, profile: "brief-delivery", git });
  assert.equal(picked.uncommitted, undefined);
  assert.match(picked.note, /has no verification profile brief-delivery, so the checkout's ran/);
  assert.match(await contractAtBaseNote({ projectDir: dir, baseSha: base, profile: "brief-delivery", git, label: "This job" }), /predates the current verification profile/);
  // And a profile in neither place isn't called uncommitted.
  assert.equal((await loadJobContract({ projectDir: dir, baseSha: base, profile: "nope", git })).uncommitted, undefined);
});

test("8: a base whose committed .nomarmy.yml doesn't parse is named as invalid, not as predating the profile", async (t) => {
  const { dir, g, git } = contractRepo(t);
  // Senti's refinement branch: a merge left five profile names defined twice.
  fs.writeFileSync(path.join(dir, ".nomarmy.yml"), profiles("unit", "python") + profiles("python").replace("verification:\n", ""));
  g("add", "."); g("commit", "-q", "-m", "duplicate profile after a merge");
  const broken = g("rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, ".nomarmy.yml"), profiles("unit", "python"));
  g("add", "."); g("commit", "-q", "-m", "fixed");
  const note = await contractAtBaseNote({ projectDir: dir, baseSha: broken, profile: "python", git, label: "This job" });
  assert.match(note, /^This job starts at [0-9a-f]{12}, whose committed \.nomarmy\.yml isn't valid \(.*unique.*\): it will verify with the checkout's commands/);
  assert.doesNotMatch(note, /predates/);
});
