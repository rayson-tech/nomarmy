// Focused tests in the brief, quicker tests for the revert check and planted
// mistakes (recheck_commands), stopping at the first real failure, and where
// a job's time went.
import "./helpers/isolate-global-config.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateConfig } from "../lib/config.mjs";
import { workerPrompt } from "../lib/worker-prompt.mjs";
import { STOPPED_EARLY, STOP_EARLY_DIR, STOP_EARLY_ENV, stopEarlyCommand, stopEarlyRefused } from "../lib/stop-early.mjs";
import { attributeFailures } from "../lib/failure-attribution.mjs";
import { verificationEvidence } from "../lib/base-verification.mjs";
import { buildPodmanArgs, createVerificationRunner } from "../lib/verify.mjs";
import { createVerificationFlow } from "../lib/verification-flow.mjs";
import { describeSurvivors, runMutants } from "../lib/mutation.mjs";
import { createStepClock, recordRun, withStepClock, workerTestRuns } from "../lib/step-times.mjs";
import { timedCommands } from "../lib/transcript.mjs";
import { reportView } from "../lib/job-format.mjs";
import { createExecutor } from "../lib/execute.mjs";
import { createGitRecord } from "../lib/git-record.mjs";
import { execHostGitSync } from "../lib/worktree-pointer.mjs";
import { noPython311 } from "./helpers/python.mjs";

const evidence = (...failures) => ({ complete: true, format: "pytest", failures: failures.map(([id, reason]) => ({ id, reason, context: "" })) });

// --- the brief -------------------------------------------------------------
const brief = (extra) => workerPrompt({ task: "t", acceptance: ["a"], mode: "implement", baseRef: "main", baseSha: "abc", workerId: "w", verification: "quick", ...extra });

test("the brief asks for focused tests, never the profile's full suites", () => {
  for (const text of [brief({ verificationCommands: ["python3 -m pytest -q"] }), brief({})]) {
    assert.match(text, /Don't run its full test suites yourself: nomArmy does/);
    assert.match(text, /Run focused tests only: the test files you add or change/);
    assert.doesNotMatch(text, /Run them the same way|whatever verification you can|task-appropriate checks you can/);
  }
});

test("a proof profile is still the worker's to run: the prover is how it knows it's done", () => {
  const text = brief({ verificationCommands: ["lake build"], verificationProof: true });
  assert.match(text, /They run a proof checker, so run them yourself/);
  assert.doesNotMatch(text, /Don't run its full test suites/);
});

// --- recheck_commands in .nomarmy.yml --------------------------------------
test("recheck_commands is optional, and an empty or malformed list is refused", () => {
  const check = (profile) => validateConfig({ verification: { quick: profile } });
  const errors = (profile) => { try { const r = check(profile); return r?.errors ?? r?.issues ?? []; } catch (error) { return error.errors ?? [error.message]; } };
  assert.deepEqual(errors({ commands: ["a"], recheck_commands: ["b"] }), []);
  assert.deepEqual(errors({ commands: ["a"] }), []);
  assert.match(errors({ commands: ["a"], recheck_commands: [] }).join(), /recheck_commands.*at least one command/);
  assert.match(errors({ commands: ["a"], recheck_commands: "b" }).join(), /recheck_commands.*array/);
  assert.match(errors({ recheck_commands: ["b"] }).join(), /commands/);
});

// --- stopping early --------------------------------------------------------
test("only pytest can stop at a real failure; vitest's --bail is for planted mistakes", () => {
  const pytest = stopEarlyCommand("cd lambda && python3 -m pytest tests -q");
  assert.equal(pytest.bail, false);
  assert.match(pytest.command, /-p nomarmy_stop_early"\ncd lambda && python3 -m pytest tests -q$/);
  assert.equal(stopEarlyCommand("cd ui && npx vitest run"), null);
  assert.deepEqual(stopEarlyCommand("cd ui && npx vitest run a b", { anyFailure: true }), { bail: true, pytest: false, command: "cd ui && npx vitest run --bail=1 a b" });
  assert.equal(stopEarlyCommand("npx vitest related --run $F", { anyFailure: true }).command, "npx vitest related --bail=1 --run $F");
  assert.equal(stopEarlyCommand("npx vitest run --bail 3", { anyFailure: true }), null, "the repo's own --bail is kept");
  for (const command of ["npx tsc --noEmit", "node --test", "npm test"]) assert.equal(stopEarlyCommand(command, { anyFailure: true }), null, command);
});

test("the shell keeps a PYTHONPATH and PYTEST_ADDOPTS the image already sets", { skip: process.platform === "win32" }, () => {
  const { command } = stopEarlyCommand("echo \"$PYTHONPATH|$PYTEST_ADDOPTS\" # pytest");
  const run = (env) => execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", env }).trim();
  assert.equal(run({}), "/nomarmy-stop-early|-p nomarmy_stop_early");
  assert.equal(run({ PYTHONPATH: "/app", PYTEST_ADDOPTS: "-n 4" }), "/nomarmy-stop-early:/app|-n 4 -p nomarmy_stop_early");
});

test("the pytest plugin stops on a real failure only, serial and parallel", { skip: noPython311 }, () => {
  const script = `
import json, sys, types
sys.path.insert(0, sys.argv[1])
sys.dont_write_bytecode = True
import nomarmy_stop_early as p
class TestReport:
    def __init__(self, message, when="call", failed=True, text=None):
        self.when, self.failed = when, failed
        self.longrepr = types.SimpleNamespace(reprcrash=types.SimpleNamespace(message=message))
        self.longreprtext = text if text is not None else "E   " + message
class SubTestReport(TestReport): pass
def run(report, parallel=False, worker=False):
    scheduler = types.SimpleNamespace(shouldstop=False) if parallel else None
    plugins = []
    manager = types.SimpleNamespace(getplugin=lambda n: scheduler, register=lambda pl, name: plugins.append(pl))
    config = types.SimpleNamespace(pluginmanager=manager, **({"workerinput": {}} if worker else {}))
    session = types.SimpleNamespace(shouldfail=False)
    p.pytest_configure(config)
    for pl in plugins:
        pl.pytest_sessionstart(session); pl.pytest_runtest_logreport(report)
    return [session.shouldfail, scheduler.shouldstop if scheduler else None]
bare = TestReport("x"); bare.longrepr = "a string"
print(json.dumps({
  "real": run(TestReport("assert 1 == 2")),
  "parallel": run(TestReport("assert 1 == 2"), parallel=True),
  "worker": run(TestReport("assert 1 == 2"), worker=True),
  "missing": run(TestReport("AttributeError: module 'a' has no attribute 'b'")),
  "chained": run(TestReport("assert 1 == 2", text="E   ImportError: gone\\nE   assert 1 == 2")),
  "source line": run(TestReport("assert 1 == 2", text="    # ImportError is fine here\\nE   assert 1 == 2")),
  "setup": run(TestReport("assert 1 == 2", when="setup")),
  "passed": run(TestReport("", failed=False)),
  "subtest": run(SubTestReport("assert 1 == 2")),
  "no crash": run(bare),
}))`;
  const got = JSON.parse(execFileSync("python3", ["-I", "-c", script, STOP_EARLY_DIR], { encoding: "utf8", env: { ...process.env, ...STOP_EARLY_ENV } }));
  assert.deepEqual(got, { real: [STOPPED_EARLY, null], parallel: [false, STOPPED_EARLY], worker: [false, null], missing: [false, null], chained: [false, null],
    "source line": [STOPPED_EARLY, null], setup: [false, null], passed: [false, null], subtest: [false, null], "no crash": [false, null] });
});

const XDIST = `FAILED test_a.py::test_val[0] - assert 0 == 99
! xdist.dsession.Interrupted: ${STOPPED_EARLY} !
1 failed, 3 passed in 8.40s
`;
const ran = (stdout, exitCode) => ({ command: "pytest", started: true, exitCode, stdout, stderr: "", truncated: {} });

test("parallel pytest ended early exits 2 and still counts; any other exit 2 doesn't", () => {
  assert.equal(attributeFailures(verificationEvidence([ran(XDIST, 2)])).kind, "behavioral");
  assert.equal(verificationEvidence([ran(XDIST.replace(STOPPED_EARLY, "KeyboardInterrupt"), 2)]), null);
  assert.equal(verificationEvidence([ran(XDIST, 3)]), null);
});

function runnerWith(t, replies, commands = "commands: [python3 -m pytest -q]\n    recheck_commands: [python3 -m pytest tests/a.py]") {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-early-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, ".nomarmy.yml"), `verification:\n  quick:\n    ${commands}\n`);
  const calls = [];
  const executor = { probe: async () => ({ available: true }), run: async (input) => { calls.push(input); return { started: true, durationMs: 1500, stdout: "", stderr: "", exitCode: 0, ...replies[calls.length - 1] }; } };
  return { calls, run: (context) => createVerificationRunner({ executor, image: "img" })({ cwd, profile: "quick", ...context }) };
}

test("the runner mounts the plugin only when asked, and records the profile's own command", async (t) => {
  const plain = runnerWith(t, []);
  await plain.run({});
  assert.equal(plain.calls[0].command, "python3 -m pytest -q");
  assert.equal(plain.calls[0].stopEarlyDir, undefined);
  assert.equal("NOMARMY_MISSING_CODE" in plain.calls[0].env, false);
  const early = runnerWith(t, [{ stdout: XDIST, exitCode: 2 }]);
  const result = await early.run({ stopEarly: "real", captureBaseEvidence: true });
  assert.equal(early.calls[0].stopEarlyDir, STOP_EARLY_DIR);
  assert.match(early.calls[0].env.NOMARMY_MISSING_CODE, /^ModuleNotFoundError\n/);
  assert.equal(result.failureEvidence.command, "python3 -m pytest -q");
  assert.deepEqual(result.commandTimes, [{ command: "python3 -m pytest -q", ms: 1500, exitCode: 2, stoppedEarly: true }]);
  const args = buildPodmanArgs({ cwd: "/w", command: "x", stopEarlyDir: "/lib/stop-early" });
  assert.ok(args.includes("type=bind,source=/lib/stop-early,target=/nomarmy-stop-early,readonly"));
});

test("a profile whose own PYTHONPATH hides the plugin runs again without it", async (t) => {
  const refused = { exitCode: 4, stderr: 'ERROR: Error importing plugin "nomarmy_stop_early": No module named \'nomarmy_stop_early\'' };
  assert.equal(stopEarlyRefused(refused), true);
  assert.equal(stopEarlyRefused({ exitCode: 1, stdout: XDIST }), false);
  const r = runnerWith(t, [refused, { exitCode: 0, stdout: "3 passed" }]);
  assert.equal((await r.run({ stopEarly: "real" })).status, "pass");
  assert.deepEqual(r.calls.map((c) => c.command.includes("nomarmy_stop_early")), [true, false]);
});

test("recheck runs recheck_commands, and is not_run without any", async (t) => {
  const r = runnerWith(t, []);
  assert.equal((await r.run({ recheck: true })).status, "pass");
  assert.deepEqual(r.calls.map((c) => c.command), ["python3 -m pytest tests/a.py"]);
  const none = runnerWith(t, [], "commands: [pytest]");
  const result = await none.run({ recheck: true });
  assert.deepEqual([result.status, result.basis, none.calls.length], ["not_run", "no-commands", 0]);
});

// --- planted mistakes ------------------------------------------------------
test("vitest's first failure is enough when it's real; otherwise the mistake is run to the end", async () => {
  const flow = createVerificationFlow({}), calls = [];
  const go = async (replies) => {
    calls.length = 0;
    flow.registerVerificationRunner(async (c) => { calls.push(c.stopEarly ?? null); return replies[calls.length - 1]; });
    return flow.verifyMutant({ profile: "quick" });
  };
  const env = { environment: { image: "i", fingerprint: "f" } };
  await go([{ status: "fail", bailed: true, ...env, failureEvidence: evidence(["a > b", "assert 1 == 2"]) }]);
  assert.deepEqual(calls, ["any"]);
  const second = await go([{ status: "fail", bailed: true, ...env, failureEvidence: evidence(["a > b", "x is not defined"]) }, { status: "pass" }]);
  assert.deepEqual([calls.slice(), second.status], [["any", null], "pass"]);
  await go([{ status: "fail", ...env, failureEvidence: evidence(["a", "x is not defined"]) }]);
  assert.deepEqual(calls, ["any"], "nothing was cut short, so there's nothing to repeat");
});

test("tests that already failed on the base never count as catching a planted mistake", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-known-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "a.py"), "x = 1\n");
  const m = { path: "a.py", full: path.join(root, "a.py"), line: 1, from: "1", to: "2", mutated: "x = 2\n", original: "x = 1" };
  const known = new Set(["t::old"]);
  const go = async (failureEvidence, extra = {}) => { const r = await runMutants({ mutants: [m, m, m], root, knownFailures: known, verify: async () => ({ status: "fail", failureEvidence }), ...extra }); return [r.killed, r.survived.length, r.inconclusive, r.tried]; };
  assert.deepEqual(await go(evidence(["t::old", "assert 1 == 2"])), [0, 3, 0, 3], "only old failures: nothing caught it");
  assert.deepEqual(await go(evidence(["t::old", "assert 1 == 2"], ["t::new", "assert 3 == 4"])), [3, 0, 0, 3]);
  assert.deepEqual(await go(null), [0, 0, 3, 3], "can't tell which tests failed");
  assert.deepEqual(await go(evidence(["t::new", "assert 3 == 4"]), { stopAtFirstKill: true }), [1, 0, 0, 1]);
});

test("a survivor of the quicker tests says so", () => {
  const survived = [{ path: "a.py", line: 1, from: "1", to: "2", original: "x = 1" }];
  assert.match(describeSurvivors({ survived, tried: 2, tests: "recheck" }, "quick"), /still passed the quicker tests of profile 'quick' \(recheck_commands; the full profile may still catch some\)/);
  assert.match(describeSurvivors({ survived, tried: 2 }, "quick"), /still passed profile 'quick', so no test/);
});

// --- whole jobs ------------------------------------------------------------
const gitText = (cwd, args) => execHostGitSync(cwd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
const BEFORE = "def fee(total):\n    return total\n", AFTER = "def fee(total):\n    if total > 100:\n        return total - 10\n    return total\n";

/**
 * A job that edits pricing.py. `quick` and `full` say how each set of tests
 * sees a reverted ("before") or mutated file: "assert", "missing" or "pass".
 */
async function job(t, { quick, full, recheck = true, quickBaseline = "pass" }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-recheck-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, "repo"), jobsRoot = path.join(root, "jobs");
  fs.mkdirSync(projectDir); fs.mkdirSync(jobsRoot);
  gitText(projectDir, ["init", "-q"]); gitText(projectDir, ["config", "user.email", "t@example.com"]); gitText(projectDir, ["config", "user.name", "T"]);
  fs.writeFileSync(path.join(projectDir, ".nomarmy.yml"), `verification:\n  quick:\n    commands: [pytest]\n${recheck ? "    recheck_commands: [pytest tests/test_pricing.py]\n" : ""}`);
  fs.writeFileSync(path.join(projectDir, "pricing.py"), BEFORE);
  gitText(projectDir, ["add", "."]); gitText(projectDir, ["commit", "-qm", "base"]);
  const baseSha = gitText(projectDir, ["rev-parse", "HEAD"]).trim();
  const run = async (cmd, args, options = {}) => {
    const out = execHostGitSync(options.cwd ?? projectDir, args, { ...options, encoding: options.encoding === null ? null : "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return { stdout: options.trim === false || Buffer.isBuffer(out) ? out : out.trim(), stderr: "", exitCode: 0 };
  };
  const git = async (args, cwd = projectDir) => gitText(cwd, args).trim(), gitRaw = async (args, cwd = projectDir) => gitText(cwd, args);
  const records = createGitRecord({ run, git, gitRaw });
  const flow = createVerificationFlow({ run, git, projectDir, VERSION: "test", ...records, ensureJobsRoot: () => jobsRoot });
  const calls = [];
  flow.registerVerificationRunner(async ({ cwd, recheck: isQuick, stopEarly, toolCommands }) => {
    if (toolCommands) return { status: "not_run", reason: "fixture" };
    const text = fs.readFileSync(path.join(cwd, "pricing.py"), "utf8");
    const state = text === AFTER ? "worker" : text === BEFORE ? "reverted" : "mutant";
    calls.push(`${isQuick ? "quick" : "full"} ${state}${stopEarly ? ` stop:${stopEarly}` : ""}`);
    const how = state === "worker" ? (isQuick ? quickBaseline : "pass") : (isQuick ? quick : full)[state];
    const times = { commandTimes: [{ command: "pytest", ms: 2000, exitCode: how === "pass" ? 0 : 1 }] };
    if (how === "pass") return { status: "pass", basis: "fixture", ...times };
    return { status: "fail", basis: "fixture", environment: { image: "i", fingerprint: "f" }, ...times,
      failureEvidence: evidence(["tests/test_pricing.py::test_fee", how === "missing" ? "ImportError: gone" : "assert 101 == 91"]) };
  });
  const result = await createExecutor({ projectDir, jobsRoot, run, git, gitRaw, ...records, ...flow, verificationFlow: flow, VERSION: "test", ensureJobsRoot: () => jobsRoot, assertRepo: async () => {},
    resolveBase: async () => ({ ref: "main", sha: baseSha }), sweepStaleSandboxContainers: async () => {}, repoPolicy: () => ({}),
    runOpenClaw: async ({ cwd }) => { fs.writeFileSync(path.join(cwd, "pricing.py"), AFTER); fs.mkdirSync(path.join(cwd, "tests")); fs.writeFileSync(path.join(cwd, "tests/test_pricing.py"), "from pricing import fee\n\ndef test_fee():\n    assert fee(101) == 91\n"); return { final: "STATUS: done\nTESTS: pass\nNOT_DONE: none\nNOTE: done", provider: "openai", model: "m" }; },
    execution: {}, budgetState: { budgets: { report: { implement: 256 } } }, buildMetrics: () => ({}), recordedBudgets: () => ({}), resolveReasoningApplied: () => "off",
  }).executeJob({ jobId: "job-recheck", task: "Discount large totals", verification: "quick", verifyRegression: true, autoCorrect: false });
  return { calls, manifest: result.manifest, jobDir: result.jobDir };
}
const same = (how) => ({ reverted: how, mutant: how });

test("quicker tests that catch the revert replace the second full run", async (t) => {
  const r = await job(t, { quick: same("assert"), full: same("assert") });
  assert.deepEqual(r.calls, ["full worker", "quick worker", "quick reverted stop:real"]);
  assert.equal(r.manifest.regressionCheck.attribution, "assertion");
  assert.equal(r.manifest.commit.created, true, r.manifest.issues.join("\n"));
});

test("quicker tests that miss the revert prove nothing: the full profile decides, both ways", async (t) => {
  const caught = await job(t, { quick: same("pass"), full: same("assert") });
  assert.deepEqual(caught.calls, ["full worker", "quick worker", "quick reverted stop:real", "full reverted stop:real"]);
  assert.equal(caught.manifest.regressionCheck.status, "pass");
  assert.equal(caught.manifest.commit.created, true);
  const missed = await job(t, { quick: same("pass"), full: same("pass") });
  assert.equal(missed.manifest.regressionCheck.status, "fail");
  assert.equal(missed.manifest.commit.created, false);
});

test("quicker tests that fail on the worker's own change are never used, or every revert would look caught", async (t) => {
  const r = await job(t, { quick: same("assert"), full: same("pass"), quickBaseline: "assert" });
  assert.deepEqual(r.calls, ["full worker", "quick worker", "full reverted stop:real"]);
  assert.equal(r.manifest.regressionCheck.status, "fail");
  assert.equal(r.manifest.commit.created, false);
  assert.match(fs.readFileSync(path.join(r.jobDir, "coordinator.log"), "utf8"), /recheck_commands not used, the full profile runs instead/);
});

test("without recheck_commands nothing changes but the early stop", async (t) => {
  const r = await job(t, { recheck: false, full: same("assert") });
  assert.deepEqual(r.calls, ["full worker", "full reverted stop:real"]);
});

test("a weak revert is settled by the first planted mistake a test catches", async (t) => {
  const r = await job(t, { quick: { reverted: "missing", mutant: "assert" }, full: same("pass") });
  assert.deepEqual(r.calls, ["full worker", "quick worker", "quick reverted stop:real", "quick mutant stop:any"]);
  assert.equal(r.manifest.regressionCheck.attribution, "mutant");
  assert.equal(r.manifest.commit.created, true, r.manifest.issues.join("\n"));
});

test("quicker tests that catch no planted mistake can't refuse a commit on their own", async (t) => {
  const kept = await job(t, { quick: { reverted: "missing", mutant: "pass" }, full: { reverted: "missing", mutant: "assert" } });
  assert.equal(kept.calls.filter((c) => c.startsWith("full mutant")).length, 1);
  assert.equal(kept.manifest.commit.created, true, kept.manifest.issues.join("\n"));
  const refused = await job(t, { quick: { reverted: "missing", mutant: "pass" }, full: { reverted: "missing", mutant: "pass" } });
  assert.equal(refused.manifest.regressionCheck.status, "fail");
  assert.equal(refused.manifest.commit.created, false);
});

// --- where the time went ---------------------------------------------------
test("a job's record times each step and the runs inside it", async (t) => {
  const r = await job(t, { quick: same("assert"), full: same("assert") });
  const steps = r.manifest.steps;
  assert.deepEqual(steps.map((s) => s.step).slice(0, 4), ["setup", "worker", "verification", "revert check"]);
  assert.equal(steps.at(-1).step, "commit and record");
  assert.deepEqual(steps.find((s) => s.step === "revert check").runs.map((x) => [x.name, x.status, x.commands[0].seconds]), [["quick (recheck_commands)", "pass", 2], ["quick (recheck_commands)", "fail", 2]]);
  assert.equal(r.manifest.workerTests, null, "no transcript, so no invented number");
  assert.deepEqual(Object.keys(reportView(r.manifest).time), ["seconds"]);
});

test("steps add up to the whole job, and one entered twice is one line", () => {
  let now = 0;
  const clock = createStepClock({ now: () => now });
  now = 1000; clock.start("worker");
  now = 5000; clock.start("review checks");
  now = 6000; clock.start("commit");
  now = 6500; clock.start("review checks");
  now = 8000;
  assert.deepEqual(clock.summary(), [{ step: "setup", seconds: 1 }, { step: "worker", seconds: 4 }, { step: "review checks", seconds: 2.5 }, { step: "commit", seconds: 0.5 }]);
});

test("runs land on their own job's clock, and outside a job on none", async () => {
  const a = createStepClock(), b = createStepClock();
  const go = (clock, name) => withStepClock(clock, async () => { await new Promise((r) => setTimeout(r, 5)); recordRun({ name, status: "pass", elapsedMs: 3000, waitedMs: 20000 }); });
  await Promise.all([go(a, "one"), go(b, "two")]);
  recordRun({ name: "nobody's", status: "pass", elapsedMs: 1 });
  assert.deepEqual([a, b].map((c) => c.summary()[0].runs), [[{ name: "one", status: "pass", seconds: 3, waitedSeconds: 20, commands: [] }], [{ name: "two", status: "pass", seconds: 3, waitedSeconds: 20, commands: [] }]]);
});

const call = (at, id, args) => ({ at, event: { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "sandbox_exec", arguments: args }] } } });
const reply = (at, toolCallId, details) => ({ at, event: { type: "message", message: { role: "toolResult", toolCallId, details, content: [] } } });

test("a nom's own test runs are timed, backgrounded and unfinished ones included", () => {
  const FULL = 'python3 -m pytest lambda/tests/ -k "gx or fixture" -q';
  const commands = timedCommands([
    call(0, "1", { command: "rg pricing src" }), reply(90, "1", { status: "completed", durationMs: 80, exitCode: 0 }),
    call(1000, "2", { command: "python3 -m pytest tests/test_a.py -q" }), reply(4000, "2", { status: "completed", durationMs: 2900, exitCode: 1 }),
    // Goes to the background after 120s, then is polled until it ends.
    call(10000, "3", { command: `export A=1; ${FULL}` }), reply(130000, "3", { status: "running", sessionId: "s1" }),
    call(140000, "4", { action: "poll", sessionId: "s1" }), reply(140010, "4", { status: "running", sessionId: "s1" }),
    call(205000, "5", { action: "poll", sessionId: "s1" }), reply(205000, "5", { status: "completed", sessionId: "s1", exitCode: 0 }),
    call(300000, "6", { command: "npx vitest run" }),
    { at: 1, event: null }, { at: 2, event: { type: "custom" } },
  ]);
  assert.deepEqual(commands.map((c) => [c.ms, c.exitCode]), [[80, 0], [2900, 1], [195000, 0], [null, null]]);
  const tests = workerTestRuns(commands, { profileCommands: [FULL, "npx tsc --noEmit"] });
  assert.deepEqual([tests.count, tests.seconds, tests.profileCommandRuns], [3, 197.9, 1]);
  assert.equal(tests.runs[0].profileCommand, true);
  assert.equal(tests.runs[0].seconds, 195);
  assert.deepEqual(workerTestRuns([]), { count: 0, seconds: 0, profileCommandRuns: 0, runs: [] });
});
