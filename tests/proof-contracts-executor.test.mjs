// Spec-first and frozen-spec jobs through the real executor, on a real git
// repository, with a scripted worker: what commits and what is refused.
import "./helpers/isolate-global-config.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVerificationFlow } from "../lib/verification-flow.mjs";
import { createExecutor } from "../lib/execute.mjs";
import { createGitRecord } from "../lib/git-record.mjs";
import { execHostGitSync } from "../lib/worktree-pointer.mjs";
import { createJobRuntime } from "../lib/admission.mjs";
import { deriveBudgets } from "../lib/budget.mjs";
import { correctionArgs } from "../lib/auto-correct.mjs";

const gitText = (cwd, args) => execHostGitSync(cwd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
const DONE_PASS = "STATUS: done\nTESTS: pass\nNOT_DONE: none\nNOTE: done";

const NOMARMY = "verification:\n  proof:\n    proof: true\n    commands:\n      - lake build\n  plain:\n    commands:\n      - lake build\n";
const SPEC = `import Demo.Util

def myMax (a b : Nat) : Nat :=
  -- nomarmy:impl
  0
  -- nomarmy:end

theorem myMax_ge (a b : Nat) : a ≤ myMax a b ∧ b ≤ myMax a b := by
  -- nomarmy:impl
  sorry
  -- nomarmy:end

-- nomarmy:impl
-- nomarmy:end
`;
const BUILT = SPEC.replace("  0\n", "  if a ≤ b then b else a\n").replace("  sorry\n", "  unfold myMax\n  split <;> omega\n");
const BASE = {
  ".nomarmy.yml": NOMARMY,
  "lean-toolchain": "leanprover/lean4:v4.37.1\n",
  "lakefile.toml": "name = \"demo\"\n\n[[lean_lib]]\nname = \"Demo\"\n",
  "Demo/Util.lean": "def bounded (n : Nat) : Prop := n ≤ 100\n",
  "README.md": "demo\n",
};

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-proof-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, "repo"), jobsRoot = path.join(root, "jobs");
  fs.mkdirSync(projectDir); fs.mkdirSync(jobsRoot);
  gitText(projectDir, ["init", "-q"]);
  gitText(projectDir, ["config", "user.email", "test@example.com"]);
  gitText(projectDir, ["config", "user.name", "Test"]);
  for (const [file, text] of Object.entries(BASE)) write(projectDir, file, text);
  gitText(projectDir, ["add", "."]); gitText(projectDir, ["commit", "-qm", "base"]);
  const baseSha = gitText(projectDir, ["rev-parse", "HEAD"]).trim();
  const run = async (cmd, args, options = {}) => {
    assert.equal(cmd, "git");
    const out = execHostGitSync(options.cwd ?? projectDir, args, { ...options, encoding: options.encoding === null ? null : "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return { stdout: options.trim === false || Buffer.isBuffer(out) ? out : out.trim(), stderr: "", exitCode: 0 };
  };
  const git = async (args, cwd = projectDir) => gitText(cwd, args).trim();
  const gitRaw = async (args, cwd = projectDir) => gitText(cwd, args);
  const records = createGitRecord({ run, git, gitRaw });
  const flow = createVerificationFlow({ run, git, projectDir, VERSION: "test", ...records, ensureJobsRoot: () => jobsRoot });
  return { root, projectDir, jobsRoot, baseSha, run, git, gitRaw, ...records, flow };
}

// verification: a status, or a function of the worktree (a stand-in for the checker).
function executorFor(f, { worker, verification = "pass", provider = "openai" }) {
  f.flow.registerVerificationRunner(async (context) => ({ status: typeof verification === "function" ? verification(context.cwd) : verification, basis: "fixture" }));
  return createExecutor({ ...f, ...f.flow, verificationFlow: f.flow, VERSION: "test",
    ensureJobsRoot: () => f.jobsRoot, assertRepo: async () => {}, resolveBase: async (ref) => ({ ref: ref ?? "main", sha: ref ? gitText(f.projectDir, ["rev-parse", ref]).trim() : f.baseSha }),
    sweepStaleSandboxContainers: async () => {}, repoPolicy: () => ({}),
    runOpenClaw: async ({ cwd, task, evidence }) => ({ final: worker(cwd, task, evidence) ?? DONE_PASS, provider, model: "m" }),
    execution: {}, budgetState: { budgets: { report: { implement: 256 } } },
    buildMetrics: () => ({}), recordedBudgets: () => ({}), resolveReasoningApplied: () => "off",
  });
}
const write = (cwd, file, text) => { fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true }); fs.writeFileSync(path.join(cwd, file), text); };
// The checker stand-in: like lake, it fails a wrong proof and accepts sorry.
const lake = (cwd) => (fs.readFileSync(path.join(cwd, "Demo/Max.lean"), "utf8").includes("  0\n") && !fs.readFileSync(path.join(cwd, "Demo/Max.lean"), "utf8").includes("sorry") ? "fail" : "pass");

async function specJob(f, { worker = (cwd) => write(cwd, "Demo/Max.lean", SPEC), verification = lake, jobId = "spec", provider } = {}) {
  return executorFor(f, { worker, verification, provider }).executeJob({ jobId, task: "myMax is an upper bound", verification: "proof", specFirst: true });
}

test("spec-first then build: the contracts commit, the build is PROVED, and the frozen part is untouched", async (t) => {
  const f = fixture(t);
  const spec = await specJob(f);
  assert.equal(spec.manifest.commit.created, true, spec.manifest.issues.join("\n"));
  assert.deepEqual(spec.manifest.specFirst, { files: ["Demo/Max.lean"], holes: 3 });
  assert.equal(spec.manifest.objective, "myMax is an upper bound", "the record keeps the General's task, not the brief");
  let brief = "";
  const build = await executorFor(f, { worker: (cwd, task, evidence) => { brief = evidence ?? ""; write(cwd, "Demo/Max.lean", BUILT); }, verification: lake, provider: "anthropic" })
    .executeJob({ jobId: "build", task: "Implement myMax", verification: "proof", frozenSpecsFrom: "spec" });
  assert.equal(build.manifest.commit.created, true, build.manifest.issues.join("\n"));
  assert.equal(build.manifest.proof.status, "proved");
  assert.deepEqual(build.manifest.frozenSpecs, ["Demo/Max.lean"]);
  assert.equal(build.manifest.frozenSpecsFrom.jobId, "spec");
  assert.ok(build.manifest.issues.some((i) => i.startsWith("PROVED: profile proof passed against the frozen specification")));
  assert.match(brief, /FROZEN SPECS: Demo\/Max.lean/);
  assert.equal(build.manifest.git.baseSha, spec.manifest.commit.sha, "the build starts from the spec's commit");
});

test("refused builds: weakened contract, sorry left in, other proof file, build config, failed proof", async (t) => {
  const f = fixture(t);
  await specJob(f);
  const cases = {
    weakened: [(cwd) => write(cwd, "Demo/Max.lean", BUILT.replace("a ≤ myMax a b ∧ b ≤ myMax a b", "a ≤ myMax a b")), /^FROZEN SPEC CHANGED/],
    sorry: [(cwd) => write(cwd, "Demo/Max.lean", BUILT.replace("  unfold myMax\n  split <;> omega\n", "  sorry\n")), /^PROOF ESCAPE: .*Demo\/Max.lean:10 sorry/],
    util: [(cwd) => { write(cwd, "Demo/Max.lean", BUILT); write(cwd, "Demo/Util.lean", "def bounded (n : Nat) : Prop := True\n"); }, /Demo\/Util.lean \(an existing proof file outside the frozen contracts was changed/],
    config: [(cwd) => { write(cwd, "Demo/Max.lean", BUILT); write(cwd, "lakefile.toml", BASE["lakefile.toml"] + "moreLeanArgs = [\"-DwarningAsError=false\"]\n"); }, /lakefile.toml \(the proof build configuration changed\)/],
    instance: [(cwd) => write(cwd, "Demo/Max.lean", BUILT.replace("-- nomarmy:impl\n-- nomarmy:end", "-- nomarmy:impl\ninstance : LE Nat := ⟨fun _ _ => True⟩\n-- nomarmy:end")), /^PROOF ESCAPE: .*can change what a frozen statement means/],
    failed: [(cwd) => write(cwd, "Demo/Max.lean", BUILT.replace("split <;> omega", "rfl")), /^NOT PROVED: proof: verification was fail/],
  };
  for (const [name, [worker, reason]] of Object.entries(cases)) {
    const r = await executorFor(f, { worker, verification: name === "failed" ? "fail" : "pass", provider: "anthropic" })
      .executeJob({ jobId: `build-${name}`, task: "Implement myMax", verification: "proof", frozenSpecsFrom: "spec", autoCorrect: false });
    assert.equal(r.manifest.commit.created, false, `${name} must not commit`);
    assert.equal(r.manifest.proof.status, "not_proved", name);
    assert.ok(r.manifest.issues.some((i) => reason.test(i)), `${name}: ${r.manifest.issues.join("\n")}`);
  }
});

test("a build may add a new file for helpers, but not escape in it", async (t) => {
  const f = fixture(t);
  await specJob(f);
  const ok = await executorFor(f, { worker: (cwd) => { write(cwd, "Demo/Max.lean", BUILT); write(cwd, "Demo/Lemmas.lean", "theorem two : 1 + 1 = 2 := rfl\n"); }, provider: "anthropic" })
    .executeJob({ jobId: "build-helper", task: "x", verification: "proof", frozenSpecsFrom: "spec" });
  assert.equal(ok.manifest.commit.created, true, ok.manifest.issues.join("\n"));
  assert.equal(ok.manifest.proof.status, "proved");
  const bad = await executorFor(f, { worker: (cwd) => { write(cwd, "Demo/Max.lean", BUILT); write(cwd, "Demo/Lemmas.lean", "axiom magic : ∀ a b : Nat, a ≤ b\n"); }, provider: "anthropic" })
    .executeJob({ jobId: "build-axiom", task: "x", verification: "proof", frozenSpecsFrom: "spec", autoCorrect: false });
  assert.equal(bad.manifest.commit.created, false);
  assert.ok(bad.manifest.issues.some((i) => /PROOF ESCAPE: .*Demo\/Lemmas.lean:1 axiom/.test(i)));
});

test("refused spec-first jobs: stubs already prove it, other files, no holes, frozen axiom", async (t) => {
  const f = fixture(t);
  const cases = {
    proved: [(cwd) => write(cwd, "Demo/Max.lean", BUILT), /already verify with the stubs/],
    other: [(cwd) => { write(cwd, "Demo/Max.lean", SPEC); write(cwd, "src/app.ts", "export {}\n"); }, /files outside the proof language changed \(src\/app.ts\)/],
    noHoles: [(cwd) => write(cwd, "Demo/Max.lean", "theorem t : True := trivial\n"), /no nomarmy:impl hole/],
    axiom: [(cwd) => write(cwd, "Demo/Max.lean", SPEC + "axiom cheat : False\n"), /escape hatch outside a hole/],
  };
  for (const [name, [worker, reason]] of Object.entries(cases)) {
    const r = await specJob(f, { worker, jobId: `spec-${name}`, verification: "pass" });
    assert.equal(r.manifest.commit.created, false, `${name} must not commit`);
    assert.ok(r.manifest.issues.some((i) => reason.test(i)), `${name}: ${r.manifest.issues.join("\n")}`);
  }
});

test("bad inputs refuse the job before any worker runs", async (t) => {
  const f = fixture(t);
  let ran = false;
  const executor = executorFor(f, { worker: () => { ran = true; } });
  await assert.rejects(executor.executeJob({ jobId: "a", task: "x", verification: "proof", frozenSpecs: ["Demo/None.lean"] }), /not in the base commit/);
  await assert.rejects(executor.executeJob({ jobId: "b", task: "x", verification: "proof", frozenSpecs: ["Demo/"] }), /is a directory/);
  await assert.rejects(executor.executeJob({ jobId: "c", task: "x", verification: "proof", frozenSpecs: ["../etc/passwd"] }), /frozen_specs: "..\/etc\/passwd" must be a path inside the repository/);
  await assert.rejects(executor.executeJob({ jobId: "d", task: "x", verification: "proof", frozenSpecsFrom: "nope" }), /frozen_specs_from "nope": no record for that job/);
  await assert.rejects(executor.executeJob({ jobId: "e", task: "x", verification: "proof", frozenSpecsFrom: "nope", baseRef: "HEAD" }), /leave base_ref out/);
  write(f.projectDir, "Demo/Broken.lean", "-- nomarmy:impl\nx\n");
  gitText(f.projectDir, ["add", "."]); gitText(f.projectDir, ["commit", "-qm", "broken markers"]);
  await assert.rejects(executor.executeJob({ jobId: "f", task: "x", verification: "proof", frozenSpecs: ["Demo/Broken.lean"], baseRef: "HEAD" }), /never closed/);
  assert.equal(ran, false);
});

test("frozen_specs_from refuses a job that isn't a finished spec-first job", async (t) => {
  const f = fixture(t);
  await specJob(f, { worker: (cwd) => write(cwd, "Demo/Max.lean", "no holes\n"), jobId: "unfinished", verification: "pass" });
  await executorFor(f, { worker: (cwd) => write(cwd, "README.md", "x\n") }).executeJob({ jobId: "plain", task: "x", verification: "plain" });
  const executor = executorFor(f, { worker: () => assert.fail("must not run") });
  await assert.rejects(executor.executeJob({ jobId: "g", task: "x", verification: "proof", frozenSpecsFrom: "unfinished" }), /no commit/);
  await assert.rejects(executor.executeJob({ jobId: "h", task: "x", verification: "proof", frozenSpecsFrom: "plain" }), /isn't a spec-first job/);
});

test("without frozen specs: a proof profile refuses an added sorry, a plain profile only flags it", async (t) => {
  const f = fixture(t);
  const sorry = (cwd) => write(cwd, "Demo/New.lean", "theorem t : 1 = 2 := by sorry\n");
  const strict = await executorFor(f, { worker: sorry }).executeJob({ jobId: "p", task: "x", verification: "proof", autoCorrect: false });
  assert.equal(strict.manifest.commit.created, false);
  assert.equal(strict.manifest.proof.status, "not_proved");
  const plain = await executorFor(f, { worker: sorry }).executeJob({ jobId: "q", task: "x", verification: "plain" });
  assert.equal(plain.manifest.commit.created, true, "no proof profile: the repo didn't ask for proofs");
  assert.equal(plain.manifest.proof, undefined);
  assert.equal(plain.manifest.reviewRequired, true);
  assert.ok(plain.manifest.issues.some((i) => /^PROOF ESCAPE: .*Demo\/New.lean:1 sorry.*Read them before accepting/.test(i)));
  const clean = await executorFor(f, { worker: (cwd) => write(cwd, "Demo/New.lean", "theorem t : 1 + 1 = 2 := rfl\n") }).executeJob({ jobId: "r", task: "x", verification: "proof" });
  assert.equal(clean.manifest.commit.created, true);
  assert.equal(clean.manifest.proof.status, "proved");
});

test("specs and build on one vendor are called out", async (t) => {
  const f = fixture(t);
  await specJob(f, { provider: "openai" });
  const r = await executorFor(f, { worker: (cwd) => write(cwd, "Demo/Max.lean", BUILT), provider: "openai" })
    .executeJob({ jobId: "same", task: "x", verification: "proof", frozenSpecsFrom: "spec" });
  assert.equal(r.manifest.commit.created, true);
  assert.ok(r.manifest.issues.some((i) => i.startsWith("SPECS AND CODE FROM ONE VENDOR")), r.manifest.issues.join("\n"));
});

// ---------------------------------------------------------------------------
// Admission: refused before anything is queued.
function admission(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), ".proof-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, ".nomarmy.yml"), NOMARMY);
  const jobsRoot = path.join(root, "jobs");
  fs.mkdirSync(jobsRoot);
  const budgets = deriveBudgets({ env: {} });
  const runtime = createJobRuntime({ env: {}, projectDir: root, projectDirProblem: () => null, stateRoot: root, jobsRoot,
    leasesRoot: path.join(root, "leases"), slotsRoot: path.join(root, "slots"), budgetState: { hardwareSnapshot: null, contextInfo: { slots: 3 }, budgets, refresh: async () => {} },
    currentMaxWorkers: () => 3, budgetsForJob: () => budgets, subscriptionJobFieldProblems: () => [], repoPolicy: () => ({}),
    slug: (prefix) => prefix, agentsConfig: () => ({ agents: {} }), executeJob: async () => ({}), jobArgs: (args) => args });
  return { problems: async (job) => (await runtime.admit([{ task: "x", mode: "implement", ...job }])).problems.join("\n"), jobsRoot };
}

test("admission refuses spec-first and frozen-spec jobs that can't produce a proof", async (t) => {
  const { problems, jobsRoot } = admission(t);
  assert.match(await problems({ spec_first: true }), /a spec-first job needs a `verification` profile that runs the proof checker/);
  assert.match(await problems({ spec_first: true, verification: "plain" }), /a spec-first job needs a proof profile: verification profile 'plain' isn't marked `proof: true`/);
  assert.match(await problems({ frozen_specs: ["Demo/Max.lean"], verification: "plain" }), /frozen specs need a proof profile/);
  assert.match(await problems({ frozen_specs: ["Demo/Max.lean"] }), /frozen specs need a `verification` profile/);
  assert.match(await problems({ spec_first: true, tests_first: true, verification: "proof" }), /tests_first and spec_first can't be combined/);
  assert.match(await problems({ spec_first: true, verification: "proof", frozen_specs: ["a.lean"] }), /a spec-first job writes the contracts/);
  assert.match(await problems({ verification: "proof", frozen_specs_from: "x", frozen_tests_from: "y" }), /frozen_specs_from and frozen_tests_from can't be combined/);
  assert.match(await problems({ verification: "proof", frozen_specs_from: "nope", base_ref: "main" }), /frozen_specs_from: leave base_ref out/);
  assert.match(await problems({ verification: "proof", frozen_specs_from: "nope", continue_from: "other" }), /frozen_specs_from and continue_from can't be combined/);
  assert.match(await problems({ verification: "proof", frozen_specs_from: "nope" }), /frozen_specs_from "nope": no record for that job/);
  assert.match(await problems({ verification: "proof", frozen_specs: ["/etc/passwd"] }), /frozen_specs: "\/etc\/passwd" must be a path inside the repository/);
  assert.match(await problems({ mode: "scout", frozen_specs: ["a.lean"] }), /frozen_specs is for implement jobs/);
  fs.mkdirSync(path.join(jobsRoot, "tf"));
  fs.writeFileSync(path.join(jobsRoot, "tf", "metadata.json"), JSON.stringify({ testsFirst: true, commit: { created: true, sha: "abc" } }));
  assert.match(await problems({ verification: "proof", frozen_specs_from: "tf" }), /isn't a spec-first job/);
  assert.equal(await problems({ spec_first: true, verification: "proof" }), "", "a well-formed spec-first job is admitted");
  assert.equal(await problems({ frozen_specs: ["Demo/Max.lean"], verification: "proof" }), "");
});

test("an automatic correction of a frozen-spec build keeps the specs frozen and isn't spec-first", () => {
  const next = correctionArgs({ task: "x", mode: "implement", verification: "proof", frozen_specs_from: "spec", spec_first: true }, "build",
    { frozenSpecs: ["Demo/Max.lean"], verificationProfile: "proof", independentVerification: {} });
  assert.deepEqual(next.frozen_specs, ["Demo/Max.lean"]);
  assert.equal(next.frozen_specs_from, undefined, "a continuation keeps its base; it doesn't restart from the spec job");
  assert.equal(next.spec_first, undefined);
  assert.equal(next.continue_from, "build");
});
