// Creating a job's worktree, one at a time on this machine.
//
// From a real run: three jobs started together in a large repository, and two
// failed with "git timed out after 120000ms" while checking out their files.
// One of them, restarted alone, was ready within seconds. So setups queue on
// a machine-wide slot (every session, every detached job), and a checkout
// that still times out is cleared away and tried once more. Nothing has run
// in the worktree at that point, so a retry can't lose work.

import fs from "node:fs";
import path from "node:path";
import { acquireSlot } from "./slots.mjs";
import { samePath } from "./same-path.mjs";
import { operatorWorktreesDir } from "./worktree-pointer.mjs";

export const SETUP_SLOT = "worktree-setup";
const SETUP_WAIT_MS = 15 * 60000;
const RETRY_TIMEOUT_MS = 300000;

/**
 * Run `fn` while holding the machine's one setup slot. Queueing is there to
 * help a job start, so if the slot can't be had in time (or its folder can't
 * be written), `fn` runs anyway.
 */
export async function withSetupSlot(slotsDir, fn, { jobId = null, waitMs = SETUP_WAIT_MS, pollMs = 250 } = {}) {
  let slot = null;
  try { slot = await acquireSlot(slotsDir, SETUP_SLOT, 1, { jobId, waitMs, pollMs }); } catch { /* unqueued is better than failed */ }
  try { return await fn(); } finally { slot?.release(); }
}

/** Remove what a killed `git worktree add` left: its files and git's own entry for it. */
export function clearPartialWorktree({ worktree, projectDir }) {
  fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 3 });
  const root = operatorWorktreesDir(projectDir);
  let names = [];
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    let back;
    try { back = fs.readFileSync(path.join(root, name, "gitdir"), "utf8").trim(); } catch { continue; }
    // Only the entry that names this very worktree. Compared by its folder,
    // which still exists: Windows can't match a short path to a long one
    // (RUNNER~1) once the file is gone.
    const named = path.dirname(path.resolve(root, name, back));
    if (path.basename(named) === path.basename(worktree) && samePath(path.dirname(named), path.dirname(worktree))) fs.rmSync(path.join(root, name), { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * `git worktree add` for a job: queued, and retried once if git times out.
 * With `branch`, creates that branch at `baseSha`; without, a detached checkout.
 */
export async function addJobWorktree({ run, projectDir, slotsDir, worktree, branch = null, baseSha, jobId = null, log = () => {} }) {
  const existed = fs.existsSync(worktree);
  const fresh = ["worktree", "add", ...(branch ? ["-b", branch] : ["--detach"]), worktree, baseSha];
  return withSetupSlot(slotsDir, async () => {
    try { return await run("git", fresh, { cwd: projectDir }); }
    catch (error) {
      if (!error.timedOut || existed) throw error;
      log(`creating the worktree timed out (${error.message.split("\n")[0]}); clearing it and trying once more`);
      // Git may still be writing (or tidying up after itself) until it exits.
      await error.exited;
      clearPartialWorktree({ worktree, projectDir });
      let args = fresh;
      if (branch) {
        // Git creates the branch before the files, so it can outlive the timeout.
        const tip = await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: projectDir }).then((r) => r.stdout.trim(), () => null);
        if (tip && tip !== baseSha) throw error;
        if (tip) args = ["worktree", "add", worktree, branch];
      }
      return run("git", args, { cwd: projectDir, timeoutMs: RETRY_TIMEOUT_MS });
    }
  }, { jobId });
}
