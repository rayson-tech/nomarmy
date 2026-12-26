import "./helpers/isolate-global-config.mjs";
// Tests for lib/runs.mjs: /feature runs, their limits, and usage-limit
// detection. Run: node --test tests/runs.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { activeHours, apiJobCost, createRun, describeLoweredLimits, detectUsageLimit, finishRun, loadRun, recordRunJob, resolveRunLimits, runAdmissionProblems, runTotals, DEFAULT_RUN_LIMITS } from "../lib/runs.mjs";
import { armySchema, loadArmy } from "../lib/army.mjs";

const dirs = [];
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-runs-")); dirs.push(d); return d; }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const LIMITS = { max_jobs: 4, max_api_usd: 2, max_hours: 6, warn_at: 0.8 };

test("resolveRunLimits: defaults, then the configured limits, which the General can lower but never raise", () => {
  assert.deepEqual(resolveRunLimits(), DEFAULT_RUN_LIMITS);
  assert.equal(resolveRunLimits({ max_api_usd: 5 }).max_api_usd, 5);
  assert.equal(resolveRunLimits({ max_api_usd: 5 }, { max_api_usd: 2 }).max_api_usd, 2, "lowering is fine");
  assert.equal(resolveRunLimits({ max_api_usd: 5 }, { max_api_usd: 50 }).max_api_usd, 5, "raising is ignored");
  assert.equal(resolveRunLimits({}, { max_jobs: -1 }).max_jobs, DEFAULT_RUN_LIMITS.max_jobs);
});

test("createRun/loadRun: a run belongs to a repo, starts running, and has a log path beside it", () => {
  const dir = tmp();
  const run = createRun(dir, { name: "Join partners in schema context!", repo: "/r/senti", limits: LIMITS });
  assert.match(run.id, /^run-join-partners-in-schema-context-[0-9a-f]{6}$/);
  assert.equal(run.status, "running");
  assert.equal(run.logPath, path.join(dir, `${run.id}.md`));
  // The log exists from the start, with the sections the General fills in.
  const log = fs.readFileSync(run.logPath, "utf8");
  assert.match(log, new RegExp(`^# Join partners in schema context! \\(${run.id}\\)`));
  for (const section of ["## Plan", "## Decisions", "## Jobs", "## Review", "## What's left"]) assert.ok(log.includes(section), section);
  assert.deepEqual(loadRun(dir, run.id).limits, LIMITS);
  assert.throws(() => loadRun(dir, "run-nope"), /unknown run/);
  assert.throws(() => loadRun(dir, "../../etc/passwd"), /not a run id/);
});

test("runTotals: counts only api spend as dollars, tallies per agent, and warns at 80%", () => {
  const dir = tmp();
  const { id } = createRun(dir, { name: "f", repo: "/r", limits: LIMITS });
  recordRunJob(dir, id, { jobId: "a", agent: "grok", kind: "api", costUsd: 1.1, tokens: 500 });
  recordRunJob(dir, id, { jobId: "b", agent: "codex", kind: "subscription", costUsd: 0.9, tokens: 2000 });
  recordRunJob(dir, id, { jobId: "c", agent: "grok", kind: "api", costUsd: 0.5, tokens: 100 });
  const totals = runTotals(loadRun(dir, id));
  assert.equal(totals.used.max_api_usd, 1.6, "a subscription's API-equivalent figure isn't money spent");
  assert.deepEqual(totals.byAgent.grok, { jobs: 2, apiUsd: 1.6, tokens: 600 });
  assert.equal(totals.byAgent.codex.tokens, 2000);
  assert.ok(totals.warnings.some((w) => /80% of its api spend/.test(w)), totals.warnings.join("; "));
});

test("runAdmissionProblems: refuses at the job, spend and time caps, and once the run is closed", () => {
  const dir = tmp();
  const { id } = createRun(dir, { name: "f", repo: "/r", limits: LIMITS, now: Date.parse("2026-09-24T00:00:00Z") });
  assert.deepEqual(runAdmissionProblems(loadRun(dir, id), { now: Date.parse("2026-09-24T01:00:00Z") }), []);
  // Hours count only while a job runs: an idle run is never out of time.
  assert.deepEqual(runAdmissionProblems(loadRun(dir, id), { now: Date.parse("2026-09-24T07:00:00Z") }), []);
  assert.match(runAdmissionProblems(loadRun(dir, id), { now: Date.parse("2026-09-24T07:00:00Z"), inFlight: ["2026-09-24T00:00:00Z"] })[0], /had jobs running for 7 of its 6 hours/);
  for (const j of ["a", "b", "c", "d"]) recordRunJob(dir, id, { jobId: j, agent: "local", kind: "local" });
  assert.match(runAdmissionProblems(loadRun(dir, id), { now: Date.parse("2026-09-24T01:00:00Z") })[0], /used all 4 of its jobs/);
  const other = createRun(dir, { name: "g", repo: "/r", limits: LIMITS });
  recordRunJob(dir, other.id, { jobId: "x", agent: "grok", kind: "api", costUsd: 2.5 });
  assert.match(runAdmissionProblems(loadRun(dir, other.id))[0], /spent \$2.5 of its \$2 api limit/);
  finishRun(dir, other.id, { status: "complete", summary: "done" });
  assert.match(runAdmissionProblems(loadRun(dir, other.id))[0], /is complete/);
});

test("recordRunJob: a usage-limit error pauses that agent for the run -- and only that agent", () => {
  const dir = tmp();
  const { id } = createRun(dir, { name: "f", repo: "/r", limits: { ...LIMITS, max_jobs: 40 } });
  recordRunJob(dir, id, { jobId: "a", agent: "codex", kind: "subscription", usageLimit: "You've hit your usage limit. Try again in 3 hours." });
  const run = loadRun(dir, id);
  assert.match(runAdmissionProblems(run, { agentName: "codex" })[0], /agent "codex" is paused .* rather than moving this role to a different vendor/);
  assert.deepEqual(runAdmissionProblems(run, { agentName: "grok" }), []);
  assert.ok(runTotals(run).warnings.some((w) => /agent "codex" is paused/.test(w)));
});

test("detectUsageLimit: vendor limit errors, not other failures", () => {
  assert.match(detectUsageLimit("Error: 429 Too Many Requests from api.x.ai"), /429 Too Many Requests/);
  assert.match(detectUsageLimit("\u001b[33m[openai-codex]\u001b[39m You've hit your usage limit. Upgrade or try again later."), /^\[openai-codex\] You've hit your usage limit/);
  assert.ok(detectUsageLimit("insufficient_quota: You exceeded your current quota"));
  assert.ok(detectUsageLimit("rate_limited: slow down"));
  assert.equal(detectUsageLimit("Unknown model: openai/gpt-6-sol"), null);
  assert.equal(detectUsageLimit("openclaw exited 1"), null);
  assert.equal(detectUsageLimit(null), null);
});

test("army run_limits: validated, and personal -- refused in a committed .nomarmy.yml, fine globally or locally", () => {
  assert.equal(armySchema.safeParse({ run_limits: { max_jobs: 20, max_api_usd: 3.5, warn_at: 0.75 } }).success, true);
  assert.equal(armySchema.safeParse({ run_limits: { max_api_usd: -1 } }).success, false);
  assert.equal(armySchema.safeParse({ run_limits: { warn_at: 1.5 } }).success, false);
  assert.equal(armySchema.safeParse({ run_limits: { max_dollars: 5 } }).success, false);
  const globalDir = tmp(), repo = tmp();
  const env = { NOMARMY_CONFIG_DIR: globalDir };
  fs.writeFileSync(path.join(globalDir, "config.yml"), "army:\n  run_limits:\n    max_api_usd: 5\n");
  fs.writeFileSync(path.join(repo, ".nomarmy.local.yml"), "army:\n  run_limits:\n    max_jobs: 12\n");
  const loaded = loadArmy({ projectDir: repo, env });
  assert.deepEqual(loaded.army.runLimits, { max_api_usd: 5, max_jobs: 12 });
  fs.writeFileSync(path.join(repo, ".nomarmy.yml"), "army:\n  run_limits:\n    max_api_usd: 500\n");
  assert.throws(() => loadArmy({ projectDir: repo, env }), /sets army.run_limits, which is personal/);
  fs.writeFileSync(path.join(repo, ".nomarmy.yml"), "army:\n  general: claude\n");
  assert.throws(() => loadArmy({ projectDir: repo, env }), /sets army.general, which is personal/);
});

test("runTotals: past a limit is the loudest warning, not silence -- the real run at 8.46 of 4 hours", () => {
  const dir = tmp();
  const { id } = createRun(dir, { name: "f", repo: "/r", limits: LIMITS, now: Date.parse("2026-09-24T04:26:14Z") });
  const totals = runTotals(loadRun(dir, id), { now: Date.parse("2026-09-24T12:53:50Z"), inFlight: ["2026-09-24T04:26:14Z"] });
  assert.ok(totals.warnings.some((w) => /OVER its hours limit \(8.46 of 6\); no more jobs are admitted/.test(w)), totals.warnings.join("; "));
});

test("describeLoweredLimits: says why a request was capped, and where to raise the ceiling", () => {
  const resolved = resolveRunLimits({}, { max_api_usd: 15, max_hours: 4 });
  const notes = describeLoweredLimits({}, { max_api_usd: 15, max_hours: 4 }, resolved);
  assert.equal(notes.length, 1, "lowering hours to 4 is honored and needs no note");
  assert.match(notes[0], /api spend \(\$\) capped at 10, not 15: that's the ceiling from the default \(no run_limits configured\)\. Raise it with army\.run_limits\.max_api_usd/);
  assert.match(describeLoweredLimits({ max_api_usd: 12 }, { max_api_usd: 15 }, resolveRunLimits({ max_api_usd: 12 }, { max_api_usd: 15 }))[0], /from your configured run_limits/);
});

test("activeHours: a wait at a human gate doesn't count, and overlapping jobs count once", () => {
  const dir = tmp();
  const { id } = createRun(dir, { name: "f", repo: "/r", limits: LIMITS, now: Date.parse("2026-09-24T00:00:00Z") });
  const run = loadRun(dir, id);
  // BASE-53: paused at a gate for hours between two short phases.
  run.jobs.push(
    { jobId: "a", startedAt: "2026-09-24T00:00:00Z", recordedAt: "2026-09-24T01:00:00Z" },
    { jobId: "b", startedAt: "2026-09-24T00:30:00Z", recordedAt: "2026-09-24T01:30:00Z" },
    { jobId: "c", startedAt: "2026-09-24T09:00:00Z", recordedAt: "2026-09-24T09:30:00Z" },
    { jobId: "old", recordedAt: "2026-09-24T05:00:00Z" },
  );
  assert.equal(activeHours(run, { now: Date.parse("2026-09-24T12:00:00Z") }), 2);
  assert.equal(activeHours(run, { now: Date.parse("2026-09-24T12:00:00Z"), inFlight: ["2026-09-24T11:00:00Z"] }), 3);
  assert.deepEqual(runAdmissionProblems({ ...run, limits: { ...LIMITS, max_jobs: 40 } }, { now: Date.parse("2026-09-24T12:00:00Z") }), []);
});

test("apiJobCost: OpenClaw's figure, else tokens at the agent's price, else unknown", () => {
  const tokens = { worker_tokens_in: 1_000_000, worker_tokens_out: 500_000, worker_tokens_cache_read: 1_000_000 };
  const agent = { model: "m", price: { input: 0.5, output: 2 } };
  assert.equal(apiJobCost({ ...tokens, worker_cost_usd: 3.21 }, { agent }), 3.21);
  assert.equal(apiJobCost({ ...tokens, worker_cost_usd: 0 }, { agent, model: "m" }), 2, "0 from OpenClaw means it has no price, not free");
  assert.equal(apiJobCost({ ...tokens, worker_cost_usd: null }, { agent, model: "other" }), null, "the price is the default model's");
  assert.equal(apiJobCost({ ...tokens, worker_cost_usd: 0 }, { agent: { model: "m" } }), null);
  assert.equal(apiJobCost({ worker_cost_usd: null }, { agent }), null);
  assert.equal(apiJobCost(undefined, {}), null);
});

test("runTotals: an api job whose cost is unknown is called out, not counted as free", () => {
  const limits = { ...DEFAULT_RUN_LIMITS };
  const job = (over) => ({ agent: "bedrock", kind: "api", tokens: 900, costUsd: null, ...over });
  const warn = (jobs) => runTotals({ jobs, limits, pausedAgents: {} }).warnings.filter((w) => /reported no cost/.test(w));
  assert.match(warn([job(), job({ costUsd: 0 })])[0], /^2 jobs on agent "bedrock" reported no cost.*--price-in/);
  assert.deepEqual(warn([job({ costUsd: 0.01 }), job({ kind: "subscription" }), job({ tokens: null, outcome: "WORKER_FAILED" }), job({ tokens: 0 })]), []);
  assert.equal(warn([job({ tokens: null, outcome: "WORKER_DONE" })]).length, 1, "a finished job with no token count was still billed");
});
