import "./helpers/isolate-global-config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WORKER_SANDBOX, withEnforcedSandbox, workerSandboxGaps } from "../lib/worker-sandbox.mjs";
import { assertWorkerSandbox, createOpenClawRunner } from "../lib/openclaw-run.mjs";
import { deriveBudgets } from "../lib/budget.mjs";
import { sandboxProfileIssues } from "../lib/health.mjs";

// The profile scripts/setup-sandbox.sh writes, as openclaw.json holds it.
const SET_UP = { agents: { defaults: { sandbox: { mode: "all", backend: "podman", scope: "session", workspaceAccess: "rw",
  docker: { image: "openclaw-nomarmy-coder:bookworm", network: "none", readOnlyRoot: true } } } },
  tools: { exec: { host: "auto" }, elevated: { enabled: false } } };

test("workerSandboxGaps: a set-up profile has none; an empty one names every setting", () => {
  assert.deepEqual(workerSandboxGaps(SET_UP), []);
  const gaps = workerSandboxGaps({});
  assert.equal(gaps.length, WORKER_SANDBOX.length);
  assert.ok(gaps.includes('agents.defaults.sandbox.mode (is unset, needs "all")'));
  assert.ok(gaps.includes('agents.defaults.sandbox.docker.network (is unset, needs "none")'));
  assert.deepEqual(workerSandboxGaps({ ...SET_UP, agents: { defaults: { sandbox: { ...SET_UP.agents.defaults.sandbox, mode: "non-main" } } } }),
    ['agents.defaults.sandbox.mode (is "non-main", needs "all")']);
});

test("withEnforcedSandbox: closes every gap without touching the input or its other keys", () => {
  const ambient = { agents: { defaults: { sandbox: { mode: "off", docker: "not an object" } } }, tools: { exec: { pathPrepend: ["/p"] } }, auth: { k: 1 } };
  const out = withEnforcedSandbox(ambient);
  assert.deepEqual(workerSandboxGaps(out), []);
  assert.deepEqual(out.tools.exec.pathPrepend, ["/p"]);
  assert.deepEqual(out.auth, { k: 1 });
  assert.equal(ambient.agents.defaults.sandbox.mode, "off");
  assert.deepEqual(workerSandboxGaps(withEnforcedSandbox(null)), []);
});

test("assertWorkerSandbox: the last gate before a worker starts refuses a config without the sandbox, or one it can't read", () => {
  const file = (config) => ({ readFile: () => JSON.stringify(config) });
  assert.doesNotThrow(() => assertWorkerSandbox("/job.json", file(SET_UP)));
  assert.throws(() => assertWorkerSandbox("/job.json", file({})), /refusing to start the worker outside its sandbox: .*sandbox\.mode \(is unset, needs "all"\)/);
  const open = structuredClone(SET_UP); open.agents.defaults.sandbox.docker.network = "bridge";
  assert.throws(() => assertWorkerSandbox("/job.json", file(open)), /docker\.network \(is "bridge", needs "none"\)/);
  assert.throws(() => assertWorkerSandbox("/job.json", { readFile: () => { throw new Error("ENOENT"); } }), /could not be read back \(ENOENT\)/);
  assert.throws(() => assertWorkerSandbox("/job.json", { readFile: () => "{" }), /could not be read back/);
});

test("assertWorkerSandbox: muse-cli needs OpenClaw's sandbox mode off and every other setting; nothing else may have it off", () => {
  const file = (config, modelRef) => ({ modelRef, readFile: () => JSON.stringify(config) });
  const off = structuredClone(SET_UP); off.agents.defaults.sandbox.mode = "off";
  assert.doesNotThrow(() => assertWorkerSandbox("/job.json", file(off, "muse-cli/muse-spark-1.3")));
  assert.throws(() => assertWorkerSandbox("/job.json", file(SET_UP, "muse-cli/muse-spark-1.3")), /sandbox\.mode \(is "all", needs "off"\)/);
  const open = structuredClone(off); open.agents.defaults.sandbox.docker.network = "bridge";
  assert.throws(() => assertWorkerSandbox("/job.json", file(open, "muse-cli/muse-spark-1.3")), /docker\.network \(is "bridge", needs "none"\)/);
  for (const ref of ["openai/gpt-6-astra", "claude-cli/claude-opus-5-5", "xai/grok-4.7", "llama-cpp/gpt-oss-20b", "muse-cli-other/x", null]) {
    assert.throws(() => assertWorkerSandbox("/job.json", file(off, ref)), /sandbox\.mode \(is "off", needs "all"\)/, String(ref));
  }
});

// The whole launch path, not each half: the job config's Muse setting and the
// gate above once disagreed, and every Muse job was refused.
test("runOpenClaw: a muse-cli job gets past the sandbox gate and starts with mode off; any other starts with mode all", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-launch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const launch = async (model) => {
    const dir = fs.mkdtempSync(path.join(root, "job-"));
    let started = null;
    const runner = createOpenClawRunner({
      projectDir: root, budgetState: { budgets: deriveBudgets({ env: {} }), contextInfo: {} },
      profileConfig: () => ({ model, thinking: "low" }), withPoolEntrySlot: (_id, fn) => fn(),
      makeHeartbeatTick: () => async () => null, workerProvider: "test",
      run: async (command, args) => {
        started = JSON.parse(fs.readFileSync(args[args.indexOf("--config") + 1], "utf8"));
        return { stdout: "{}", stderr: "" };
      },
    });
    await runner.runOpenClaw({ task: "x", mode: "scout", cwd: root, timeoutSeconds: 60, runtimeDir: path.join(dir, "runtime"), jobDir: dir, workerId: "w", overridePrompt: "x" });
    return started.agents.defaults.sandbox.mode;
  };
  assert.equal(await launch("muse-cli/muse-spark-1.3"), "off");
  assert.equal(await launch("openai/gpt-6-astra"), "all");
});

test("sandboxProfileIssues: doctor warns about a profile setup-sandbox.sh never ran on, and only that", () => {
  assert.deepEqual(sandboxProfileIssues(SET_UP), []);
  assert.deepEqual(sandboxProfileIssues(null), [], "no openclaw.json is another check's problem");
  const [issue] = sandboxProfileIssues({ models: {} });
  assert.equal(issue.id, "sandbox-profile");
  assert.equal(issue.severity, "warn");
  assert.match(issue.detail, /nomArmy's jobs still run sandboxed/);
  assert.match(issue.detail, /agents\.defaults\.sandbox\.mode \(is unset/);
  assert.match(issue.fix, /setup-sandbox\.sh/);
});
