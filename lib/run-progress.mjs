// Where a /feature run stands, for whatever watches it from outside the
// General's session (a layer above it, a phone, a second terminal):
// the phase the General says it's in, whether it says it's waiting on the
// operator, and the jobs whose human gate nobody has decided. The first two
// are the General's claim; the gates come from nomArmy's own job records.
//
// Kept apart from the run's own file: detached jobs in other processes
// rewrite that one when they finish, and a phase change racing one could
// drop a job from the run's count, which its limits are enforced on.

import fs from "node:fs";
import path from "node:path";
import { loadRun } from "./runs.mjs";
import { pendingHumanReview, trustAcknowledgment } from "./trust-learning.mjs";

export const RUN_PHASES = Object.freeze(["plan", "build", "review", "acceptance", "integrate"]);

const progressPath = (runsDir, id) => path.join(runsDir, "progress", `${id}.json`);

/** { phase, waitingFor, updatedAt }; a run that never reported has nulls. */
export function readRunProgress(runsDir, id) {
  try {
    const p = JSON.parse(fs.readFileSync(progressPath(runsDir, id), "utf8"));
    return { phase: p.phase ?? null, waitingFor: p.waitingFor ?? null, updatedAt: p.updatedAt ?? null };
  } catch { return { phase: null, waitingFor: null, updatedAt: null }; }
}

/** Record the General's phase, or what it waits on. A phase without `waitingFor` means it's working again. */
export function setRunProgress(runsDir, id, { phase, waitingFor = null, now = Date.now() }) {
  const run = loadRun(runsDir, id); // Also refuses an id that isn't one.
  if (run.status !== "running") throw new Error(`run "${run.id}" is ${run.status}`);
  if (phase !== undefined && !RUN_PHASES.includes(phase)) throw new Error(`"${phase}" is not a run phase (${RUN_PHASES.join(", ")})`);
  const progress = { phase: phase ?? readRunProgress(runsDir, id).phase, waitingFor: waitingFor || null, updatedAt: new Date(now).toISOString() };
  const file = progressPath(runsDir, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(progress, null, 2));
  fs.renameSync(temp, file);
  return progress;
}

/** A run's committed jobs at a human gate, decided or not. An uncommitted job has nothing to integrate. */
export function runGates(records, runId) {
  return records.filter((r) => r.labels?.runId === runId && r.trust?.level === "human" && r.commit?.created)
    .map((r) => ({ jobId: r.jobId, pending: pendingHumanReview(r), decision: trustAcknowledgment(r.trust)?.decision ?? null,
      reasons: (r.trust.reasons ?? []).map((x) => (typeof x === "string" ? x : x.reason ?? JSON.stringify(x))) }));
}

/** Every run on this machine (or one, or one repository's) with where it stands. */
export function runSnapshots(runsDir, { records, runId = null, repo = null }) {
  let ids = [];
  if (runId) ids = [runId];
  else { try { ids = fs.readdirSync(runsDir).filter((f) => /^run-.*\.json$/.test(f)).map((f) => f.slice(0, -5)); } catch { /* no runs yet */ } }
  const out = [];
  for (const id of ids) {
    let run;
    try { run = loadRun(runsDir, id); } catch { continue; }
    if (repo && path.resolve(run.repo ?? "") !== path.resolve(repo)) continue;
    out.push({ runId: run.id, name: run.name, repo: run.repo, status: run.status, summary: run.summary ?? null, ...readRunProgress(runsDir, id), gates: runGates(records, run.id) });
  }
  return out;
}

/**
 * The events between two looks at a run. With no earlier look, `run` gives
 * where it stands, followed by anything already waiting on the operator.
 */
export function runEvents(prev, next) {
  const base = { runId: next.runId, repo: next.repo, phase: next.phase };
  const events = [];
  const add = (event, detail, extra = {}) => events.push({ event, ...base, ...extra, detail });
  if (!prev) add("run", `${next.name}: ${next.status}${next.phase ? `, ${next.phase}` : ""}`, { status: next.status });
  else if (prev.phase !== next.phase) add("run_phase", `${prev.phase ?? "not reported"} -> ${next.phase}`);
  for (const g of next.gates) {
    const was = prev?.gates.find((x) => x.jobId === g.jobId);
    if (g.pending && !was?.pending) add("gate", g.reasons.join("; ") || "needs the operator's approval", { jobId: g.jobId, reasons: g.reasons });
    else if (!g.pending && was?.pending) add("gate_decided", g.decision, { jobId: g.jobId, decision: g.decision });
  }
  if (next.status === "running") {
    if (next.waitingFor && next.waitingFor !== prev?.waitingFor) add("waiting", next.waitingFor);
    else if (!next.waitingFor && prev?.waitingFor) add("resumed", `was waiting for: ${prev.waitingFor}`);
  } else if (prev?.status === "running") add("run_finished", `${next.status}${next.summary ? `: ${next.summary}` : ""}`, { status: next.status });
  return events;
}
