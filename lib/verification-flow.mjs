import { compareBaseVerification, failureList, verificationFingerprint } from "./base-verification.mjs";
import fs from "node:fs";
import { acquireSlot } from "./slots.mjs";
import path from "node:path";
import { addJobWorktree, withSetupSlot } from "./worktree-setup.mjs";
import { recordRun } from "./step-times.mjs";
import { attributeFailures, revertVerdict } from "./failure-attribution.mjs";
import crypto from "node:crypto";
import { collectVerificationArtifacts } from "./verification-artifacts.mjs";
import { execHostGitSync, sealWorktree } from "./worktree-pointer.mjs";
import { removeWorktreeEntry, writeWorktreeFile, readWorktreeFile } from "./worktree-write.mjs";

// ---------------------------------------------------------------------------
// Production-file revert/restore helpers. These operate on plain
// {cwd, baseSha, entries} inputs -- no closure over module state -- so they
// can be driven against a base SHA and a worktree's current on-disk state
// without any job bookkeeping.
//
// Exported (unlike createCoordinatorCommit's equivalent private pattern)
// solely so the worker-contract test suite can exercise it directly against
// a real temporary git repository; it is still called only from within this
// module's own handler code, never from outside callers of the MCP server.
// ---------------------------------------------------------------------------

// Buffer-safe: never route file content through gitRaw's string-based stdout,
// which would corrupt binary content on the UTF-8 round-trip (gitRaw
// accumulates child-process stdout via `d.toString()`, i.e. as text).
// Only needed for D-status files (base content must be restored to revert
// a deletion); M/A files only ever need the CURRENT worktree bytes, which
// fs.readFileSync already returns as a Buffer -- no risk there.
function hostGit(cwd, args, extra = {}) {
  return execHostGitSync(cwd, args, extra);
}
export function gitShowBuffer(cwd, sha, relPath) {
  return hostGit(cwd, ["show", `${sha}:${relPath}`], { maxBuffer: 64 * 1024 * 1024, timeout: 30000 });
}
export function gitModeAtBase(cwd, sha, relPath) {
  const out = hostGit(cwd, ["ls-tree", sha, "--", relPath], { encoding: "utf8", timeout: 30000 });
  return out.split(/\s+/, 1)[0] === "100755" ? 0o755 : 0o644;
}

// One plan item per file, everything captured up front before any mutation,
// so a crash mid-loop never leaves us not knowing what we still owe a
// restore. `entries` are nameStatus-shaped records ({status, path, oldPath}).
export function planProductionRevert({ cwd, baseSha, entries }) {
  return entries.map(e => {
    const full = path.join(cwd, e.path);
    const current = readWorktreeFile(cwd, full);
    const letter = e.status[0];
    let base = null;
    if (letter === "M" || letter === "D" || letter === "R" || letter === "C") {
      const basePath = e.oldPath ?? e.path;
      try { base = { content: gitShowBuffer(cwd, baseSha, basePath), mode: gitModeAtBase(cwd, baseSha, basePath) }; }
      catch { base = null; }
    }
    return { path: e.path, letter, full, current, base, root: cwd };
  });
}

// "How this file looked before the worker touched it."
export function revertToBase(item) {
  if (item.letter === "A") { removeWorktreeEntry(item.root, item.full); return; }
  if (item.letter === "M" || item.letter === "D") {
    if (!item.base) throw new Error(`no base content resolvable for ${item.path}`);
    writeWorktreeFile(item.root, item.full, item.base.content, { mode: item.base.mode });
    return;
  }
  // R/C: remove the new path (its "A" half). Practically unreachable
  // pre-commit -- git diff --name-status never rename-pairs an untracked
  // path, and workers never run git add -- but handled for completeness.
  removeWorktreeEntry(item.root, item.full);
}

// "Put back exactly what the worker actually produced." A deterministic
// overwrite, never a merge -- nothing anything else wrote to this path in
// between can produce a conflict; it only gets clobbered back to the
// worker's real bytes, which is the correct outcome.
export function restoreWorkerVersion(item) {
  if (item.current) {
    writeWorktreeFile(item.root, item.full, item.current.content, { mode: item.current.mode });
  } else {
    removeWorktreeEntry(item.root, item.full); // worker had deleted it (letter === "D"); keep it deleted
  }
}

// git's own blob-hashing scheme, so the restore-verification check is
// meaningful even for "file absent" (encoded as a sentinel) without a full
// content diff.
export function blobHash(buf) {
  if (buf === null) return "ABSENT";
  const h = crypto.createHash("sha1");
  h.update(`blob ${buf.length}\0`);
  h.update(buf);
  return h.digest("hex");
}
export function currentBlobHash(full, root = path.dirname(full)) {
  try { return blobHash(readWorktreeFile(root, full)?.content ?? null); }
  catch { return "UNSAFE"; }
}

// Selects which jobs from a local_workers batch are eligible to be
// mechanically merged into one union branch: only committed, valid-done
// implement jobs whose changed files are pairwise disjoint from every other
// accepted job's. This is deliberately NOT judgment -- it is set membership,
// checked once, left-to-right, in dispatch order (which `results` is already
// guaranteed to preserve via mapLimit's index-preserving assignment), so the
// same batch outcome always produces the same accept/exclude split.
//
// Uses `git.nameStatus`, not `git.changedFiles`, on purpose: `changedFiles`
// comes from `git diff --name-only`, which for a renamed file reports ONLY
// the new path -- the old path silently vanishes from that list. A job that
// renames a.txt -> b.txt and another job that edits a.txt in place would
// show zero overlap under changedFiles, yet merging both is a real
// modify/delete interaction git's own heuristics would then resolve
// silently. nameStatus (already computed via parseNameStatusZ) keeps the old
// path on every rename/copy entry, so both paths get claimed correctly.
//
// Paths are also compared case-folded (lower-cased) to catch two jobs
// touching what only differs by case (e.g. Utils.js vs utils.js) on a
// case-insensitive filesystem -- git itself would not flag that as a
// conflict at all, since it treats them as fully distinct tree entries, but
// checkout onto a case-insensitive volume can silently collide.
export function selectUnionCandidates(results) {
  const accepted = [], excluded = [], claimed = new Map(); // lower-cased path -> jobId

  for (const r of results) {
    const m = r.manifest;
    if (m.mode !== "implement") {
      excluded.push({ jobId: m.jobId, workerId: m.workerId, reason: `mode "${m.mode}" is not eligible for union` });
      continue;
    }
    if (m.coordinatorStatus !== "complete" || m.commit?.created !== true) {
      excluded.push({ jobId: m.jobId, workerId: m.workerId, reason: `outcome "${m.outcome}" / coordinatorStatus "${m.coordinatorStatus}" is not a committed, valid-done job` });
      continue;
    }
    const nameStatus = m.git?.nameStatus ?? [];
    if (nameStatus.length === 0) {
      excluded.push({ jobId: m.jobId, workerId: m.workerId, reason: "no changed files recorded despite a created commit (unexpected; excluded defensively)" });
      continue;
    }

    const claims = new Set();
    for (const entry of nameStatus) {
      claims.add(entry.path);
      if (entry.oldPath && /^[RC]/.test(entry.status)) claims.add(entry.oldPath);
    }
    const claimsFold = new Set([...claims].map(p => p.toLowerCase()));

    const collisions = [...claimsFold].filter(p => claimed.has(p));
    if (collisions.length > 0) {
      const owners = [...new Set(collisions.map(p => claimed.get(p)))];
      excluded.push({ jobId: m.jobId, workerId: m.workerId, reason: `changed-file overlap with already-accepted job(s) ${owners.join(", ")} on: ${collisions.join(", ")}` });
      continue;
    }

    for (const p of claimsFold) claimed.set(p, m.jobId);
    accepted.push({ jobId: m.jobId, workerId: m.workerId, branch: m.branch, commit: m.commit.sha, claims: [...claims] });
  }
  return { accepted, excluded };
}

export function createVerificationFlow(deps) {
  const { run, git, projectDir, VERSION, collectGitRecord, ensureJobsRoot } = deps;
  // limits.yml max_verifications: a machine-wide slot per run (lib/slots.mjs).
  const { slotsRoot = null, maxVerifications = () => null, verificationWaitMs = 6 * 3600000 } = deps;

  // Orchestrates the capture/revert/rerun/restore sequence above into one
  // verdict. `status` here is deliberately the inverse of the underlying
  // rerun's own pass/fail: "pass" means the regression check passed -- coverage
  // is PROVEN, because the rerun (with the fix reverted) FAILED as expected.
  // "fail" means the rerun still passed with the fix gone: no test catches
  // this regression. `rawRerunStatus` carries the underlying run's own actual
  // verdict so the inversion is never ambiguous in the record. A fourth value,
  // "restore_failed", is not an ordinary verdict at all -- it means the
  // worktree may not be provably back to the worker's real edit, which the
  // caller must treat as a hard, unconditional block, never as just another
  // failed check (see the call site in executeImplement).
  async function runRegressionCheck({ cwd, jobId, productionFiles, nameStatus, profile, baseSha, branch, mode, verificationResult, recheck = false }) {
    if (!productionFiles || productionFiles.length === 0) {
      return { status: "not_run", rawRerunStatus: null, basis: "not-applicable", reason: "no production files changed", detail: null };
    }
    const entries = (nameStatus ?? []).filter(e => productionFiles.includes(e.path));
    let plan;
    try { plan = planProductionRevert({ cwd, baseSha, entries }); }
    catch (error) { return { status: "not_run", rawRerunStatus: null, basis: "plan-error", reason: `could not plan production revert: ${error.message}`, detail: null }; }

    // Fingerprint the expected post-restore state BEFORE any mutation -- this
    // is the ground truth "worker's real edit" that must exist again,
    // byte-for-byte, no matter what happens below.
    const expectedAfterRestore = new Map(plan.map(item => [item.full, currentBlobHash(item.full, cwd)]));

    const revertErrors = [];
    for (const item of plan) { try { revertToBase(item); } catch (error) { revertErrors.push({ path: item.path, error: error.message }); } }

    const preexisting = verificationResult?.baseComparison?.classification === "preexisting";
    const earlierRuns = [];
    let rerun = { status: "not_run", reason: "revert did not complete" };
    if (revertErrors.length === 0) {
      // Local only -- must never be assigned to the manifest's own `git` or
      // `gitBeforeCoordinatorCommit` fields, which describe the real,
      // non-reverted job.
      const revertedRecord = await collectGitRecord({ cwd, baseSha, branch, baseRef: null, jobId });
      // Always itemize the failures: a failure only counts when a test failed
      // on what the code does (lib/failure-attribution.mjs).
      const revertedRun = (extra) => runIndependentVerification({ profile, cwd, jobId: `${jobId}-regression-check`, baseSha, branch, mode, record: revertedRecord,
        // One real failure settles it, unless some tests fail anyway.
        captureBaseEvidence: true, ...(preexisting ? {} : { stopEarly: "real" }), ...extra });
      // The profile's quicker tests first, when they pass on the worker's own
      // change (recheckReady). They can prove a test catches the revert, never
      // that none does: anything but a failure goes to the full profile.
      if (recheck) {
        rerun = await revertedRun({ recheck: true, jobId: `${jobId}-regression-recheck` });
        if (rerun.status !== "fail" && rerun.network) earlierRuns.push(rerun);
      }
      if (rerun.status !== "fail") rerun = await revertedRun();
    }

    // ALWAYS restore, unconditionally, regardless of what happened above --
    // each file's restore attempted independently so one failure never skips
    // another.
    const restoreErrors = [];
    for (const item of plan) { try { restoreWorkerVersion(item); } catch (error) { restoreErrors.push({ path: item.path, error: error.message }); } }

    for (const earlier of earlierRuns) {
      if (!verificationResult?.network) break;
      verificationResult.network.reached = [...new Set([...(verificationResult.network.reached ?? []), ...(earlier.network.reached ?? [])])];
      if (earlier.log && verificationResult.log) {
        try { fs.appendFileSync(verificationResult.log, "\n\n[regression check, quicker tests]\n" + fs.readFileSync(earlier.log, "utf8")); }
        catch { rerun = { ...rerun, status: "not_run", basis: "egress-log-failed", reason: "could not merge regression network log" }; }
      }
    }
    if (rerun.network && verificationResult?.network) {
      verificationResult.network.reached = [...new Set([...(verificationResult.network.reached ?? []), ...(rerun.network.reached ?? [])])];
      if (rerun.log && verificationResult.log) {
        try { fs.appendFileSync(verificationResult.log, "\n\n[regression check]\n" + fs.readFileSync(rerun.log, "utf8")); }
        catch { rerun = { ...rerun, status: "not_run", basis: "egress-log-failed", reason: "could not merge regression network log" }; }
      }
    }
    const rerunEvidence = rerun.network ? { network: rerun.network, log: rerun.log, issues: rerun.issues } : {};
    const mismatches = [...expectedAfterRestore].filter(([full, hash]) => currentBlobHash(full, cwd) !== hash).map(([full]) => full);
    if (restoreErrors.length > 0 || mismatches.length > 0) {
      const listed = [...restoreErrors.map(e => `${e.path} (${e.error})`), ...mismatches];
      return { ...rerunEvidence, status: "restore_failed", rawRerunStatus: rerun.status, basis: "restore-error",
        reason: `production files may not be fully restored after regression check: ${listed.join(", ")}`, detail: null };
    }
    if (revertErrors.length > 0) {
      return { status: "not_run", rawRerunStatus: null, basis: "revert-error", reason: `failed to revert ${revertErrors.length} file(s): ${revertErrors.map(e => e.path).join(", ")}`, detail: null };
    }
    if (preexisting && rerun.status === "fail") {
      const evidence = rerun.failureEvidence;
      const oldFailures = new Set(verificationResult.baseComparison.preexistingFailures);
      const fresh = evidence?.complete === true ? new Set(evidence.failures.filter(f => !oldFailures.has(f.id)).map(f => f.id)) : new Set();
      if (fresh.size) {
        const verdict = revertVerdict(attributeFailures(evidence, { only: fresh }));
        return { ...rerunEvidence, ...verdict, rawRerunStatus: "fail", basis: rerun.basis, detail: rerun.detail,
          ...(verdict.attribution === "assertion" ? { reason: `${verdict.reason}; those tests were not already failing on the base` } : {}) };
      }
      return { ...rerunEvidence, status: "fail", rawRerunStatus: "fail", basis: rerun.basis,
        reason: evidence?.complete === true
            ? "reverted run failed only on tests already failing on the base -- no test demonstrably catches this regression"
            : "cannot rule out that the reverted run failed only on tests already failing on the base: failure evidence could not be parsed completely",
        detail: rerun.detail };
    }
    if (rerun.status === "fail") return { ...rerunEvidence, ...revertVerdict(attributeFailures(rerun.failureEvidence)), rawRerunStatus: "fail", basis: rerun.basis, detail: rerun.detail };
    if (rerun.status === "pass") return { ...rerunEvidence, status: "fail", rawRerunStatus: "pass", basis: rerun.basis, reason: "verification still passed with the production change reverted -- no test demonstrably catches this regression", detail: rerun.detail };
    return { ...rerunEvidence, status: "not_run", rawRerunStatus: "not_run", basis: rerun.basis, reason: `regression rerun was inconclusive: ${rerun.reason}`, detail: rerun.detail };
  }

  /**
   * Whether the profile's recheck_commands can stand in for the full profile:
   * only when they run something and pass on the worker's unchanged work.
   * Tests that fail anyway would make every revert look caught.
   */
  async function recheckReady(context) {
    const result = await runIndependentVerification({ ...context, jobId: `${context.jobId}-recheck`, recheck: true });
    return { ready: result.status === "pass", status: result.status, reason: result.reason ?? result.detail ?? null };
  }

  /**
   * One planted mistake's run, ended at the first failure. vitest's --bail
   * stops at any failure; when that one doesn't show a test caught the
   * mistake, the run is repeated to the end.
   */
  async function verifyMutant(context, { knownFailures = null } = {}) {
    if (knownFailures?.size) return runIndependentVerification({ ...context, captureBaseEvidence: true });
    const result = await runIndependentVerification({ ...context, captureBaseEvidence: true, stopEarly: "any" });
    if (result.status !== "fail" || !result.bailed || attributeFailures(result.failureEvidence).kind === "behavioral") return result;
    return runIndependentVerification({ ...context, captureBaseEvidence: true });
  }

  // ---------------------------------------------------------------------------
  // Independent verification hook.
  // Profile EXECUTION is owned by another component. This module only plumbs the
  // profile name through and consumes a registered runner's verdict. With no
  // runner the honest answer is `not_run` - never a synthesised pass.
  // ---------------------------------------------------------------------------
  let verificationRunner = null;
  function registerVerificationRunner(fn) { verificationRunner = typeof fn === "function" ? fn : null; }
  function normalizeVerification(value, profile = null) {
    const status = ["pass", "fail", "not_run"].includes(value?.status) ? value.status : "not_run";
    return {
      status, profile: value?.profile ?? profile ?? null,
      basis: value?.basis ?? (verificationRunner ? "registered-runner" : "none"),
      reason: value?.reason ?? null, detail: value?.detail ?? null,
      ...(Array.isArray(value?.failingTests) ? { failingTests: value.failingTests } : {}),
      ...(value?.environment ? { environment: value.environment, failureEvidence: value.failureEvidence ?? null } : {}),
      ...(value?.bailed ? { bailed: true } : {}),
      ...(value?.acceptanceResult ? { acceptanceResult: value.acceptanceResult } : {}),
      ...(Array.isArray(value?.toolResults) ? { toolResults: value.toolResults, toolImage: value.toolImage ?? null } : {}),
      ...(value?.network ? { network: value.network, issues: value.issues ?? [] } : {})
    };
  }
  async function runIndependentVerification(context) {
    const startedMs = Date.now(), times = {};
    const result = await runOnce(context, times);
    // Only what ran: a check with nothing to run took no time worth a line.
    if (times.ran) recordRun({ name: context.toolName ?? (context.visualCommands ? "screenshots" : context.acceptanceFiles || context.acceptanceCheck || context.acceptanceContractsDir ? "acceptance contracts"
      : `${context.profile ?? "none"}${context.recheck ? " (recheck_commands)" : ""}`), status: result.status, elapsedMs: Date.now() - startedMs - (times.waitedMs ?? 0), waitedMs: times.waitedMs, commandTimes: times.commandTimes });
    return result;
  }
  async function runOnce(context, times) {
    if (!verificationRunner) {
      return normalizeVerification({ status: "not_run", basis: "none",
        reason: "no verification runner registered; profile execution is owned by the verification component" }, context.profile);
    }
    try {
      const artifactJobDir = context.jobDir ?? (context.logFile ? path.dirname(context.logFile) :
        context.jobId && ensureJobsRoot ? path.join(ensureJobsRoot(), context.jobId) : null);
      const max = slotsRoot ? maxVerifications() : null;
      let slot = null;
      if (max) {
        const log = (line) => { if (artifactJobDir) { try { fs.appendFileSync(path.join(artifactJobDir, "coordinator.log"), `${new Date().toISOString()} ${line}\n`); } catch { /* best-effort */ } } };
        slot = await acquireSlot(slotsRoot, "verification", max, { jobId: context.jobId ?? null });
        if (!slot) {
          log(`waiting for a verification slot (max_verifications ${max})`);
          const waitStartedMs = Date.now();
          slot = await acquireSlot(slotsRoot, "verification", max, { jobId: context.jobId ?? null, waitMs: verificationWaitMs });
          times.waitedMs = Date.now() - waitStartedMs;
          if (!slot) return normalizeVerification({ status: "not_run", basis: "verification-slots", reason: `no verification slot freed within ${Math.round(verificationWaitMs / 60000)} minutes (max_verifications ${max} in limits.yml)` }, context.profile);
          log("verification slot taken");
        }
      }
      let value;
      try { value = await verificationRunner({ ...context, jobDir: artifactJobDir }); }
      finally { slot?.release(); }
      if (value?.commandTimes?.length) { times.ran = true; times.commandTimes = value.commandTimes; }
      const normalized = normalizeVerification(value, context.profile);
      // Networked runs must retain the proxy verdicts for every job mode.
      if (!context.logFile && value?.network && context.jobId && ensureJobsRoot) {
        context = { ...context, logFile: path.join(ensureJobsRoot(), context.jobId, "verification.log") };
      }
      // Persist only the runner-sanitized output (credentialed runs withhold it).
      if (context.logFile && typeof value?.output === "string") {
        try {
          if (value?.network) fs.mkdirSync(path.dirname(context.logFile), { recursive: true });
          fs.writeFileSync(context.logFile, value.output);
          normalized.log = context.logFile;
        } catch {
          if (value?.network) return { ...normalized, status: "not_run", basis: "egress-log-failed", reason: "could not retain verification network log", detail: null };
          // Non-networked logs remain best-effort for compatibility.
        }
      }
      const jobDir = context.jobDir ?? (context.logFile ? path.dirname(context.logFile) :
        context.jobId && ensureJobsRoot ? path.join(ensureJobsRoot(), context.jobId) : null);
      if (jobDir && context.cwd) {
        try {
          Object.assign(normalized, value?.artifacts ? {
            artifacts: value.artifacts, artifactsCapped: value.artifactsCapped,
            ...(value.artifactsNote ? { artifactsNote: value.artifactsNote } : {})
          } : value?.network ? { artifacts: [], artifactsCapped: false } : collectVerificationArtifacts(context.cwd, jobDir));
          if (normalized.artifactsCapped) normalized.detail = [normalized.detail, "artifact collection capped at 200 files / 50 MB"].filter(Boolean).join("; ");
        } catch (error) {
          normalized.artifacts = [];
          normalized.artifactsError = error.message;
        }
      }
      return normalized;
    }
    catch (error) {
      // A crashed runner produced no evidence. `not_run` is the truthful state:
      // it can never promote a recovery to success, and it never fabricates a
      // test failure that did not actually happen.
      return normalizeVerification({ status: "not_run", basis: "runner-error", reason: `verification runner threw: ${error.message}` }, context.profile);
    }
  }


  // A disposable, sealed checkout of the base commit, outside every worker
  // mount, removed afterward whatever happens.
  async function withBaseWorktree(baseSha, fn) {
    if (!/^[a-f0-9]{40,64}$/.test(baseSha ?? "")) throw new Error("a base commit is required");
    const root = fs.realpathSync(ensureJobsRoot());
    const temp = fs.mkdtempSync(path.join(root, ".base-run-"));
    const cwd = path.join(temp, "worktree");
    let created = false;
    try {
      await withSetupSlot(slotsRoot, async () => execHostGitSync(projectDir, ["worktree", "add", "--detach", cwd, baseSha], { timeout: 120000 }));
      created = true;
      sealWorktree(cwd, projectDir);
      return await fn({ cwd, temp });
    } finally {
      // The existing pointer guard rejects cleanup after pointer tampering.
      if (created) execHostGitSync(projectDir, ["worktree", "remove", "--force", cwd], { timeout: 30000 });
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }

  /**
   * nomArmy's own tool commands, in the job's worktree and then in the base
   * commit's, in the same sandbox image. commandsFor(cwd) picks the commands
   * for each tree (the base may lack files the job added).
   */
  async function runToolsOnJobAndBase({ cwd, jobId, baseSha, branch, mode, record, toolName, commandsFor }) {
    const headCommands = commandsFor(cwd);
    if (!headCommands.length) return { head: [], base: [] };
    const head = await runIndependentVerification({ profile: toolName, toolName, toolCommands: headCommands, cwd, jobId: `${jobId}-${toolName}`, baseSha, branch, mode, record });
    if (!head.toolResults) return { problem: head.reason ?? `${toolName} didn't run`, head: [], base: [] };
    const base = await withBaseWorktree(baseSha, async ({ cwd: baseCwd, temp }) => {
      const commands = commandsFor(baseCwd);
      if (!commands.length) return { toolResults: [], commands };
      const run = await runIndependentVerification({ profile: toolName, toolName, toolCommands: commands, cwd: baseCwd, branch: null, baseSha, mode,
        jobId: path.basename(temp), jobDir: temp, logFile: path.join(temp, `${toolName}.log`), verificationImage: head.toolImage ?? undefined });
      return { ...run, commands };
    });
    if (!base.toolResults) return { problem: `${toolName} didn't run on the base: ${base.reason ?? "unknown"}`, head: head.toolResults, base: [] };
    return { headCommands, head: head.toolResults, baseCommands: base.commands, base: base.toolResults };
  }

  // Called only for the initial implement verification, never for a revert,
  // mutant, contract check or union. Cache and logs live outside worker mounts.
  async function compareWithBase(context, result) {
    if (result.status !== "fail") return result;
    let baseResult = { status: "not_run" }, cached = false;
    try {
      if (!/^[a-f0-9]{40,64}$/.test(context.baseSha) || !context.profile || !result.environment?.image || !result.environment?.fingerprint) {
        throw new Error("base comparison requires a base commit, profile and runner environment");
      }
      const root = fs.realpathSync(ensureJobsRoot());
      const cacheDir = path.join(root, ".base-verification");
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      if (fs.lstatSync(cacheDir).isSymbolicLink() || fs.realpathSync(cacheDir) !== cacheDir) throw new Error("unsafe base cache directory");
      const workerRoot = fs.realpathSync(context.cwd);
      if (cacheDir === workerRoot || cacheDir.startsWith(workerRoot + path.sep)) throw new Error("base cache is inside a worktree");
      const identity = { version: 1, baseSha: context.baseSha, profile: context.profile, ...result.environment };
      const cacheFile = path.join(cacheDir, verificationFingerprint(identity) + ".json");
      try {
        if (!fs.lstatSync(cacheFile).isFile()) throw new Error("unsafe base cache file");
        const fd = fs.openSync(cacheFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("invalid base cache file");
          const entry = JSON.parse(fs.readFileSync(fd, "utf8"));
          if (JSON.stringify(entry.identity) !== JSON.stringify(identity) || !["pass", "fail"].includes(entry.result?.status)) throw new Error("invalid base cache record");
          baseResult = entry.result;
          cached = true;
        } finally { fs.closeSync(fd); }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (!cached) {
        baseResult = await withBaseWorktree(context.baseSha, ({ cwd, temp }) => runIndependentVerification({ ...context, cwd, branch: null,
          jobId: path.basename(temp), jobDir: temp, logFile: path.join(temp, "verification.log"),
          verificationImage: result.environment.image, captureBaseEvidence: true }));
        if (["pass", "fail"].includes(baseResult.status)) {
          // Do not persist log paths or worker artifacts from the disposable run.
          baseResult = { status: baseResult.status, environment: baseResult.environment ?? null, failureEvidence: baseResult.failureEvidence ?? null };
          const temporary = path.join(cacheDir, crypto.randomUUID() + ".tmp");
          try {
            fs.writeFileSync(temporary, JSON.stringify({ identity, result: baseResult }), { flag: "wx", mode: 0o600 });
            fs.renameSync(temporary, cacheFile);
          } finally { fs.rmSync(temporary, { force: true }); }
        }
      }
    } catch (error) {
      baseResult = { status: "not_run", reason: String(error.message).slice(0, 300) };
    }
    const comparison = { baseSha: context.baseSha, cached, baseStatus: baseResult.status,
      ...compareBaseVerification(result, baseResult) };
    const accepted = comparison.classification === "preexisting";
    const note = accepted
      ? `${comparison.preexistingFailures.length} tests already failing on the base: ${failureList(comparison.preexistingFailures)}`
      : baseResult.status === "pass" && !comparison.reason
        ? `base comparison kept verification failed: the base passes, so these failures are the job's: ${failureList(comparison.newFailures)}`
        : `base comparison kept verification failed (${baseResult.status})${comparison.reason ? ": " + comparison.reason : comparison.newFailures.length ? ": new failures: " + failureList(comparison.newFailures) : ": insufficient matching failure evidence"}`;
    return { ...result, status: accepted ? "pass" : "fail", rawStatus: "fail", baseComparison: comparison,
      ...(comparison.reason ? { reason: comparison.reason } : {}),
      issues: [...(result.issues ?? []), note] };
  }


  // Actually performs the union: one new branch, off the same base SHA every
  // accepted job started from, built by sequentially `git merge --no-ff`-ing
  // each accepted job's branch into it. Never merges into the developer's own
  // branch -- this new branch is exactly the same kind of artifact a single
  // job's own branch already is: retained for the frontier to review and
  // integrate explicitly, not integrated automatically by anything here.
  //
  // A merge that fails (should be rare given selectUnionCandidates already
  // enforced disjoint changed files, but git can still refuse on a
  // directory/file-type collision, or a branch that went missing between
  // selection and this call) demotes just that one job to "failed" and
  // continues with the rest -- one bad merge must never discard every other
  // job's already-verified work.
  //
  // Every return path -- including "nothing to union" and "every merge
  // failed" -- returns a plain manifest object rather than throwing, and
  // never deletes a worktree it already created. A caller that wraps this in
  // its own try/catch is still protected against a genuinely unexpected
  // throw (e.g. `git worktree add` itself failing), but every anticipated
  // outcome here is a normal return, not an exception.
  //
  // Exported (unlike createCoordinatorCommit's equivalent private pattern)
  // solely so the worker-contract test suite can exercise it directly against
  // a real temporary git repository; it is still called only from within this
  // module's own handler code, never from outside callers of the MCP server.
  async function buildUnionBranch({ batchId, baseSha, baseRef, accepted, unionVerification }) {
    const unionJobId = `${batchId}-union`, branch = `union/${batchId}`;
    const jobDir = path.join(ensureJobsRoot(), unionJobId), worktree = path.join(jobDir, "worktree");

    if (accepted.length < 2) {
      return { version: VERSION, jobId: unionJobId, mode: "union", batchId, createdAt: new Date().toISOString(),
        status: "no_union",
        reason: accepted.length === 0 ? "no job had a valid, non-overlapping outcome to union" : "only one job had a mergeable outcome; nothing to union -- review its own branch directly",
        baseSha, branch: null, worktree: null, jobsUnioned: [],
        verification: normalizeVerification({ status: "not_run", basis: "not-applicable", reason: "no union branch was formed" }, unionVerification ?? null) };
    }

    fs.mkdirSync(jobDir, { recursive: true });
    await addJobWorktree({ run, projectDir, slotsDir: slotsRoot, worktree, branch, baseSha, jobId: unionJobId });

    const worktreePointerBefore = sealWorktree(worktree, projectDir);
    fs.writeFileSync(path.join(jobDir, "status.json"), JSON.stringify({ worktree, projectDir, worktreePointerBefore }));
    const merged = [], failed = [];
    for (const job of accepted) {
      try {
        await git(["merge", "--no-ff", "-m", `merge ${job.branch} (${job.jobId})`, job.branch], worktree);
        merged.push(job);
      } catch (error) {
        await git(["merge", "--abort"], worktree).catch(() => {});
        const stderrMatch = /STDERR:\n([^\n]*)/.exec(error.message);
        failed.push({ jobId: job.jobId, reason: `merge failed: ${stderrMatch?.[1] || error.message.split("\n")[0]}` });
      }
    }

    if (merged.length === 0) {
      return { version: VERSION, jobId: unionJobId, mode: "union", batchId, createdAt: new Date().toISOString(),
        status: "union_failed", baseSha, branch, worktree, jobsUnioned: [], jobsMergeFailed: failed,
        verification: normalizeVerification({ status: "not_run", basis: "not-applicable", reason: "every accepted job failed to merge" }, unionVerification ?? null) };
    }

    const record = await collectGitRecord({ cwd: worktree, baseSha, branch, baseRef, jobId: unionJobId });
    const verification = await runIndependentVerification({ profile: unionVerification ?? null, cwd: worktree, jobId: unionJobId, baseSha, branch, mode: "implement", record });

    const status = verification.status === "fail" ? "union_verification_failed" : failed.length > 0 ? "union_partial" : "unioned";
    const manifest = { version: VERSION, jobId: unionJobId, mode: "union", batchId, createdAt: new Date().toISOString(),
      status, baseSha, branch, worktree, worktreePointerBefore,
      jobsUnioned: merged.map(j => ({ jobId: j.jobId, workerId: j.workerId, branch: j.branch, commit: j.commit })),
      jobsMergeFailed: failed, verification, git: record };
    fs.writeFileSync(path.join(jobDir, "metadata.json"), JSON.stringify(manifest, null, 2));
    return manifest;
  }


  return { registerVerificationRunner, normalizeVerification, runIndependentVerification, compareWithBase, withBaseWorktree, runToolsOnJobAndBase, runRegressionCheck, recheckReady, verifyMutant, selectUnionCandidates, buildUnionBranch,
    get verificationRunner() { return verificationRunner; } };
}
