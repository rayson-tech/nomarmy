import { correctionArgs, correctedResult, recordAutoCorrection } from "./auto-correct.mjs";
import { frozenFromTestsFirst, normalizeFrozenPaths } from "./frozen-tests.mjs";
import { frozenFromSpecFirst } from "./proof-contracts.mjs";
import { visualProblems } from "./visual.mjs";
import { checkBaseRefs } from "./base-ref.mjs";
import { processErrorSummary } from "./process-error.mjs";
import { markBriefTrust, trustValidatorSettings } from "./trust-judgment.mjs";
import { criteriaProblems } from "./acceptance-fill.mjs";
import { loadContractsAtCommit } from "./acceptance.mjs";
import { resolveCommit, readJobRecord } from "./commit-diff.mjs";
import { registerJobsRoot, registeredWorktree, registerJobWorktree } from "./worktree-pointer.mjs";
import fs from "node:fs";
import path from "node:path";
import { executionMode } from "./execution.mjs";
import { jobLabel, jobElapsedSeconds } from "./job-format.mjs";
import { continuationStakes, continuationProblem, continuationBase } from "./continue-from.mjs";
import { loadConfig } from "./config.mjs";
import { contractAtBaseNote } from "./job-contract.mjs";
import { maxJobs } from "./limits.mjs";
import { checkBrief, assessAdmission, describeBudgets } from "./budget.mjs";
import { parseStatusPorcelainZ, isRuntimeJunk } from "./git-record.mjs";
import { readJson } from "./openclaw-run.mjs";
import { readOpenClawTranscriptTail } from "./transcript.mjs";
import { readClaudeSessionTranscript } from "./claude-transcript.mjs";
import { notify } from "./notify.mjs";
import { readCodexRateLimits, recordUsageSnapshot, readUsageSnapshots, usageStatus, usageDisplayText, refreshStaleOverLimitReadings, staleUsageRefreshedNote, USAGE_STALE_MINUTES } from "./usage-limits.mjs";
import { projectDirProblem } from "./server-context.mjs";
import { recentModelRefusal, refusedModelIn, recordModelRefusal, recordProbeSuccess, modelProven, modelRefusals, claimModelRefusalRetry } from "./health.mjs";
import { writeLease, removeLease, liveLeases, liveSlots, acquireSlot, pidAlive } from "./slots.mjs";
import { apiJobCost, loadRun, runTotals, runAdmissionProblems, recordRunJob, detectUsageLimit } from "./runs.mjs";
import { agentModelProvider, agentProviderId, hostToolsImplementProblem } from "./agents.mjs";
import { policyAdmissionProblems } from "./outcome.mjs";
import { updateInProgressProblem } from "./openclaw-auto-update.mjs";

// `lane` is "local" (the local model on llama-server) or "remote" (an api
// or subscription agent: the inference runs at the vendor). The local-slot
// admission check must only ever count the local lane. A subscription job
// used to land in "local" (the lane was decided by `pool` alone), so a
// Claude or Codex job took llama-server's only slot and blocked local work
// it never competed with -- reported from a real Senti run.
export function jobLane(job) {
  return job.mode === "verify" || job.pool || job.subscription_worker ? "remote" : "local";
}

// A static, operator-declared ceiling on how many remote jobs (api and
// subscription agents) may run at once, independent of and additive to
// currentMaxWorkers()'s local ceiling. Each still runs a sandbox and a
// worktree on this machine, which is what this bounds; each agent's own
// max_concurrent bounds its vendor. The env name predates agents.yml
// (remote jobs were all "pool" jobs then) -- exactly the "more real concurrency, not just diversity"
// benefit of spreading load across providers with their own separate rate
// limits. Not rate-limit-aware (see config/providers.yml.example); read
// fresh each call, matching currentMaxWorkers()'s own env-read pattern.
/** Api and subscription jobs at once, machine-wide: limits.yml's max_jobs (see lib/limits.mjs). */
export function currentMaxPoolWorkers() {
  return maxJobs().value;
}

// Pure partition of a batch's ORIGINAL indices by lane -- pulled out of
// local_workers' handler so this specific invariant (every job lands in
// exactly one lane, indices preserved) is directly testable without also
// exercising the full async dispatch/mapLimit machinery around it. This is
// the exact split that used to not exist at all: every job in a batch
// shared one `parallel` slot count derived only from the local ceiling,
// which let an all-pool batch ignore NOMARMY_MAX_POOL_WORKERS entirely.
export function splitJobsByLane(jobs) {
  const localIndices = [], remoteIndices = [];
  jobs.forEach((j, i) => (jobLane(j) === "remote" ? remoteIndices : localIndices).push(i));
  return { localIndices, remoteIndices };
}

export function toolText(text, isError = false) { return { content: [{ type: "text", text }], isError }; }

// The capacity snapshot only when a problem is about capacity: a
// model_not_found or bad-field refusal came with ~60 lines of local-model
// capacity JSON that had nothing to do with it (a Senti review).
export function refusalText(problems, snapshot) {
  const aboutCapacity = problems.some((p) => /capacity|memory|context|slot|MAX_(POOL_)?WORKERS|max_concurrent/i.test(p));
  return `REFUSED - nothing was started.\n${problems.map(p => `- ${p}`).join("\n")}${aboutCapacity ? `\n\nCapacity right now:\n${JSON.stringify(snapshot(), null, 2)}` : ""}`;
}

export function createJobRuntime(deps) {
  registerJobsRoot(deps.jobsRoot);
  const { projectDir, stateRoot, jobsRoot, runsRoot, leasesRoot, slotsRoot, run, currentMaxWorkers, slug, agentsConfig, modelCatalogReady, budgetsForJob, resolveSubscriptionSelection, executeJob, subscriptionJobFieldProblems, repoPolicy, jobArgs } = deps;

  // Staggers concurrent job starts by `slot * staggerMs` before each runner
  // begins pulling work. Verified root cause: two OpenClaw sandbox containers
  // created in the same instant reliably hit a podman/crun race ("crun: mount
  // `devpts` to `dev/pts`: Invalid argument"), even with ample host and VM
  // memory free -- reproduced twice, unrelated to memory pressure. A short
  // stagger between concurrent `podman create`/`run` invocations gives crun's
  // container-creation critical section enough separation to not collide.
  //
  // That original fix/measurement was only verified at 2-way concurrency.
  // Re-verified at 4-way (this session): the same race still fired with the
  // stagger active -- one job failed on this exact error within 5.2s of a
  // 4-job concurrent dispatch. 1500ms of separation between ADJACENT slot
  // starts is not consistently enough once 4 containers are all competing for
  // the same crun critical section under real system load, not 2. Raised to
  // 3000ms as a direct response to that reproduction; RETRY_TRANSIENT_SANDBOX_ERRORS
  // below is the second, more robust layer -- no fixed stagger value can be
  // proven sufficient for every load condition, only likely-sufficient.
  const WORKER_START_STAGGER_MS = Number.parseInt(process.env.NOMARMY_WORKER_START_STAGGER_MS ?? "", 10) || 3000;

  // ---------------------------------------------------------------------------
  // Job registry and admission. Every job, blocking or backgrounded, is tracked
  // here so capacity counts all of them. Admission re-reads the budget (a
  // restarted llama-server or changed profile is picked up) and refuses under
  // memory pressure rather than shrinking the brief and hoping.
  // ---------------------------------------------------------------------------
  const activeJobs = new Map();
  // Counted across every session on this machine, not just this server's own
  // jobs: each coordinator session runs its own server, and per-process
  // counts let six sessions each run their "one" local job at once. Idle
  // sessions hold no leases and count for nothing.
  function runningCount(lane = null) {
    return liveLeases(leasesRoot, lane ? { lane } : {}).length;
  }

  /** An api or subscription agent's max_concurrent (1 for a subscription, 2 for api by default); null for local. */
  function agentMaxConcurrent(agentName) {
    try {
      const agent = agentsConfig().agents[agentName];
      return agent && agent.kind !== "local" ? agent.max_concurrent ?? (agent.kind === "subscription" ? 1 : 2) : null;
    } catch { return null; }
  }

  /**
   * Run a job holding one of its agent's max_concurrent slots, machine-wide
   * (lib/slots.mjs), so `max_concurrent: 1` on a subscription means one job
   * on it across every session -- per-session counting never enforced that,
   * and for subscriptions the count was never checked at all. `waitMs` lets a
   * batch queue for a slot instead of failing.
   */
  function withAgentSlot(args, jobId, fn, { waitMs = 0 } = {}) {
    const max = args.mode !== "verify" && args.agentName ? agentMaxConcurrent(args.agentName) : null;
    if (!max) return fn();
    return (async () => {
      const slot = await acquireSlot(slotsRoot, args.agentName, max, { jobId, waitMs });
      if (!slot) throw new Error(`agent "${args.agentName}" is at its max_concurrent (${max}) across every nomArmy session on this machine; try again when one of its jobs finishes`);
      try { return await fn(); } finally { slot.release(); }
    })();
  }
  // Who ran the job and for whom, onto its finished record, so `nomarmy
  // stats` can count by role and agent, and by repo for verify runs too
  // (their records didn't carry the repo). Best-effort; never fails the job.
  function stampJobRecord(entry, result) {
    const file = path.join(result?.jobDir ?? path.join(jobsRoot, entry.jobId), "metadata.json");
    try {
      const record = JSON.parse(fs.readFileSync(file, "utf8"));
      record.labels = { role: entry.role ?? null, agent: entry.agent ?? null, label: entry.label ?? null, runId: entry.runId ?? null };
      record.projectDir = record.projectDir ?? projectDir;
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(record, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    } catch { /* no record (a refused or crashed job): nothing to label */ }
  }
  function track(jobId, meta, promise) {
    const entry = { ...meta, jobId, startedAt: new Date().toISOString(), settled: false, result: null, error: null, promise: null };
    // A machine-wide lease for as long as the job runs, so every session's
    // admission counts it (runningCount); released however the job ends.
    // `repo` lets each session's status line show its own repo's jobs.
    if (meta.lane) writeLease(leasesRoot, jobId, { lane: meta.lane, agent: meta.agent ?? null, runId: meta.runId ?? null, role: meta.role ?? null, model: meta.model ?? null, repo: projectDir });
    const release = () => removeLease(leasesRoot, jobId);
    entry.promise = promise.then(
      r => { entry.settled = true; entry.result = r; release(); stampJobRecord(entry, r); notifyJobFinished(entry, r, null); return r; },
      e => { entry.settled = true; entry.error = e; release(); notifyJobFinished(entry, null, e); throw e; });
    entry.promise.catch(() => {});
    activeJobs.set(jobId, entry);
    return entry;
  }
  /**
   * A desktop notification when a job ends (lib/notify.mjs), so the person
   * watching hears about it from any coordinator without polling.
   */
  function notifyJobFinished(entry, result, error) {
    try {
      const provider = entry.agent ? agentProviderId(agentsConfig().agents[entry.agent]) : null;
      const snapshot = provider ? readCodexRateLimits(path.join(jobsRoot, entry.jobId)) : null;
      if (snapshot) recordUsageSnapshot(stateRoot, provider, snapshot);
    } catch { /* Usage telemetry must never affect the job result. */ }
    if (!entry.lane) return; // only tracked jobs, never internal helpers
    const m = result?.manifest ?? {};
    // Remember a model its vendor refused, until something on it works.
    try {
      const refused = refusedModelIn(m);
      if (refused) recordModelRefusal(stateRoot, refused, String(m.workerError ?? m.worker?.error ?? "").split("\n")[0].slice(0, 300) || null);
      else if (m.worker?.provider && m.worker?.model && !m.workerError && !error) recordProbeSuccess(stateRoot, `${(entry.agent && agentModelProvider(entry.agent, agentsConfig().agents[entry.agent])) || m.worker.provider}/${m.worker.model}`);
    } catch { /* best-effort, like the usage reading */ }
    const outcome = error ? "failed" : String(m.outcome ?? (result?.ok ? "done" : "finished")).toLowerCase().replace(/_/g, " ");
    const who = entry.mode === "verify" ? "verification runner" : entry.agent ? `${entry.agent}${entry.model ? `/${entry.model}` : ""}` : "local model";
    const took = Math.round((Date.now() - Date.parse(entry.startedAt)) / 60000);
    const ok = !error && (result?.ok || m.coordinatorStatus === "complete");
    notify(`nomArmy: ${entry.role ?? entry.mode ?? "job"} ${ok ? "done" : outcome}`, `${entry.label ? `${entry.label} (${entry.workerId ?? entry.jobId})` : entry.workerId ?? entry.jobId} on ${who}: ${outcome} after ${took}m. ${ok ? "Ready for the General's review." : "Needs a look."}`);
  }
  function admissionHardware() {
    return executionMode(deps.env).managesModelServer ? deps.budgetState.hardwareSnapshot : null;
  }
  function capacitySnapshot(usageOverride = null) {
    const admission = assessAdmission({ hardware: admissionHardware(), runningJobs: runningCount("local"), slots: deps.budgetState.contextInfo.slots, maxWorkers: currentMaxWorkers() });
    return {
      // The local model's budget. An api or subscription job's scales with
      // its own model; local_worker_start reports that job's.
      budgets: { ...deps.budgetState.budgets, describe: describeBudgets(deps.budgetState.budgets) },
      context: deps.budgetState.contextInfo,
      admission,
      memory: deps.budgetState.hardwareSnapshot?.memory ?? null,
      running: [...activeJobs.values()].filter(j => !j.settled).map(j => ({ jobId: j.jobId, workerId: j.workerId, mode: j.mode, lane: j.lane, startedAt: j.startedAt, phase: readJson(path.join(jobsRoot, j.jobId, "status.json"))?.phase ?? "starting" })),
      usageLimits: Object.fromEntries(Object.entries(usageOverride ?? readUsageSnapshots(stateRoot)).map(([provider, snapshot]) => {
        const status = usageStatus(snapshot);
        return [provider, { ...status, text: usageDisplayText(status) }];
      })),
      maxWorkers: currentMaxWorkers(),
      remote: (() => { const limit = maxJobs(); return { running: runningCount("remote"), maxWorkers: limit.value, setBy: limit.source === "file" ? limit.path : limit.source === "env" ? "NOMARMY_MAX_POOL_WORKERS" : "default", note: "api and subscription agents; each agent's own max_concurrent also applies. Change with `nomarmy config max-jobs <n>`." }; })()
    };
  }
  // The commit an implement job starts from, or null for the working tree
  // (no base_ref). A base nomArmy can't resolve is reported elsewhere.
  async function contractsCommit(j) {
    let ref = j.base_ref ?? null;
    if (j.continue_from) {
      const { problem, record } = continuationProblem({ continueFrom: j.continue_from, mode: j.mode, baseRef: j.base_ref ?? null, jobsRoot, projectDir });
      if (problem) return undefined;
      ref = continuationBase(record);
    }
    if (ref == null) return null;
    try { return (await run("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: projectDir })).stdout.trim(); }
    catch { return undefined; }
  }
  async function criteriaAtBase(j) {
    if (!j.criteria?.length || (j.mode ?? "implement") !== "implement") return criteriaProblems(j.criteria, projectDir, j.mode);
    const commit = await contractsCommit(j);
    if (commit === undefined) return [];
    if (commit === null) return criteriaProblems(j.criteria, projectDir, j.mode);
    const git = async (args) => (await run("git", args, { cwd: projectDir, trim: false })).stdout;
    try {
      return criteriaProblems(j.criteria, projectDir, j.mode, { contracts: await loadContractsAtCommit({ repoDir: projectDir, commit, git }), at: j.continue_from ? `the base of ${j.continue_from}` : j.base_ref });
    } catch (error) { return [`Could not load acceptance contracts at ${j.base_ref ?? commit}: ${error.message}`]; }
  }
  async function admit(jobs) {
    if (jobs.some(j => j.mode !== "verify")) await deps.budgetState.refresh();
    const remoteJobs = jobs.filter((j) => j.mode !== "verify" && jobLane(j) === "remote");
    if (remoteJobs.length) await modelCatalogReady(undefined, remoteJobs.flatMap((j) => deps.catalogKeysForJob?.(j) ?? []));
    const problems = [];
    const notARepo = (deps.projectDirProblem ?? projectDirProblem)(projectDir);
    if (notARepo) problems.push(notARepo);
    const bases = notARepo ? { problems: [], notes: [] } : await checkBaseRefs(jobs, { run, projectDir });
    // Criteria come from the commit the job starts from, so a story's contract
    // can be tagged before it reaches the default branch.
    for (const [i, j] of jobs.entries()) {
      const at = jobs.length > 1 ? `job ${i + 1}: ` : "";
      for (const problem of await criteriaAtBase(j)) problems.push(`${at}${problem}`);
    }
    problems.push(...bases.problems);
    // Every job needs its sandbox; the server wires the Podman check (tests don't).
    const noSandbox = deps.sandboxProblem ? deps.sandboxProblem() : null;
    if (noSandbox) problems.push(noSandbox);
    const usageNow = deps.now?.() ?? Date.now();
    let snapshots = readUsageSnapshots(stateRoot);
    const providerFor = (job) => {
      if (job.mode === "verify" || !job.agentName || job.confirm_over_limit === true) return null;
      try { return agentProviderId(agentsConfig().agents[job.agentName]) ?? null; } catch { return null; }
    };
    const held = [];
    jobs.forEach((j, i) => {
      const provider = providerFor(j);
      if (!provider || !snapshots[provider]) return;
      const status = usageStatus(snapshots[provider], usageNow);
      if (status.level === "over") held.push({ i, j, provider, status });
    });
    const usageNotes = [];
    let failedProviders = new Set();
    let refreshError = null;
    if (held.some((item) => item.status.ageMinutes >= USAGE_STALE_MINUTES)) {
      const refreshed = await refreshStaleOverLimitReadings(stateRoot, { run: deps.usageRun, now: usageNow, snapshots, timeoutMs: deps.usageRefreshTimeoutMs });
      snapshots = refreshed.snapshots;
      refreshError = refreshed.error;
      failedProviders = new Set(refreshed.failedProviders ?? []);
    }
    const cleared = new Set();
    for (const item of held) {
      const status = snapshots[item.provider] ? usageStatus(snapshots[item.provider], usageNow) : item.status;
      if (status.level !== "over") {
        if (!cleared.has(item.provider)) { cleared.add(item.provider); usageNotes.push(staleUsageRefreshedNote(item.provider)); }
        continue;
      }
      const extra = failedProviders.has(item.provider) ? ` ${refreshError ?? "OpenClaw usage refresh failed"}.` : "";
      problems.push(`${jobs.length > 1 ? `job ${item.i + 1}: ` : ""}agent "${item.j.agentName}" is held at its usage limit: ${status.text} (reading ${status.ageMinutes} minutes old).${extra} Ask the operator before resubmitting with confirm_over_limit: true, or send the job to another agent.`);
    }
    // A pool-routed job is checked against that pool's OWN (model-dependent)
    // budget, not the local-derived global one -- see budgetsForPool. Which
    // specific entry pickProvider will land on isn't known yet at admission
    // time, so this is the conservative minimum across the pool's currently
    // available entries, not any one entry's precise number. A
    // subscription_worker job budgets against that one named entry directly
    // (see budgetsForSubscriptionWorker) -- there's no "which entry" unknown
    // the way a weighted pool has, since the name given IS the entry.
    jobs.forEach((j, i) => {
      if (j.mode === "verify") {
        try {
          const profiles = Object.keys(loadConfig(projectDir)?.config?.verification ?? {});
          if (!j.verification || !profiles.includes(j.verification)) problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}verify requires a verification profile from .nomarmy.yml; available profiles: ${profiles.join(", ") || "(none)"}`);
        } catch (error) { problems.push(error.message); }
        return;
      }
      // A misspelled profile used to be found only after the worker ran, so the
      // whole run was spent and nothing could be committed. Refuse it here.
      if (j.verification && (j.mode ?? "implement") === "implement") {
        try {
          const profiles = Object.keys(loadConfig(projectDir)?.config?.verification ?? {});
          if (!profiles.includes(j.verification)) problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}verification profile '${j.verification}' is not defined in .nomarmy.yml; available profiles: ${profiles.join(", ") || "(none)"}`);
        } catch (error) { problems.push(error.message); }
      }
      const jobBudgets = budgetsForJob(j);
      for (const p of checkBrief(j, jobBudgets)) problems.push(jobs.length > 1 ? `job ${i + 1}: ${p}` : p);
    });
    // verify_regression re-runs `verification`; with no profile set there is
    // nothing to re-run. Refuse before starting anything, matching every other
    // admission check here, rather than silently no-op at runtime.
    // stakes applies to what gets committed; reviews names the job a scout reviews.
    jobs.forEach((j, i) => {
      const at = jobs.length > 1 ? `job ${i + 1}: ` : "";
      if (j.stakes === "high" && (j.mode ?? "implement") !== "implement") problems.push(`${at}stakes: high applies to implement jobs; for a review, send a scout with reviews: <job id>`);
      if (j.reviews) {
        if (j.mode !== "scout") problems.push(`${at}reviews: <job id> marks a scout as a review of that job; this job is ${j.mode ?? "implement"}`);
        else if (!fs.existsSync(path.join(jobsRoot, j.reviews, "metadata.json"))) problems.push(`${at}reviews: no finished job ${j.reviews} to review (see local_worker_jobs)`);
        else if (!j.base_ref) {
          // The review reads the reviewed job's tree, not the default branch
          // (BASE-183: a review of main reported a new test file missing).
          const reviewed = readJobRecord(jobsRoot, j.reviews);
          if (reviewed?.commit?.created && reviewed.commit.sha) j.base_ref = reviewed.commit.sha;
        }
      }
    });
    // continue_from: the retained job must exist, be unfinished and uncommitted,
    // and belong to this repo; see lib/continue-from.mjs.
    jobs.forEach((j, i) => {
      if (!j.continue_from) return;
      const { problem, record } = continuationProblem({ continueFrom: j.continue_from, mode: j.mode, baseRef: j.base_ref ?? null, jobsRoot, projectDir,
        isRunning: (id) => activeJobs.get(id)?.settled === false });
      if (problem) problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}${problem}`);
      else j.stakes = continuationStakes(record.stakes, j.stakes);
    });
    // reference_commits: each must be a commit here; verify runs no worker to read them.
    for (const [i, j] of jobs.entries()) {
      if (!j.reference_commits?.length) continue;
      const at = jobs.length > 1 ? `job ${i + 1}: ` : "";
      if (j.mode === "verify") { problems.push(`${at}reference_commits is for jobs with a worker; a verify job runs no worker to read them`); continue; }
      const git = async (args) => (await run("git", args, { cwd: projectDir, trim: false })).stdout;
      for (const ref of j.reference_commits) {
        if (readJobRecord(jobsRoot, ref)) continue;
        try { await resolveCommit(git, ref); } catch { problems.push(`${at}reference_commits: "${ref}" is neither a finished job nor a commit in this repository`); }
      }
    }
    // Frozen tests, tests-first and visual checks (lib/frozen-tests.mjs, lib/visual.mjs).
    jobs.forEach((j, i) => {
      const at = jobs.length > 1 ? `job ${i + 1}: ` : "";
      const implementOnly = ["frozen_tests", "frozen_tests_from", "frozen_specs", "frozen_specs_from", "allow_test_removal", "strict_checks", "visual", "auto_correct"].filter((f) => j[f] != null);
      if (j.mode !== "implement" && implementOnly.length) { problems.push(`${at}${implementOnly.join(", ")} ${implementOnly.length === 1 ? "is" : "are"} for implement jobs`); return; }
      if (j.tests_first && !j.verification) problems.push(`${at}a tests-first job needs a \`verification\` profile: its tests failing under it is the evidence they capture the missing behavior`);
      if (j.tests_first && (j.frozen_tests || j.frozen_tests_from)) problems.push(`${at}a tests-first job writes the tests; frozen_tests is for the build job that follows it`);
      if ((j.frozen_tests || j.frozen_tests_from) && !j.verification) problems.push(`${at}frozen tests need a \`verification\` profile that runs them: passing it is the evidence they pass`);
      if (j.frozen_tests_from) {
        if (j.base_ref) problems.push(`${at}frozen_tests_from: leave base_ref out; the job starts from the tests-first job's commit`);
        if (j.continue_from) problems.push(`${at}frozen_tests_from and continue_from can't be combined; a continuation keeps its original job's base`);
        const source = frozenFromTestsFirst(readJobRecord(jobsRoot, j.frozen_tests_from));
        if (source.problem) problems.push(`${at}frozen_tests_from "${j.frozen_tests_from}": ${source.problem}`);
      }
      if (j.frozen_tests) for (const p of normalizeFrozenPaths(j.frozen_tests).problems) problems.push(`${at}${p}`);
      // Spec-first and frozen specs (lib/proof-contracts.mjs): the proof
      // checker's pass is the evidence, so the profile must be marked proof.
      const proofJob = j.spec_first ? "a spec-first job" : (j.frozen_specs || j.frozen_specs_from) ? "frozen specs" : null;
      if (proofJob) {
        if (j.tests_first) problems.push(`${at}tests_first and spec_first can't be combined`);
        if (j.spec_first && (j.frozen_specs || j.frozen_specs_from || j.frozen_tests || j.frozen_tests_from)) problems.push(`${at}a spec-first job writes the contracts; frozen_specs is for the build job that follows it`);
        if (j.frozen_specs_from && j.frozen_tests_from) problems.push(`${at}frozen_specs_from and frozen_tests_from can't be combined: each sets the job's starting commit`);
        if (!j.verification) problems.push(`${at}${proofJob} need${proofJob === "frozen specs" ? "" : "s"} a \`verification\` profile that runs the proof checker`);
        else {
          try {
            const profile = loadConfig(projectDir)?.config?.verification?.[j.verification];
            if (profile && !profile.proof) problems.push(`${at}${proofJob} need${proofJob === "frozen specs" ? "" : "s"} a proof profile: verification profile '${j.verification}' isn't marked \`proof: true\` in .nomarmy.yml`);
          } catch { /* a config problem is reported by the profile check above */ }
        }
      }
      if (j.frozen_specs_from) {
        if (j.base_ref) problems.push(`${at}frozen_specs_from: leave base_ref out; the job starts from the spec-first job's commit`);
        if (j.continue_from) problems.push(`${at}frozen_specs_from and continue_from can't be combined; a continuation keeps its original job's base`);
        const source = frozenFromSpecFirst(readJobRecord(jobsRoot, j.frozen_specs_from));
        if (source.problem) problems.push(`${at}frozen_specs_from "${j.frozen_specs_from}": ${source.problem}`);
      }
      if (j.frozen_specs) for (const p of normalizeFrozenPaths(j.frozen_specs, "frozen_specs").problems) problems.push(`${at}${p}`);
      for (const p of visualProblems(j.visual)) problems.push(`${at}${p}`);
    });
    jobs.forEach((j, i) => {
      if (j.verify_regression && !j.verification) {
        problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}verify_regression requires a verification profile; there is nothing to run twice without one`);
      }
    });
    // subscription_worker/on_behalf_of: the owner-match attestation refusal
    // happens here, before a container is ever provisioned -- matching how a
    // bad `pool` name is already caught before dispatch, not mid-flight. Only
    // attempted once the plain field-presence problems above are already
    // clean, so a missing on_behalf_of is never reported twice in two
    // different shapes.
    jobs.forEach((j, i) => {
      if (j.mode === "verify") return;
      const fieldProblems = subscriptionJobFieldProblems(j);
      for (const p of fieldProblems) problems.push(jobs.length > 1 ? `job ${i + 1}: ${p}` : p);
      if (fieldProblems.length === 0 && j.on_behalf_of) {
        try {
          if (j.subscription_worker) resolveSubscriptionSelection(j.subscription_worker, j.on_behalf_of, j.reasoning, { model: j.model });
        } catch (error) { problems.push(jobs.length > 1 ? `job ${i + 1}: ${error.message}` : error.message); }
      }
    });
    // The repo's own policy: verification required, revert check required.
    const policy = repoPolicy();
    jobs.forEach((j, i) => { for (const p of policyAdmissionProblems(j, policy)) problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}${p}`); });
    // An implement job on an agent whose own tools run on this machine (the
    // Claude CLI) isn't bounded by the sandbox, so it's refused unless that
    // agent says allow_host_tools (lib/agents.mjs). Scouts and reviews still run.
    jobs.forEach((j, i) => {
      if (j.mode === "verify" || !j.agentName || (j.mode ?? "implement") !== "implement") return;
      let problem = null;
      try { problem = hostToolsImplementProblem(j.agentName, agentsConfig().agents[j.agentName]); } catch { return; }
      if (problem) problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}${problem}`);
    });
    // Re-test stale refusals once per day before making an admission decision.
    const now = deps.now?.() ?? Date.now();
    const refusedJobs = new Map();
    jobs.forEach((j, i) => {
      if (j.mode === "verify" || !j.agentName || !j.model) return;
      let provider = null;
      try { provider = agentModelProvider(j.agentName, agentsConfig().agents[j.agentName]); } catch { return; }
      if (!provider) return;
      const key = `${provider}/${j.model}`;
      if (!recentModelRefusal(stateRoot, key, { now })) return;
      if (!refusedJobs.has(key)) refusedJobs.set(key, { provider, model: j.model, jobs: [] });
      refusedJobs.get(key).jobs.push(i);
    });
    await Promise.all([...refusedJobs.entries()].map(async ([key, entry]) => {
      const hadRefusal = Boolean(modelRefusals(stateRoot)[key]);
      if (hadRefusal && deps.probeModel && claimModelRefusalRetry(stateRoot, key, { now })) {
        try {
          const result = await deps.probeModel({ provider: entry.provider, model: entry.model, stateRoot });
          if (result.ok) { recordProbeSuccess(stateRoot, key, { now }); return; }
          if (result.refused) recordModelRefusal(stateRoot, key, result.reason, { now });
        } catch { /* A failed probe is inconclusive; keep the original refusal. */ }
      }
      for (const i of entry.jobs) problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}model_not_found: ${key} was refused on an earlier job and hasn't worked since, so this job wasn't sent. Use another model or re-test with nomarmy army assign.`);
    }));
    // A model that has never worked for its agent gets one test call first
    // (lib/model-probe.mjs): a refusal then costs seconds, not a whole job.
    // The server wires the probe; without one (tests), nothing is probed.
    if (deps.probeModel && !problems.length) {
      const pending = new Map();
      jobs.forEach((j, i) => {
        if (j.mode === "verify" || !j.agentName || !j.model) return;
        let provider = null;
        try { provider = agentModelProvider(j.agentName, agentsConfig().agents[j.agentName]); } catch { return; }
        const key = provider && `${provider}/${j.model}`;
        if (!key || modelProven(stateRoot, key) || modelRefusals(stateRoot)[key]) return;
        if (!pending.has(key)) pending.set(key, { provider, model: j.model, jobs: [] });
        pending.get(key).jobs.push({ i, agentName: j.agentName });
      });
      await Promise.all([...pending.entries()].map(async ([key, p]) => {
        let result;
        try { result = await deps.probeModel({ provider: p.provider, model: p.model, stateRoot }); } catch { return; }
        if (result.ok) { recordProbeSuccess(stateRoot, key); return; }
        if (!result.refused) return; // inconclusive: let the job find out
        recordModelRefusal(stateRoot, key, result.reason);
        for (const { i, agentName } of p.jobs) problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}model_not_found: ${key} refused a test call before this job was sent${result.reason ? ` (${result.reason})` : ""}. Pick another of ${agentName}'s models (the job's \`model\`; the \`army\` tool lists them).`);
      }));
    }
    // An agent's max_concurrent, machine-wide. Batch jobs on the same agent
    // queue for its slot at launch instead (withAgentSlot's waitMs).
    if (jobs.length === 1) {
      const [j] = jobs;
      const max = j.mode !== "verify" && j.agentName ? agentMaxConcurrent(j.agentName) : null;
      const held = max ? liveSlots(slotsRoot, j.agentName) : 0;
      if (max && held >= max) problems.push(`not admitted (capacity): agent "${j.agentName}" already has ${held} job(s) running across this machine's nomArmy sessions, at its max_concurrent of ${max}`);
    }
    // A job in a /feature run: the run's own limits and paused agents.
    jobs.forEach((j, i) => {
      if (!j.run_id) return;
      try {
        const run = loadRun(runsRoot, j.run_id);
        if (run.repo !== projectDir) problems.push(`${jobs.length > 1 ? `job ${i + 1}: ` : ""}run "${run.id}" belongs to ${run.repo}, not this repository`);
        const leases = liveLeases(leasesRoot, { runId: run.id });
        const running = leases.length + jobs.slice(0, i).filter((o) => o.run_id === run.id).length;
        for (const p of runAdmissionProblems(run, { agentName: j.mode === "verify" ? null : j.agentName ?? "local", running, inFlight: leases.map((l) => l.startedAt) })) problems.push(jobs.length > 1 ? `job ${i + 1}: ${p}` : p);
      } catch (error) { problems.push(jobs.length > 1 ? `job ${i + 1}: ${error.message}` : error.message); }
    });
    // Slot capacity only concerns local jobs: a remote job's inference runs
    // at its vendor and never competes for llama-server's slots. When this
    // install runs llama-server itself, free memory applies to every job
    // (the model and each job's sandbox share it), so a remote-only batch is
    // checked for memory alone. A remote or hosted install has no model
    // here to size memory against. Remote jobs have their own, additive
    // ceiling (currentMaxPoolWorkers).
    const anyLocal = jobs.some((j) => jobLane(j) === "local");
    const admission = anyLocal
      ? assessAdmission({ hardware: admissionHardware(), runningJobs: runningCount("local"), slots: deps.budgetState.contextInfo.slots, maxWorkers: currentMaxWorkers() })
      : assessAdmission({ hardware: jobs.every(j => j.mode === "verify") ? null : admissionHardware(), runningJobs: 0, slots: null, maxWorkers: Infinity });
    if (!admission.admit) problems.push(...admission.reasons.map(r => `not admitted (${admission.level}): ${r}`));
    if (jobs.some((j) => jobLane(j) === "remote")) {
      const remoteCeiling = currentMaxPoolWorkers(), runningRemote = runningCount("remote");
      if (runningRemote >= remoteCeiling) {
        problems.push(`not admitted (capacity): ${runningRemote} remote job(s) (api or subscription agents) already running, the limit of ${remoteCeiling} at once (raise it with \`nomarmy config max-jobs <n>\`)`);
      }
    }
    // Model marking runs after refusal checks so it never rejects admission.
    const settings = trustValidatorSettings(deps);
    // Only the operator checkout can opt out, never job or worktree config.
    const judgment = !problems.length ? loadConfig(projectDir)?.config?.trust?.judgment : undefined;
    if (!problems.length && (judgment === false || settings.jev || (settings.judge && !settings.judge.problem))) {
      const notes = await Promise.all(jobs.map((job) => markBriefTrust(job, { ...settings, judgment, stateRoot,
        askJev: deps.askTrustJev, askJudge: deps.askTrustJudge })));
      admission.reasons.push(...notes.flat());
    }
    for (const note of [...usageNotes, ...bases.notes]) admission.reasons.push(note);
    // A job starting at an older commit verifies with that commit's profile
    // (lib/job-contract.mjs); say so before any model time is spent.
    if (!problems.length) {
      const git = async (args) => (await run("git", args, { cwd: projectDir, trim: false })).stdout;
      for (const [i, j] of jobs.entries()) {
        if (!j.verification || !["implement", "verify"].includes(j.mode ?? "implement")) continue;
        const commit = await contractsCommit(j);
        if (!commit) continue;
        const label = jobs.length > 1 ? `job ${i + 1}` : j.continue_from ? `This continuation of ${j.continue_from}` : "This job";
        try {
          const note = await contractAtBaseNote({ projectDir, baseSha: commit, profile: j.verification, git, label });
          // Once per dispatch: the same note for every job in a batch is noise.
          if (note && !admission.reasons.includes(note)) admission.reasons.push(note);
        } catch { /* the runner reports a contract it can't read */ }
      }
    }
    // Checked last, so the gap before this job's lease appears is short; the
    // updater waits out that gap and backs off if a lease shows up.
    // Verification runs no model, so OpenClaw updating doesn't matter to it.
    if (jobs.some((j) => j.mode !== "verify")) {
      const updating = (deps.openclawUpdatingProblem ?? updateInProgressProblem)(stateRoot);
      if (updating) problems.push(updating);
    }
    return { problems, admission };
  }

  async function displayedCapacity() {
    const now = deps.now?.() ?? Date.now();
    const refreshed = await refreshStaleOverLimitReadings(stateRoot, { run: deps.usageRun, now, timeoutMs: deps.usageRefreshTimeoutMs });
    const view = capacitySnapshot(refreshed.snapshots);
    if (refreshed.error) {
      for (const provider of refreshed.failedProviders ?? []) {
        if (!view.usageLimits[provider]) continue;
        view.usageLimits[provider] = { ...view.usageLimits[provider], text: `${view.usageLimits[provider].text}. ${refreshed.error}` };
      }
    }
    return view;
  }

  function refusal(problems) {
    return toolText(refusalText(problems, capacitySnapshot), true);
  }
  /** A run's totals and warnings, for a tool response. */
  function runBrief(runId) {
    try {
      const run = loadRun(runsRoot, runId);
      const totals = runTotals(run, { inFlight: liveLeases(leasesRoot, { runId: run.id }).map((l) => l.startedAt) });
      return { id: run.id, status: run.status, limits: run.limits, used: totals.used, warnings: totals.warnings };
    } catch (error) { return { id: runId, error: error.message }; }
  }

  /**
   * Record a finished job into its run. A usage-limit message is looked for
   * only in error text (OpenClaw's failure envelope, and the error lines of
   * a thrown run), never in the worker's report or tool output, where "rate
   * limit" may just be the code under review.
   */
  const agentNamed = (name) => { try { return agentsConfig().agents[name] ?? null; } catch { return null; } };
  function recordJobInRun(args, jobId, result, error = null) {
    if (!args.run_id) return;
    const kind = args.mode === "verify" ? "verify" : args.pool ? "api" : args.subscription_worker ? "subscription" : "local";
    const m = result?.manifest ?? {};
    const errorLines = [m.worker?.error, error?.message,
      ...String(m.workerError ?? "").split(/\r?\n/).filter((l) => /error|limit|429/i.test(l))].filter(Boolean).join("\n");
    const usageLimit = (kind === "local" || kind === "verify") ? null : detectUsageLimit(errorLines);
    try {
      const before = runTotals(loadRun(runsRoot, args.run_id)).warnings;
      const updated = recordRunJob(runsRoot, args.run_id, {
        jobId, startedAt: m.startedAt ?? null, agent: kind === "verify" ? null : args.agentName ?? "local", kind, model: kind === "verify" ? null : args.model ?? null, role: args.armyRole ?? null, mode: args.mode,
        outcome: m.outcome ?? (error ? "ERROR" : null), costUsd: kind === "verify" ? 0 : kind === "api" ? apiJobCost(m.metrics, { agent: agentNamed(args.agentName), model: args.model ?? null }) : m.metrics?.worker_cost_usd ?? null,
        tokens: kind === "verify" ? 0 : m.metrics?.worker_tokens_total ?? null, usageLimit,
      });
      // A limit crossed or an agent paused by this job is worth interrupting for.
      const fresh = runTotals(updated).warnings.filter((w) => !before.includes(w) && /OVER|paused/.test(w));
      if (fresh.length) notify(`nomArmy run ${updated.name}: stopped short`, fresh.join("; "));
    } catch (recordError) {
      fs.appendFileSync(path.join(jobsRoot, jobId, "coordinator.log"), `${new Date().toISOString()} could not record into run ${args.run_id}: ${recordError.message}\n`);
    }
  }
  function trackInRun(args, entry) {
    if (args.run_id) entry.promise.then((r) => recordJobInRun(args, entry.jobId, r), (e) => recordJobInRun(args, entry.jobId, null, e));
    return entry;
  }
  function launch(args, { jobId: presetJobId = null } = {}) {
    const workerId = args.worker_id || null;
    const jobId = presetJobId ?? slug(workerId || (args.mode === "scout" ? "scout" : "worker"));
    const entry = trackInRun(args, track(jobId, { mode: args.mode, workerId: workerId || jobId, lane: jobLane(args), agent: args.agentName ?? null, runId: args.run_id ?? null, role: args.armyRole ?? null, model: args.model ?? null, label: jobLabel(args) },
      withAgentSlot(args, jobId, () => executeJob({ ...jobArgs(args, workerId), jobId }))));
    if (args.mode !== "implement" || args.autoCorrectionOf) return entry;
    // One automatic correction round (lib/auto-correct.mjs): the caller's
    // promise resolves with the correction's result. The job's own entry
    // settles as usual, so its lease and slot free up for the correction.
    const chained = entry.promise.then(async (first) => {
      if (first?.manifest?.autoCorrection?.state !== "pending") return first;
      const firstDir = first.jobDir ?? path.join(jobsRoot, jobId);
      const corr = correctionArgs(args, jobId, first.manifest, { maxTaskChars: deps.maxTaskChars, maxEvidenceChars: deps.maxEvidenceChars });
      let problems = [];
      try { ({ problems } = await admit([corr])); } catch (error) { problems = [error.message]; }
      if (problems.length) {
        recordAutoCorrection(firstDir, { state: "skipped", reason: problems.join("; ") });
        return { ...first, report: `AUTO-CORRECTION NOT STARTED: ${problems.join("; ")}\n\n${first.report ?? ""}` };
      }
      const secondId = slug("worker");
      recordAutoCorrection(firstDir, { state: "running", jobId: secondId });
      fs.appendFileSync(path.join(firstDir, "coordinator.log"), `${new Date().toISOString()} verification failed after a done/pass report; auto-correction round started as ${secondId}\n`);
      let second = null;
      try { second = await launch(corr, { jobId: secondId }).promise; }
      catch (error) { recordAutoCorrection(firstDir, { state: "failed", jobId: secondId, reason: processErrorSummary(error) }); return first; }
      recordAutoCorrection(firstDir, { state: "finished", jobId: secondId, outcome: second?.manifest?.outcome ?? null, commit: second?.manifest?.commit?.sha ?? null });
      return correctedResult(first, second, jobId);
    });
    chained.catch(() => {});
    return { ...entry, promise: chained };
  }
  // Best-effort progress signal for a job still mid-run: a plain "phase: worker,
  // elapsed: Ns" told a caller nothing about whether the worker was still
  // reading or already editing, short of running `git status` on the worktree
  // by hand. Both lookups here are read-only and disposable -- a job's worktree
  // mid-write or a transcript sqlite file mid-append can legitimately fail to
  // read, and that must never fail the status call, only omit the field.
  async function liveProgress(jobDir) {
    const out = {};
    try {
      const worktree = path.join(jobDir, "worktree");
      if (fs.existsSync(worktree)) {
        if (!registeredWorktree(worktree)) {
          const metadata = readJson(path.join(jobDir, "metadata.json"));
          const record = metadata?.worktreePointerBefore ? metadata : readJson(path.join(jobDir, "status.json"));
          registerJobWorktree(record, { worktree, repoRoot: projectDir });
        }
        // --untracked-files=normal, not all: "all" descends into every
        // untracked directory (a virtualenv, a cache) a job creates. Bounded:
        // a live progress read must never hold anything up.
        const statusOut = (await run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], { cwd: worktree, trim: false, timeoutMs: 10000 })).stdout;
        // Same runtime-junk filter as collectGitRecord/makeIdleDiffTick: .npm/
        // etc. is the sandbox's own churn, not the worker's progress, and
        // counting it made a job that had made zero real edits report
        // filesChangedLive: 1 anyway.
        out.filesChangedLive = parseStatusPorcelainZ(statusOut).map(e => e.file).filter(f => !isRuntimeJunk(f)).length;
      }
    } catch (error) { if (error.message.includes("worktree Git pointer integrity failure")) out.worktreeIntegrityError = error.message; }
    try {
      const stateDir = path.join(jobDir, "runtime", "state");
      const transcript = await readOpenClawTranscriptTail(stateDir, { limit: 6 });
      if (transcript.available) {
        const last = transcript.toolCalls.at(-1);
        if (last) out.lastTool = { tool: last.tool, target: last.path ?? last.command ?? null };
      }
      // A claude-cli worker's tools only appear in Claude Code's own session
      // transcript, not OpenClaw's.
      if (!out.lastTool) {
        const startedMs = Date.parse(readJson(path.join(jobDir, "status.json"))?.startedAt ?? "") || 0;
        const claude = readClaudeSessionTranscript(path.join(jobDir, "worktree"), { sinceMs: startedMs, tailBytes: 262144 });
        const last = claude.available ? claude.toolCalls.at(-1) : null;
        if (last) { out.lastTool = { tool: last.tool, target: last.path ?? last.command ?? null }; out.toolCallsLive = claude.toolCalls.length; }
      }
    } catch { /* transcript not created yet, or locked mid-write; omit */ }
    return out;
  }

  /** Why an orphaned job stopped, when its server recorded it on the way out. */
  function orphanedError(status) {
    const stopped = status.serverStopped;
    const why = stopped?.reason ? `stopped: ${stopped.reason}${stopped.at ? ` at ${stopped.at}` : ""}` : "is gone, without recording why (killed or crashed)";
    return `the MCP server that ran this job (pid ${status.serverPid}) ${why}. Jobs run inside the coordinator session's MCP server, so closing or restarting that session ends them; outcome unknown, see the job directory logs, and dispatch it again from a session that stays open until it finishes`;
  }

  async function summarize(entry, files, jobDir = null) {
    const status = files.status, meta = files.meta ?? files.failure;
    const elapsedSeconds = jobElapsedSeconds({ status, meta, entry });
    const out = { jobId: entry?.jobId ?? status?.jobId ?? meta?.jobId ?? null, workerId: entry?.workerId ?? status?.workerId ?? meta?.workerId ?? null,
      mode: entry?.mode ?? status?.mode ?? meta?.mode ?? null, state: null, phase: status?.phase ?? "starting", elapsedSeconds,
      timeoutSeconds: status?.timeoutSeconds ?? null, coordinatorStatus: meta?.coordinatorStatus ?? null, outcome: meta?.outcome ?? null,
      reviewRequired: meta?.reviewRequired ?? null, ...(meta?.reportMismatch ? { reportMismatch: meta.reportMismatch } : {}), issues: (meta?.issues ?? []).slice(0, 6), worktree: meta?.worktree ?? null, branch: meta?.branch ?? null,
      commit: meta?.commit?.sha ?? null, scout: meta?.scout ? { supported: meta.scout.supported, unsupported: meta.scout.unsupported } : null,
      ...(meta?.autoCorrection ? { autoCorrection: meta.autoCorrection } : {}), ...(meta?.autoCorrectionOf ? { autoCorrectionOf: meta.autoCorrectionOf } : {}) };
    if (meta?.mode === "verify") Object.assign(out, { verification: meta.verification, baseRef: meta.baseRef, baseSha: meta.baseSha });
    if (entry && !entry.settled) out.state = "running";
    else if (entry?.error) { out.state = "failed"; out.error = processErrorSummary(entry.error); }
    else if (meta) out.state = "finished";
    else if (status?.state === "running") {
      // Each coordinator session has its own MCP server, so a job another
      // live session started is running, not orphaned: its record lands
      // here when it finishes.
      if (status.serverPid === process.pid) out.state = "running";
      else if (pidAlive(status.serverPid)) {
        out.state = "running";
        out.runningIn = status.detached ? `its own detached process (pid ${status.serverPid}); its result is recorded here when it finishes, whichever session asks`
          : `another coordinator session (MCP server pid ${status.serverPid}); its result is recorded here when it finishes`;
      }
      else { out.state = "orphaned"; out.error = orphanedError(status); }
    }
    else out.state = "unknown";
    if (out.state === "running" && jobDir) Object.assign(out, await liveProgress(jobDir));
    return out;
  }

  return { WORKER_START_STAGGER_MS, activeJobs, runningCount, agentMaxConcurrent, withAgentSlot, track, notifyJobFinished, capacitySnapshot, displayedCapacity, admit, refusal, runBrief, recordJobInRun, trackInRun, launch, liveProgress, summarize };
}
