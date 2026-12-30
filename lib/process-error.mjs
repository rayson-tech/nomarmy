import { redactCommand } from "./evidence.mjs";

// Keep the command's reason on its first line, where records and watchers
// summarize it. Never copy stdout or an unbounded stderr dump into that line.
export function processErrorSummary(error) {
  const message = String(error?.message ?? error ?? "");
  const first = message.split(/\r?\n/)[0].replace(/^Error: /, "");
  const git = /^git (?:exited|timed out|stopped)/.test(first);
  const stderr = error?.stderr ?? message.split(/\r?\nSTDERR:\r?\n/)[1]?.split(/\r?\nSTDOUT:/)[0] ?? "";
  const reason = git && !/\b(?:fatal|error):/i.test(first)
    ? String(stderr).split(/\r?\n/).find(line => /^\s*(?:remote:\s*)?(?:fatal|error):/i.test(line))
    : null;
  return redactCommand([first, reason?.trim()].filter(Boolean).join(": "), 600);
}

// What OpenClaw prints around a failure: its Node version warning (always the
// first line), Node's own warnings, version notices and stack frames.
const NOISE = /^(?:openclaw: SECURITY WARNING:|\(node:\d+\)|\(Use `node |Your OpenClaw config was written by version|Check: `openclaw --version`|at .+:\d+:\d+\)?$)/;
const LOG_LINE = /^\[[\w./:-]+\]\s/;

/** Why an OpenClaw command failed, on one line: its JSON error, else the first stderr line that isn't noise, else the turn's status. Null when it said nothing. */
export function openclawCause({ stdout = "", stderr = "" } = {}) {
  const out = String(stdout ?? "");
  let envelope = null;
  try { envelope = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)); } catch { /* not JSON */ }
  let said = envelope?.error?.message;
  if (typeof said !== "string" || !said.trim()) {
    const lines = String(stderr ?? "").replace(/\x1b\[[\d;]*m/g, "").split(/\r?\n/).map(line => line.trim()).filter(line => line && !NOISE.test(line));
    said = lines.find(line => !LOG_LINE.test(line)) ?? lines.find(line => /error|fail/i.test(line)) ?? null;
    if (said) said = lines.slice(lines.indexOf(said)).join("\n");
  }
  // A Gateway turn that timed out reports only a status.
  if (!said && /^(?:timeout|error|failed|aborted|cancelled)$/.test(envelope?.status)) {
    said = `the turn ended with status ${envelope.status}${typeof envelope.timeoutPhase === "string" ? ` (phase: ${envelope.timeoutPhase})` : ""}`;
  }
  if (!said) return null;
  // "Invalid config at <path>:" says what's wrong on the next line.
  const [first, next] = said.trim().split(/\r?\n/);
  return redactCommand(first.endsWith(":") && next ? `${first} ${next.trim()}` : first, 300);
}

/** A worker error's first line, with OpenClaw's reason when that line only gives the exit code. */
export function workerErrorLine(workerError) {
  const text = String(workerError ?? ""), first = text.split(/\r?\n/)[0];
  if (!/^(?:Error: )?openclaw exited \S+$/.test(first)) return first;
  const [, stderr = "", stdout = ""] = /\nSTDERR:\n([\s\S]*?)\nSTDOUT:\n([\s\S]*)$/.exec(text) ?? [];
  const cause = openclawCause({ stdout, stderr });
  return cause ? `${first}: ${cause}` : first;
}
