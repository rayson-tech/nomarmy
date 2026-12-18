// Is Podman answering, and when did its VM last start? A job dispatched into
// a stopped Podman, or running while its VM restarts (resizing it with
// `nomarmy sandbox --memory`, say), fails with nothing but "openclaw exited
// 2" unless nomArmy checks. Seen live: two jobs lost to a VM resize.

import { spawnSync } from "node:child_process";
import fs from "node:fs";

// A loaded machine can take several seconds to answer; 15 seconds keeps a
// slow Podman from being reported as a stopped one (5 wasn't enough under a
// load average in the 40s to 80s).
export const PODMAN_ANSWER_TIMEOUT_MS = 15000;
const defaultRun = (args) => spawnSync("podman", args, { encoding: "utf8", timeout: PODMAN_ANSWER_TIMEOUT_MS });

/** Why jobs can't start their sandbox right now, or null. */
export function podmanProblem({ run = defaultRun } = {}) {
  const r = run(["info", "--format", "{{.Host.Arch}}"]);
  if (r.status === 0) return null;
  const why = String(r.stderr || r.error?.message || "").split("\n").find((l) => l.trim()) ?? "no answer";
  if (r.error?.code === "ETIMEDOUT") {
    return `Podman didn't answer within ${PODMAN_ANSWER_TIMEOUT_MS / 1000} seconds, so no job was sent. It may be running but starved: check the machine's load (Docker, a local model, other jobs) and retry, or run \`nomarmy sandbox\`. Don't restart Podman while jobs are running; that kills their sandboxes.`;
  }
  return `Podman isn't answering (${why.trim().slice(0, 160)}), so no job was sent: its sandbox couldn't start. Start it with \`podman machine start\` (macOS, Windows), then check with \`nomarmy sandbox\`.`;
}

/** When the Podman VM last started (macOS, Windows), or null where there's no VM. */
export function podmanVmStartedAt({ run = defaultRun, platform = process.platform } = {}) {
  if (!["darwin", "win32"].includes(platform)) return null;
  try {
    const machines = JSON.parse(run(["machine", "inspect"]).stdout || "[]");
    const m = machines.find((x) => x.State === "running") ?? machines[0];
    return m?.LastUp ?? null;
  } catch { return null; }
}

/** A job issue when the VM restarted, or stopped, between two readings. */
export function vmRestartIssue(before, after) {
  if (!before || before === after) return null;
  return after
    ? "the Podman VM restarted during this job, which removed its sandbox: the failure is most likely that, not the work. Re-dispatch once Podman is up (nomarmy sandbox)."
    : "the Podman VM stopped during this job, which removed its sandbox: the failure is most likely that, not the work. Start it (podman machine start) and re-dispatch.";
}

// Below this much free space, a job's image pull or build can die partway
// ("open /var/tmp/auth.json...: no space left on device" in the Podman VM, a
// real Senti job). Dependency images run 4 to 7 GB.
export const MIN_FREE_DISK_GIB = 5;

function minFreeGib(env) {
  const n = Number(env.NOMARMY_MIN_FREE_DISK_GB);
  return Number.isFinite(n) && n >= 0 && String(env.NOMARMY_MIN_FREE_DISK_GB ?? "").trim() !== "" ? n : MIN_FREE_DISK_GIB;
}

/**
 * Free bytes where Podman writes (its temp folder and image store), the lower
 * of the two, or null when it can't be measured. Inside the VM on macOS and
 * Windows; on the host on Linux.
 */
export function podmanFreeBytes({ run = defaultRun, platform = process.platform, statfs = fs.statfsSync } = {}) {
  const store = String(run(["info", "--format", "{{.Store.GraphRoot}}"]).stdout ?? "").trim();
  const paths = ["/var/tmp", ...(store ? [store] : [])];
  if (["darwin", "win32"].includes(platform)) {
    const r = run(["machine", "ssh", "--", "df", "-Pk", ...paths]);
    if (r.status !== 0) return null;
    const free = String(r.stdout ?? "").split("\n").slice(1).map((line) => Number(line.trim().split(/\s+/)[3]))
      .filter((kib) => Number.isFinite(kib) && kib >= 0).map((kib) => kib * 1024);
    return free.length ? Math.min(...free) : null;
  }
  const free = paths.flatMap((p) => { try { const s = statfs(p); return [Number(s.bavail) * Number(s.bsize)]; } catch { return []; } });
  return free.length ? Math.min(...free) : null;
}

/** Why a job shouldn't start for lack of disk where Podman writes, or null (also when it can't be measured). */
export function podmanDiskProblem({ env = process.env, ...rest } = {}) {
  const min = minFreeGib(env);
  if (min === 0) return null;
  let free;
  try { free = podmanFreeBytes(rest); } catch { return null; }
  if (free === null || free >= min * 1024 ** 3) return null;
  const gib = (free / 1024 ** 3).toFixed(1);
  return `Podman has ${gib} GB of disk free, under the ${min} GB floor for pulling or building a job's image, so no job was sent (one died partway with "no space left on device"). See what's reclaimable with \`podman system df\`, then free some, e.g. \`podman image prune\` for unused images (Podman is shared: check nothing else still needs them). NOMARMY_MIN_FREE_DISK_GB sets the floor.`;
}
