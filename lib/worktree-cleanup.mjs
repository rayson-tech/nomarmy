// Clearing finished jobs' worktrees.
//
// From a real machine: one repository had 2,662 kept worktrees going back
// three months, and new jobs were timing out during setup. Every implement
// job kept its worktree until someone cleaned it up, and nobody did.
//
//   empty      no commit and no change: remove it, and its branch
//   committed  the work is on the job's branch: remove the worktree, keep the branch
//   leftovers  uncommitted changes: archive them, check the archive, then remove
//
// Anything else stays, with the reason. Every check reads Git and the file
// system at the time; a check that can't be made means "keep". The archive
// goes in the job's own folder, which nomArmy never deletes:
//
//   jobs/<id>/archive/manifest.json   branch, base, HEAD, each file's SHA-256
//   jobs/<id>/archive/changes.patch   applies to HEAD with `git apply`
//   jobs/<id>/archive/files/          the changed files as they were

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { snapshotRetainedWork } from "./continue-from.mjs";
import { isRuntimeJunk, parseStatusPorcelainZ } from "./git-record.mjs";
import { limitsPath } from "./limits.mjs";
import { acquireSlot, liveLeases, pidAlive } from "./slots.mjs";
import { reclaimSandboxOwnership, worktreeRemovalHint } from "./sandbox-ownership.mjs";
import { assertRegisteredWorktree, registerJobWorktree } from "./worktree-pointer.mjs";
import { withSetupSlot } from "./worktree-setup.mjs";
import { removeWorktreeEntry } from "./worktree-write.mjs";

export const DEFAULT_KEEP_DAYS = 2;
const DAY = 86400000;
export const MAX_ARCHIVE_BYTES = 200 * 1024 ** 2;
export const WORKTREE_WARN = Object.freeze({ count: 200, bytes: 20 * 1024 ** 3 });
const STATE_FILE = "worktree-cleanup.json";
const RECORD_FILE = "worktree-cleanup.json";
const REMOVE_TIMEOUT_MS = 600000;

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// --- setting ----------------------------------------------------------------

/**
 * How many days a finished job keeps its worktree: keep_worktrees_days in
 * limits.yml, or null when automatic cleanup is off. A file or value that
 * can't be read counts as off: never delete on a guess.
 */
export function keepWorktreesDays({ filePath = limitsPath() } = {}) {
  let text;
  try { text = fs.readFileSync(filePath, "utf8"); } catch (error) { return error.code === "ENOENT" ? DEFAULT_KEEP_DAYS : null; }
  try {
    const value = YAML.parse(text)?.keep_worktrees_days;
    if (value === undefined) return DEFAULT_KEEP_DAYS;
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch { return null; }
}

/** Write keep_worktrees_days (null turns cleanup off), keeping the rest of limits.yml. */
export function setKeepWorktreesDays(days, { filePath = limitsPath() } = {}) {
  if (days !== null && !(Number.isFinite(days) && days > 0 && days <= 3650)) throw new Error(`keep-worktrees must be a number of days above 0, or off, got "${days}"`);
  const text = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "# Machine-wide settings for nomArmy.\n";
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) throw new Error(`${filePath} is not valid YAML: ${doc.errors[0].message}`);
  if (doc.contents === null) doc.contents = doc.createNode({});
  doc.set("keep_worktrees_days", days === null ? false : days);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, String(doc));
  return days;
}

// --- shared with local_worker_cleanup ----------------------------------------

/**
 * Podman/Docker can leave ACLs or subordinate-id files behind that stop the
 * operator deleting a worktree. The sandbox has exited by now, so strip them;
 * best-effort, since most worktrees have none.
 */
export async function releaseSandboxLocks(dir, run, cwd) {
  reclaimSandboxOwnership(dir);
  if (process.platform === "darwin") {
    await run("chmod", ["-R", "-N", dir], { cwd }).catch(() => {});
  } else {
    await run("chmod", ["-R", "u+rwX", dir], { cwd }).catch(() => {});
    await run("setfacl", ["-R", "-b", dir], { cwd }).catch(() => {});
  }
}

const STATUS_ARGS = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];

/** Remove the sandbox's own files (.npm, .openclaw, ...), which `git worktree remove` would refuse over. */
export async function stripRuntimeJunk(worktree, gitRaw) {
  try {
    for (const entry of parseStatusPorcelainZ(await gitRaw(STATUS_ARGS, worktree))) {
      if (isRuntimeJunk(entry.file)) removeWorktreeEntry(worktree, path.join(worktree, entry.file));
    }
  } catch { /* best-effort; the removal reports what's left */ }
}

/** Nothing to lose: the branch tip is the base commit and the worktree is clean. */
export function isProvablyEmptyJob({ branchTipSha, baseSha, workingTreeDirty }) {
  if (!branchTipSha || !baseSha) return false; // nothing to compare, never guess
  if (branchTipSha !== baseSha) return false; // real commits exist on this branch
  return !workingTreeDirty;
}

// --- what is in use ------------------------------------------------------------

/** Jobs that running jobs are continuing from, by those jobs' status files. */
export function continuedJobs(jobsRoot, liveIds) {
  const out = new Set();
  for (const id of liveIds) {
    const from = readJson(path.join(jobsRoot, id, "status.json"))?.continueFrom;
    if (from) out.add(from);
  }
  return out;
}

/**
 * Directories under `root` that some process is working in (a shell, an
 * editor, a test run), or null when that can't be told. Windows refuses to
 * delete a directory in use, so there it's left to the removal.
 */
export async function busyDirectories(root, run, { platform = process.platform } = {}) {
  let real = root;
  try { real = fs.realpathSync(root); } catch { return null; }
  if (platform === "win32") return [];
  let dirs = [];
  if (platform === "linux") {
    let pids;
    try { pids = fs.readdirSync("/proc").filter((n) => /^\d+$/.test(n)); } catch { return null; }
    for (const pid of pids) { try { dirs.push(fs.readlinkSync(`/proc/${pid}/cwd`)); } catch { /* another user's, or gone */ } }
  } else {
    // lsof exits 1 when it couldn't read some process, with the rest listed.
    const text = await run("lsof", ["-w", "-d", "cwd", "-Fn"], { cwd: real, timeoutMs: 30000 }).then((r) => r.stdout, (error) => error.stdout ?? "");
    dirs = text.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
    if (!dirs.length) return null;
  }
  return dirs.filter((d) => d === real || d.startsWith(real + path.sep));
}

// --- one worktree ------------------------------------------------------------

function jobFacts(jobsRoot, jobId) {
  const jobDir = path.join(jobsRoot, jobId);
  const status = readJson(path.join(jobDir, "status.json"));
  const record = readJson(path.join(jobDir, "metadata.json")) ?? readJson(path.join(jobDir, "failure.json"));
  const sealed = record?.worktreePointerBefore?.bytes ? record : status;
  let finishedMs = Date.parse(record?.finishedAt ?? record?.createdAt ?? "");
  if (!Number.isFinite(finishedMs)) {
    // Never finished (its server died): the last sign of life counts.
    const signs = [status?.heartbeatAt, status?.updatedAt, status?.startedAt].map((t) => Date.parse(t ?? "")).filter(Number.isFinite);
    try { signs.push(fs.statSync(jobDir).mtimeMs); } catch { /* gone */ }
    finishedMs = signs.length ? Math.max(...signs) : NaN;
  }
  return { jobDir, status, record, finishedMs, sealed, worktree: path.join(jobDir, "worktree"),
    projectDir: record?.projectDir ?? status?.projectDir ?? null,
    baseSha: record?.git?.baseSha ?? record?.gitBeforeCoordinatorCommit?.baseSha ?? record?.baseSha ?? status?.baseSha ?? null };
}

/** Why a job's worktree must stay whatever is in it, or null. */
function inUseReason({ facts, jobId, live, continued, busy, alive }) {
  if (live.has(jobId)) return "its job is running";
  if (!facts.record && facts.status?.state === "running" && alive(facts.status.serverPid)) return "its job is running";
  if (continued.has(jobId)) return "a running job is continuing from it";
  if (busy === null) return "couldn't tell whether a program is using it";
  let real = facts.worktree;
  try { real = fs.realpathSync(facts.worktree); } catch { /* compared as spelled */ }
  if (busy.some((d) => d === real || d.startsWith(real + path.sep))) return "a program is working in it";
  return null;
}

/** Paths git is part-way through changing, in the worktree's own git directory. */
const IN_PROGRESS = ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"];

/**
 * What to do with one job's worktree, changing nothing.
 * @returns {Promise<{ action: "empty"|"committed"|"leftovers"|"keep", reason?: string, head?: string, branch?: string|null, status?: string, files?: number }>}
 */
export async function inspectWorktree({ facts, jobId, use, ageMs, emptyAgeMs = ageMs, now, git }) {
  const keep = (reason) => ({ action: "keep", reason });
  const inUse = inUseReason({ facts, jobId, ...use });
  if (inUse) return keep(inUse);
  const { worktree, projectDir, sealed, finishedMs, baseSha } = facts;
  if (!Number.isFinite(finishedMs)) return keep("no record of when its job ended");
  const age = now - finishedMs;
  if (age < Math.min(ageMs, emptyAgeMs)) return keep("its job ended too recently");
  if (!projectDir || !fs.existsSync(projectDir)) return keep("its repository is gone or wasn't recorded");
  try { registerJobWorktree(sealed, { worktree, repoRoot: projectDir }); } catch (error) { return keep(error.message); }
  try {
    const gitDir = path.resolve(worktree, (await git(["rev-parse", "--absolute-git-dir"], worktree)).trim());
    if (fs.existsSync(path.join(gitDir, "locked"))) return keep("it's locked with git worktree lock");
    const busyWith = IN_PROGRESS.find((name) => fs.existsSync(path.join(gitDir, name)));
    if (busyWith) return keep(`git is part-way through something in it (${busyWith})`);
    const head = (await git(["rev-parse", "--verify", "HEAD^{commit}"], worktree)).trim();
    const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], worktree)).trim();
    // HEAD, and every commit it has pointed at here: one made on a detached
    // HEAD or dropped by a reset lives only in this worktree's own log.
    const log = path.join(gitDir, "logs", "HEAD");
    let seen = [head];
    if (fs.existsSync(log)) seen = [...new Set([head, ...fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")[1])])].filter((s) => /^[0-9a-f]{40,64}$/.test(s) && !/^0+$/.test(s));
    const unheld = (await git(["rev-list", "--max-count=1", ...seen, "--not", "--branches", "--tags", "--remotes"], projectDir)).trim();
    if (unheld) return keep(`commit ${unheld.slice(0, 12)} isn't on any branch`);
    const status = await git(STATUS_ARGS, worktree);
    const entries = parseStatusPorcelainZ(status).filter((e) => !isRuntimeJunk(e.file));
    const found = { head, branch: branch === "HEAD" ? null : branch, status, files: entries.length };
    if (!entries.length) {
      if (found.branch && isProvablyEmptyJob({ branchTipSha: head, baseSha, workingTreeDirty: false })) return age < emptyAgeMs ? keep("its job ended too recently") : { ...found, action: "empty" };
      return age < ageMs ? keep("its job ended too recently") : { ...found, action: "committed" };
    }
    if (age < ageMs) return keep("its job ended too recently");
    // Both columns set: the staged version differs from the file (or it's a
    // conflict), and only one of the two would be saved.
    if (entries.some((e) => e.code[0] !== " " && e.code[1] !== " " && e.code !== "??")) return keep("a file has staged changes that differ from what's on disk");
    let bytes = 0;
    for (const entry of entries) {
      if (entry.file.endsWith("/")) return keep(`${entry.file} is a git repository of its own`);
      let st;
      try { st = fs.lstatSync(path.join(worktree, entry.file)); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      if (st.isDirectory()) return keep(`${entry.file} is a submodule with changes`);
      // Someone went back to it after the job ended.
      if (now - st.mtimeMs < ageMs && st.mtimeMs - finishedMs > 3600000) return keep("a file in it was edited recently");
      bytes += st.size;
    }
    if (bytes > MAX_ARCHIVE_BYTES) return keep(`its uncommitted files are ${Math.round(bytes / 1024 ** 2)} MB, too much to archive on its own`);
    return { ...found, action: "leftovers" };
  } catch (error) { return keep(`couldn't check it: ${String(error.message).split("\n")[0]}`); }
}

// --- archive --------------------------------------------------------------------

/** One file's content as saved: a symlink's target, or the file's bytes. */
function contentOf(file) {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink()) return { type: "symlink", data: Buffer.from(fs.readlinkSync(file)) };
  if (!st.isFile()) throw new Error(`${path.basename(file)} is not a regular file`);
  return { type: "file", data: fs.readFileSync(file), mode: st.mode & 0o777 };
}

/**
 * Save a worktree's uncommitted changes, then prove the copy: every file is
 * read back and compared with the original, and the patch, applied to HEAD in
 * a scratch index, has to give exactly the tree Git makes of the worktree.
 * Throws, leaving no archive, if anything differs.
 */
export async function archiveWorktree({ facts, jobId, found, run, now = Date.now() }) {
  const { jobDir, worktree, projectDir, baseSha } = facts;
  const git = async (args, opts = {}) => (await run("git", args, { trim: false, ...opts })).stdout;
  const expectedPointer = facts.sealed.worktreePointerBefore.bytes;
  const snapshot = await snapshotRetainedWork({ worktree, baseSha: found.head, jobId, git, repoRoot: projectDir, expectedPointer });
  if (!snapshot.files.length) throw new Error("git reports changes but none could be saved");
  const tree = (await git(["rev-parse", `${snapshot.commit}^{tree}`], { cwd: worktree })).trim();
  // Already saved by a pass whose removal then failed.
  for (const name of fs.readdirSync(jobDir).filter((n) => /^archive(-\d+)?$/.test(n))) {
    const saved = readJson(path.join(jobDir, name, "manifest.json"));
    if (saved?.tree === tree && saved.head === found.head) { verifyFiles({ dir: path.join(jobDir, name), files: saved.files, worktree }); return path.join(jobDir, name); }
  }
  const partial = path.join(jobDir, "archive.partial");
  fs.rmSync(partial, { recursive: true, force: true });
  fs.mkdirSync(path.join(partial, "files"), { recursive: true, mode: 0o700 });
  try {
    const patch = (await run("git", ["diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", found.head, snapshot.commit], { cwd: worktree, encoding: null })).stdout;
    const patchFile = path.join(partial, "changes.patch");
    fs.writeFileSync(patchFile, patch);
    const files = [];
    for (const file of snapshot.files) {
      const from = path.join(worktree, file), to = path.join(partial, "files", file);
      let content;
      try { content = contentOf(from); } catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; files.push({ path: file, deleted: true }); continue; }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (content.type === "symlink") fs.symlinkSync(content.data.toString(), to);
      else { fs.writeFileSync(to, content.data); fs.chmodSync(to, content.mode | 0o600); }
      files.push({ path: file, type: content.type, bytes: content.data.length, sha256: sha256(content.data) });
    }
    verifyFiles({ dir: partial, files, worktree });
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-archive-"));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, "index") };
      await git(["read-tree", found.head], { cwd: worktree, env });
      await git(["apply", "--cached", "--whitespace=nowarn", patchFile], { cwd: worktree, env });
      const applied = (await git(["write-tree"], { cwd: worktree, env })).trim();
      if (applied !== tree) throw new Error("the saved patch doesn't reproduce the worktree");
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
    fs.writeFileSync(path.join(partial, "manifest.json"), JSON.stringify({ jobId, repository: projectDir, branch: found.branch, baseSha, head: found.head, tree,
      archivedAt: new Date(now).toISOString(), patch: { file: "changes.patch", sha256: sha256(patch) }, files,
      restore: `git worktree add <new folder> ${found.branch ?? found.head}, then in it: git apply <this folder>/changes.patch` }, null, 2));
    let target = path.join(jobDir, "archive");
    for (let n = 2; fs.existsSync(target); n++) target = path.join(jobDir, `archive-${n}`);
    fs.renameSync(partial, target);
    return target;
  } catch (error) { fs.rmSync(partial, { recursive: true, force: true }); throw error; }
}

function verifyFiles({ dir, files, worktree }) {
  for (const f of files) {
    if (f.deleted) { if (fs.existsSync(path.join(worktree, f.path))) throw new Error(`${f.path} changed while it was being archived`); continue; }
    const saved = contentOf(path.join(dir, "files", f.path)), live = contentOf(path.join(worktree, f.path));
    if (sha256(saved.data) !== f.sha256 || saved.type !== f.type) throw new Error(`${f.path} wasn't saved correctly`);
    if (sha256(live.data) !== f.sha256 || live.type !== f.type) throw new Error(`${f.path} changed while it was being archived`);
  }
}

// --- the sweep -----------------------------------------------------------------

/** Job ids that still have a worktree, oldest folder first. */
export function jobsWithWorktrees(jobsRoot) {
  let names = [];
  try { names = fs.readdirSync(jobsRoot).filter((n) => !n.startsWith(".")); } catch { return []; }
  return names.map((name) => { try { return { name, at: fs.lstatSync(path.join(jobsRoot, name, "worktree")).birthtimeMs }; } catch { return null; } })
    .filter(Boolean).sort((a, b) => a.at - b.at).map((x) => x.name);
}

/**
 * Go through kept worktrees and clear the ones that are safe to clear.
 * `projectDir` limits it to one repository. Stops at `limit` worktrees
 * cleared or `budgetMs`; `notReached` says how many were left.
 */
export async function sweepWorktrees({ stateRoot, projectDir = null, run, ageMs, emptyAgeMs = ageMs, deleteEmptyBranches = true, dryRun = false,
  limit = Infinity, budgetMs = Infinity, now = Date.now(), alive = pidAlive, busyIn = busyDirectories }) {
  const jobsRoot = path.join(stateRoot, "jobs"), leasesDir = path.join(stateRoot, "leases"), slotsDir = path.join(stateRoot, "slots");
  const result = { examined: 0, notReached: 0, dryRun, removed: [], kept: [], alreadyRunning: false };
  // One sweep at a time on this machine; another session's will do.
  const slot = dryRun ? null : await acquireSlot(slotsDir, "worktree-cleanup", 1, { alive });
  if (!dryRun && !slot) return { ...result, alreadyRunning: true };
  const git = async (args, cwd) => (await run("git", args, { cwd, trim: false })).stdout;
  const started = Date.now();
  let busy = null, busyAt = -Infinity;
  const usage = async ({ fresh = false } = {}) => {
    if (fresh || Date.now() - busyAt > 30000) { busy = await busyIn(jobsRoot, run); busyAt = Date.now(); }
    const live = new Set(liveLeases(leasesDir, { alive }).map((l) => l.jobId));
    return { live, continued: continuedJobs(jobsRoot, live), busy, alive };
  };
  try {
    for (const jobId of jobsWithWorktrees(jobsRoot)) {
      const facts = jobFacts(jobsRoot, jobId);
      if (projectDir && (!facts.projectDir || path.resolve(facts.projectDir) !== path.resolve(projectDir))) continue;
      if (result.removed.length >= limit || Date.now() - started >= budgetMs) { result.notReached++; continue; }
      result.examined++;
      const options = { facts, jobId, ageMs, emptyAgeMs, now, git };
      const found = await inspectWorktree({ ...options, use: await usage() });
      if (found.action === "keep") { result.kept.push({ jobId, reason: found.reason }); continue; }
      const entry = { jobId, kind: found.action, worktree: facts.worktree, branch: found.branch, ...(found.action === "leftovers" ? { files: found.files } : {}) };
      if (dryRun) { result.removed.push(entry); continue; }
      try {
        const archive = found.action === "leftovers" ? await archiveWorktree({ facts, jobId, found, run, now }) : null;
        // Removing thousands of files competes with checking them out, so it
        // takes the same turn. Look again first: time has passed.
        const changed = await withSetupSlot(slotsDir, async () => {
          const again = await inspectWorktree({ ...options, use: await usage({ fresh: true }) });
          if (again.action !== found.action || again.head !== found.head || again.status !== found.status) return again.reason ?? "it changed during cleanup";
          await releaseSandboxLocks(facts.worktree, run, facts.projectDir);
          if (!archive) await stripRuntimeJunk(facts.worktree, git);
          assertRegisteredWorktree(facts.worktree);
          // Only an archived worktree is forced; git itself refuses any other that isn't clean.
          await run("git", ["worktree", "remove", ...(archive ? ["--force"] : []), facts.worktree], { cwd: facts.projectDir, timeoutMs: REMOVE_TIMEOUT_MS });
          return null;
        }, { jobId });
        if (changed) { result.kept.push({ jobId, reason: changed, ...(archive ? { archive } : {}) }); continue; }
        if (archive) entry.archive = archive;
        if (found.action === "empty" && deleteEmptyBranches) {
          // Never forced: git refuses if this branch is all that holds its commit.
          entry.branchDeleted = await run("git", ["branch", "-d", found.branch], { cwd: facts.projectDir }).then(() => true, () => false);
        }
        fs.writeFileSync(path.join(facts.jobDir, RECORD_FILE), JSON.stringify({ removedAt: new Date().toISOString(), kind: found.action, branch: found.branch, head: found.head, archive }, null, 2));
        result.removed.push(entry);
      } catch (error) { result.kept.push({ jobId, reason: `cleanup failed: ${String(worktreeRemovalHint(error.message, facts.worktree) ?? error.message).split("\n")[0]}` }); }
    }
    return result;
  } finally { slot?.release(); }
}

const AUTO_BUDGET_MS = 20 * 60000;
const AUTO_EVERY_MS = 50 * 60000;

/**
 * The automatic pass over every repository, or null when it's off or another
 * session finished one within the hour. What it did stays in the state file.
 */
export async function autoSweepWorktrees({ stateRoot, run, keepDays = keepWorktreesDays(), budgetMs = AUTO_BUDGET_MS, now = Date.now(), ...rest }) {
  const file = path.join(stateRoot, STATE_FILE);
  if (keepDays === null || now - Date.parse(readJson(file)?.lastPass?.at ?? 0) < AUTO_EVERY_MS) return null;
  const swept = await sweepWorktrees({ stateRoot, run, ageMs: keepDays * DAY, budgetMs, now, ...rest });
  if (swept.alreadyRunning) return null;
  const kinds = { empty: 0, committed: 0, leftovers: 0 };
  for (const r of swept.removed) kinds[r.kind]++;
  saveState(file, { lastPass: { at: new Date(now).toISOString(), examined: swept.examined, notReached: swept.notReached, removed: kinds, kept: keptReasons(swept.kept) } });
  return swept;
}

function saveState(file, change) {
  try {
    fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify({ ...readJson(file), ...change }, null, 2));
    fs.renameSync(`${file}.${process.pid}.tmp`, file);
  } catch { /* a cache and a log, never worth failing for */ }
}

/** Reasons worktrees were kept, commonest first, with ids and hashes folded together. */
export function keptReasons(kept) {
  const counts = {};
  for (const { reason } of kept) {
    const key = reason.replace(/\b[0-9a-f]{12}\b/g, "<sha>").replace(/^\S+\/ is a git/, "a folder is a git");
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

// --- count and disk use -----------------------------------------------------------

/**
 * How many worktrees are kept and about how much disk they use. Reading
 * every file of thousands of checkouts takes many minutes, so past `sample`
 * worktrees the size is an estimate from an even spread of them. A size
 * measured in the last day is scaled to today's count instead of re-read.
 */
export async function worktreeUsage({ stateRoot, run, sample = 12, maxAgeMs = DAY, now = Date.now() }) {
  const ids = jobsWithWorktrees(path.join(stateRoot, "jobs")), file = path.join(stateRoot, STATE_FILE);
  const count = ids.length;
  if (!count) return { count, bytes: 0, estimated: false };
  const saved = readJson(file);
  if (saved?.averageBytes > 0 && now - Date.parse(saved.measuredAt) < maxAgeMs) return { count, bytes: Math.round(saved.averageBytes * count), estimated: true };
  const step = Math.max(1, count / sample), picked = [];
  for (let i = 0; i < count && picked.length < sample; i += step) picked.push(ids[Math.floor(i)]);
  const text = await run("du", ["-sk", ...picked.map((id) => path.join(stateRoot, "jobs", id, "worktree"))], { cwd: stateRoot, timeoutMs: 20000 }).then((r) => r.stdout, (error) => error.stdout ?? "");
  const sizes = text.split("\n").map((l) => Number.parseInt(l, 10) * 1024).filter(Number.isFinite);
  if (!sizes.length) return { count, bytes: null, estimated: true };
  const averageBytes = sizes.reduce((a, b) => a + b, 0) / sizes.length;
  saveState(file, { measuredAt: new Date(now).toISOString(), averageBytes });
  return { count, bytes: Math.round(averageBytes * count), estimated: sizes.length < count };
}

/** The stats lines for kept worktrees; `warning` is null under the limits. */
export function describeWorktrees({ count, bytes, estimated }, { keepDays = keepWorktreesDays() } = {}) {
  const size = bytes === null ? "size unknown" : `${estimated ? "about " : ""}${(bytes / 1024 ** 3).toFixed(1)} GB`;
  const text = `${count} kept, ${size} (all repositories)`;
  const over = count >= WORKTREE_WARN.count || (bytes ?? 0) >= WORKTREE_WARN.bytes;
  return { text, warning: !over ? null : keepDays === null
    ? "that many slow down starting jobs; turn on cleanup with nomarmy config keep-worktrees 2, or run local_worker_sweep"
    : `that many slow down starting jobs; finished ones go after ${keepDays} day${keepDays === 1 ? "" : "s"}, and local_worker_sweep with dry_run says why any stay` };
}
