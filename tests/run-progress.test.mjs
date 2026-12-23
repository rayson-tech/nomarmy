import "./helpers/isolate-global-config.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readRunProgress, runEvents, runGates, runSnapshots, setRunProgress } from "../lib/run-progress.mjs";
import { createRun, DEFAULT_RUN_LIMITS, finishRun, recordRunJob, loadRun } from "../lib/runs.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin", "nomarmy.mjs");
function tmp(t) { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-progress-"))); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
const gated = (jobId, runId, extra = {}) => ({ jobId, labels: { runId }, commit: { created: true }, trust: { level: "human", reasons: [{ reason: "changes who can sign in" }] }, ...extra });

test("setRunProgress: keeps the phase, clears the wait, and leaves the run's own record alone", (t) => {
  const dir = tmp(t);
  const { id } = createRun(dir, { name: "f", repo: "/r", limits: DEFAULT_RUN_LIMITS });
  assert.deepEqual(readRunProgress(dir, id), { phase: null, waitingFor: null, updatedAt: null });
  const before = fs.readFileSync(path.join(dir, `${id}.json`), "utf8");
  setRunProgress(dir, id, { phase: "build" });
  assert.equal(setRunProgress(dir, id, { waitingFor: "Merge it?" }).phase, "build");
  assert.equal(readRunProgress(dir, id).waitingFor, "Merge it?");
  assert.equal(setRunProgress(dir, id, { phase: "integrate" }).waitingFor, null);
  assert.equal(fs.readFileSync(path.join(dir, `${id}.json`), "utf8"), before, "a job finishing at the same moment can't be lost");
  recordRunJob(dir, id, { jobId: "a", agent: "x" });
  assert.equal(loadRun(dir, id).jobs.length, 1);
  assert.throws(() => setRunProgress(dir, id, { phase: "deploy" }), /not a run phase/);
  assert.throws(() => setRunProgress(dir, "../../x", { phase: "build" }), /not a run id/);
  assert.throws(() => setRunProgress(dir, "run-nope", { phase: "build" }), /unknown run/);
  finishRun(dir, id, { status: "complete", summary: "ok" });
  assert.throws(() => setRunProgress(dir, id, { phase: "build" }), /is complete/);
  assert.equal(runSnapshots(dir, { records: [] }).length, 1, "the progress folder isn't read as a run");
});

test("runGates: this run's committed human-level jobs, decided or not", () => {
  const ack = [{ decision: "accept", who: "me" }];
  const gates = runGates([gated("a", "run-a"), gated("b", "run-b"), gated("c", "run-a", { commit: { created: false } }),
    { ...gated("d", "run-a"), trust: { level: "human", reasons: [], ack } }, { ...gated("e", "run-a"), trust: { level: "review" } }], "run-a");
  assert.deepEqual(gates, [{ jobId: "a", pending: true, decision: null, reasons: ["changes who can sign in"] }, { jobId: "d", pending: false, decision: "accept", reasons: [] }]);
});

test("runEvents: nothing when nothing changed, and a new question is a new wait", () => {
  const at = (x = {}) => ({ runId: "run-a", name: "f", repo: "/r", status: "running", summary: null, phase: "build", waitingFor: null, gates: [], ...x });
  const names = (prev, next) => runEvents(prev, next).map((e) => e.event);
  assert.deepEqual(names(at(), at()), []);
  assert.deepEqual(names(at({ waitingFor: "a" }), at({ waitingFor: "b" })), ["waiting"]);
  assert.deepEqual(names(at({ waitingFor: "a" }), at()), ["resumed"]);
  assert.deepEqual(names(at({ waitingFor: "a" }), at({ waitingFor: "a", status: "stopped" })), ["run_finished"], "closed, so no longer waiting");
  assert.deepEqual(names(null, at({ waitingFor: "a" })), ["run", "waiting"], "a watcher that connects late still learns of the wait");
});

// The whole path, as a layer above the General sees it: a plain MCP client is
// the General, and a separate process follows its run.
test("jobs --events --run --until-finished follows a run through a gate and a wait to its end", async (t) => {
  const state = tmp(t);
  const env = { ...process.env, NOMARMY_AGENT_STATE: state, NOMARMY_PROJECT_DIR: ROOT, NOMARMY_NOTIFY: "0" };
  const client = new Client({ name: "a-fourth-coordinator", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "mcp", "server.mjs")], cwd: ROOT, env, stderr: "ignore" }));
  t.after(() => client.close());
  const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); assert.ok(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text); };

  const none = await client.callTool({ name: "run_update", arguments: { phase: "plan" } });
  assert.match(none.content[0].text, /no active run/);
  const { runId } = await call("run_start", { name: "watched" });

  const watcher = spawn(process.execPath, [CLI, "jobs", "--events", "--json", "--run", runId, "--until-finished", "--interval", "1"], { env });
  t.after(() => watcher.kill());
  const events = [], waiters = [];
  createInterface({ input: watcher.stdout }).on("line", (line) => { events.push(JSON.parse(line)); for (const w of waiters.splice(0)) w(); });
  const closed = new Promise((resolve) => watcher.once("close", resolve));
  const until = async (event) => {
    const deadline = Date.now() + 60_000;
    while (!events.some((e) => e.event === event)) {
      assert.ok(Date.now() < deadline, `no ${event}: ${JSON.stringify(events)}`);
      await Promise.race([new Promise((r) => waiters.push(r)), new Promise((r) => setTimeout(r, 1000))]);
    }
    return events.findLast((e) => e.event === event);
  };
  await until("run");
  await call("run_update", { phase: "build" });
  assert.equal((await until("run_phase")).phase, "build");

  const file = path.join(state, "jobs", "worker-g", "metadata.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = gated("worker-g", runId, { outcome: "WORKER_DONE", projectDir: ROOT });
  const write = (r) => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(r)); fs.renameSync(`${file}.tmp`, file); };
  write(record);
  const gate = await until("gate");
  assert.equal(gate.jobId, "worker-g");
  assert.deepEqual(gate.reasons, ["changes who can sign in"]);
  await call("run_update", { waiting_for: "Approve the sign-in change?" });
  assert.equal((await until("waiting")).detail, "Approve the sign-in change?");
  const status = await call("run_status", { run_id: runId });
  assert.equal(status.progress.waitingFor, "Approve the sign-in change?");
  assert.equal(status.gates[0].pending, true, "saying it waits decides nothing");

  write({ ...record, trust: { ...record.trust, ack: [{ decision: "accept", who: "me" }] } });
  assert.equal((await until("gate_decided")).decision, "accept");
  await call("run_update", { phase: "integrate" });
  await until("resumed");
  finishRun(path.join(state, "runs"), runId, { status: "complete", summary: "shipped" });
  assert.equal(await closed, 0, "it ends by itself");
  assert.deepEqual(events.slice(-2).map((e) => [e.event, e.detail]), [["run_finished", "complete: shipped"], ["done", "the run is complete"]]);
  assert.ok(events.every((e) => e.at && e.event && e.detail !== undefined), "every line has the documented fields");
});

test("jobs --events --until-finished reports a job that outlasts its run before it ends", async (t) => {
  const state = tmp(t);
  const runs = path.join(state, "runs"), dir = path.join(state, "jobs", "worker-late");
  const { id } = createRun(runs, { name: "late", repo: ROOT, limits: DEFAULT_RUN_LIMITS });
  finishRun(runs, id, { status: "stopped", summary: "limit" });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(state, "leases"));
  const lease = path.join(state, "leases", "worker-late.json");
  fs.writeFileSync(lease, JSON.stringify({ runId: id, repo: ROOT }));
  const status = (s) => fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ jobId: "worker-late", state: s, phase: "worker", serverPid: process.pid, startedAt: new Date().toISOString() }));
  status("running");
  const watcher = spawn(process.execPath, [CLI, "jobs", "--events", "--json", "--run", id, "--until-finished", "--interval", "1"], { env: { ...process.env, NOMARMY_AGENT_STATE: state } });
  t.after(() => watcher.kill());
  const events = [];
  createInterface({ input: watcher.stdout }).on("line", (line) => {
    const e = JSON.parse(line);
    events.push(e.event);
    if (e.event !== "running") return;
    fs.writeFileSync(path.join(dir, "metadata.json"), JSON.stringify({ outcome: "WORKER_DONE", finishedAt: new Date().toISOString(), labels: { runId: id } }));
    status("finished");
  });
  assert.equal(await new Promise((resolve) => watcher.once("close", resolve)), 0);
  assert.deepEqual(events, ["running", "run", "finished", "done"]);
});

test("docs/coordinators.md lists every event the feed sends", () => {
  const doc = fs.readFileSync(path.join(ROOT, "docs", "coordinators.md"), "utf8");
  const source = fs.readFileSync(path.join(ROOT, "lib", "run-progress.mjs"), "utf8");
  const cli = fs.readFileSync(CLI, "utf8");
  const stream = cli.slice(cli.indexOf("async function streamJobEvents"), cli.indexOf("const commitSha"));
  const sent = new Set([...source.matchAll(/\badd\("([a-z_]+)"/g), ...stream.matchAll(/\bemit\("([a-z_]+)"/g), ...stream.matchAll(/event: "([a-z_]+)"/g)].map((m) => m[1]));
  assert.ok(sent.size >= 14, [...sent].join(", "));
  for (const event of sent) assert.ok(doc.includes(`\`${event}\``), event);
});
