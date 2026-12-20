// The revert check and mutation testing count a failing run as "a test caught
// it" only when a test failed on what the code does.
import "./helpers/isolate-global-config.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { attributeFailures, failureContexts, revertVerdict, settleWeakRegression } from "../lib/failure-attribution.mjs";
import { verificationEvidence } from "../lib/base-verification.mjs";
import { runMutants } from "../lib/mutation.mjs";
import { createVerificationFlow } from "../lib/verification-flow.mjs";
import { createExecutor } from "../lib/execute.mjs";
import { createGitRecord } from "../lib/git-record.mjs";
import { execHostGitSync } from "../lib/worktree-pointer.mjs";

const ev = (failures, format = "pytest") => ({ complete: true, format, failures: failures.map(([id, reason = "", context = ""]) => ({ id, reason, context })) });

test("a failed assertion is behavioral; a missing module, a broken import or a file that didn't load is not", () => {
  assert.equal(attributeFailures(ev([["t::a", "AssertionError: assert 3 == 4"]])).kind, "behavioral");
  assert.equal(attributeFailures(ev([["t::a", "assert 91 == 101"]])).kind, "behavioral");
  for (const reason of ["ModuleNotFoundError: No module named 'pricing'", "ImportError: cannot import name 'discount' from 'pricing'",
    "AttributeError: module 'pricing' has no attribute 'discount'", "NameError: name 'discount' is not defined",
    "SyntaxError: invalid syntax", "TypeError: pricing.discount is not a function"]) {
    assert.equal(attributeFailures(ev([["t::a", reason]])).kind, "missing", reason);
  }
  // node:test names a test file that failed to load by its path.
  assert.equal(attributeFailures(ev([["tests/pricing.test.mjs", ""]], "node")).kind, "missing");
  assert.equal(attributeFailures(ev([["/workspace/tests/pricing.test.mjs", "Error [ERR_MODULE_NOT_FOUND]"]], "node")).kind, "missing");
  // A test NAMED like a file but with spaces is still a test.
  assert.equal(attributeFailures(ev([["reads config.js", "AssertionError [ERR_ASSERTION]: Expected 1"]], "node")).kind, "behavioral");
  // One real failure among load failures is enough.
  assert.equal(attributeFailures(ev([["t::a", "ModuleNotFoundError"], ["t::b", "assert 1 == 2"]])).kind, "behavioral");
  // Nothing to explain, or nothing itemized: unattributed, never behavioral.
  assert.equal(attributeFailures(ev([["t::a", ""]])).kind, "unattributed");
  assert.equal(attributeFailures(null).kind, "unattributed");
  assert.equal(attributeFailures({ complete: false, failures: [] }).kind, "unattributed");
  // `only` limits it to new failures.
  assert.equal(attributeFailures(ev([["t::old", "assert 1 == 2"], ["t::new", "ModuleNotFoundError"]]), { only: new Set(["t::new"]) }).kind, "missing");
});

test("the error lines under a node spec failure are its context", () => {
  const out = `✔ adds (0.2ms)
✖ discounts members (1.1ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  101 !== 91
✖ tests/other.test.mjs (40ms)
  Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/workspace/lib/other.mjs'
ℹ tests 3
ℹ pass 1
ℹ fail 2
`;
  const c = failureContexts(out, ["discounts members", "tests/other.test.mjs"]);
  assert.match(c["discounts members"], /AssertionError/);
  assert.doesNotMatch(c["discounts members"], /Cannot find module/, "stops at the next failure");
  const evidence = verificationEvidence([{ command: "node --test", started: true, exitCode: 1, stdout: out, stderr: "", truncated: {} }]);
  assert.equal(evidence.format, "node");
  const a = attributeFailures(evidence);
  assert.deepEqual([a.kind, a.behavioral, a.missing], ["behavioral", ["discounts members"], ["tests/other.test.mjs"]]);
});

test("verdicts: assertion caught, weak, and settled by planted mistakes", () => {
  assert.equal(revertVerdict(attributeFailures(ev([["t::a", "assert 1 == 2"]]))).attribution, "assertion");
  const weak = revertVerdict(attributeFailures(ev([["t::a", "ModuleNotFoundError"]])));
  assert.deepEqual([weak.status, weak.weak, weak.attribution], ["pass", true, "missing-code"]);
  assert.equal(revertVerdict(attributeFailures(null)).attribution, "unattributed");
  const killed = settleWeakRegression(weak, { tried: 3, killed: 1, survived: [{}, {}] });
  assert.deepEqual([killed.status, killed.weak, killed.attribution], ["pass", false, "mutant"]);
  const survived = settleWeakRegression(weak, { tried: 3, killed: 0, survived: [{ path: "a.py", line: 2, from: ">", to: ">=" }, {}, {}] });
  assert.equal(survived.status, "fail");
  assert.match(survived.reason, /all 3 small mistakes .* still passed: no test checks what the changed lines do \(a.py:2 > -> >=/);
  // One survivor alone, or nothing conclusive: still weak, not refused.
  assert.deepEqual([settleWeakRegression(weak, { tried: 1, killed: 0, survived: [{}] }).status, settleWeakRegression(weak, { tried: 1, killed: 0, survived: [{}] }).weak], ["pass", true]);
  assert.equal(settleWeakRegression(weak, { tried: 0, killed: 0, survived: [] }).weak, true);
  assert.equal(settleWeakRegression(weak, null).weak, true);
  const strong = revertVerdict(attributeFailures(ev([["t::a", "assert 1 == 2"]])));
  assert.equal(settleWeakRegression(strong, { tried: 3, killed: 0, survived: [{}, {}, {}] }), strong, "a strong result is left alone");
});

test("a mutant that breaks loading is inconclusive, not killed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-attr-"));
  try {
    fs.writeFileSync(path.join(root, "a.py"), "x = 1\n");
    const m = { path: "a.py", full: path.join(root, "a.py"), line: 1, from: "1", to: "2", mutated: "x = 2\n" };
    const run = (failureEvidence) => runMutants({ mutants: [m], root, verify: async () => ({ status: "fail", failureEvidence }) });
    assert.deepEqual((({ killed, inconclusive }) => [killed, inconclusive])(await run(ev([["t::a", "SyntaxError: bad"]]))), [0, 1]);
    assert.deepEqual((({ killed, inconclusive }) => [killed, inconclusive])(await run(ev([["t::a", "assert 2 == 1"]]))), [1, 0]);
    const unknown = await run(null);
    assert.deepEqual([unknown.killed, unknown.unattributed], [1, 1], "unparseable output still counts, marked unattributed");
    assert.equal(fs.readFileSync(m.full, "utf8"), "x = 1\n");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// Whole jobs: a new module and its test, through the real executor.
const gitText = (cwd, args) => execHostGitSync(cwd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
const DONE = "STATUS: done\nTESTS: pass\nNOT_DONE: none\nNOTE: done";
const CODE = "def discount(total, members):\n    if members >= 10 and total > 100:\n        return total - total // 10\n    return total\n";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-revert-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, "repo"), jobsRoot = path.join(root, "jobs");
  fs.mkdirSync(projectDir); fs.mkdirSync(jobsRoot);
  gitText(projectDir, ["init", "-q"]); gitText(projectDir, ["config", "user.email", "t@example.com"]); gitText(projectDir, ["config", "user.name", "T"]);
  fs.writeFileSync(path.join(projectDir, ".nomarmy.yml"), "verification:\n  quick:\n    commands:\n      - pytest\n");
  fs.writeFileSync(path.join(projectDir, "README.md"), "x\n");
  gitText(projectDir, ["add", "."]); gitText(projectDir, ["commit", "-qm", "base"]);
  const baseSha = gitText(projectDir, ["rev-parse", "HEAD"]).trim();
  const run = async (cmd, args, options = {}) => {
    const out = execHostGitSync(options.cwd ?? projectDir, args, { ...options, encoding: options.encoding === null ? null : "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return { stdout: options.trim === false || Buffer.isBuffer(out) ? out : out.trim(), stderr: "", exitCode: 0 };
  };
  const git = async (args, cwd = projectDir) => gitText(cwd, args).trim();
  const gitRaw = async (args, cwd = projectDir) => gitText(cwd, args);
  const records = createGitRecord({ run, git, gitRaw });
  const flow = createVerificationFlow({ run, git, projectDir, VERSION: "test", ...records, ensureJobsRoot: () => jobsRoot });
  return { projectDir, jobsRoot, baseSha, run, git, gitRaw, ...records, flow };
}

// The "test suite": how a test that imports pricing.py fails, given the file.
function runner(tests) {
  return async ({ cwd }) => {
    const file = path.join(cwd, "pricing.py");
    const failed = (reason) => ({ status: "fail", basis: "fixture", environment: { image: "i", fingerprint: "f" },
      failureEvidence: { complete: true, format: "pytest", failures: [{ id: "tests/test_pricing.py::test_discount", reason, context: "" }] } });
    if (!fs.existsSync(file)) return tests === "opaque" ? { status: "fail", basis: "fixture" } : failed("ModuleNotFoundError: No module named 'pricing'");
    const text = fs.readFileSync(file, "utf8");
    if (tests === "asserts" && text !== CODE) return failed("assert 101 == 91");
    return { status: "pass", basis: "fixture" };
  };
}

function job(f, tests, code = CODE) {
  f.flow.registerVerificationRunner(runner(tests));
  return createExecutor({ ...f, ...f.flow, verificationFlow: f.flow, VERSION: "test", ensureJobsRoot: () => f.jobsRoot, assertRepo: async () => {},
    resolveBase: async () => ({ ref: "main", sha: f.baseSha }), sweepStaleSandboxContainers: async () => {}, repoPolicy: () => ({}),
    runOpenClaw: async ({ cwd }) => { fs.writeFileSync(path.join(cwd, "pricing.py"), code); fs.mkdirSync(path.join(cwd, "tests"), { recursive: true }); fs.writeFileSync(path.join(cwd, "tests/test_pricing.py"), "from pricing import discount\n\ndef test_discount():\n    discount(1, 1)\n"); return { final: DONE, provider: "openai", model: "m" }; },
    execution: {}, budgetState: { budgets: { report: { implement: 256 } } }, buildMetrics: () => ({}), recordedBudgets: () => ({}), resolveReasoningApplied: () => "off",
  }).executeJob({ jobId: `job-${tests}`, task: "Add a member discount", verification: "quick", verifyRegression: true, autoCorrect: false });
}

test("a new module whose test only imports it: planted mistakes all pass, so the job is refused", async (t) => {
  const r = await job(fixture(t), "imports");
  assert.equal(r.manifest.commit.created, false);
  assert.equal(r.manifest.regressionCheck.status, "fail");
  assert.equal(r.manifest.regressionCheck.attribution, "mutant");
  assert.match(r.manifest.regressionCheck.reason, /could no longer load or reach the code.*still passed: no test checks what the changed lines do/);
});

test("a new module whose test asserts what it does: a planted mistake fails it, so the job commits", async (t) => {
  const r = await job(fixture(t), "asserts");
  assert.equal(r.manifest.commit.created, true, r.manifest.issues.join("\n"));
  assert.equal(r.manifest.regressionCheck.status, "pass");
  assert.equal(r.manifest.regressionCheck.attribution, "mutant");
  assert.ok(!r.manifest.issues.some((i) => i.startsWith("REGRESSION EVIDENCE WEAK")));
});

test("output nobody can itemize: planted mistakes decide; nothing conclusive is flagged, not hidden", async (t) => {
  const r = await job(fixture(t), "opaque");
  // The opaque suite still passes every mutant, so this is refused too.
  assert.equal(r.manifest.commit.created, false);
  assert.match(r.manifest.regressionCheck.reason, /couldn't be itemized.*still passed/);
});

test("nothing in the change can be mutated: the weak result commits, flagged for review", async (t) => {
  const r = await job(fixture(t), "imports", "def label():\n    return \"member\"\n");
  assert.equal(r.manifest.commit.created, true, r.manifest.issues.join("\n"));
  assert.equal(r.manifest.reviewRequired, true);
  assert.equal(r.manifest.regressionCheck.weak, true);
  assert.ok(r.manifest.issues.some((i) => /^REGRESSION EVIDENCE WEAK: reverting the production change failed only because the tests could no longer load/.test(i)), r.manifest.issues.join("\n"));
});

// Shapes taken from real Senti revert runs (rayson-senti fc294e394, 35f010c9b).
test("pytest's default report: parametrized ids with spaces, long tracebacks, application errors in captured output", async () => {
  const { verificationEvidence, parseTestFailures } = await import("../lib/base-verification.mjs");
  const id1 = "lambda/tests/test_focus.py::test_series[bar_chart-SELECT region, SUM(amount) AS revenue FROM t GROUP BY region-1]";
  const id2 = "lambda/tests/test_focus.py::test_exact_decimal_boundaries[above-100-1000-99.9999999999999999999999-fine]";
  const id3 = "lambda/tests/test_vpn.py::TestGate::test_shared_routes_refuse[POST-reset-leaf]";
  const frames = Array.from({ length: 30 }, (_, i) => `    line_${i} = call()`).join("\n");
  const output = [
    "FFF.                                                                     [100%]",
    "=================================== FAILURES ===================================",
    `___ test_series[bar_chart-SELECT region, SUM(amount) AS revenue FROM t GROUP BY region-1] ___`,
    frames,
    "E       KeyError: 'focusPoints'",
    "lambda/tests/test_focus.py:40: KeyError",
    "_ test_exact_decimal_boundaries[above-100-1000-99.9999999999999999999999-fine] _",
    frames,
    "_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _",
    frames,
    "E       assert 'watch' == 'fine'",
    "___________ TestGate.test_shared_routes_refuse[POST-reset-leaf] ____________",
    "E       assert 500 == 403",
    "lambda/tests/test_vpn.py:141: AssertionError",
    "----------------------------- Captured stdout call -----------------------------",
    "Error in platform_settings handler: No membership lookup on shared stacks",
    "ERROR    root:handler.py:12 2 errors found in settings",
    "=========================== short test summary info ============================",
    `FAILED ${id1}`,
    `FAILED ${id2}`,
    `FAILED ${id3} - assert 500 == 403`,
    "3 failed, 1 passed, 1 warning in 2.10s",
  ].join("\n");
  const parsed = parseTestFailures(output);
  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.failures.map((f) => f.id).sort(), [id1, id2, id3].sort());
  const evidence = verificationEvidence([{ command: "pytest", started: true, timedOut: false, exitCode: 1, stdout: output, stderr: "" }]);
  const attribution = attributeFailures(evidence);
  assert.equal(attribution.kind, "behavioral");
  assert.deepEqual(attribution.behavioral.slice().sort(), [id1, id2, id3].sort());
  assert.match(evidence.failures.find((f) => f.id === id1).context, /KeyError: 'focusPoints'/);
  // The runner's own errors still make the output uncountable.
  for (const runnerError of ["ERROR lambda/tests/test_focus.py - ModuleNotFoundError: No module named 'brief_focus'", "3 failed, 1 passed, 1 error in 2.10s",
    "____ ERROR collecting lambda/tests/test_focus.py ____", "INTERNALERROR> Traceback"]) {
    assert.equal(parseTestFailures(`${output}\n${runnerError}`).complete, false, runnerError);
  }
});
