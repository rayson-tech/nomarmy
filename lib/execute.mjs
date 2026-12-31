import { processErrorSummary, workerErrorLine } from "./process-error.mjs";
import { recordReviewEvidence } from "./trust-learning.mjs";
import { checkJobContracts, changedContractWeakening, touchesAcceptance } from "./acceptance-impact.mjs";
import { invalidContractLines, loadContracts, loadContractsAtCommit } from "./acceptance.mjs";
import { reclaimSandboxOwnership, worktreeRemovalHint } from "./sandbox-ownership.mjs";
import { addJobWorktree } from "./worktree-setup.mjs";
import { jobAcceptanceProposals } from "./acceptance-fill.mjs";
import { readWorktreeFile, writeWorktreeFile } from "./worktree-write.mjs";
import { writeStatus, shouldRetryTransientAbort, shouldAttemptScoutRecovery, readStopRequest } from "./openclaw-run.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { vmRestartIssue } from "./podman-health.mjs";
import { measureReads } from "./job-budgets.mjs";
import { coordinatorCommitMessage, worktreePointerState } from "./git-record.mjs";
import { assertWorktreePointer, assertRegisteredWorktree, registerJobWorktree, registerJobsRoot, sealWorktree, execHostGitSync } from "./worktree-pointer.mjs";
import { parseScoutReport, verifyCitations, resolveScoutOutcome, renderScoutReport, isScoutReportUnusable, scoutReportRecoveryPrompt } from "./scout.mjs";
import { parseDecomposeReport, buildDecomposeFindings, resolveDecomposeOutcome, checkDecompositionOverlap, renderDecomposeReport } from "./decompose.mjs";
import { deriveTimeBudget } from "./budget.mjs";
import { continuationStakes, continuationProblem, continuationBase, snapshotRetainedWork, applyRetainedWork, continuationNote } from "./continue-from.mjs";
import { checkScoutCitations, checkReportClaims } from "./jev-checks.mjs";
import { runJudge } from "./judge.mjs";
import { pickMutants, runMutants, describeSurvivors } from "./mutation.mjs";
import { settleWeakRegression } from "./failure-attribution.mjs";
import { diffLines, scanSuppressions, scanCheckerConfig, isCheckerConfig, typeChecksFor, baseChecks, parseDiagnostics, newDiagnostics, classifyFresh, checkScope, strictChecksMode, applyStrictChecks } from "./strict-checks.mjs";
import { differentialPlan, differentialCommand, baseCopyPath, parseDifferential, applyDifferential } from "./differential.mjs";
import { estimateDisplacement, readOpenClawTranscript, readOpenClawTiming, readTimedCommands, timeoutTimingIssue } from "./transcript.mjs";
import { createStepClock, withStepClock, workerTestRuns } from "./step-times.mjs";
import { outlineFile, findReferences } from "./repo-query.mjs";
import { loadConfig } from "./config.mjs";
import { loadJobContract } from "./job-contract.mjs";
import { loadTrustMap } from "./trust-map.mjs";
import { cachedTrustReach } from "./trust-reach.mjs";
import { snapshotTrustFiles } from "./trust-files.mjs";
import { evaluateDiffTrust, trustValidatorSettings } from "./trust-judgment.mjs";
import { evaluateTrust, codeownersPaths, readTrustWorktreeFile, UNCHECKABLE_TRUST_FILE } from "./trust.mjs";
import { linkNodePackages, nodeModulesState, repairHostInstalls, hostDepsRoot, hostDepsSupported, restoreSandboxLinks, resolveSandboxImage } from "./sandbox-images.mjs";
import { detectTestSabotage, addedLinesOf, loadDependencyNames, withUnscanned } from "./sabotage.mjs";
import { describeRecoveryChanges, reportRecoveryPrompt } from "./worker-prompt.mjs";
import { parseWorkerReport, claimsNoChange } from "./report.mjs";
import { prepareReferences, REFERENCE_DIR } from "./reference-commits.mjs";
import { diffFor, registerJobRecordWorktree, REFERENCE_MAX_BYTES } from "./commit-diff.mjs";
import { OUTCOMES, COORDINATOR_STATUS_BY_OUTCOME } from "./outcomes.mjs";
import { resolveOutcome, finalText, workerMetadata, applyRefactorContract, applyVerificationPolicy, highStakesNote } from "./outcome.mjs";
import { wantsAutoCorrection } from "./auto-correct.mjs";
import { runSpecChecks, applySpecChecks, specChecksRecord } from "./spec-checks.mjs";
import { applyFrozenTests, normalizeFrozenPaths, missingFrozen, frozenFromTestsFirst, testsFirstReport, testsFirstOutcome, TESTS_FIRST_BRIEF } from "./frozen-tests.mjs";
import { addedLineNumbers, applyProofChecks, checkProofs, frozenFromSpecFirst, frozenSpecsBrief, parseHoles, proofLanguage, specFirstOutcome, specFirstReport, SPEC_FIRST_BRIEF } from "./proof-contracts.mjs";
import { prepareVisual, cleanupVisual, screenshotsFrom, expectedShots, visualIssue } from "./visual.mjs";
import { pickJudge, judgeOverlapWarning } from "./validators.mjs";
import { vendorOf } from "./vendor.mjs";
import { parseAddedLineNumbers, isTestPath, planRegressionProductionFiles, detectScopedTestSelectionRisk, detectUnwiredNewDefinitions, detectMislabeledTestNames, detectPossibleSecrets, detectVerificationInputChanges } from "./diff-checks.mjs";

// ---------------------------------------------------------------------------
// Job status for polling. `status.json` is written at every phase transition
// so a poller sees where a job is, not a fabricated percentage. The phases are
// the ones nomArmy itself passes through; inside the worker phase the only
// honest signal is elapsed time against the timeout.
// ---------------------------------------------------------------------------
export const JOB_PHASES = Object.freeze(["starting", "worktree", "worker", "verification", "commit", "record", "finished"]);
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createExecutor(deps) {
  registerJobsRoot(deps.jobsRoot);
  const { VERSION, projectDir, jobsRoot, run, git, gitRaw,
    collectGitRecord, createCoordinatorCommit, ensureJobsRoot, slug, assertRepo,
    resolveBase, workerModelThinkingSupported, budgetState, execution, buildMetrics,
    resolveReasoningApplied, recordedBudgets, runOpenClaw, sweepStaleSandboxContainers,
    verificationFlow, normalizeVerification, runIndependentVerification,
    runRegressionCheck, repoPolicy } = deps;
  // Optional Jev checks (lib/validators.mjs): the server wires the settings; without them (tests), none run.
  const jevSettingsFor = (check) => { try { const s = deps.jevSettings?.(); return s?.checks?.includes(check) ? s : null; } catch { return null; } };
  // One setup at a time on this machine, retried once if git times out (lib/worktree-setup.mjs).
  const addWorktree = ({ jobDir, ...args }) => addJobWorktree({ ...args, run, projectDir, slotsDir: path.join(jobsRoot, "..", "slots"),
    log: (line) => { try { fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} ${line}\n`); } catch { /* a log line never stops a job */ } } });
  // Seal a worktree nomArmy just created. A mocked worktree add (tests) may
  // not plant a .git file; production git always does, and that is what we record.
  function recordCreatedWorktree(worktree) {
    const dotGit = path.join(worktree, ".git");
    let st;
    try { st = fs.lstatSync(dotGit); }
    catch { return worktreePointerState(worktree); }
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`worktree Git pointer integrity failure: ${st.isSymbolicLink() ? "symlink" : "not a regular file"} at creation`);
    const sealed = sealWorktree(worktree, projectDir);
    writeStatus(path.dirname(worktree), { worktree, projectDir, worktreePointerBefore: sealed });
    return sealed;
  }
  function requireWorktreePointer(worktree, sealed) {
    if (!sealed?.bytes) throw new Error("worktree Git pointer integrity failure: no recorded pointer bytes");
    assertWorktreePointer({ worktree, expectedBytes: sealed.bytes, repoRoot: projectDir });
  }

  // Snapshot after the main worker stops, before recovery, verification, or a
  // coordinator commit can change the evidence. A failed snapshot is unknown,
  // never "no changes". Keep timing failures from masking the worker result.
  async function runWorkerWithTiming(args, timeBudget) {
    const startedMs = Date.now();
    let result, failure;
    try { result = await runOpenClaw(args); }
    catch (error) { failure = error; result = error.partialResult; }
    const cutoffMs = result?.runCutoffMs ?? Date.now();
    let filesChanged = null;
    try {
      assertRegisteredWorktree(args.cwd);
      const record = await collectGitRecord({ cwd: args.cwd, baseSha: args.baseSha, baseRef: args.baseRef, jobId: path.basename(args.jobDir) });
      filesChanged = record.repoStatusFiles.length > 0;
    } catch { /* preserve unknown */ }
    const timing = await readOpenClawTiming(path.join(args.runtimeDir, "state"), {
      startedMs, cutoffMs, idleBreakSeconds: timeBudget.idleBreakSeconds, filesChanged,
    });
    if (failure) { failure.partialResult = { ...result, timing }; throw failure; }
    return { ...result, timing };
  }

  async function executeJob({ task, acceptance, criteria, verification, mode = "implement", baseRef, timeoutSeconds = 600, profile = "coder", reasoning = "high", pool = null, subscriptionWorker = null, onBehalfOf = null, model = null, reportSize = null, workerId, evidence = null, verifyRegression = false, commitSubject = null, refactor = false, continueFrom = null, stakes = null, trustAdmission = null, reviews = null, referenceCommits = null, jobId: presetJobId = null, frozenTests = null, frozenFrom = null, testsFirst = false, frozenSpecs = null, frozenSpecsFrom = null, specFirst = false, allowTestRemoval = false, strictChecks = null, visual = null, autoCorrect = true, autoCorrectionOf = null }) {
    await assertRepo();
    // frozen_specs_from: the build job starts from the spec-first job's
    // commit, and the contracts it wrote become frozen outside their holes.
    let frozenSpecSource = null;
    if (frozenSpecsFrom) {
      if (baseRef) throw new Error(`frozen_specs_from "${frozenSpecsFrom}": leave base_ref out; the job starts from that spec-first job's commit`);
      if (frozenFrom) throw new Error(`frozen_specs_from and frozen_tests_from can't be combined: each sets the job's starting commit`);
      let record = null;
      try { record = JSON.parse(fs.readFileSync(path.join(jobsRoot, frozenSpecsFrom, "metadata.json"), "utf8")); } catch { /* reported below */ }
      const source = frozenFromSpecFirst(record);
      if (source.problem) throw new Error(`frozen_specs_from "${frozenSpecsFrom}": ${source.problem}`);
      baseRef = source.commit;
      frozenSpecSource = { jobId: frozenSpecsFrom, ...source };
      frozenSpecs = [...(frozenSpecs ?? []), ...source.files];
    }
    // frozen_tests_from: the build job starts from the tests-first job's
    // commit, and the tests that job wrote become frozen.
    let frozenSource = null;
    if (frozenFrom) {
      if (baseRef) throw new Error(`frozen_tests_from "${frozenFrom}": leave base_ref out; the job starts from that tests-first job's commit`);
      let record = null;
      try { record = JSON.parse(fs.readFileSync(path.join(jobsRoot, frozenFrom, "metadata.json"), "utf8")); } catch { /* reported below */ }
      const source = frozenFromTestsFirst(record);
      if (source.problem) throw new Error(`frozen_tests_from "${frozenFrom}": ${source.problem}`);
      baseRef = source.commit;
      frozenSource = { jobId: frozenFrom, ...source };
      frozenTests = [...(frozenTests ?? []), ...source.tests];
    }
    // A continuation starts from the retained job's own base commit.
    let continuation = null;
    if (continueFrom) {
      const checked = continuationProblem({ continueFrom, mode, baseRef, jobsRoot, projectDir });
      if (checked.problem) throw new Error(checked.problem);
      continuation = { jobId: continueFrom, record: checked.record };
      baseRef = continuationBase(checked.record);
      stakes = continuationStakes(checked.record.stakes, stakes);
    }
    ensureJobsRoot();
    // Fire-and-forget: sweeps whatever this or any other nomArmy install left
    // behind, without adding container-CLI round-trip latency to this job's own start.
    if (mode !== "verify") sweepStaleSandboxContainers().catch(() => {});
    const general = deps.generalIdentity?.() ?? null;
    const jobStartedMs = Date.now();
    const base = await resolveBase(baseRef), jobId = presetJobId || slug(workerId || (mode === "scout" ? "scout" : mode === "decompose" ? "decompose" : "worker")), jobDir = path.join(jobsRoot, jobId), runtimeDir = path.join(jobDir, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const progress = (phase, extra = {}) => writeStatus(jobDir, {
      jobId, workerId: workerId || jobId, mode, phase, state: phase === "finished" ? "finished" : "running",
      projectDir, ...(stakes ? { stakes } : {}), serverPid: process.pid, baseSha: base.sha, timeoutSeconds, ...extra
    });
    // continueFrom also tells the worktree cleanup to leave that job's worktree alone.
    progress("starting", { ...(continueFrom ? { continueFrom } : {}), startedAt: new Date().toISOString(), agent: mode === "verify" ? null : pool ?? subscriptionWorker ?? "local", model: model ?? null });
    // Every worker call of this job copies these into its worktree (lib/openclaw-run.mjs).
    // A review scout gets the reviewed job's diff the same way.
    const referenceItems = mode === "verify" ? [] : [
      ...(mode === "scout" && reviews ? [{ ref: reviews, review: true }] : []),
      ...(referenceCommits ?? []).map((ref) => ({ ref })),
    ];
    // A reviewed UI job's screenshots and approved design (lib/visual.mjs).
    const reviewedVisual = (id) => {
      try {
        const v = JSON.parse(fs.readFileSync(path.join(jobsRoot, id, "metadata.json"), "utf8")).visual;
        if (!v) return null;
        const ref = v.reference && !/^https?:/i.test(v.reference) ? path.resolve(projectDir, v.reference) : null;
        return { ...v, referenceFile: ref && /\.(?:png|jpe?g|webp|gif)$/i.test(ref) && fs.existsSync(ref) ? ref : null };
      } catch { return null; }
    };
    if (referenceItems.length) {
      const gitIn = (cwd) => async (args) => (await run("git", args, { cwd, trim: false })).stdout;
      try {
        const references = await prepareReferences({ items: referenceItems, jobDir, visualFor: reviewedVisual, diff: (ref) => diffFor({ ref, gitIn, projectDir, jobsRoot, maxBytes: REFERENCE_MAX_BYTES, registerWorktree: registerJobRecordWorktree(projectDir) }) });
        progress("starting", { references: references.map(({ ref, sha, file }) => ({ ref, sha, file })) });
      } catch (error) {
        // A review's diff is a help, not a precondition: the scout still runs.
        if (referenceCommits?.length) throw error;
        fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} reviewed job's diff not prepared: ${error.message}\n`);
      }
    }
    // Contracts come from the commit an explicit base starts from; without
    // one, from the operator's working tree.
    const contractsCommit = baseRef ? base.sha : null;
    let frozen = [];
    if (frozenTests?.length && mode === "implement") {
      const normalized = normalizeFrozenPaths(frozenTests);
      if (normalized.problems.length) throw new Error(normalized.problems.join("; "));
      const baseFiles = (await gitRaw(["ls-tree", "-r", "--name-only", base.sha], projectDir)).split("\n").filter(Boolean);
      const missing = missingFrozen(normalized.paths, baseFiles);
      if (missing.length) throw new Error(`frozen_tests: not in the base commit ${base.sha.slice(0, 12)}: ${missing.join(", ")}. Frozen tests must exist before the job starts (commit them, or use frozen_tests_from with a tests-first job)`);
      frozen = normalized.paths;
    }
    // Frozen specs: the contract files as they are at the base commit.
    let specs = [];
    if (frozenSpecs?.length && mode === "implement") {
      const normalized = normalizeFrozenPaths(frozenSpecs, "frozen_specs");
      if (normalized.problems.length) throw new Error(normalized.problems.join("; "));
      for (const file of normalized.paths) {
        if (file.endsWith("/")) throw new Error(`frozen_specs: "${file}" is a directory; name each contract file`);
        let text;
        try { text = await gitRaw(["show", `${base.sha}:${file}`], projectDir); }
        catch { throw new Error(`frozen_specs: ${file} is not in the base commit ${base.sha.slice(0, 12)}. Frozen specs must exist before the job starts (commit them, or use frozen_specs_from with a spec-first job)`); }
        const problems = parseHoles(text).problems;
        if (problems.length) throw new Error(`frozen_specs: ${file}: ${problems[0]}`);
        specs.push({ file, text });
      }
    }
    const common = { general, task, acceptance, base, jobId, jobDir, runtimeDir, timeoutSeconds, profile, reasoning, pool, subscriptionWorker, onBehalfOf, model, reportSize, workerId, progress, jobStartedMs };
    const clock = createStepClock({ startedMs: jobStartedMs });
    if (mode === "verify") return withStepClock(clock, () => executeVerify({ ...common, verification, clock }));
    if (mode === "scout") return executeScout({ ...common, reviews });
    if (mode === "decompose") return executeDecompose(common);
    return withStepClock(clock, () => executeImplement({ ...common, clock, criteria, verification, evidence, verifyRegression, commitSubject, refactor, continuation, stakes, trustAdmission, contractsCommit, frozen, frozenSource, testsFirst, specs, frozenSpecSource, specFirst, allowTestRemoval, strictChecks, visual, autoCorrect, autoCorrectionOf }));
  }

  async function executeVerify({ general = deps.generalIdentity?.() ?? null, task, verification: profile, base, jobId, jobDir, workerId, progress, jobStartedMs, clock = createStepClock() }) {
    const worktree = path.join(jobDir, "worktree");
    let verification, record = null, error = null;
    try {
      progress("worktree");
      await addWorktree({ worktree, baseSha: base.sha, jobId, jobDir });
      recordCreatedWorktree(worktree);
      record = await collectGitRecord({ cwd: worktree, baseSha: base.sha, baseRef: base.ref, branch: null, jobId });
      progress("verification");
      clock.start("verification");
      verification = await runIndependentVerification({ profile, cwd: worktree, jobId, baseSha: base.sha, branch: null, mode: "verify", record, logFile: path.join(jobDir, "verification.log") });
    } catch (err) {
      error = processErrorSummary(err);
      verification = normalizeVerification({ status: "not_run", reason: error }, profile);
    } finally {
      clock.start("cleanup");
      try { assertRegisteredWorktree(worktree); reclaimSandboxOwnership(worktree); await run("git", ["worktree", "remove", "--force", worktree], { cwd: projectDir }); }
      catch (err) { error = [error, worktreeRemovalHint(processErrorSummary(err), worktree) ?? processErrorSummary(err)].filter(Boolean).join("\n"); }
    }
    const retained = fs.existsSync(worktree);
    const outcome = retained ? OUTCOMES.VERIFICATION_NOT_RUN : {
      pass: OUTCOMES.VERIFIED, fail: OUTCOMES.VERIFICATION_FAILED, not_run: OUTCOMES.VERIFICATION_NOT_RUN
    }[verification.status];
    const manifest = { general, version: VERSION, jobId, workerId: workerId || jobId, mode: "verify", task,
      baseRef: base.ref, baseSha: base.sha, branch: null, worktree: retained ? worktree : null, worktreeRetained: retained,
      startedAt: new Date(jobStartedMs).toISOString(), finishedAt: new Date().toISOString(),
      outcome, coordinatorStatus: COORDINATOR_STATUS_BY_OUTCOME[outcome], verification, git: record, error, steps: clock.summary(),
      // Network access (step 9) and skipped registry credentials (step 8) both surface as issues.
      issues: [...new Set([...(error ? [error] : []), ...(verification.network ? verification.issues ?? [] : []), ...(record?.issues ?? [])])],
      metrics: { total_elapsed: Date.now() - jobStartedMs, worker_cost_usd: 0, worker_tokens_total: 0, model_calls: 0 } };
    fs.writeFileSync(path.join(jobDir, "metadata.json"), JSON.stringify(manifest, null, 2));
    progress("finished", { outcome, coordinatorStatus: manifest.coordinatorStatus });
    return { ok: outcome === OUTCOMES.VERIFIED, manifest, jobDir, report: "" };
  }

  async function executeImplement({ general = deps.generalIdentity?.() ?? null, task, acceptance, criteria, verification, base, jobId, jobDir, runtimeDir, timeoutSeconds, profile, reasoning, pool = null, subscriptionWorker = null, onBehalfOf = null, model = null, reportSize = null, workerId, evidence, verifyRegression = false, commitSubject = null, refactor = false, continuation = null, stakes = null, trustAdmission = null, contractsCommit = null, progress, jobStartedMs, frozen = [], frozenSource = null, testsFirst = false, specs = [], frozenSpecSource = null, specFirst = false, allowTestRemoval = false, strictChecks = null, visual = null, autoCorrect = true, autoCorrectionOf = null, clock = createStepClock() }) {
    const mode = "implement";
    // A tests-first report is valid with STATUS done and TESTS fail; a
    // spec-first one with STATUS done.
    const parseReport = (text) => (testsFirst ? testsFirstReport(parseWorkerReport(text)) : specFirst ? specFirstReport(parseWorkerReport(text)) : parseWorkerReport(text));
    // Tests-first and spec-first jobs expect verification to fail.
    const writesExpectations = testsFirst || specFirst;
    const brief = [task, ...(acceptance ?? []), evidence ?? ""].join("\n");
    const originalTask = task;
    if (testsFirst) task = `${TESTS_FIRST_BRIEF}\n\nOBJECTIVE THE TESTS DESCRIBE\n${task}`;
    if (specFirst) task = `${SPEC_FIRST_BRIEF}\n\nOBJECTIVE THE CONTRACTS DESCRIBE\n${task}`;
    if (specs.length) evidence = [frozenSpecsBrief(specs.map((spec) => spec.file)), evidence].filter(Boolean).join("\n\n");
    if (frozen.length) evidence = [`FROZEN TESTS: make these pass without changing them. Editing, renaming or deleting any of them refuses the commit: ${frozen.join(", ")}`, evidence].filter(Boolean).join("\n\n");
    let branch = `agent/${jobId}`, worktree = path.join(jobDir, "worktree");
    try {
      progress("worktree");
      await addWorktree({ worktree, branch, baseSha: base.sha, jobId, jobDir });
      const cwd = worktree;
      const beforePointer = recordCreatedWorktree(worktree), startedAt = new Date().toISOString();
      // Snapshot the operator's floor before dispatch. Never read the worker's
      // config to decide which trust rules or owners govern this job.
      const trustConfig = loadConfig(projectDir)?.config?.trust;
      const trustedOwners = trustConfig?.codeowners ? codeownersPaths(projectDir) : [];
      const trustedFiles = snapshotTrustFiles(cwd);
      const trustedMap = loadTrustMap(projectDir);
      const trustedReach = trustedMap.length ? cachedTrustReach({ baseDir: cwd, baseCommit: base.sha,
        stateDir: path.join(jobsRoot, ".."), entries: trustedMap }) : null;
      // continue_from: lay the retained job's unfinished work into this
      // worktree as uncommitted changes, so this job's diff (and so its
      // verification and revert check) covers that work too.
      let continuedFrom = null;
      if (continuation) {
        const retainedBytes = continuation.record.worktreePointerBefore?.bytes;
        if (!retainedBytes) throw new Error("worktree Git pointer integrity failure: continuation has no recorded pointer bytes");
        registerJobWorktree(continuation.record, { repoRoot: projectDir });
        const git = async (args, opts = {}) => (await run("git", args, { trim: false, ...opts })).stdout;
        const snapshot = await snapshotRetainedWork({ worktree: continuation.record.worktree, baseSha: base.sha, jobId: continuation.jobId, git, repoRoot: projectDir, expectedPointer: retainedBytes });
        await applyRetainedWork({ worktree, baseSha: base.sha, commit: snapshot.commit, git, repoRoot: projectDir, expectedPointer: beforePointer.bytes });
        continuedFrom = { jobId: continuation.jobId, snapshot: snapshot.commit, files: snapshot.files };
        evidence = [continuationNote({ continueFrom: continuation.jobId, record: continuation.record, files: snapshot.files }), evidence].filter(Boolean).join("\n\n");
        fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} continuing job ${continuation.jobId}: ${snapshot.files.length} file(s) of its unfinished work carried into this worktree (snapshot ${snapshot.commit})\n`);
      }
      // Each npm package below the root reaches its install in the sandbox image.
      const nodeConfig = (() => { try { return loadConfig(projectDir)?.config ?? null; } catch { return null; } })();
      // A worker whose tools run on this machine (claude-cli) can't reach the
      // sandbox's /deps: link it to a host copy of the same dependency image.
      let hostDeps = null;
      // Linux only, checked first: elsewhere resolving the image would build it for nothing.
      if (subscriptionWorker && hostDepsSupported() && deps.agentRunsOnHost?.(subscriptionWorker)) {
        try {
          const image = resolveSandboxImage({ cwd: worktree, trustedDir: projectDir, explicitImage: process.env.NOMARMY_AGENT_IMAGE || null, defaultImage: null, config: nodeConfig });
          hostDeps = await hostDepsRoot(image, path.join(jobsRoot, "..", "host-deps"), { run: (cmd, args) => run(cmd, args, { timeoutMs: 15 * 60000 }) });
        } catch (error) {
          fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} host dependency copy failed: ${error.message}\n`);
        }
        if (hostDeps) fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} host-tools worker: node_modules linked to ${hostDeps}\n`);
      }
      try { linkNodePackages(worktree, nodeConfig, hostDeps ? { depsRoot: hostDeps } : {}); } catch { /* verification reports what's missing */ }
      let nodeModulesBefore = {};
      try { nodeModulesBefore = nodeModulesState(worktree, nodeConfig); } catch { /* no Node packages */ }

      // The caller's timeout is split up front into a work phase and a
      // reserved report phase (see deriveTimeBudget) rather than letting the
      // work phase spend the whole thing and hoping there is still room for a
      // clean report afterward. The idle-diff breaker ends the work phase even
      // earlier once the worktree stops changing, on the same reasoning: a
      // worker that already has a complete diff and keeps running is spending
      // wall-clock nobody asked it to.
      const timeBudget = deriveTimeBudget({ timeoutSeconds });
      let result = null, attempted = null, workerFailed = false, workerTimedOut = false, workerStopReason = null, workerError = null;
      const workerStartedMs = Date.now();
      const vmStartedBefore = deps.podmanVmStartedAt?.() ?? null;
      progress("worker");
      clock.start("worker");
      try {
        result = await runWorkerWithTiming({
          task, acceptance, verification, mode, cwd, baseRef: base.ref, baseSha: base.sha,
          timeoutSeconds: timeBudget.workTimeoutSeconds, runtimeDir, profile, reasoning, pool, subscriptionWorker, onBehalfOf, model, reportSize, jobDir, workerId: workerId || jobId, evidence,
          idleDiff: { idleMs: timeBudget.idleBreakSeconds * 1000, minElapsedMs: timeBudget.idleMinElapsedSeconds * 1000, pollSeconds: timeBudget.idlePollSeconds },
        }, timeBudget);
      } catch (error) {
        // A dead or timed-out worker no longer destroys the Git record. Collect
        // the evidence, retain the worktree, let the outcome state say so.
        workerFailed = true;
        // error.timedOut is set only by our own spawn timer or idle-diff ticker
        // (run(), above), never by scanning message text for "timed out" --
        // which means it is ALWAYS a stop nomArmy itself decided to make, with
        // the work phase's own reserved-time deadline still ahead of it. That
        // is what makes a report-recovery attempt below worth trying even
        // though the primary call failed: a plain crash (nonzero exit, no
        // timedOut flag) leaves workerTimedOut false and skips it, same as before.
        workerTimedOut = Boolean(error.timedOut);
        workerStopReason = error.stopReason ?? null;
        workerError = error.stack || error.message;
        attempted = error.partialResult ?? attempted;
      }
      let workerElapsedMs = Date.now() - workerStartedMs;
      if (result && (result.timedOut === true || result.status === "timeout" || result.status === "timed_out")) workerTimedOut = true;

      let report = workerFailed ? "" : finalText(result);
      let reportValidation = parseReport(report);

      // A syntactically VALID report saying STATUS: blocked, paired with this
      // exact job's own stderr showing the transient dropped-connection
      // signature (see TRANSIENT_INFERENCE_ABORT_PATTERN's comment), gets one
      // fresh retry at the full task -- not the report-recovery path just
      // below, which only resumes an existing session to finish ITS report;
      // an interrupted turn has no useful state left to resume, so this is a
      // genuinely new attempt. Bounded by whatever time actually remains in
      // this job's own overall timeout, so a retry can never make a job run
      // longer than the caller originally asked for.
      let transientAbortRetried = false;
      let stderrText = "";
      try { stderrText = fs.readFileSync(path.join(jobDir, "openclaw.stderr.log"), "utf8"); } catch { /* best effort */ }
      const remainingSeconds = timeBudget.workTimeoutSeconds - Math.round(workerElapsedMs / 1000);
      if (shouldRetryTransientAbort({ workerFailed, reportValidation, stderrText, remainingSeconds })) {
        transientAbortRetried = true;
        fs.appendFileSync(path.join(jobDir, "coordinator.log"),
          `${new Date().toISOString()} transient inference abort detected (dropped connection mid-stream, not a genuine block) -- retrying the work call once, ${remainingSeconds}s remaining\n`);
        try {
          const retryResult = await runWorkerWithTiming({
            task, acceptance, verification, mode, cwd, baseRef: base.ref, baseSha: base.sha,
            timeoutSeconds: remainingSeconds, runtimeDir, profile, reasoning, pool, subscriptionWorker, onBehalfOf, model, reportSize, jobDir, workerId: workerId || jobId, evidence,
            idleDiff: { idleMs: timeBudget.idleBreakSeconds * 1000, minElapsedMs: timeBudget.idleMinElapsedSeconds * 1000, pollSeconds: timeBudget.idlePollSeconds },
            logSuffix: "-transient-retry",
          }, timeBudget);
          result = retryResult;
          report = finalText(result);
          reportValidation = parseReport(report);
        } catch (error) {
          // The retry attempt itself failing is a real result -- fall
          // through with the ORIGINAL blocked report, not this error,
          // since that report is still the best evidence of what
          // actually happened; the coordinator log already has both.
          fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} transient-abort retry itself failed: ${error.stack || error.message}\n`);
        }
        workerElapsedMs = Date.now() - workerStartedMs;
      }

      const timing = (result ?? attempted)?.timing;
      const mainTimedOut = workerTimedOut && !["idle_diff", "idle_background_process", "stopped"].includes(workerStopReason);
      const finishedAt = new Date().toISOString();

      // The run left nothing parseable: either it finished (no crash, no
      // timeout) but OpenClaw's own opaque per-turn output budget cut the reply
      // off mid-word before it ever reached the report, or nomArmy itself ended
      // the work phase early (its reserved-time deadline, or the idle-diff
      // breaker) with the reserved report phase still unused. Either way the
      // underlying OpenClaw session in --state-dir is intact and worth resuming
      // for one follow-up call asking for nothing but the four lines. A crash
      // nomArmy did not cause (workerFailed with no timedOut) is the one case
      // left unrescued: an unknown-shape failure is not somewhere the
      // coordinator should assume a resumable session exists. Capped at one
      // attempt regardless of path; the recovered text still goes through the
      // same parseWorkerReport/resolveOutcome gate as a first-try report, so a
      // run that made no edits still cannot come back as "done".
      let reportRecoveryAttempted = false, reportRecovered = false;
      if ((!workerFailed || workerTimedOut) && !reportValidation.valid) {
        reportRecoveryAttempted = true;
        // A quick, independent look at the worktree the resumed session
        // apparently cannot recall on its own -- see reportRecoveryPrompt's own
        // comment for why this exists. Best-effort: a read failure here must
        // never block the recovery attempt itself, just fall back to the
        // no-evidence prompt.
        let changes = null;
        try {
          const preRecoveryRecord = await collectGitRecord({ cwd, baseSha: base.sha, branch, baseRef: base.ref, jobId });
          changes = describeRecoveryChanges(preRecoveryRecord);
        } catch { /* evidence is a bonus, not a precondition for attempting recovery */ }
        clock.start("report recovery");
        try {
          const recoveryResult = await runOpenClaw({
            task, acceptance, verification, mode, cwd, baseRef: base.ref, baseSha: base.sha,
            timeoutSeconds: timeBudget.reportReserveSeconds, runtimeDir, profile, reasoning, pool, subscriptionWorker, onBehalfOf, model, reportSize, jobDir, workerId: workerId || jobId,
            overridePrompt: reportRecoveryPrompt({ report: budgetState.budgets.report.implement, changes, task }), logSuffix: "-recovery",
          });
          const recoveryText = finalText(recoveryResult);
          const recoveryValidation = parseReport(recoveryText);
          if (recoveryValidation.valid) {
            report = recoveryText; reportValidation = recoveryValidation; reportRecovered = true;
            // The work itself never actually failed -- nomArmy paused it on
            // purpose to protect room for this exact call. A recovered valid
            // report now goes through resolveOutcome's normal done/partial/
            // blocked path (independent verification still vetoes a false
            // "done" claim), instead of being pinned to WORKER_TIMEOUT
            // regardless of what the recovery call came back with.
            workerFailed = false; workerTimedOut = false;
          }
        } catch (error) {
          fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} report-recovery call failed: ${error.stack || error.message}\n`);
        }
      }

      requireWorktreePointer(worktree, beforePointer);
      const afterPointer = worktreePointerState(worktree);
      const preCommit = await collectGitRecord({ cwd, baseSha: base.sha, branch, baseRef: base.ref, jobId });
      const repositoryChanged = preCommit.repoStatusFiles.length > 0;

      // A worker whose tools ran outside the sandbox can leave a host-built
      // node_modules behind; verification must not run against it.
      // Host links go back to /deps first: verification runs in the sandbox.
      if (hostDeps) { try { restoreSandboxLinks(cwd, nodeConfig, hostDeps); } catch { /* verification reports what's missing */ } }
      let hostInstalls = [];
      try { hostInstalls = repairHostInstalls(cwd, nodeConfig, nodeModulesBefore); } catch (error) { hostInstalls = [`repair refused: ${error.message}`]; }
      if (hostInstalls.length) fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} dependency repair findings: ${hostInstalls.join(", ")}; safe paths repaired and unsafe paths retained for review\n`);

      progress("verification");
      clock.start("verification");
      let independentVerification = normalizeVerification({ status: "not_run", basis: "not-applicable", reason: "no verification runner registered" }, verification ?? null);
      if (!repositoryChanged) {
        // Verifying an untouched worktree is verifying the base commit: a
        // failed job that changed nothing was recorded "pass" (a Senti run),
        // which reads as evidence about work that never happened.
        independentVerification = normalizeVerification({ status: "not_run", basis: "not-applicable", reason: "the worker changed nothing, so there was none of its work to verify" }, verification ?? null);
      } else if (workerStopReason === "stopped") {
        // Stopped on request: end now, without spending time on tests.
        independentVerification = normalizeVerification({ status: "not_run", basis: "not-applicable", reason: "the job was stopped on request" }, verification ?? null);
      } else if (verificationFlow.verificationRunner || !reportValidation.valid) {
        independentVerification = await runIndependentVerification({ profile: verification ?? null, cwd, jobId, baseSha: base.sha, branch, mode, record: preCommit, captureBaseEvidence: true, logFile: path.join(jobDir, "verification.log") });
        if (mode === "implement" && independentVerification.status === "fail" && !writesExpectations) {
          clock.start("comparison with the base");
          independentVerification = await verificationFlow.compareWithBase({ profile: verification ?? null,
            cwd, jobId, baseSha: base.sha, branch, mode, record: preCommit }, independentVerification);
        }
      }

      let changedContracts = { weakened: [], issues: [], files: [] };
      if (touchesAcceptance(preCommit.nameStatus ?? []) && workerStopReason !== "stopped") {
        clock.start("acceptance contracts");
        changedContracts = await changedContractWeakening({
          worktree: cwd, baseSha: base.sha, nameStatus: preCommit.nameStatus, gitRaw,
        });
        const contractFiles = changedContracts.files;
        const contractCheck = contractFiles.length ? await runIndependentVerification({
          profile: "acceptance-contracts", acceptanceFiles: contractFiles,
          cwd, jobId: `${jobId}-acceptance`, baseSha: base.sha, branch, mode,
          record: preCommit, logFile: path.join(jobDir, "acceptance-check.log"),
        }) : { status: changedContracts.issues.length ? "fail" : "pass", basis: "not-applicable",
          reason: "no changed contracts in the new contract set" };
        // Missing infrastructure is not permission to accept unchecked contracts.
        // Keep both verdicts and the dedicated log in the job record.
        independentVerification = {
          ...independentVerification,
          status: contractCheck.status !== "pass" ? "fail"
            : !verification && !planRegressionProductionFiles(preCommit.testChanges.production_files_changed).length
              && independentVerification.status === "not_run" ? "pass" : independentVerification.status,
          ...(contractCheck.status !== "pass" ? { reason: "changed acceptance contracts did not pass verification" } : {}),
          contractCheck: { ...contractCheck, files: contractFiles, weakened: changedContracts.weakened },
        };
      }

      // Visual verification (lib/visual.mjs): screenshots of the named routes,
      // light and dark, desktop and phone, kept as job artifacts.
      let visualResult = null;
      if (visual && repositoryChanged && workerStopReason !== "stopped") {
        clock.start("screenshots");
        const visualDir = path.join(jobDir, "visual");
        fs.mkdirSync(visualDir, { recursive: true });
        let prepared;
        try { prepared = prepareVisual({ worktree: cwd, visual }); } catch (error) { prepared = { problem: error.message }; }
        if (prepared.problem) visualResult = { status: "not_run", reason: prepared.problem, screenshots: [] };
        else {
          try {
            const shot = await runIndependentVerification({ profile: "visual", visualCommands: [prepared.command], cwd, jobId: `${jobId}-visual`, baseSha: base.sha, branch, mode, record: preCommit, jobDir: visualDir, logFile: path.join(visualDir, "visual.log") });
            visualResult = { status: shot.status, reason: shot.reason ?? null, log: shot.log ?? null, screenshots: screenshotsFrom(shot, visualDir) };
          } catch (error) { visualResult = { status: "not_run", reason: error.message, screenshots: [] }; }
          finally { cleanupVisual(cwd); }
        }
        visualResult = { routes: visual.routes, reference: visual.reference ?? null, ...visualResult };
      }

      // verify_regression: on by default whenever there's a verification
      // profile (resolveVerifyRegression). It doubles verification wall-clock,
      // so it runs only when there's something to re-check: a passing
      // first-pass verification on a diff that touched production code.
      // Documentation, CI configuration and acceptance contracts are not code,
      // so neither is reverted or used as a reason to run this check.
      const codeFilesChanged = planRegressionProductionFiles(preCommit.testChanges.production_files_changed);
      // The profile's quicker tests (recheck_commands) for this check and the
      // planted mistakes, once they've passed on the worker's own change.
      let quickTests = null;
      const useQuickTests = async () => {
        if (quickTests) return quickTests.ready;
        quickTests = { ready: false };
        try {
          const { loaded } = await loadJobContract({ projectDir, baseSha: base.sha, profile: verification, git: (args) => gitRaw(args, projectDir) });
          if (!loaded?.config?.verification?.[verification]?.recheck_commands?.length || !verificationFlow.recheckReady) return false;
          quickTests = { configured: true, ...await verificationFlow.recheckReady({ profile: verification, cwd, jobId, baseSha: base.sha, branch, mode, record: preCommit }) };
        } catch (error) { quickTests = { configured: true, ready: false, status: "not_run", reason: error.message }; }
        if (!quickTests.ready) fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} recheck_commands not used, the full profile runs instead: they didn't pass on the worker's own change (${quickTests.status}: ${String(quickTests.reason ?? "").slice(0, 300)})\n`);
        return quickTests.ready;
      };
      const knownFailures = independentVerification.baseComparison?.classification === "preexisting" ? new Set(independentVerification.baseComparison.preexistingFailures) : null;
      let regressionCheck = null, regressionCheckFatal = false, regressionCheckElapsedMs = null;
      if (verifyRegression && !writesExpectations && independentVerification.status === "pass" && codeFilesChanged.length > 0) {
        const regressionStartedMs = Date.now();
        clock.start("revert check");
        try {
          regressionCheck = await runRegressionCheck({
            cwd, jobId, productionFiles: codeFilesChanged, verificationResult: independentVerification, recheck: await useQuickTests(),
            nameStatus: preCommit.nameStatus, profile: verification, baseSha: base.sha, branch, mode,
          });
        } catch (error) {
          // runRegressionCheck is designed to never throw (mirrors
          // runIndependentVerification's own try/catch-to-not_run contract);
          // this is strictly a belt-and-suspenders backstop that still treats
          // an unexpected throw as the worst case, not as "nothing happened".
          regressionCheck = { status: "restore_failed", rawRerunStatus: null, basis: "internal-error", reason: `regression check threw: ${error.message}`, detail: null };
        }
        regressionCheckElapsedMs = Date.now() - regressionStartedMs;
        if (regressionCheck.status === "restore_failed") regressionCheckFatal = true;
      }

      // Mutation testing (lib/mutation.mjs), when this repo opts in: small
      // mistakes planted one at a time in the changed lines must each fail
      // the same profile. Survivors raise review; a failed restore is fatal.
      let mutation = null, mutationElapsedMs = null;
      const mutationConfig = (() => { try { return loadConfig(projectDir)?.config?.mutation ?? null; } catch { return null; } })();
      // The changed lines' mutants, n of them, run until the deadline.
      const mutateChangedLines = async (count, deadlineMs, label, { recheck = false, stopAtFirstKill = false } = {}) => {
        const untracked = new Set((preCommit.nameStatus ?? []).filter((e) => e.untracked).map((e) => e.path));
        const deleted = new Set((preCommit.nameStatus ?? []).filter((e) => /^D/.test(e.status)).map((e) => e.path));
        const files = [];
        for (const file of codeFilesChanged.filter((f) => !deleted.has(f))) {
          const full = path.join(cwd, file);
          let lines;
          if (untracked.has(file)) { try { lines = readWorktreeFile(cwd, full).content.toString("utf8").split("\n").map((_, i) => i + 1); } catch { continue; } }
          // A Set: its `.length` was undefined, so no modified file was ever mutated.
          else lines = [...parseAddedLineNumbers(await gitRaw(["diff", "-U0", base.sha, "--", file], cwd))];
          if (lines.length) files.push({ path: file, full, lines });
        }
        const mutants = pickMutants(files, count, cwd);
        let n = 0;
        const verifyMutant = verificationFlow.verifyMutant ?? ((context) => runIndependentVerification({ ...context, captureBaseEvidence: true }));
        const result = await runMutants({ mutants, root: cwd, deadlineMs, knownFailures, stopAtFirstKill,
          verify: () => verifyMutant({ profile: verification, cwd, jobId: `${jobId}-${label}-${++n}`, baseSha: base.sha, branch, mode, record: preCommit, ...(recheck ? { recheck: true } : {}) }, { knownFailures }) });
        result.planned = mutants.length;
        if (recheck) result.tests = "recheck";
        return result;
      };
      if (mutationConfig && verification && independentVerification.status === "pass" && codeFilesChanged.length > 0 && !regressionCheckFatal) {
        clock.start("planted mistakes");
        const recheck = await useQuickTests();
        const mutationStartedMs = Date.now();
        try {
          mutation = await mutateChangedLines(mutationConfig.mutants, mutationStartedMs + mutationConfig.max_seconds * 1000, "mutant", { recheck });
        } catch (error) {
          mutation = { status: "not_run", killed: 0, survived: [], inconclusive: 0, tried: 0, reason: `mutation testing failed to run: ${error.message}` };
        }
        mutationElapsedMs = Date.now() - mutationStartedMs;
        fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} mutation testing: ${mutation.killed ?? 0} killed, ${mutation.survived?.length ?? 0} survived, ${mutation.inconclusive ?? 0} inconclusive of ${mutation.tried ?? 0} tried (${Math.round(mutationElapsedMs / 1000)}s)\n`);
      }

      // A revert that failed only because the code was gone (or for reasons
      // nobody could itemize) shows the tests reach the code, not that they
      // check it. Small mistakes planted in the changed lines settle it: the
      // repository's own mutation run, or a short one here.
      if (regressionCheck?.status === "pass" && regressionCheck.weak && !regressionCheckFatal) {
        let planted = mutation;
        if (!planted || planted.status === "not_run" || !planted.tried) {
          clock.start("planted mistakes");
          // One caught mistake settles it.
          try { planted = await mutateChangedLines(3, Date.now() + 180_000, "revert-mutant", { recheck: await useQuickTests(), stopAtFirstKill: true }); }
          catch (error) { planted = { status: "not_run", killed: 0, survived: [], inconclusive: 0, tried: 0, reason: error.message }; }
          if (planted.status === "restore_failed") { regressionCheck = { ...regressionCheck, status: "restore_failed", reason: `planting a mistake to settle the revert check could not restore the worker's file: ${planted.reason}` }; regressionCheckFatal = true; }
          fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} revert check was weak (${regressionCheck.attribution}); planted ${planted.tried ?? 0} mistakes: ${planted.killed ?? 0} failed a test, ${planted.survived?.length ?? 0} passed\n`);
        }
        // Quicker tests that caught none don't show the full profile wouldn't,
        // and none caught refuses the commit: ask the full profile first.
        if (!regressionCheckFatal && planted.tests === "recheck" && !planted.killed && planted.status !== "restore_failed" && planted.tried) {
          clock.start("planted mistakes");
          try { planted = await mutateChangedLines(3, Date.now() + 180_000, "revert-mutant-full", { stopAtFirstKill: true }); }
          catch (error) { planted = { status: "not_run", killed: 0, survived: [], inconclusive: 0, tried: 0, reason: error.message }; }
          if (planted.status === "restore_failed") { regressionCheck = { ...regressionCheck, status: "restore_failed", reason: `planting a mistake to settle the revert check could not restore the worker's file: ${planted.reason}` }; regressionCheckFatal = true; }
          fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} the quicker tests caught no planted mistake; with the full profile, ${planted.killed ?? 0} of ${planted.tried ?? 0} failed a test\n`);
        }
        if (!regressionCheckFatal) regressionCheck = settleWeakRegression(regressionCheck, planted);
      }

      // Operator contracts are authoritative even if the worker edits acceptance/.
      // Reuse the registered sandbox runner, including its image, policy and budgets.
      let contractCheck;
      // An invalid contract file is skipped, not fatal: one bad file in the
      // operator's checkout used to fail the check for every job with its
      // whole validation dump. Each one gets a single line instead.
      const invalidContracts = [];
      clock.start("acceptance contracts");
      const skipInvalid = (error) => invalidContracts.push(String(error.message));
      try {
        contractCheck = await checkJobContracts({
          projectDir, worktree: cwd, jobDir, jobId: `${jobId}-contract-impact`,
          contracts: contractsCommit
            ? await loadContractsAtCommit({ repoDir: projectDir, commit: contractsCommit, git: (args) => gitRaw(args, projectDir), onError: skipInvalid })
            : loadContracts(projectDir, { onError: skipInvalid }),
          verify: runIndependentVerification,
          changedFiles: [...new Set([...(preCommit.changedFiles ?? []),
            ...(preCommit.nameStatus ?? []).flatMap(entry => [entry.path, entry.oldPath].filter(Boolean))])],
        });
      } catch (error) {
        contractCheck = { record: { affected: [], broken: [] }, criteria: [],
          issues: [`CONTRACT CHECK ERROR: ${error.message}`] };
      }
      contractCheck.issues = [...invalidContractLines(projectDir, invalidContracts), ...contractCheck.issues];

      // resolveOutcome's own contract only ever sees pass/fail/not_run for
      // regressionCheck -- a restore_failed status is substituted to not_run
      // here so resolveOutcome never needs a fourth value; the hard override
      // below handles the real severity distinction, entirely outside
      // resolveOutcome. The manifest (below) still gets the ORIGINAL,
      // unsubstituted regressionCheck -- full transparency for the caller.
      clock.start("review checks");
      // A file the job changed, as it is now (null when deleted or unreadable).
      const readHead = (file) => { try { return readTrustWorktreeFile(cwd, file).bytes.toString("utf8"); } catch { return null; } };
      const specFiles = specFirst
        ? (preCommit.nameStatus ?? []).filter((e) => !/^D/.test(e.status ?? "")).map((e) => ({ path: e.path, text: readHead(e.path) })).filter((f) => f.text != null)
        : [];
      const outcome = testsFirst
        ? testsFirstOutcome({ report: reportValidation, testChanges: preCommit.testChanges, verification: independentVerification, workerFailed, workerTimedOut })
        : specFirst
        ? specFirstOutcome({ report: reportValidation, files: specFiles, verification: independentVerification, workerFailed, workerTimedOut })
        : resolveOutcome({
          report: reportValidation, repositoryChanged, independentVerification,
          regressionCheck: regressionCheckFatal ? { ...regressionCheck, status: "not_run" } : regressionCheck,
          workerFailed, workerTimedOut, mode,
        });
      const afterRegression = regressionCheckFatal
        ? { ...outcome, outcome: OUTCOMES.NEEDS_REVIEW, commitAllowed: false,
            commitBlockedReason: `regression-check restore did not verifiably complete: ${regressionCheck.reason}`,
            reviewRequired: true, reasons: [...outcome.reasons, `REGRESSION CHECK RESTORE FAILED: ${regressionCheck.reason}`] }
        : outcome;

      // Cheap, always-on, additive: never changes commitAllowed/commitBlockedReason
      // on its own (unlike the regression-check override above), only flags for
      // review -- see detectScopedTestSelectionRisk's own doc comment for why.
      let selectionRisk = null, verificationInputs = null, proofProfile = false, verificationCommands = [];
      if (mode === "implement" && verification) {
        try {
          // The contract verification ran (lib/job-contract.mjs).
          const { loaded } = await loadJobContract({ projectDir, baseSha: base.sha, profile: verification, git: (args) => gitRaw(args, projectDir) });
          const profileCommands = loaded.found ? ([...loaded.config?.verification?.[verification]?.commands ?? [], ...loaded.config?.verification?.[verification]?.recheck_commands ?? []]) : [];
          verificationCommands = loaded.config?.verification?.[verification]?.commands ?? [];
          proofProfile = Boolean(loaded.found && loaded.config?.verification?.[verification]?.proof);
          selectionRisk = detectScopedTestSelectionRisk({ commands: verificationCommands, testChanges: preCommit.testChanges });
          // A diff that changes what those commands run (see
          // detectVerificationInputChanges): applied below, after the others.
          verificationInputs = await detectVerificationInputChanges({
            commands: profileCommands, changedFiles: preCommit.changedFiles ?? [],
            readBase: (file) => gitRaw(["show", `${base.sha}:${file}`], cwd).catch(() => null),
            readHead: (file) => { try { return fs.readFileSync(path.join(cwd, file), "utf8"); } catch { return null; } },
          });
        } catch { /* a config load failure here is the verification runner's own problem to report, not this check's */ }
      }
      const afterSelectionRisk = selectionRisk
        ? { ...afterRegression, reviewRequired: true, reasons: [...afterRegression.reasons, `SCOPED TEST SELECTION RISK: ${selectionRisk.reason}`] }
        : afterRegression;

      // Real, recurring incident: a worker introduces a new function/class in
      // this diff that nothing outside its own test calls -- caught three
      // times today by a human reading the diff, which is exactly the kind of
      // luck a standing check should replace.
      let unwiredDefinitions = null;
      if (mode === "implement") {
        try {
          unwiredDefinitions = await detectUnwiredNewDefinitions({
            cwd, productionFiles: preCommit.testChanges.production_files_changed,
            gitDiffFn: (file) => gitRaw(["diff", "-U0", base.sha, "--", file], cwd),
            outlineFn: outlineFile, referencesFn: findReferences, isTestPathFn: isTestPath,
          });
        } catch { /* best-effort review flag; never blocks a commit on its own failure */ }
      }
      const afterUnwiredDefinitions = unwiredDefinitions
        ? { ...afterSelectionRisk, reviewRequired: true, reasons: [...afterSelectionRisk.reasons, `UNWIRED NEW DEFINITION: ${unwiredDefinitions.reason}`] }
        : afterSelectionRisk;

      // Real, recurring incident (now its fourth confirmed instance): a
      // worker's new test names a specific route/handler this same diff added,
      // but the test's own body never actually reaches it -- see
      // detectMislabeledTestNames's own doc comment.
      let mislabeledTests = null;
      if (mode === "implement") {
        try {
          mislabeledTests = await detectMislabeledTestNames({
            cwd, productionFiles: preCommit.testChanges.production_files_changed,
            testFiles: [...preCommit.testChanges.new_tests_added, ...preCommit.testChanges.existing_tests_modified],
            gitDiffFn: (file) => gitRaw(["diff", "-U0", base.sha, "--", file], cwd),
            outlineFn: outlineFile, readFileFn: (dir, file) => fs.readFileSync(path.join(dir, file), "utf8"),
          });
        } catch { /* best-effort review flag; never blocks a commit on its own failure */ }
      }
      const afterMislabeledTestsOnly = mislabeledTests
        ? { ...afterUnwiredDefinitions, reviewRequired: true, reasons: [...afterUnwiredDefinitions.reasons, `MISLABELED TEST NAME: ${mislabeledTests.reason}`] }
        : afterUnwiredDefinitions;

      // A worker that made the tests pass instead of the code work: new skip
      // markers, production code carrying on without an import, a file
      // shadowing a dependency, stray backup copies (lib/sabotage.mjs). A real
      // Senti job did all four when its sandbox lacked sqlglot.
      let sabotage = null;
      if (mode === "implement") {
        // What this scan couldn't read is itself a review flag: a worker must
        // not hide a skipped test past the 300th file or in a huge new file,
        // and a scan that crashed proves nothing. It never blocks a commit.
        const unscanned = [];
        try {
          const changes = [];
          const listed = preCommit.nameStatus ?? [];
          if (listed.length > 300) unscanned.push(`${listed.length - 300} changed file(s) past the first 300`);
          for (const c of listed.slice(0, 300)) {
            let addedLines = [];
            if (c.status === "A") {
              try {
                const text = readTrustWorktreeFile(cwd, c.path).bytes.toString("utf8");
                if (text.length < 2_000_000) addedLines = text.split("\n"); else unscanned.push(`${c.path} (over 2,000,000 characters)`);
              } catch { unscanned.push(`${c.path} (unreadable)`); }
            } else if (c.status !== "D") {
              try { addedLines = addedLinesOf(await gitRaw(["diff", "-U0", base.sha, "--", c.path], cwd)); } catch { unscanned.push(`${c.path} (no diff)`); }
            }
            changes.push({ status: c.status, path: c.path, addedLines });
          }
          sabotage = detectTestSabotage({ changes, isTestPathFn: isTestPath, dependencyNames: loadDependencyNames(cwd) });
        } catch (error) {
          unscanned.push(`the scan itself failed (${String(error?.message ?? error).slice(0, 200)})`);
        }
        sabotage = withUnscanned(sabotage, unscanned);
      }
      const afterMislabeledTests = sabotage
        ? { ...afterMislabeledTestsOnly, reviewRequired: true, reasons: [...afterMislabeledTestsOnly.reasons, `POSSIBLE TEST WORKAROUND: ${sabotage.reason}`] }
        : afterMislabeledTestsOnly;

      // A HARD block, unlike every review flag above: SECURITY.md's own
      // documented gap made deterministic where it can be (a fixed set of
      // well-known secret shapes), checked against every changed file's
      // ADDED content plus the worker's own report text -- the diff/report is
      // the one channel that always leaves the sandbox regardless of network
      // isolation. A missed weak test costs a review cycle; a leaked
      // credential that reaches a real commit is often irreversible the
      // moment it's pushed, so this overrides commitAllowed regardless of
      // what verification or the report otherwise say.
      let possibleSecrets = null;
      if (mode === "implement") {
        try {
          possibleSecrets = await detectPossibleSecrets({
            cwd, changedFiles: preCommit.nameStatus,
            gitDiffFn: (file) => gitRaw(["diff", "-U0", base.sha, "--", file], cwd),
            reportText: report,
          });
        } catch { /* best-effort; never blocks a commit on the scan's OWN failure -- the absence of a signal is not evidence of safety, but a hard block on a scanner crash would be a self-inflicted denial of service */ }
      }
      const afterHostInstalls = hostInstalls.length
        ? { ...afterMislabeledTests, reviewRequired: true, reasons: [...afterMislabeledTests.reasons, hostInstalls.some(entry => entry.includes("refused"))
          ? `UNSAFE DEPENDENCY PATHS: ${hostInstalls.join(", ")}. Unsafe paths were retained without following symlinks; inspect them before accepting the job.`
          : `TOOLS OUTSIDE THE SANDBOX: the worker left a real ${hostInstalls.join(", ")}, so packages were installed where the sandbox (no network) couldn't have: its tool calls ran on this machine. nomArmy removed them and verified against the sandbox's own dependencies.`] }
        : afterMislabeledTests;
      const afterSecrets = possibleSecrets
        ? { ...afterHostInstalls, reviewRequired: true, commitAllowed: false,
            commitBlockedReason: `possible secret detected: ${possibleSecrets.reason}`,
            reasons: [...afterHostInstalls.reasons, `POSSIBLE SECRET DETECTED: ${possibleSecrets.reason}`] }
        : afterHostInstalls;
      // Jev: does the worker's report match its diff? Found live: a note said
      // "restored check.js to base commit" while the diff rewrote check.js.
      // Only raises review; it never blocks or allows a commit.
      let jevClaims = null, judged = null;
      const jevImplement = jevSettingsFor("report-claims");
      // The judge for this job: the first configured one on a vendor other
      // than the worker's and the General's (lib/validators.mjs pickJudge).
      const judgeConfig = (() => { try { return deps.judgeSettings?.() ?? null; } catch { return null; } })();
      const workerNow = workerMetadata(result ?? attempted);
      const judgePicked = judgeConfig && !judgeConfig.problem ? pickJudge(judgeConfig, { workerVendor: workerNow.provider ? vendorOf(workerNow.provider, workerNow.model) : null, generalVendor: general?.vendor ?? null }) : null;
      const judge = judgePicked ? judgePicked.settings : judgeConfig;
      // The whole change, new files included, for whichever validators run.
      const jobDiff = async (fullContext = false) => {
        let diff = await gitRaw(["diff", ...(fullContext ? ["--unified=1000000"] : []), base.sha, "--"], cwd);
        for (const entry of (preCommit.nameStatus ?? []).filter((e) => e.untracked)) {
          let text = "";
          try { text = readTrustWorktreeFile(cwd, entry.path).bytes.toString("utf8"); }
          catch (error) { if (trustConfig) throw error; continue; }
          diff += `\ndiff --git a/${entry.path} b/${entry.path}\nnew file\n--- /dev/null\n+++ b/${entry.path}\n@@ -0,0 +1,${text.split("\n").length} @@\n${text.split("\n").map((l) => `+${l}`).join("\n")}\n`;
        }
        return diff;
      };
      let diffText = null;
      if (mode === "implement" && reportValidation?.valid && repositoryChanged && (jevImplement || (judge && !judge.problem))) {
        clock.start("model reviews");
        try { diffText = await jobDiff(); } catch { diffText = null; }
      }
      if (jevImplement && diffText != null) {
        try { jevClaims = await checkReportClaims({ report: reportValidation, diff: diffText, settings: jevImplement }); }
        catch (error) { jevClaims = { flag: null, verdict: null, error: error.message, usage: 0 }; }
      }
      // The model judge (lib/judge.mjs): acceptance criteria, the report and
      // changed tests. Only raises review, never blocks or allows a commit.
      if (judge?.problem) judged = { flags: [], answer: null, error: `judge not run: ${judge.problem}`, skipped: true };
      else if (judge && diffText != null) {
        const modifiedTests = preCommit.testChanges?.existing_tests_modified ?? [];
        let testDiff = "";
        if (modifiedTests.length) { try { testDiff = await gitRaw(["diff", base.sha, "--", ...modifiedTests], cwd); } catch { testDiff = ""; } }
        judged = await (deps.runJudge ?? runJudge)({ settings: judge, task: originalTask, acceptance: acceptance ?? [], contracts: contractCheck.criteria, report: reportValidation, diff: diffText, testDiff, stateRoot: path.join(jobsRoot, "..") });
      }
      // Spec gaps (lib/spec-checks.mjs): removed or loosened assertions,
      // uses of changed exports the worker didn't account for, edits the
      // brief doesn't justify, and UI changes with no reload test.
      clock.start("review checks");
      let specChecks = null;
      if (repositoryChanged && workerStopReason !== "stopped") {
        try {
          specChecks = await runSpecChecks({
            record: preCommit, isTestPath, brief, note: reportValidation?.note ?? "", allowTestRemoval,
            diffOf: (file) => gitRaw(["diff", "-U0", base.sha, "--", file], cwd),
            readBase: (file) => gitRaw(["show", `${base.sha}:${file}`], cwd).catch(() => null),
            readHead: (file) => { try { return readTrustWorktreeFile(cwd, file).bytes.toString("utf8"); } catch { return null; } },
            references: (name) => findReferences(cwd, name),
            skip: writesExpectations ? ["surface", "scope", "reload"] : [],
          });
        } catch (error) { specChecks = { notes: [`spec checks failed to run: ${error.message}`] }; }
      }
      const contractIssues = [...contractCheck.issues, ...changedContracts.issues];
      const afterContracts = contractIssues.length
        ? { ...afterSecrets, reviewRequired: true, reasons: [...afterSecrets.reasons, ...contractIssues] }
        : afterSecrets;
      const afterJevOnly = jevClaims?.flag
        ? { ...afterContracts, reviewRequired: true, reasons: [...afterContracts.reasons, `REPORT MAY NOT MATCH THE DIFF (Jev, ${jevClaims.flag.probability.toFixed(2)}): the report says "${String(reportValidation.note ?? "").slice(0, 200)}", and the diff may show otherwise. Read the diff before accepting.`] }
        : afterContracts;
      const afterJev = judged?.flags?.length
        ? { ...afterJevOnly, reviewRequired: true, reasons: [...afterJevOnly.reasons, `JUDGE (${judge.agent}/${judge.model}): ${judged.flags.join("; ")}. Read the diff before accepting.`] }
        : afterJevOnly;

      // A worker must not be judged by a check it rewrote: a changed script,
      // Makefile or package.json script that a verification command runs
      // blocks the commit; changed test-runner config only asks for review.
      const blockedInputs = verificationInputs?.blocked ?? [], flaggedInputs = verificationInputs?.flagged ?? [];
      const inputLine = blockedInputs.map((b) => `${b.file} (${b.why})`).join("; ");
      const afterInputs = blockedInputs.length
        ? { ...afterJev, outcome: afterJev.commitAllowed || afterJev.outcome === OUTCOMES.WORKER_DONE ? OUTCOMES.NEEDS_REVIEW : afterJev.outcome,
            reviewRequired: true, commitAllowed: false,
            commitBlockedReason: afterJev.commitAllowed ? `the diff changes what verification runs: ${inputLine}` : afterJev.commitBlockedReason,
            reasons: [...afterJev.reasons, `VERIFICATION INPUT CHANGED: the diff changes what profile '${verification}' runs, so its result can't be trusted: ${inputLine}`] }
        : afterJev;
      const afterConfig = flaggedInputs.length
        ? { ...afterInputs, reviewRequired: true, reasons: [...afterInputs.reasons, `TEST CONFIG CHANGED: ${flaggedInputs.map((c) => `${c.file} (${c.why})`).join("; ")}`] }
        : afterInputs;
      const afterMutation = mutation?.status === "restore_failed"
        ? { ...afterConfig, outcome: OUTCOMES.NEEDS_REVIEW, reviewRequired: true, commitAllowed: false,
            commitBlockedReason: `mutation testing could not restore the worker's file: ${mutation.reason}`, reasons: [...afterConfig.reasons, `MUTATION RESTORE FAILED: ${mutation.reason}`] }
        : mutation?.status === "survivors"
          ? { ...afterConfig, reviewRequired: true, reasons: [...afterConfig.reasons, describeSurvivors(mutation, verification)] }
          : afterConfig;
      const afterWeakRevert = regressionCheck?.status === "pass" && regressionCheck.weak
        ? { ...afterMutation, reviewRequired: true, reasons: [...afterMutation.reasons, `REGRESSION EVIDENCE WEAK: ${regressionCheck.reason}. Read the new tests: confirm they assert what the code does.`] }
        : afterMutation;
      let trust = null;
      {
        const changedFiles = [...new Set([...(preCommit.changedFiles ?? []),
          ...(preCommit.nameStatus ?? []).flatMap((entry) => [entry.path, entry.oldPath].filter(Boolean))])];
        // ls-tree distinguishes absent base paths from a failed blob read. Never
        // suppress base cat-file failures or filter the trusted base bytes.
        const baseModes = new Map((await gitRaw(["ls-tree", "-r", "-z", base.sha], projectDir)).split("\0").filter(Boolean).map((entry) => {
          const tab = entry.indexOf("\t");
          return [entry.slice(tab + 1), entry.slice(0, entry.indexOf(" "))];
        }));
        const fileChanges = [];
        for (const file of changedFiles) {
          const mode = baseModes.get(file);
          const baseProblem = mode && !["100644", "100755", "120000"].includes(mode) ? UNCHECKABLE_TRUST_FILE : null;
          const before = mode && !baseProblem
            ? (await run("git", ["cat-file", "blob", `${base.sha}:${file}`], { cwd: projectDir, encoding: null, trim: false })).stdout
            : Buffer.alloc(0);
          const { bytes: after, problem, regular } = readTrustWorktreeFile(cwd, file);
          fileChanges.push({ file, before, after, problem: baseProblem ?? problem });
          if (regular && !problem) {
            try {
              // Feed the safely read bytes, never reopen a worker path. Worktree
              // attributes must apply here exactly as they will during git add.
              const hashed = await run("git", ["hash-object", "-w", "--stdin", `--path=${file}`], { cwd, input: after });
              const sha = hashed.stdout.trim();
              if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error("invalid blob id");
              const committed = (await run("git", ["cat-file", "blob", sha], { cwd: projectDir, encoding: null, trim: false })).stdout;
              // Both views count when Git's attributes change the bytes. When they
              // don't, a second copy would double the diff the validator reads.
              if (!Buffer.from(committed).equals(Buffer.from(after))) fileChanges.push({ file, before, after: committed });
            } catch {
              fileChanges.push({ file, before, after, problem: "could not be converted to committed bytes" });
            }
          }
        }
        // Unlike optional validators, failure to read this deterministic floor
        // must not silently mark sensitive work normal.
        const floor = evaluateTrust({ rules: trustConfig?.sensitive ?? [], changedFiles,
          fileChanges, codeowners: trustedOwners });
        trust = await evaluateDiffTrust({ floor, fileChanges, repository: trustedFiles, reach: trustedReach, tenantColumns: trustConfig?.tenant_columns, judgment: trustConfig?.judgment, previous: continuation?.record?.trust,
          ...trustValidatorSettings(deps), stateRoot: path.join(jobsRoot, ".."),
          askJev: deps.askTrustJev, askJudge: deps.askTrustJudge });
      }
      if (["review", "human"].includes(trust?.level) || continuation?.record?.stakes === "high") stakes = "high";
      const judgeRecord = judged ? { agent: judge?.agent ?? null, provider: judge?.provider ?? null, model: judge?.model ?? null,
        answer: judged.answer, flags: judged.flags, error: judged.error, ...(judged.skipped ? { skipped: true } : {}) } : null;
      const afterStakes = stakes === "high" || ["review", "human"].includes(trust?.level) ? { ...afterWeakRevert, reviewRequired: true, reasons: [...afterWeakRevert.reasons, highStakesNote(judgeRecord, workerMetadata(result ?? attempted).provider, { workerModel: workerMetadata(result ?? attempted).model, record: { general } })] } : afterWeakRevert;
      const afterVisual = visualResult
        ? { ...afterStakes, reviewRequired: true, reasons: [...afterStakes.reasons, visualIssue({ shots: visualResult.screenshots, expected: expectedShots(visualResult.routes), reference: visualResult.reference, status: visualResult.status, reason: visualResult.reason })] }
        : afterStakes;
      const judgeWarning = judged && !judged.skipped ? judgeOverlapWarning(judgePicked) : null;
      // Tests and code ideally come from different vendors.
      const testsVendor = frozenSource?.vendor ? vendorOf(frozenSource.vendor.provider, frozenSource.vendor.model) : null;
      const sameVendorTests = testsVendor && workerNow.provider && testsVendor !== "unknown" && testsVendor === vendorOf(workerNow.provider, workerNow.model)
        ? `TESTS AND CODE FROM ONE VENDOR: the frozen tests (tests-first job ${frozenSource.jobId}) and this build both ran on ${testsVendor}, so a shared blind spot can pass both. Prefer another vendor for one of them.` : null;
      const afterJudgeWarning = judgeWarning || sameVendorTests ? { ...afterVisual, reasons: [...afterVisual.reasons, ...[judgeWarning, sameVendorTests].filter(Boolean)] } : afterVisual;
      const doneOutcomes = [OUTCOMES.WORKER_DONE, OUTCOMES.RECOVERED_SUCCESS];
      const afterFrozenTests = applyFrozenTests(applySpecChecks(applyRefactorContract(applyVerificationPolicy(afterJudgeWarning, independentVerification.status, repoPolicy()),
        { refactor, verificationStatus: independentVerification.status, testChanges: preCommit.testChanges }), specChecks, { done: doneOutcomes }),
        { frozen, nameStatus: preCommit.nameStatus ?? [], verificationStatus: independentVerification.status, done: doneOutcomes });
      // Proofs (lib/proof-contracts.mjs): frozen contracts unchanged, no
      // escape hatch in the work, and the proof verdict. A spec-first job's
      // own rules are in specFirstOutcome.
      let proofChecks = null;
      const touchesProofs = (preCommit.nameStatus ?? []).some((e) => !/^D/.test(e.status ?? "") && proofLanguage(e.path, /\.rs$/.test(e.path) ? readHead(e.path) : null));
      if (!specFirst && repositoryChanged && workerStopReason !== "stopped" && (specs.length || proofProfile || touchesProofs)) {
        try {
          proofChecks = await checkProofs({ frozenSpecs: specs, nameStatus: preCommit.nameStatus ?? [], readHead,
            readBase: (file) => gitRaw(["show", `${base.sha}:${file}`], cwd).catch(() => null),
            addedLines: async (file) => addedLineNumbers(await gitRaw(["diff", "-U0", base.sha, "--", file], cwd)) });
        } catch (error) {
          proofChecks = { frozenChanges: [], escapes: [], proofFiles: [], error: error.message };
        }
      }
      const proofApplied = proofChecks?.error
        ? { outcome: specs.length || proofProfile ? { ...afterFrozenTests, outcome: doneOutcomes.includes(afterFrozenTests.outcome) ? OUTCOMES.NEEDS_REVIEW : afterFrozenTests.outcome, reviewRequired: true, commitAllowed: false,
            commitBlockedReason: afterFrozenTests.commitBlockedReason ?? `proof checks failed to run: ${proofChecks.error}`, reasons: [...afterFrozenTests.reasons, `NOT PROVED: proof checks failed to run: ${proofChecks.error}`] } : afterFrozenTests, proof: null }
        : applyProofChecks(afterFrozenTests, { checks: proofChecks, frozen: specs.length > 0, proofProfile, profile: verification ?? null, verificationStatus: independentVerification.status, done: doneOutcomes });
      const sameVendorSpecs = frozenSpecSource?.vendor && workerNow.provider && vendorOf(frozenSpecSource.vendor.provider, frozenSpecSource.vendor.model) !== "unknown"
        && vendorOf(frozenSpecSource.vendor.provider, frozenSpecSource.vendor.model) === vendorOf(workerNow.provider, workerNow.model)
        ? `SPECS AND CODE FROM ONE VENDOR: the frozen contracts (spec-first job ${frozenSpecSource.jobId}) and this build both ran on ${vendorOf(workerNow.provider, workerNow.model)}, so a shared misreading of the criteria can pass both. Prefer another vendor for one of them.` : null;
      const afterProofs = sameVendorSpecs ? { ...proofApplied.outcome, reasons: [...proofApplied.outcome.reasons, sameVendorSpecs] } : proofApplied.outcome;

      // Strict checks (lib/strict-checks.mjs): no new suppression, no weakened
      // checker configuration, no type error the base didn't have. Only for
      // work that verified: a failed job is refused already.
      const strictMode = strictChecksMode({ policy: repoPolicy()?.strict_checks ?? null, job: strictChecks, stakes });
      let strictRecord = null, afterStrict = afterProofs;
      if (strictMode !== "off" && mode === "implement" && !writesExpectations && repositoryChanged && workerStopReason !== "stopped" && independentVerification.status === "pass") {
        const untracked = new Set((preCommit.nameStatus ?? []).filter((e) => e.untracked).map((e) => e.path));
        const live = (preCommit.nameStatus ?? []).filter((e) => !/^D/.test(e.status ?? "")).map((e) => e.path);
        const added = (preCommit.nameStatus ?? []).filter((e) => e.untracked || /^A/.test(e.status ?? "")).map((e) => e.path);
        const production = new Set(preCommit.testChanges?.production_files_changed ?? []);
        const linesOf = async (file) => untracked.has(file)
          ? { added: (readHead(file) ?? "").split("\n").map((text, i) => ({ line: i + 1, text })), removed: [] }
          : diffLines(await gitRaw(["diff", "-U0", base.sha, "--", file], cwd));
        clock.start("strict checks");
        const suppressions = [], anys = [], config = [];
        for (const file of live) {
          if (!production.has(file) && !isCheckerConfig(file)) continue;
          let lines;
          try { lines = await linesOf(file); } catch { continue; }
          if (production.has(file)) { const found = scanSuppressions(file, lines.added); suppressions.push(...found.suppressions); anys.push(...found.anys); }
          config.push(...scanCheckerConfig(file, lines, { headText: readHead(file) }));
        }
        let typeChecks = null;
        const planned = typeChecksFor(cwd, { changedFiles: live, productionFiles: live.filter((f) => production.has(f)) });
        if (planned.checks.length && verificationFlow?.runToolsOnJobAndBase) {
          try {
            const ran = await verificationFlow.runToolsOnJobAndBase({ cwd, jobId, baseSha: base.sha, branch, mode, record: preCommit, toolName: "strict-checks",
              commandsFor: (tree) => (tree === cwd ? planned.checks : baseChecks(tree, planned.checks)).map((c) => c.command) });
            if (ran.problem) typeChecks = { problem: ran.problem, skipped: planned.skipped, results: [] };
            else {
              const baseByCommand = new Map((ran.baseCommands ?? []).map((command, i) => [command.replace(/ -- .*$/, ""), ran.base[i]]));
              typeChecks = { skipped: planned.skipped, results: planned.checks.map((check, i) => {
                const head = parseDiagnostics(check.tool, ran.head[i]?.output, { dir: check.dir });
                if (!head.complete) return { tool: check.tool, dir: check.dir ?? null, notRun: head.reason };
                const baseRun = baseByCommand.get(check.command.replace(/ -- .*$/, ""));
                const before = baseRun ? parseDiagnostics(check.tool, baseRun.output, { dir: check.dir }) : { complete: true, diagnostics: [] };
                if (!before.complete) return { tool: check.tool, dir: check.dir ?? null, notRun: `on the base: ${before.reason}` };
                const split = classifyFresh(newDiagnostics(before.diagnostics, head.diagnostics), { tool: check.tool, base: before.diagnostics, changedFiles: checkScope(check, live), addedFiles: added });
                return { tool: check.tool, dir: check.dir ?? null, baseCount: before.diagnostics.length, headCount: head.diagnostics.length,
                  fresh: split.blocking.slice(0, 50), freshCount: split.blocking.length, flagged: split.flagged.slice(0, 50), flaggedCount: split.flagged.length };
              }) };
            }
          } catch (error) { typeChecks = { problem: `strict checks failed to run: ${error.message}`, skipped: planned.skipped, results: [] }; }
        } else if (planned.skipped.length) typeChecks = { skipped: planned.skipped, results: [] };
        strictRecord = { mode: strictMode, suppressions, anys, config, typeChecks };
        afterStrict = applyStrictChecks(afterProofs, { mode: strictMode, suppressions, anys, config, typeChecks });
      }

      // Differential checking (lib/differential.mjs): a refactor's changed
      // Python functions against the base's, with CrossHair.
      let differential = null, afterDifferential = afterStrict;
      if (refactor && mode === "implement" && repositoryChanged && workerStopReason !== "stopped" && independentVerification.status === "pass") {
        clock.start("differential check");
        const plan = differentialPlan(cwd, { files: codeFilesChanged, readBase: (file) => { try { return execHostGitSync(cwd, ["show", `${base.sha}:${file}`], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }); } catch { return null; } } });
        const copies = [...new Map(plan.targets.map((t) => [baseCopyPath(t.file, t.base), t.base]))];
        let results = [], problem = null, cleanupFailed = null;
        if (plan.targets.length) {
          try {
            for (const [copy, text] of copies) writeWorktreeFile(cwd, path.join(cwd, copy), text);
            const ran = await runIndependentVerification({ profile: "differential", toolName: "differential", toolCommands: plan.targets.map((t) => differentialCommand(cwd, t)),
              cwd, jobId: `${jobId}-differential`, baseSha: base.sha, branch, mode, record: preCommit });
            if (!ran.toolResults) problem = `CrossHair didn't run: ${ran.reason ?? "unknown"}`;
            else results = plan.targets.map((t, i) => ({ file: t.file, name: t.name, ...parseDifferential(ran.toolResults[i]?.output) }));
          } catch (error) { problem = `differential check failed to run: ${error.message}`; }
          finally {
            for (const [copy] of copies) { try { fs.rmSync(path.join(cwd, copy), { force: true }); } catch (error) { cleanupFailed = `${copy}: ${error.message}`; } }
            const left = copies.map(([copy]) => copy).filter((copy) => fs.existsSync(path.join(cwd, copy)));
            if (left.length) cleanupFailed = cleanupFailed ?? `${left.join(", ")} still in the worktree`;
          }
        }
        differential = { results, skipped: plan.skipped, problem };
        afterDifferential = applyDifferential(afterStrict, differential);
        if (cleanupFailed) afterDifferential = { ...afterDifferential, outcome: OUTCOMES.NEEDS_REVIEW, commitAllowed: false, reviewRequired: true,
          commitBlockedReason: `the differential check's base copies could not be removed: ${cleanupFailed}`, reasons: [...afterDifferential.reasons, `DIFFERENTIAL CLEANUP FAILED: ${cleanupFailed}`] };
      }
      const finalOutcome = afterDifferential;
      const proofVerdict = proofApplied.proof;

      const proposalDiff = criteria?.length && regressionCheck?.status === "pass" && finalOutcome.commitAllowed ? await jobDiff(true) : "";
      progress("commit");
      clock.start("commit and record");
      const commit = await createCoordinatorCommit({ cwd, jobId, outcome: finalOutcome,
        message: coordinatorCommitMessage({ task: continuation?.record?.objective ?? originalTask, subject: commitSubject, note: reportValidation?.note ?? null, jobId, workerId, recovered: Boolean(finalOutcome.recovered), provider: (result ?? attempted)?.provider ?? null, model: (result ?? attempted)?.model ?? null, continuedFrom: continuedFrom?.jobId ?? null }) });
      const acceptanceProposals = await jobAcceptanceProposals({ criteria, commit, regressionCheck, diff: () => proposalDiff });
      progress("record");
      const record = await collectGitRecord({ cwd, baseSha: base.sha, branch, baseRef: base.ref, jobId }), worker = workerMetadata(result ?? attempted);

      let coordinatorStatus = COORDINATOR_STATUS_BY_OUTCOME[finalOutcome.outcome] ?? "incomplete";
      const issues = [...finalOutcome.reasons, ...(trustAdmission?.notes ?? []), ...(preCommit.issues ?? [])];
      const timingIssue = timeoutTimingIssue(timing, { timedOut: mainTimedOut, stopReason: workerStopReason, outcome: finalOutcome.outcome });
      if (timingIssue) issues.push(timingIssue);
      if (workerStopReason === "stopped") {
        const request = readStopRequest(jobDir);
        issues.push(`stopped on request${request?.reason ? `: ${request.reason}` : ""}; the worktree is kept, so continue_from can pick the work up (on another model too)`);
      } else if (workerError) issues.push(`worker error: ${workerErrorLine(workerError)}`);
      // OpenClaw's own cleanup failing after a finished run is benign once the report
      // is recovered, and it happens on most Codex jobs: kept on the record for
      // stats, out of the issues the General reviews.
      const runnerNotes = [];
      if ((result ?? attempted)?.salvaged) runnerNotes.push(`runner cleanup failed after the run (${(result ?? attempted).salvagedFrom}); the worker's report was recovered from the run's transcript`);
      if (jevClaims?.error) issues.push(`Jev report check skipped (${jevClaims.error}); this job's result doesn't depend on it`);
      if (judged?.error) issues.push(`Judge ${judged.skipped ? "skipped" : "didn't answer"} (${judged.error}); this job's result doesn't depend on it`);
      if (workerFailed || workerTimedOut) { const restarted = vmRestartIssue(vmStartedBefore, deps.podmanVmStartedAt?.() ?? null); if (restarted) issues.unshift(restarted); }
      if (repositoryChanged && !commit.created) {
        if (coordinatorStatus === "complete") coordinatorStatus = "incomplete";
        // A timed-out or crashed worker can still leave real, salvageable work
        // behind (observed directly: a timed-out job produced a correct,
        // compiling edit that a nom refuses to auto-commit, and the only way to
        // learn it existed was to read the retained worktree by hand). Stating
        // the diffstat right in the issue a caller actually reads -- not just
        // buried in the full manifest's git record -- is what makes "go look at
        // the worktree" worth doing instead of discarding the job.
        if (record.filesChanged > 0) issues.push(`repository changes remain uncommitted (${record.filesChanged} file(s), +${record.additions}/-${record.deletions}): ${commit.reason}`);
      }
      const failures = worker.toolSummary?.failures ?? 0; if (failures > 0) issues.push(`worker recorded ${failures} tool failure(s)`);
      // nomArmy's own reference patches (reference_commits) aren't the worker's junk.
      const junk = record.ignoredRuntimeJunk.filter((f) => !f.startsWith(`${REFERENCE_DIR}/`));
      if (junk.length) issues.push(`runtime junk ignored: ${junk.join(", ")}`);
      if (record.testChanges.reviewRequired) issues.push(...record.testChanges.reviewFlags.map(f => `TEST CHANGE REVIEW: ${f}`));
      if (record.filesChanged > 0 && claimsNoChange(reportValidation?.fields)) issues.push(`REPORT CONTRADICTS DIFF: the report says nothing was changed, but the diff changes ${record.filesChanged} file(s), +${record.additions}/-${record.deletions}`);
      if (reportRecoveryAttempted) {
        const cause = workerStopReason === "idle_diff" ? "the idle-diff circuit breaker ended the work phase early"
          : workerStopReason === "idle_background_process" ? "the worker abandoned a backgrounded process and the session stalled"
          : workerStopReason === "openclaw_internal_timeout" ? "OpenClaw's own internal turn timeout fired before nomArmy's outer deadline"
          : workerStopReason === "timeout" ? "the work phase reached its reserved-time deadline"
          : "the first reply left no usable report";
        issues.push(reportRecovered
          ? `report recovered via a follow-up call after ${cause}`
          : `report-recovery follow-up call did not produce a usable report either (${cause})`);
      }

      if (trust?.level === "human") issues.unshift(`HUMAN REVIEW REQUIRED (trust): ${trust.reasons.map((entry) => entry.reason).join("; ")}`);

      // The nom's own test runs, which its report doesn't time. Null when the
      // agent keeps no transcript nomArmy can read.
      const timedWorkerCommands = await readTimedCommands(path.join(runtimeDir, "state"), { sinceMs: workerStartedMs });
      const workerTests = timedWorkerCommands ? workerTestRuns(timedWorkerCommands, { profileCommands: verificationCommands }) : null;
      const metrics = buildMetrics({ result: result ?? attempted, record, reportValidation, outcome: finalOutcome, workerElapsedMs, totalElapsedMs: Date.now() - jobStartedMs, regressionCheckElapsedMs, transientAbortRetried });
      const manifest = { general, version: VERSION, jobId, workerId: workerId || jobId, mode, projectDir, worktree, branch, startedAt, finishedAt,
        objective: originalTask, acceptance: acceptance ?? [], ...(criteria ? { criteria } : {}), ...(acceptanceProposals !== undefined ? { acceptanceProposals } : {}), verificationProfile: verification ?? null, ...(continuedFrom ? { continuedFrom } : {}), ...(stakes ? { stakes } : {}),
        ...(trust ? { trust } : {}),
        ...(trustAdmission ? { trustAdmission } : {}),
        ...(testsFirst ? { testsFirst: true } : {}),
        ...(specFirst ? { specFirst: { files: specFiles.filter((f) => proofLanguage(f.path, f.text)).map((f) => f.path), holes: specFiles.reduce((n, f) => n + parseHoles(f.text).holes.length, 0) } } : {}),
        ...(specs.length ? { frozenSpecs: specs.map((spec) => spec.file), ...(frozenSpecSource ? { frozenSpecsFrom: { jobId: frozenSpecSource.jobId, commit: frozenSpecSource.commit, vendor: frozenSpecSource.vendor } } : {}) } : {}),
        ...(proofVerdict ? { proof: proofVerdict } : {}),
        ...(strictRecord ? { strictChecks: strictRecord } : {}),
        ...(differential ? { differential } : {}),
        ...(frozen.length ? { frozenTests: frozen, ...(frozenSource ? { frozenFrom: { jobId: frozenSource.jobId, commit: frozenSource.commit, vendor: frozenSource.vendor } } : {}) } : {}),
        ...(allowTestRemoval ? { allowTestRemoval: true } : {}),
        ...(specChecksRecord(specChecks) ? { specChecks: specChecksRecord(specChecks) } : {}),
        ...(visualResult ? { visual: visualResult } : {}),
        ...(mutation ? { mutation: { ...mutation, elapsedSeconds: Math.round((mutationElapsedMs ?? 0) / 1000) } } : {}),
        ...(jevClaims || judged ? { validators: { ...(jevClaims ? { jev: { check: "report-claims", verdict: jevClaims.verdict, flagged: Boolean(jevClaims.flag), error: jevClaims.error, truncated: Boolean(jevClaims.truncated), inputTokens: jevClaims.usage } } : {}), ...(judged ? { judge: judgeRecord } : {}) } } : {}),
        ...(contractCheck.record.affected.length || contractCheck.record.bounded ? { contract: contractCheck.record } : {}),
        outcome: finalOutcome.outcome, ...(finalOutcome.reportMismatch ? { reportMismatch: finalOutcome.reportMismatch } : {}), recovered: finalOutcome.recovered, recoveryAttempted: finalOutcome.recoveryAttempted,
        reportRecoveryAttempted, reportRecovered,
        reviewRequired: finalOutcome.reviewRequired || record.testChanges.reviewRequired,
        coordinatorStatus, issues: [...issues, ...(independentVerification.issues ?? [])], runnerNotes, reportValidation, independentVerification,
        // Original, unsubstituted regressionCheck (real "restore_failed" status
        // visible here even though resolveOutcome above only ever saw a
        // not_run-substituted view) -- full transparency for the caller.
        regressionCheck,
        testSelectionRisk: selectionRisk,
        unwiredDefinitions,
        testChanges: record.testChanges, metrics,
        worktreePointerBefore: beforePointer, worktreePointerAfterWorker: afterPointer, worktreeRetained: Boolean(worktree),
        commit, gitBeforeCoordinatorCommit: preCommit, git: record, worker, workerError, workerStopReason,
        budgets: recordedBudgets(result ?? attempted, "implement", task),
        timeBudget, timing, steps: clock.summary(), workerTests,
        // requestedReasoning is always what the caller passed, even when it has
        // no effect: profile "coder"'s shipped default (Qwen3-Coder-Next) has no
        // thinking mode and always runs with it off (see jobSchema's `reasoning`
        // description), but NOMARMY_WORKER_MODEL_THINKING lets an operator who
        // configured a different, reasoning-capable model into that slot turn
        // it back on. Coercing this field itself to "off" reads as nomArmy
        // silently discarding the caller's input, which it is not --
        // reasoningApplied is what the field previously conflated it with.
        requestedProfile: profile, requestedReasoning: reasoning, reasoningApplied: resolveReasoningApplied({ result, profile, reasoning, workerModelThinkingSupported }), execution };
      if (autoCorrectionOf) manifest.autoCorrectionOf = autoCorrectionOf;
      // Written before the job settles, so a waiter keeps waiting for the round.
      if (wantsAutoCorrection(manifest, { autoCorrect, isCorrection: Boolean(autoCorrectionOf) })) manifest.autoCorrection = { state: "pending" };
      fs.writeFileSync(path.join(jobDir, "metadata.json"), JSON.stringify(manifest, null, 2));
      if (result) fs.writeFileSync(path.join(jobDir, "result.json"), JSON.stringify(result, null, 2));
      progress("finished", { coordinatorStatus, outcome: finalOutcome.outcome });
      return { ok: coordinatorStatus === "complete", report: report || "(worker returned no final report)", manifest, jobDir };
    } catch (error) {
      const failure = { version: VERSION, jobId, workerId: workerId || jobId, mode, branch, worktree, ...(stakes ? { stakes } : {}), outcome: OUTCOMES.WORKER_FAILED,
        coordinatorStatus: "failed", ...(criteria ? { criteria } : {}), error: error.stack || error.message, ...(/^git /.test(error.message) ? { issues: [processErrorSummary(error)] } : {}), retained: Boolean(worktree), worktreeRetained: Boolean(worktree), execution };
      fs.writeFileSync(path.join(jobDir, "failure.json"), JSON.stringify(failure, null, 2));
      progress("finished", { coordinatorStatus: "failed", outcome: OUTCOMES.WORKER_FAILED });
      return { ok: false, report: `LOCAL WORKER FAILED:\n${error.stack || error.message}`, manifest: failure, jobDir };
    }
  }

  // A scout reads a detached snapshot of the base commit and never commits. Its
  // citations are resolved against that same commit through Git, not against
  // the worktree, so a scout that wrote to its snapshot cannot forge evidence.
  // A clean scout worktree holds no work and is removed; a dirty one is retained
  // because a scout that wrote is a scout that misbehaved, and that is worth a look.
  async function executeScout({ general = deps.generalIdentity?.() ?? null, task, acceptance, base, jobId, jobDir, runtimeDir, timeoutSeconds, profile, reasoning, pool = null, subscriptionWorker = null, onBehalfOf = null, model = null, reportSize = null, workerId, progress, jobStartedMs, reviews = null }) {
    const mode = "scout", worktree = path.join(jobDir, "worktree");
    let worktreeRetained = false;
    try {
      progress("worktree");
      await addWorktree({ worktree, baseSha: base.sha, jobId, jobDir });
      const sealedPointer = recordCreatedWorktree(worktree);
      const startedAt = new Date().toISOString();

      // Place the deterministic evidence CLI where the sandbox can run it. It
      // lives under .openclaw/, which the Git record already treats as runtime
      // junk, so its presence does not dirty the snapshot. The sandbox image has
      // Node; the script has no dependencies.
      const evidenceTool = ".openclaw/nomarmy-evidence.mjs";
      try {
        fs.mkdirSync(path.join(worktree, ".openclaw"), { recursive: true });
        fs.copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "repo-query.mjs"), path.join(worktree, evidenceTool));
      } catch (error) { fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} evidence tool not placed: ${error.message}\n`); }
      const evidencePlaced = fs.existsSync(path.join(worktree, evidenceTool));

      let result = null, attempted = null, workerFailed = false, workerTimedOut = false, workerStopReason = null, workerError = null;
      const workerStartedMs = Date.now();
      progress("worker");
      try {
        // The run gets the work share; the reserve stays for report recovery
        // below. Scouts had none, so a timed-out scout left about 0 seconds
        // and its findings were never recovered.
        result = await runWorkerWithTiming({ task, acceptance, verification: null, mode, cwd: worktree, baseRef: base.ref, baseSha: base.sha, timeoutSeconds: deriveTimeBudget({ timeoutSeconds }).workTimeoutSeconds, runtimeDir, profile, reasoning, pool, subscriptionWorker, onBehalfOf, model, reportSize, jobDir, workerId: workerId || jobId, evidenceTool: evidencePlaced ? evidenceTool : null }, deriveTimeBudget({ timeoutSeconds }));
      } catch (error) {
        workerFailed = true;
        // error.timedOut is set only by our own spawn timer (run(), above) --
        // it means the process actually ran past timeoutSeconds and we killed
        // it. A regex over error.message used to also match "timed out"
        // anywhere inside OpenClaw's raw stdout/stderr, which get embedded
        // verbatim in a plain nonzero-exit error; an unrelated internal
        // message (e.g. a sub-tool's own timeout) then mislabeled a fast
        // crash as WORKER_TIMEOUT, which changes downstream handling (a
        // timed-out worker's partial work is never auto-committed).
        workerTimedOut = Boolean(error.timedOut);
        workerStopReason = error.stopReason ?? null;
        workerError = error.stack || error.message;
        attempted = error.partialResult ?? attempted;
      }
      const workerElapsedMs = Date.now() - workerStartedMs;
      if (result && (result.timedOut === true || result.status === "timeout" || result.status === "timed_out")) workerTimedOut = true;
      const timing = (result ?? attempted)?.timing;
      const mainTimedOut = workerTimedOut && !["idle_diff", "idle_background_process", "stopped"].includes(workerStopReason);
      const finishedAt = new Date().toISOString(), reportText = workerFailed ? "" : finalText(result);

      progress("verification");
      // Parse and verify against the budget the worker's prompt was built
      // with (its agent's tier), not the server-wide local one. The local
      // limits here cut a frontier scout's 24 findings to 12 and, having
      // dropped some, also knocked a correctly formatted report into lenient
      // mode -- both reported from a real Senti run.
      const used = result?.budgetsUsed ?? budgetState.budgets;
      let report = parseScoutReport(reportText, used.scout);

      // See shouldAttemptScoutRecovery's own doc comment: this only fires when
      // the report is genuinely unusable, gated by whatever time is actually
      // left against the caller's original timeout (the reserve held back
      // from the run above).
      let reportRecoveryAttempted = false, reportRecovered = false;
      // At least the reserve, as implement's recovery gets: nomArmy's own kill
      // lands 30s after OpenClaw's timer, which would otherwise eat it.
      const remainingSeconds = Math.max(deriveTimeBudget({ timeoutSeconds }).reportReserveSeconds, timeoutSeconds - Math.round(workerElapsedMs / 1000));
      if (shouldAttemptScoutRecovery({ workerFailed, workerTimedOut, report, remainingSeconds })) {
        reportRecoveryAttempted = true;
        // What the first run left, in case the follow-up can't see its session.
        let filesRead = [], earlierReply = reportText;
        try {
          const first = await readOpenClawTranscript(path.join(runtimeDir, "state"));
          if (first.available) { filesRead = first.filesRead ?? []; earlierReply = earlierReply || first.lastAssistantText || ""; }
        } catch { /* the reply alone still helps */ }
        try {
          const recoveryResult = await runOpenClaw({
            task, acceptance, verification: null, mode, cwd: worktree, baseRef: base.ref, baseSha: base.sha,
            timeoutSeconds: remainingSeconds, runtimeDir, profile, reasoning, pool, subscriptionWorker, onBehalfOf, model, reportSize, jobDir, workerId: workerId || jobId,
            evidenceTool: evidencePlaced ? evidenceTool : null,
            overridePrompt: scoutReportRecoveryPrompt({ report: used.report.scout, question: task, acceptance, earlierReply, filesRead }), logSuffix: "-recovery",
          });
          const recoveryReport = parseScoutReport(finalText(recoveryResult), (recoveryResult?.budgetsUsed ?? used).scout);
          if (!isScoutReportUnusable(recoveryReport)) {
            report = recoveryReport; reportRecovered = true;
            // Mirrors executeImplement's identical reset: nomArmy paused the
            // run on purpose to make room for this call, so a recovered report
            // now goes through the normal outcome path instead of staying
            // pinned to whatever workerFailed/workerTimedOut said before it.
            workerFailed = false; workerTimedOut = false;
          }
        } catch (error) {
          fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} scout report-recovery call failed: ${error.stack || error.message}\n`);
        }
      }

      requireWorktreePointer(worktree, sealedPointer);
      const record = await collectGitRecord({ cwd: worktree, baseSha: base.sha, branch: null, baseRef: base.ref, jobId });
      const dirty = record.repoStatusFiles.length > 0;
      const readFile = async p => { try { return await gitRaw(["show", `${base.sha}:${p}`], projectDir); } catch { return null; } };
      const verified = await verifyCitations(report.findings, { readFile, limits: used.scout });
      // Jev: do the cited lines support each finding? Only adds flags.
      let jevCitations = null;
      const jevScout = jevSettingsFor("scout-citations");
      if (jevScout && verified?.findings?.length) {
        try { jevCitations = await checkScoutCitations({ findings: verified.findings, settings: jevScout, readFile }); }
        catch (error) { jevCitations = { flags: [], checked: 0, errors: [error.message], usage: 0, verdicts: [] }; }
        for (const f of jevCitations.flags) verified.findings[f.index].jev = { verdict: f.verdict, probability: f.probability };
      }
      const outcome = resolveScoutOutcome({ report, verified, workerFailed, workerTimedOut, dirty });
      if (jevCitations?.flags.length) outcome.reviewRequired = true;

      progress("record");
      if (outcome.retainWorktree) worktreeRetained = true;
      else {
        try { assertRegisteredWorktree(worktree); reclaimSandboxOwnership(worktree); await run("git", ["worktree", "remove", "--force", worktree], { cwd: projectDir }); }
        catch (error) { worktreeRetained = fs.existsSync(worktree); outcome.reasons.push(worktreeRemovalHint(error.message, worktree) ?? error.message); outcome.reviewRequired = true; }
      }

      const worker = workerMetadata(result ?? attempted);
      const issues = [...outcome.reasons];
      const timingIssue = timeoutTimingIssue(timing, { timedOut: mainTimedOut, stopReason: workerStopReason, outcome: outcome.outcome });
      if (timingIssue) issues.push(timingIssue);
      if (verified.supported === 0) issues.push(`No finding had a resolved citation. Full worker reply: ${path.join(jobDir, reportRecovered ? "openclaw-recovery.stdout.log" : "openclaw.stdout.log")}. The scout format requires cited findings; prose belongs in an implement job on a file.`);
      if (workerError) issues.push(`scout error: ${workerErrorLine(workerError)}`);
      // OpenClaw's own cleanup failing after a finished run is benign once the report
      // is recovered, and it happens on most Codex jobs: kept on the record for
      // stats, out of the issues the General reviews.
      const runnerNotes = [];
      if ((result ?? attempted)?.salvaged) runnerNotes.push(`runner cleanup failed after the run (${(result ?? attempted).salvagedFrom}); the scout's report was recovered from the run's transcript`);
      const failures = worker.toolSummary?.failures ?? 0; if (failures > 0) issues.push(`scout recorded ${failures} tool failure(s)`);
      if (dirty) issues.push(`snapshot changed: ${record.repoStatusFiles.join(", ")}`);
      if (jevCitations?.flags.length) issues.push(`CITATIONS MAY NOT SUPPORT FINDINGS (Jev): ${jevCitations.flags.map((f) => `"${String(verified.findings[f.index].text).slice(0, 80)}${String(verified.findings[f.index].text).length > 80 ? "..." : ""}" (${f.verdict}, ${f.probability.toFixed(2)})`).join("; ")}. Read those cited lines before relying on them; they're marked [JEV] in the report.`);
      if (jevCitations?.errors.length) issues.push(`Jev citation check skipped or incomplete (${jevCitations.errors.join("; ")}); this job's result doesn't depend on it`);
      if (reportRecoveryAttempted) {
        issues.push(reportRecovered
          ? "scout report recovered via a follow-up call after the first reply was cut off"
          : "scout report-recovery follow-up call did not produce a usable report either");
      }

      // The number this project is for: repository content the scout pulled
      // through its tools (what the coordinator would otherwise have carried)
      // against the size of what the coordinator receives instead.
      const transcript = await measureReads(path.join(runtimeDir, "state"), worker, { cwd: worktree, sinceMs: jobStartedMs });
      let rendered = renderScoutReport({ report, verified, outcome, baseSha: base.sha });
      // Only repository reads count. tool_search, sessions_* and other harness
      // chatter is the agent framework talking to itself, and counting it made
      // a two-file scout look like a 4x saving on the second live run.
      const displacement = estimateDisplacement({ readChars: transcript.available ? transcript.repoReadChars : null, deliveredChars: rendered.length + 400 /* the compact record that travels with it */ });
      if (transcript.available) {
        const harness = transcript.harnessChars ? ` (plus ~${Math.round(transcript.harnessChars / 4)} tokens of harness tool output, not counted)` : "";
        rendered += `\n\nCONTEXT (estimate): scout read ~${displacement.frontier_read_tokens_est} tokens of repository content across ${transcript.filesRead.length} file(s) and ${transcript.toolCalls.length} tool call(s)${harness}; `
          + `this report is ~${displacement.delivered_tokens_est} tokens -> ${displacement.verdict.toUpperCase()}: ${displacement.note}`;
      } else rendered += `\n\nCONTEXT (estimate): unavailable (${transcript.reason})`;
      if (displacement.verdict === "negative") issues.push("negative displacement: this scout cost more coordinator context than reading directly would have");

      const metrics = {
        ...buildMetrics({ result: result ?? attempted, record: null, reportValidation: null, outcome: null, workerElapsedMs, totalElapsedMs: Date.now() - jobStartedMs }),
        report_truncated: report.truncated, report_strict: report.strict, worker_timeout: workerTimedOut,
        scout_findings_supported: verified.supported, scout_findings_unsupported: verified.unsupported,
        scout_findings_weak: verified.weak, scout_excerpt_lines: verified.excerptLinesUsed,
        scout_model_calls: transcript.available ? transcript.modelCalls : null,
        scout_tool_calls: transcript.available ? transcript.toolCalls.length : null,
        scout_files_read: transcript.available ? transcript.filesRead.length : null,
        frontier_read_tokens_est: displacement.frontier_read_tokens_est,
        delivered_tokens_est: displacement.delivered_tokens_est,
        displaced_tokens_est: displacement.displaced_tokens_est,
        displacement_verdict: displacement.verdict
      };
      const manifest = { general, version: VERSION, jobId, workerId: workerId || jobId, mode, projectDir, worktree: worktreeRetained ? worktree : null, branch: null, baseSha: base.sha, startedAt, finishedAt,
        objective: task, mustCover: acceptance ?? [], ...(reviews ? { reviews } : {}),
        ...(jevCitations ? { validators: { jev: { check: "scout-citations", checked: jevCitations.checked, flags: jevCitations.flags, errors: jevCitations.errors, inputTokens: jevCitations.usage } } } : {}),
        outcome: outcome.outcome, coordinatorStatus: outcome.coordinatorStatus, reviewRequired: outcome.reviewRequired, issues, runnerNotes,
        scout: { question: report.question, confidence: report.confidence, notFound: report.notFound,
          findings: verified.findings, supported: verified.supported, unsupported: verified.unsupported, weak: verified.weak,
          excerptLinesUsed: verified.excerptLinesUsed, excerptTruncated: verified.excerptTruncated,
          reportParse: { present: report.present, strict: report.strict, lenient: report.lenient, truncated: report.truncated, parseMode: report.parseMode, reason: report.reason, droppedFindings: report.droppedFindings, overflowed: Boolean(report.overflowed) } },
        transcript: transcript.available
          ? { modelCalls: transcript.modelCalls, toolCalls: transcript.toolCalls, filesRead: transcript.filesRead, commands: transcript.commands, toolResultChars: transcript.toolResultChars, assistantChars: transcript.assistantChars, dbPath: transcript.dbPath }
          : { available: false, reason: transcript.reason },
        displacement, reportRecoveryAttempted, reportRecovered,
        dirty, snapshotChanges: record.repoStatusFiles, worktreeRetained, metrics, worker, workerError, workerStopReason, timing,
        budgets: recordedBudgets(result ?? attempted, "scout", task),
        // requestedReasoning is always what the caller passed, even when it has
        // no effect: profile "coder"'s shipped default (Qwen3-Coder-Next) has no
        // thinking mode and always runs with it off (see jobSchema's `reasoning`
        // description), but NOMARMY_WORKER_MODEL_THINKING lets an operator who
        // configured a different, reasoning-capable model into that slot turn
        // it back on. Coercing this field itself to "off" reads as nomArmy
        // silently discarding the caller's input, which it is not --
        // reasoningApplied is what the field previously conflated it with.
        requestedProfile: profile, requestedReasoning: reasoning, reasoningApplied: resolveReasoningApplied({ result, profile, reasoning, workerModelThinkingSupported }), execution };
      fs.writeFileSync(path.join(jobDir, "metadata.json"), JSON.stringify(manifest, null, 2));
      if (reviews) {
        try {
          const job = JSON.parse(fs.readFileSync(path.join(jobsRoot, reviews, "metadata.json"), "utf8"));
          recordReviewEvidence({ stateDir: path.dirname(jobsRoot), operatorDir: projectDir, review: manifest, job });
        } catch (error) {
          // The finished review remains available; trust review retries collection.
          manifest.issues.push(`Trust learning evidence not recorded: ${error.message}`);
          fs.writeFileSync(path.join(jobDir, "metadata.json"), JSON.stringify(manifest, null, 2));
        }
      }
      if (result) fs.writeFileSync(path.join(jobDir, "result.json"), JSON.stringify(result, null, 2));
      progress("finished", { coordinatorStatus: outcome.coordinatorStatus, outcome: outcome.outcome });
      return { ok: outcome.coordinatorStatus === "complete", report: rendered, manifest, jobDir };
    } catch (error) {
      const failure = { version: VERSION, jobId, workerId: workerId || jobId, mode, branch: null, worktree: fs.existsSync(worktree) ? worktree : null, outcome: OUTCOMES.WORKER_FAILED,
        coordinatorStatus: "failed", error: error.stack || error.message, ...(/^git /.test(error.message) ? { issues: [processErrorSummary(error)] } : {}), worktreeRetained: fs.existsSync(worktree), execution };
      fs.writeFileSync(path.join(jobDir, "failure.json"), JSON.stringify(failure, null, 2));
      progress("finished", { coordinatorStatus: "failed", outcome: OUTCOMES.WORKER_FAILED });
      return { ok: false, report: `SCOUT FAILED:\n${error.stack || error.message}`, manifest: failure, jobDir };
    }
  }

  // A decompose job is scout's read-only chassis (detached worktree, evidence
  // tool, dirty-check, transcript/displacement accounting) with a different
  // question and a different report shape: it proposes independent subtasks
  // instead of answering a question. Written as its own function rather than
  // factored into a shared chassis with executeScout -- both were near-
  // identical already before this, and this codebase's own convention (see
  // executeImplement/executeScout) is separate top-level functions per mode,
  // not a parameterized one. The proposal is informational, exactly like a
  // scout's findings: nothing here ever calls executeJob/local_workers, and
  // commitAllowed/selectUnionCandidates are both hard-gated on mode ===
  // "implement" elsewhere, so a decompose result can never be auto-dispatched
  // or unioned even by accident.
  async function executeDecompose({ general = deps.generalIdentity?.() ?? null, task, acceptance, base, jobId, jobDir, runtimeDir, timeoutSeconds, profile, reasoning, pool = null, subscriptionWorker = null, onBehalfOf = null, model = null, reportSize = null, workerId, progress, jobStartedMs }) {
    const mode = "decompose", worktree = path.join(jobDir, "worktree");
    let worktreeRetained = false;
    try {
      progress("worktree");
      await addWorktree({ worktree, baseSha: base.sha, jobId, jobDir });
      const sealedPointer = recordCreatedWorktree(worktree);
      const startedAt = new Date().toISOString();

      const evidenceTool = ".openclaw/nomarmy-evidence.mjs";
      try {
        fs.mkdirSync(path.join(worktree, ".openclaw"), { recursive: true });
        fs.copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "repo-query.mjs"), path.join(worktree, evidenceTool));
      } catch (error) { fs.appendFileSync(path.join(jobDir, "coordinator.log"), `${new Date().toISOString()} evidence tool not placed: ${error.message}\n`); }
      const evidencePlaced = fs.existsSync(path.join(worktree, evidenceTool));

      let result = null, attempted = null, workerFailed = false, workerTimedOut = false, workerStopReason = null, workerError = null;
      const workerStartedMs = Date.now();
      progress("worker");
      try {
        result = await runWorkerWithTiming({ task, acceptance, verification: null, mode, cwd: worktree, baseRef: base.ref, baseSha: base.sha, timeoutSeconds, runtimeDir, profile, reasoning, pool, subscriptionWorker, onBehalfOf, model, reportSize, jobDir, workerId: workerId || jobId, evidenceTool: evidencePlaced ? evidenceTool : null }, deriveTimeBudget({ timeoutSeconds }));
      } catch (error) {
        workerFailed = true;
        workerTimedOut = Boolean(error.timedOut);
        workerStopReason = error.stopReason ?? null;
        workerError = error.stack || error.message;
        attempted = error.partialResult ?? attempted;
      }
      const workerElapsedMs = Date.now() - workerStartedMs;
      if (result && (result.timedOut === true || result.status === "timeout" || result.status === "timed_out")) workerTimedOut = true;
      const timing = (result ?? attempted)?.timing;
      const mainTimedOut = workerTimedOut && !["idle_diff", "idle_background_process", "stopped"].includes(workerStopReason);
      const finishedAt = new Date().toISOString(), reportText = workerFailed ? "" : finalText(result);

      progress("verification");
      const used = result?.budgetsUsed ?? budgetState.budgets; // see executeScout: the job's own budget, not the local one
      const report = parseDecomposeReport(reportText, used.decompose);
      requireWorktreePointer(worktree, sealedPointer);
      const record = await collectGitRecord({ cwd: worktree, baseSha: base.sha, branch: null, baseRef: base.ref, jobId });
      const dirty = record.repoStatusFiles.length > 0;
      const readFile = async p => { try { return await gitRaw(["show", `${base.sha}:${p}`], projectDir); } catch { return null; } };
      const verified = await verifyCitations(buildDecomposeFindings(report.subtasks), { readFile, limits: used.decompose });
      const overlaps = checkDecompositionOverlap(report.subtasks, verified);
      const outcome = resolveDecomposeOutcome({ report, verified, workerFailed, workerTimedOut, dirty });

      progress("record");
      if (outcome.retainWorktree) worktreeRetained = true;
      else {
        try { assertRegisteredWorktree(worktree); reclaimSandboxOwnership(worktree); await run("git", ["worktree", "remove", "--force", worktree], { cwd: projectDir }); }
        catch (error) { worktreeRetained = fs.existsSync(worktree); outcome.reasons.push(worktreeRemovalHint(error.message, worktree) ?? error.message); outcome.reviewRequired = true; }
      }

      const worker = workerMetadata(result ?? attempted);
      const issues = [...outcome.reasons];
      const timingIssue = timeoutTimingIssue(timing, { timedOut: mainTimedOut, stopReason: workerStopReason, outcome: outcome.outcome });
      if (timingIssue) issues.push(timingIssue);
      if (verified.supported === 0) issues.push(`No finding had a resolved citation. Full worker reply: ${path.join(jobDir, "openclaw.stdout.log")}. The scout format requires cited findings; prose belongs in an implement job on a file.`);
      if (workerError) issues.push(`decompose error: ${workerErrorLine(workerError)}`);
      // OpenClaw's own cleanup failing after a finished run is benign once the report
      // is recovered, and it happens on most Codex jobs: kept on the record for
      // stats, out of the issues the General reviews.
      const runnerNotes = [];
      if ((result ?? attempted)?.salvaged) runnerNotes.push(`runner cleanup failed after the run (${(result ?? attempted).salvagedFrom}); the decomposer's report was recovered from the run's transcript`);
      const failures = worker.toolSummary?.failures ?? 0; if (failures > 0) issues.push(`decomposer recorded ${failures} tool failure(s)`);
      if (dirty) issues.push(`snapshot changed: ${record.repoStatusFiles.join(", ")}`);
      if (overlaps.length) issues.push(`${overlaps.length} subtask pair(s) claim overlapping files; not safe to dispatch as independent jobs as proposed`);

      const transcript = await measureReads(path.join(runtimeDir, "state"), worker, { cwd: worktree, sinceMs: jobStartedMs });
      let rendered = renderDecomposeReport({ report, verified, subtasks: report.subtasks, overlaps, outcome, baseSha: base.sha });
      const displacement = estimateDisplacement({ readChars: transcript.available ? transcript.repoReadChars : null, deliveredChars: rendered.length + 400 });
      if (transcript.available) {
        const harness = transcript.harnessChars ? ` (plus ~${Math.round(transcript.harnessChars / 4)} tokens of harness tool output, not counted)` : "";
        rendered += `\n\nCONTEXT (estimate): decomposer read ~${displacement.frontier_read_tokens_est} tokens of repository content across ${transcript.filesRead.length} file(s) and ${transcript.toolCalls.length} tool call(s)${harness}; `
          + `this report is ~${displacement.delivered_tokens_est} tokens -> ${displacement.verdict.toUpperCase()}: ${displacement.note}`;
      } else rendered += `\n\nCONTEXT (estimate): unavailable (${transcript.reason})`;
      if (displacement.verdict === "negative") issues.push("negative displacement: this decompose job cost more coordinator context than reading directly would have");

      const metrics = {
        ...buildMetrics({ result: result ?? attempted, record: null, reportValidation: null, outcome: null, workerElapsedMs, totalElapsedMs: Date.now() - jobStartedMs }),
        report_truncated: report.truncated, report_strict: report.strict, worker_timeout: workerTimedOut,
        decompose_subtasks_supported: verified.supported, decompose_subtasks_unsupported: verified.unsupported,
        decompose_subtasks_weak: verified.weak, decompose_overlaps: overlaps.length,
        decompose_model_calls: transcript.available ? transcript.modelCalls : null,
        decompose_tool_calls: transcript.available ? transcript.toolCalls.length : null,
        decompose_files_read: transcript.available ? transcript.filesRead.length : null,
        frontier_read_tokens_est: displacement.frontier_read_tokens_est,
        delivered_tokens_est: displacement.delivered_tokens_est,
        displaced_tokens_est: displacement.displaced_tokens_est,
        displacement_verdict: displacement.verdict
      };
      const manifest = { general, version: VERSION, jobId, workerId: workerId || jobId, mode, projectDir, worktree: worktreeRetained ? worktree : null, branch: null, baseSha: base.sha, startedAt, finishedAt,
        objective: task, constraints: acceptance ?? [],
        outcome: outcome.outcome, coordinatorStatus: outcome.coordinatorStatus, reviewRequired: outcome.reviewRequired, issues, runnerNotes,
        decompose: { objective: report.objective, confidence: report.confidence, notSplittable: report.notSplittable,
          subtasks: report.subtasks.map((s, i) => ({ task: s.task, acceptance: s.acceptance, citations: verified.findings[i]?.citations ?? [], supported: verified.findings[i]?.supported ?? false, weak: verified.findings[i]?.weak ?? false })),
          overlaps, supported: verified.supported, unsupported: verified.unsupported, weak: verified.weak,
          reportParse: { present: report.present, strict: report.strict, lenient: report.lenient, truncated: report.truncated, parseMode: report.parseMode, reason: report.reason, droppedSubtasks: report.droppedSubtasks } },
        transcript: transcript.available
          ? { modelCalls: transcript.modelCalls, toolCalls: transcript.toolCalls, filesRead: transcript.filesRead, commands: transcript.commands, toolResultChars: transcript.toolResultChars, assistantChars: transcript.assistantChars, dbPath: transcript.dbPath }
          : { available: false, reason: transcript.reason },
        displacement,
        dirty, snapshotChanges: record.repoStatusFiles, worktreeRetained, metrics, worker, workerError, workerStopReason, timing,
        budgets: recordedBudgets(result ?? attempted, "decompose", task),
        requestedProfile: profile, requestedReasoning: reasoning, reasoningApplied: resolveReasoningApplied({ result, profile, reasoning, workerModelThinkingSupported }), execution };
      fs.writeFileSync(path.join(jobDir, "metadata.json"), JSON.stringify(manifest, null, 2));
      if (result) fs.writeFileSync(path.join(jobDir, "result.json"), JSON.stringify(result, null, 2));
      progress("finished", { coordinatorStatus: outcome.coordinatorStatus, outcome: outcome.outcome });
      return { ok: outcome.coordinatorStatus === "complete", report: rendered, manifest, jobDir };
    } catch (error) {
      const failure = { version: VERSION, jobId, workerId: workerId || jobId, mode, branch: null, worktree: fs.existsSync(worktree) ? worktree : null, outcome: OUTCOMES.WORKER_FAILED,
        coordinatorStatus: "failed", error: error.stack || error.message, ...(/^git /.test(error.message) ? { issues: [processErrorSummary(error)] } : {}), worktreeRetained: fs.existsSync(worktree), execution };
      fs.writeFileSync(path.join(jobDir, "failure.json"), JSON.stringify(failure, null, 2));
      progress("finished", { coordinatorStatus: "failed", outcome: OUTCOMES.WORKER_FAILED });
      return { ok: false, report: `DECOMPOSE FAILED:\n${error.stack || error.message}`, manifest: failure, jobDir };
    }
  }

  return { executeJob, executeImplement, executeScout, executeDecompose };
}
