import "./helpers/isolate-global-config.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { WORKER_SANDBOX, withEnforcedSandbox, workerSandboxGaps } from "../lib/worker-sandbox.mjs";
import { assertWorkerSandbox } from "../lib/openclaw-run.mjs";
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
