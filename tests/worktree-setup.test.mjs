import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createProcess } from "../lib/process.mjs";
import { addJobWorktree } from "../lib/worktree-setup.mjs";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-setup-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main"); fs.writeFileSync(path.join(repo, "a.txt"), "one\n"); git("add", "."); git("commit", "-qm", "base");
  const { run } = createProcess({ projectDir: repo, jobsRoot: path.join(root, "jobs") });
  return { root, repo, git, run, baseSha: git("rev-parse", "HEAD"), slotsDir: path.join(root, "slots"), wt: (n) => path.join(root, "jobs", n, "worktree") };
}
const timeout = () => Object.assign(new Error("git timed out after 120000ms"), { timedOut: true, exited: Promise.resolve() });

test("setups run one at a time", async (t) => {
  const f = fixture(t); let now = 0, most = 0;
  const run = async (...args) => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 30)); try { return await f.run(...args); } finally { now--; } };
  await Promise.all(["a", "b", "c"].map((n) => addJobWorktree({ run, projectDir: f.repo, slotsDir: f.slotsDir, worktree: f.wt(n), branch: `agent/${n}`, baseSha: f.baseSha })));
  assert.equal(most, 1);
  for (const n of ["a", "b", "c"]) assert.ok(fs.existsSync(path.join(f.wt(n), "a.txt")));
});

for (const branch of ["agent/x", null]) test(`a setup git times out on is cleared and retried once (${branch ?? "detached"})`, async (t) => {
  const f = fixture(t), log = []; let adds = 0;
  // The first try gets all the way to a branch, an entry and some files, then times out.
  const run = async (cmd, args, opts) => { if (args[1] !== "add" || ++adds > 1) return f.run(cmd, args, opts); await f.run(cmd, args, opts); fs.rmSync(path.join(f.wt("x"), "a.txt")); throw timeout(); };
  await addJobWorktree({ run, projectDir: f.repo, slotsDir: f.slotsDir, worktree: f.wt("x"), branch, baseSha: f.baseSha, log: (l) => log.push(l) });
  assert.equal(adds, 2); assert.equal(log.length, 1);
  assert.equal(fs.readFileSync(path.join(f.wt("x"), "a.txt"), "utf8").trim(), "one");
  assert.equal(f.git("worktree", "list").split("\n").length, 2);
  if (branch) assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd: f.wt("x"), encoding: "utf8" }).trim(), branch);
});

test("only one retry, only for a timeout, and never over an existing folder", async (t) => {
  const f = fixture(t); let adds = 0;
  const add = (error, n) => addJobWorktree({ run: async () => { adds++; throw error; }, projectDir: f.repo, slotsDir: f.slotsDir, worktree: f.wt(n), baseSha: f.baseSha });
  await assert.rejects(add(timeout(), "x"), /timed out/); assert.equal(adds, 2);
  adds = 0; await assert.rejects(add(new Error("invalid reference"), "y"), /invalid/); assert.equal(adds, 1);
  adds = 0; fs.mkdirSync(f.wt("z"), { recursive: true }); fs.writeFileSync(path.join(f.wt("z"), "keep"), "x");
  await assert.rejects(add(timeout(), "z"), /timed out/); assert.equal(adds, 1); assert.ok(fs.existsSync(path.join(f.wt("z"), "keep")));
});

test("a real timeout says when git has exited", { skip: process.platform === "win32" }, async (t) => {
  const f = fixture(t);
  const error = await f.run("sleep", ["5"], { timeoutMs: 50 }).then(() => null, (e) => e);
  assert.equal(error.timedOut, true); await error.exited;
});
