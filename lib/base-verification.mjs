import crypto from "node:crypto";
import { failureContexts } from "./failure-attribution.mjs";
import { wasStoppedEarly } from "./stop-early.mjs";

const LIMIT = 500;
// A test runner's own errors (collection, setup, internal), which leave the
// failures uncountable. Case-sensitive and anchored to the runner's own lines:
// an application's "Error in handler" or "2 errors found" in captured output
// is part of a test's story, not the runner's.
const RUNNER_ERROR = [
  /^ERROR\s+[\w./\\-]+\.py(?:(?:::|\s+-\s).*)?$/m, // pytest: "ERROR tests/a.py::test_x - ..."
  /^_+ ERROR (?:collecting|at setup of|at teardown of) .* _+$/m,
  /^INTERNALERROR>/m,
  /^[=\s]*(?:\d+ [a-z]+(?: [a-z]+)?,\s*)*[1-9]\d* errors?(?:,\s*\d+ [a-z]+(?: [a-z]+)?)*(?:\s+in [\d.]+s.*?)?[=\s]*$/m, // a summary line: "3 failed, 1 error in 2.1s"
  /^\s*Errors\s+[1-9]\d* errors?\b/m, // Vitest's unhandled errors
];

// A pytest node id runs to the first space outside its [parameters]: a
// parametrized id can hold spaces ("test_x[SELECT a, b FROM t-1]").
function readNodeId(text) {
  let depth = 0, i = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === "[") depth++;
    else if (ch === "]" && depth > 0) depth--;
    else if (/\s/.test(ch) && depth === 0) break;
  }
  const id = text.slice(0, i);
  return /^\S+::/.test(id) ? { id, rest: text.slice(i) } : null;
}

// "FAILED <id>[ - <reason>]" (the summary) or "<id> FAILED [ 50%]" (-v), as
// [line, summaryId, reason, verboseId].
function pytestFailedLine(line) {
  const summary = /^FAILED\s+(.*)$/.exec(line);
  if (summary) {
    const node = readNodeId(summary[1]);
    const tail = node && /^(?:\s+-\s+(.*))?\s*$/.exec(node.rest);
    return tail ? [line, node.id, tail[1], undefined] : null;
  }
  const node = readNodeId(line);
  return node && /^\s+FAILED(?:\s+\[.*\])?\s*$/.test(node.rest) ? [line, undefined, undefined, node.id] : null;
}

// Require a complete, attributable failure count. A partial log, collection
// error, nested suite failure or unfamiliar reporter is not evidence of parity.
export function parseTestFailures(output) {
  const text = String(output ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  const bad = () => ({ complete: false, format: null, failures: [] });
  if (/output truncated|output withheld|Bail out!|^\s*(?:#|ℹ) cancelled [1-9]\d*\s*$/im.test(text) || RUNNER_ERROR.some((re) => re.test(text))) return bad();
  const failures = new Map();
  const add = (id, reason = "") => {
    if (id.length > 500 || reason.length > 1000) return false;
    const prior = failures.get(id);
    if (prior && reason && prior !== reason) return false;
    failures.set(id, reason || prior || "");
    return true;
  };
  let format = null, activeNode = null;
  const diagnostics = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const pytest = pytestFailedLine(line.trim());
    if (pytest) {
      if (format && format !== "pytest") return bad();
      format = "pytest";
      if (!add(pytest[1] ?? pytest[3], pytest[2] ?? "")) return bad();
    }
    // Vitest: one "FAIL  file > suite > test" line per failed test, its first
    // error line after it. A file that failed to load is "FAIL  file [ file ]"
    // under "Failed Suites": not a test, so the output can't be itemized.
    const vitest = /^\s*FAIL\s{2,}(\S.*)$/.exec(line);
    if (vitest) {
      if (format && format !== "vitest") return bad();
      const id = vitest[1].trim();
      if (!id.includes(" > ")) return bad();
      format = "vitest";
      let reason = "";
      for (let j = i + 1; j < lines.length && !reason; j++) reason = lines[j].trim();
      if (!add(id, reason)) return bad();
      continue;
    }
    const node = /^\s*(?:not ok\s+\d+\s+-\s+(.+)|✖\s+(.+?)(?:\s+\([\d.]+m?s\))?)\s*$/.exec(line);
    if (node && !/^(?:failing tests:?|fail \d+)$/.test(node[1] ?? node[2])) {
      if (format && format !== "node") return bad();
      format = "node";
      const name = (node[1] ?? node[2]).trim();
      if (/ # (?:SKIP|TODO)/.test(name) || !add(name)) return bad();
      activeNode = name;
    }
    // TAP supplies stable failure diagnostics. Ignore duration and stack paths,
    // which differ between the job and disposable base directories.
    const diagnostic = /^(\s+)(failureType|error|code):\s*(.*)$/.exec(line);
    if (activeNode && diagnostic) {
      let value = diagnostic[3];
      if (/^[|>][-+]?$/.test(value)) {
        const block = [];
        while (i + 1 < lines.length && lines[i + 1].search(/\S/) > diagnostic[1].length) block.push(lines[++i].trim());
        value = block.join("\n");
      }
      const values = diagnostics.get(activeNode) ?? new Map();
      if (values.has(diagnostic[2]) && values.get(diagnostic[2]) !== value) return bad();
      values.set(diagnostic[2], value);
      diagnostics.set(activeNode, values);
    }
  }
  for (const [id, values] of diagnostics) {
    const reason = JSON.stringify([...values].sort(([a], [b]) => a.localeCompare(b)));
    if (reason.length > 1000) return bad();
    failures.set(id, reason);
  }
  if (format === "vitest" && /^\s*⎯*\s*Failed Suites [1-9]/m.test(text)) return bad();
  const counts = format === "pytest" ? [...text.matchAll(/\b(\d+) failed\b/g)].map(m => Number(m[1]))
    : format === "vitest" ? [...text.matchAll(/^\s*Tests\s+(\d+) failed\b/gm)].map(m => Number(m[1]))
    : [...text.matchAll(/^\s*(?:#|ℹ) fail (\d+)\s*$/gm)].map(m => Number(m[1]));
  if (!format || !failures.size || failures.size > LIMIT || !counts.length || counts.some(n => n !== failures.size)) return bad();
  // Keep unknown or ambiguous pass totals explicit. Failure evidence is still
  // useful to the revert gate, but cannot establish parity with the base.
  // pytest: the number right before "passed". "124 subtests passed" (pytest-
  // subtests) is a different count, so a non-numeric word there is skipped,
  // not read as an unknown total. Disagreeing totals still fail closed below.
  const passTokens = format === "pytest"
    ? [...text.matchAll(/(?:^|[,=]\s*|\s)(\d+) passed\b/g)].map(m => m[1])
    : format === "vitest"
    ? [...text.matchAll(/^\s*Tests\s+(?:\d+ failed \| )?(\d+) passed\b/gm)].map(m => m[1])
    : [...text.matchAll(/^\s*(?:#|ℹ) pass(?:\s+(.*?))?\s*$/gm)].map(m => m[1] ?? "");
  const passCounts = passTokens.map(token => /^\d+$/.test(token) ? Number(token) : NaN);
  const passedCount = passCounts.length && passCounts.every(n => Number.isSafeInteger(n) && n >= 0 && n === passCounts[0])
    ? passCounts[0] : null;
  return { complete: true, format, passedCount, failures: [...failures].sort(([a], [b]) => a.localeCompare(b)).map(([id, reason]) => ({ id, reason })) };
}

// Only runner-owned, sanitized command results enter this evidence record.
export function verificationEvidence(results) {
  const failed = results.filter(r => r.exitCode !== 0);
  if (failed.length !== 1) return null;
  const r = failed[0];
  // Parallel pytest (xdist) exits 2, not 1, when a run is ended early.
  const failedNormally = r.exitCode === 1 || (r.exitCode === 2 && wasStoppedEarly(r));
  if (!r.started || r.timedOut || !failedNormally || r.truncated?.stdout || r.truncated?.stderr) return null;
  const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const parsed = parseTestFailures(text);
  if (!parsed.complete) return null;
  // Each failure's error lines, for attribution (lib/failure-attribution.mjs).
  // Not part of base parity, which compares ids and reasons only.
  const contexts = failureContexts(text, parsed.failures.map(f => f.id));
  return { command: r.command, exitCode: r.exitCode, ...parsed, failures: parsed.failures.map(f => ({ ...f, context: contexts[f.id] ?? "" })) };
}

export function verificationFingerprint(settings) {
  return crypto.createHash("sha256").update(JSON.stringify(settings)).digest("hex");
}

export function compareBaseVerification(job, base) {
  const a = job.failureEvidence, b = base.failureEvidence;
  const valid = e => e?.complete === true && ["pytest", "node", "vitest"].includes(e.format)
    && typeof e.command === "string" && e.command.length > 0 && e.exitCode === 1
    && Array.isArray(e.failures) && e.failures.length > 0 && e.failures.length <= LIMIT
    && e.failures.every(f => typeof f?.id === "string" && f.id.length > 0 && f.id.length <= 500 && typeof f.reason === "string" && f.reason.length <= 1000)
    && new Set(e.failures.map(f => f.id)).size === e.failures.length;
  // A base that passes has no failures to match: every failure is the job's.
  // Its count was never parsed (only failing output is), which used to read
  // as "missing or unparseable passed count (base: unknown)".
  if (base.status === "pass") {
    const own = valid(a) ? a.failures.map(f => f.id) : [];
    return { classification: "failure", jobPassedCount: Number.isSafeInteger(a?.passedCount) ? a.passedCount : null, basePassedCount: null,
      reason: own.length ? null : "the base passes, and the job's failing tests couldn't be itemized from its output",
      preexistingFailures: [], newFailures: own.slice(0, LIMIT) };
  }
  const known = valid(a) && valid(b);
  const old = new Map(known ? b.failures.map(f => [f.id, f.reason]) : []);
  const preexistingFailures = known ? a.failures.filter(f => old.has(f.id) && old.get(f.id) === f.reason).map(f => f.id) : [];
  const newFailures = known ? a.failures.filter(f => !old.has(f.id) || old.get(f.id) !== f.reason).map(f => f.id) : [];
  const count = e => Number.isSafeInteger(e?.passedCount) && e.passedCount >= 0 ? e.passedCount : null;
  const jobPassedCount = count(a), basePassedCount = count(b);
  const reason = jobPassedCount === null || basePassedCount === null
    ? `missing or unparseable passed count (job: ${jobPassedCount ?? "unknown"}, base: ${basePassedCount ?? "unknown"})`
    : jobPassedCount < basePassedCount
      ? `passed count decreased (job: ${jobPassedCount}, base: ${basePassedCount})`
      : null;
  const matches = reason === null && job.status === "fail" && base.status === "fail" && known && a.failures.length > 0
    && a.failures.length <= LIMIT && a.command === b.command && a.exitCode === b.exitCode && a.format === b.format
    && job.environment?.fingerprint && job.environment.fingerprint === base.environment?.fingerprint
    && job.environment.image === base.environment.image && newFailures.length === 0;
  return { classification: matches ? "preexisting" : "failure", jobPassedCount, basePassedCount, reason, preexistingFailures: preexistingFailures.slice(0, LIMIT), newFailures: newFailures.slice(0, LIMIT) };
}

export function failureList(names) {
  return names.slice(0, 5).map(n => n.slice(0, 160)).join(", ") + (names.length > 5 ? ", ..." : "");
}
