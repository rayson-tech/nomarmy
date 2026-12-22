// The worker sandbox nomArmy's trust boundary depends on. scripts/setup-sandbox.sh
// writes these settings once at install, but a profile it never ran on (a
// second OpenClaw account, an org profile) has no sandbox section, and
// OpenClaw's defaults then run the worker's tools on the host ("mode": "off"),
// with the network. So every job sets them itself instead of trusting the
// profile: `agent exec` through its --config file (withEnforcedSandbox), the
// Gateway route through its per-agent settings (gatewayAgentSettings).

/** Each setting as a config path and the value every worker run must have. */
export const WORKER_SANDBOX = Object.freeze([
  ["sandbox.mode", "all"],
  ["sandbox.backend", "podman"],
  ["sandbox.scope", "session"],
  ["sandbox.workspaceAccess", "rw"],
  ["sandbox.docker.network", "none"],
  ["sandbox.docker.readOnlyRoot", true],
  ["tools.exec.host", "auto"],
  ["tools.elevated.enabled", false],
]);

// sandbox.* lives under agents.defaults in openclaw.json; tools.* at the top.
const configPath = (key) => (key.startsWith("sandbox.") ? `agents.defaults.${key}` : key);

function getPath(obj, dotted) {
  return dotted.split(".").reduce((at, k) => (at && typeof at === "object" ? at[k] : undefined), obj);
}

function setPath(obj, dotted, value) {
  const keys = dotted.split(".");
  let at = obj;
  for (const k of keys.slice(0, -1)) {
    if (!at[k] || typeof at[k] !== "object" || Array.isArray(at[k])) at[k] = {};
    at = at[k];
  }
  at[keys.at(-1)] = value;
}

/** A copy of an openclaw.json with the worker sandbox set; every other key is kept. */
export function withEnforcedSandbox(config) {
  const out = structuredClone(config ?? {});
  for (const [key, value] of WORKER_SANDBOX) setPath(out, configPath(key), value);
  return out;
}

/** The settings an openclaw.json has wrong for a worker run, as `path (is X, needs Y)`; empty when it is sandboxed. */
export function workerSandboxGaps(config, { sandboxMode = "all" } = {}) {
  const gaps = [];
  for (const [key, enforced] of WORKER_SANDBOX) {
    const value = key === "sandbox.mode" ? sandboxMode : enforced;
    const at = configPath(key);
    const is = getPath(config, at);
    if (is !== value) gaps.push(`${at} (is ${is === undefined ? "unset" : JSON.stringify(is)}, needs ${JSON.stringify(value)})`);
  }
  return gaps;
}

/** The same settings for one Gateway agent, as `openclaw config set` operations. */
export function gatewayAgentSandboxOps(agentId) {
  return WORKER_SANDBOX.map(([key, value]) => ({ path: `agents.entries.${agentId}.${key}`, value }));
}

/** The worker sandbox settings a Gateway agent's operations leave out or get wrong (the last write to a path wins); empty when all are set. */
export function gatewaySandboxGaps(agentId, ops) {
  const last = new Map((ops ?? []).map((op) => [op.path, op.value]));
  return gatewayAgentSandboxOps(agentId)
    .filter(({ path, value }) => last.get(path) !== value)
    .map(({ path, value }) => `${path} (is ${last.has(path) ? JSON.stringify(last.get(path)) : "unset"}, needs ${JSON.stringify(value)})`);
}
