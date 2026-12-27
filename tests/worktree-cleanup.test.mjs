import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { archivedIn, continuationProblem } from "../lib/continue-from.mjs";
import { createProcess } from "../lib/process.mjs";
import { acquireSlot, writeLease } from "../lib/slots.mjs";
import { sealWorktree } from "../lib/worktree-pointer.mjs";
import { autoSweepWorktrees, describeWorktrees, keepWorktreesDays, keptReasons, setKeepWorktreesDays, sweepWorktrees, worktreeUsage } from "../lib/worktree-cleanup.mjs";

const HOUR = 3600000, DAY = 24 * HOUR;
const posix = { skip: process.platform === "win32" };

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-cleanup-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, "repo"), stateRoot = path.join(root, "state"), jobsRoot = path.join(stateRoot, "jobs");
  fs.mkdirSync(repo); fs.mkdirSync(jobsRoot, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(repo, "init", "-q", "-b", "main"); git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "user.useConfigOnly", "true"); // no name set, as on a fresh machine: archiving mustn't need one
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n"); fs.writeFileSync(path.join(repo, "gone.txt"), "bye\n"); fs.writeFileSync(path.join(repo, ".gitignore"), "ignored/\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");
  const { run } = createProcess({ projectDir: repo, jobsRoot });
  const job = (id, { days = 5, record = {}, status = {}, detached = false, finished = true } = {}) => {
    const jobDir = path.join(jobsRoot, id), wt = path.join(jobDir, "worktree"), branch = `agent/${id}`;
    fs.mkdirSync(jobDir);
    git(repo, "worktree", "add", "-q", ...(detached ? ["--detach"] : ["-b", branch]), wt, baseSha);
    const worktreePointerBefore = sealWorktree(wt, repo), at = new Date(Date.now() - days * DAY).toISOString();
    if (finished) fs.writeFileSync(path.join(jobDir, "metadata.json"), JSON.stringify({ jobId: id, mode: "implement", projectDir: repo, worktree: wt, branch, finishedAt: at, git: { baseSha }, worktreePointerBefore, ...record }));
    fs.writeFileSync(path.join(jobDir, "status.json"), JSON.stringify({ jobId: id, projectDir: repo, baseSha, worktreePointerBefore, state: "finished", ...status }));
    return { id, jobDir, wt, branch, write: (f, text) => { fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }); fs.writeFileSync(path.join(wt, f), text); const old = new Date(at); fs.utimesSync(path.join(wt, f), old, old); }, commit: (m = "work") => { git(wt, "add", "-A"); git(wt, "commit", "-qm", m); return git(wt, "rev-parse", "HEAD"); } };
  };
  const sweep = (options = {}) => sweepWorktrees({ stateRoot, run, ageMs: 2 * DAY, busyIn: async () => [], ...options });
  const branches = () => git(repo, "branch", "--format=%(refname:short)").split("\n");
  return { root, repo, stateRoot, jobsRoot, git, run, job, sweep, branches, baseSha };
}
const reason = (result, id) => result.kept.find((k) => k.jobId === id)?.reason;

test("committed work loses its worktree and keeps its branch; an empty job loses both", async (t) => {
  const f = fixture(t), done = f.job("done"), empty = f.job("empty");
  done.write("a.txt", "two\n"); const sha = done.commit();
  const r = await f.sweep();
  assert.deepEqual(Object.fromEntries(r.removed.map((x) => [x.jobId, x.kind])), { done: "committed", empty: "empty" });
  assert.ok(!fs.existsSync(done.wt) && !fs.existsSync(empty.wt));
  assert.equal(f.git(f.repo, "rev-parse", done.branch), sha);
  assert.ok(!f.branches().includes(empty.branch));
  assert.equal(f.git(f.repo, "worktree", "list").split("\n").length, 1, "git has no stale entries");
  assert.ok(fs.existsSync(path.join(done.jobDir, "metadata.json")), "the record stays");
});

test("leftovers are archived, and the patch and files restore them exactly", async (t) => {
  const f = fixture(t), j = f.job("left");
  const binary = Buffer.from([0, 255, 10, 13, 0, 7]);
  j.write("a.txt", "changed, no newline"); j.write("new dir/ünï.txt", "new\n"); j.write("bin.dat", binary); fs.rmSync(path.join(j.wt, "gone.txt")); j.write(".npm/cache", "junk");
  const r = await f.sweep();
  assert.equal(r.removed[0]?.kind, "leftovers", JSON.stringify(r.kept));
  assert.ok(!fs.existsSync(j.wt)); assert.ok(f.branches().includes(j.branch));
  const dir = archivedIn(j.jobDir), manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json")));
  assert.equal(manifest.branch, j.branch); assert.equal(manifest.baseSha, f.baseSha); assert.equal(manifest.head, f.baseSha);
  assert.deepEqual(manifest.files.map((x) => [x.path, Boolean(x.deleted)]).sort(), [["a.txt", false], ["bin.dat", false], ["gone.txt", true], ["new dir/ünï.txt", false]].sort());
  assert.deepEqual(fs.readFileSync(path.join(dir, "files", "bin.dat")), binary);
  const back = path.join(f.root, "back");
  f.git(f.repo, "worktree", "add", "-q", back, j.branch); f.git(back, "apply", path.join(dir, "changes.patch"));
  assert.equal(fs.readFileSync(path.join(back, "a.txt"), "utf8"), "changed, no newline");
  assert.deepEqual(fs.readFileSync(path.join(back, "bin.dat")), binary);
  assert.ok(!fs.existsSync(path.join(back, "gone.txt")) && fs.existsSync(path.join(back, "new dir/ünï.txt")));
  const later = continuationProblem({ continueFrom: "left", jobsRoot: f.jobsRoot, projectDir: f.repo });
  assert.match(later.problem, /unfinished work saved in .*archive/);
});

test("leftovers on top of commits are saved against the branch tip", async (t) => {
  const f = fixture(t), j = f.job("both");
  j.write("a.txt", "two\n"); const sha = j.commit(); j.write("a.txt", "three\n");
  assert.equal((await f.sweep()).removed[0].kind, "leftovers");
  const manifest = JSON.parse(fs.readFileSync(path.join(archivedIn(j.jobDir), "manifest.json")));
  assert.equal(manifest.head, sha); assert.equal(manifest.baseSha, f.baseSha);
});

test("symlinks and executables are archived as what they are", posix, async (t) => {
  const f = fixture(t), j = f.job("modes");
  j.write("run.sh", "#!/bin/sh\n"); fs.chmodSync(path.join(j.wt, "run.sh"), 0o755); fs.symlinkSync("/etc/hosts", path.join(j.wt, "link")); fs.lutimesSync(path.join(j.wt, "link"), new Date(0), new Date(0));
  assert.equal((await f.sweep()).removed.length, 1);
  const dir = path.join(archivedIn(j.jobDir), "files");
  assert.equal(fs.readlinkSync(path.join(dir, "link")), "/etc/hosts", "the link, not what it points at");
  assert.ok(fs.statSync(path.join(dir, "run.sh")).mode & 0o100);
});

test("a dry run changes nothing", async (t) => {
  const f = fixture(t), j = f.job("left"); f.job("empty"); j.write("a.txt", "x\n");
  const r = await f.sweep({ dryRun: true });
  assert.deepEqual(r.removed.map((x) => x.kind).sort(), ["empty", "leftovers"]);
  assert.ok(fs.existsSync(j.wt)); assert.deepEqual(fs.readdirSync(j.jobDir).sort(), ["metadata.json", "status.json", "worktree"]);
});

test("running, continued, busy, locked, half-done and recent work all stay", async (t) => {
  const f = fixture(t), names = ["leased", "alive", "continued", "busy", "locked", "merging", "young", "unsealed"];
  const j = Object.fromEntries(names.map((n) => [n, f.job(n, n === "young" ? { days: 1 } : n === "alive" ? { finished: false, status: { state: "running", serverPid: process.pid } } : n === "unsealed" ? { record: { worktreePointerBefore: null }, status: { worktreePointerBefore: null } } : {})]));
  writeLease(path.join(f.stateRoot, "leases"), "leased", { lane: "pool" });
  fs.mkdirSync(path.join(f.jobsRoot, "child")); fs.writeFileSync(path.join(f.jobsRoot, "child", "status.json"), JSON.stringify({ continueFrom: "continued" }));
  writeLease(path.join(f.stateRoot, "leases"), "child", { lane: "pool" });
  f.git(f.repo, "worktree", "lock", j.locked.wt);
  fs.writeFileSync(path.join(f.git(j.merging.wt, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"), f.baseSha);
  const r = await f.sweep({ busyIn: async () => [path.join(j.busy.wt, "src")] });
  assert.deepEqual(r.removed, []);
  for (const [id, why] of Object.entries({ leased: /running/, alive: /running/, continued: /continuing from it/, busy: /program is working/, locked: /locked/, merging: /part-way/, young: /too recently/, unsealed: /no recorded pointer/ })) assert.match(reason(r, id) ?? "", why, id);
  for (const n of names) assert.ok(fs.existsSync(j[n].wt), n);
});

test("when it can't tell what's in use, everything stays", async (t) => {
  const f = fixture(t); f.job("empty");
  assert.match(reason(await f.sweep({ busyIn: async () => null }), "empty"), /couldn't tell/);
});

test("a commit no branch holds stays, on HEAD or only in the worktree's log", async (t) => {
  const f = fixture(t), head = f.job("head"), dropped = f.job("dropped"), detached = f.job("fine", { detached: true });
  f.git(head.wt, "checkout", "-q", "--detach"); head.write("a.txt", "x\n"); head.commit();
  dropped.write("a.txt", "y\n"); dropped.commit(); f.git(dropped.wt, "reset", "-q", "--hard", f.baseSha);
  const r = await f.sweep();
  assert.match(reason(r, "head"), /isn't on any branch/); assert.match(reason(r, "dropped"), /isn't on any branch/);
  assert.ok(!fs.existsSync(detached.wt), "a detached snapshot of a commit on main holds nothing");
});

test("work that can't be saved whole stays", async (t) => {
  const f = fixture(t), nested = f.job("nested"), staged = f.job("staged");
  fs.mkdirSync(path.join(nested.wt, "inner")); f.git(path.join(nested.wt, "inner"), "init", "-q"); nested.write("inner/f", "x"); 
  staged.write("a.txt", "staged\n"); f.git(staged.wt, "add", "a.txt"); staged.write("a.txt", "on disk\n");
  const r = await f.sweep();
  assert.match(reason(r, "nested"), /repository of its own/); assert.match(reason(r, "staged"), /staged changes/);
});

test("a worktree someone went back to stays", async (t) => {
  const f = fixture(t), j = f.job("mine"); fs.writeFileSync(path.join(j.wt, "a.txt"), "by hand, today\n");
  assert.match(reason(await f.sweep(), "mine"), /edited recently/);
});

test("a tampered .git pointer is never followed or removed", async (t) => {
  const f = fixture(t), j = f.job("bad");
  fs.rmSync(path.join(j.wt, ".git")); // a hidden file on Windows, which can't be overwritten in place
  fs.writeFileSync(path.join(j.wt, ".git"), `gitdir: ${path.join(f.repo, ".git")}\n`);
  assert.match(reason(await f.sweep(), "bad"), /pointer integrity/); assert.ok(fs.existsSync(j.wt));
});

test("a file that changes after it was archived keeps the worktree", async (t) => {
  const f = fixture(t), j = f.job("race"); j.write("a.txt", "x\n");
  let calls = 0;
  const r = await f.sweep({ busyIn: async () => { if (++calls === 2) j.write("late.txt", "new\n"); return []; } });
  assert.deepEqual(r.removed, []); assert.ok(fs.existsSync(path.join(j.wt, "late.txt")));
  assert.equal(archivedIn(j.jobDir), null);
});

test("a failed archive keeps the worktree and leaves no half archive", async (t) => {
  const f = fixture(t), j = f.job("left"); j.write("a.txt", "x\n");
  const run = (cmd, args, opts) => (args.includes("apply") ? Promise.reject(new Error("patch does not apply")) : f.run(cmd, args, opts));
  assert.match(reason(await f.sweep({ run }), "left"), /patch does not apply/);
  assert.ok(fs.existsSync(j.wt)); assert.ok(!fs.readdirSync(j.jobDir).some((n) => n.startsWith("archive")));
});

test("a removal that failed reuses its archive next time", async (t) => {
  const f = fixture(t), j = f.job("left"); j.write("a.txt", "x\n");
  const run = (cmd, args, opts) => (args[0] === "worktree" && args[1] === "remove" ? Promise.reject(new Error("busy")) : f.run(cmd, args, opts));
  assert.match(reason(await f.sweep({ run }), "left"), /busy/);
  assert.equal((await f.sweep()).removed.length, 1);
  assert.deepEqual(fs.readdirSync(j.jobDir).filter((n) => n.startsWith("archive")), ["archive"]);
});

test("limit, one repository, and one sweep at a time", async (t) => {
  const f = fixture(t); f.job("one"); f.job("two");
  assert.equal((await f.sweep({ projectDir: path.join(f.root, "other") })).examined, 0);
  const first = await f.sweep({ limit: 1 }); assert.equal(first.removed.length, 1); assert.equal(first.notReached, 1);
  const held = await acquireSlot(path.join(f.stateRoot, "slots"), "worktree-cleanup", 1);
  assert.equal((await f.sweep()).alreadyRunning, true); held.release();
  assert.equal((await f.sweep()).removed.length, 1);
});

test("the automatic pass obeys the setting and runs once an hour", async (t) => {
  const f = fixture(t); f.job("old"); f.job("new", { days: 1 });
  const auto = (o = {}) => autoSweepWorktrees({ stateRoot: f.stateRoot, run: f.run, keepDays: 2, busyIn: async () => [], ...o });
  assert.equal(await auto({ keepDays: null }), null);
  assert.deepEqual((await auto()).removed.map((x) => x.jobId), ["old"]);
  assert.equal(await auto(), null, "another session just did it");
  assert.equal((await auto({ now: Date.now() + 2 * DAY })).removed.length, 1);
});

test("keep-worktrees: 2 days by default, off when off or unreadable", (t) => {
  const filePath = path.join(fixture(t).root, "limits.yml");
  assert.equal(keepWorktreesDays({ filePath }), 2);
  fs.writeFileSync(filePath, "# mine\nmax_jobs: 3\n");
  setKeepWorktreesDays(7, { filePath }); assert.equal(keepWorktreesDays({ filePath }), 7);
  setKeepWorktreesDays(null, { filePath }); assert.equal(keepWorktreesDays({ filePath }), null);
  assert.match(fs.readFileSync(filePath, "utf8"), /# mine\nmax_jobs: 3/);
  for (const bad of ["keep_worktrees_days: soon", "keep_worktrees_days: -1", "keep_worktrees_days: 0", ": : :\n -"]) { fs.writeFileSync(filePath, bad); assert.equal(keepWorktreesDays({ filePath }), null, bad); }
  assert.throws(() => setKeepWorktreesDays(0, { filePath }));
});

test("stats: count, size and a warning past the limit", posix, async (t) => {
  const f = fixture(t); f.job("one"); f.job("two");
  const usage = await worktreeUsage({ stateRoot: f.stateRoot, run: f.run });
  assert.equal(usage.count, 2); assert.ok(usage.bytes > 0);
  assert.equal(describeWorktrees(usage, { keepDays: 2 }).warning, null);
  assert.match(describeWorktrees({ count: 2662, bytes: 5e10, estimated: true }, { keepDays: 2 }).warning, /slow down starting jobs/);
  assert.match(describeWorktrees({ count: 2662, bytes: null, estimated: true }, { keepDays: null }).warning, /keep-worktrees 2/);
  assert.deepEqual(keptReasons([{ reason: "commit 0123456789ab isn't on any branch" }, { reason: "commit ba9876543210 isn't on any branch" }]), { "commit <sha> isn't on any branch": 2 });
});
