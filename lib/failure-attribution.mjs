// Why did a test run fail? The revert check and mutation testing read a
// failing run as "a test caught it". That holds when a test failed on what the
// code did. It doesn't when the code was simply gone: reverting a new file
// fails every test that imports it, whether or not any test checks it.

// Failures that say the code under test couldn't be loaded or reached, not
// that it behaved wrongly. Conservative: a match is never counted as caught.
export const MISSING_CODE_MARKS = Object.freeze([
  "ModuleNotFoundError", "ImportError", "No module named", "cannot import name",
  "Cannot find module", "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "does not provide an export named", "is not exported", "Failed to load url", "Failed to resolve import",
  "SyntaxError", "NameError", "ReferenceError", "is not defined",
  "has no attribute", "is not a function", "is not a constructor",
]);
const MISSING_CODE = new RegExp(MISSING_CODE_MARKS.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));

// node:test reports a test FILE that failed to load as one failed "test"
// named by its path.
const looksLikeFile = (id) => !/\s/.test(id) && /[\\/]/.test(id) && /\.[cm]?[jt]sx?$/.test(id);

/** Up to 12 lines that follow each mention of a failed test: its error. */
export function failureContexts(text, ids) {
  const lines = String(text ?? "").replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
  const contexts = {};
  for (const id of ids) {
    const found = [];
    for (let i = 0; i < lines.length && found.join("\n").length < 800; i++) {
      if (!lines[i].includes(id)) continue;
      const indent = lines[i].search(/\S/);
      for (let j = i + 1; j < lines.length && j <= i + 12; j++) {
        if (lines[j].trim() && lines[j].search(/\S/) <= indent && !/^\s*(?:E\s|>)/.test(lines[j])) break;
        if (lines[j].trim()) found.push(lines[j].trim());
      }
    }
    // pytest's own report: a "____ Class.test_name[params] ____" section per
    // failure, its "E   " lines anywhere inside it, however long the traceback.
    const section = pytestSection(lines, id);
    contexts[id] = (section.length ? [...section, ...found] : found).join("\n").slice(0, 800);
  }
  return contexts;
}

function pytestSection(lines, id) {
  if (!id.includes("::")) return [];
  const title = id.split("::").slice(1).join(".");
  const start = lines.findIndex((l) => { const m = /^_+ (.+?) _+$/.exec(l.trim()); return m && m[1] === title; });
  if (start < 0) return [];
  const found = [];
  for (let j = start + 1; j < lines.length && found.length < 8; j++) {
    const t = lines[j].trim();
    if (/^={3,}/.test(t) || (/^_+ .+ _+$/.test(t) && !/^[_ ]+$/.test(t))) break; // "_ _ _ _" separates frames, not tests
    if (/^E\s/.test(lines[j]) || /^\S+:\d+: \w+(?:Error|Exception)\b/.test(lines[j])) found.push(lines[j].trim());
  }
  return found;
}

/**
 * kind: "behavioral" when at least one test failed on what the code did;
 * "missing" when every failure says the code couldn't be loaded or reached;
 * "unattributed" when the failures couldn't be itemized or explained.
 */
export function attributeFailures(evidence, { only = null } = {}) {
  if (evidence?.complete !== true || !Array.isArray(evidence.failures) || !evidence.failures.length) {
    return { kind: "unattributed", behavioral: [], missing: [], unknown: [] };
  }
  const behavioral = [], missing = [], unknown = [];
  for (const f of evidence.failures) {
    if (only && !only.has(f.id)) continue;
    const text = `${f.reason ?? ""}\n${f.context ?? ""}`.trim();
    if ((evidence.format === "node" && looksLikeFile(f.id)) || MISSING_CODE.test(text)) missing.push(f.id);
    else if (text) behavioral.push(f.id);
    else unknown.push(f.id);
  }
  const kind = behavioral.length ? "behavioral" : missing.length && !unknown.length ? "missing" : "unattributed";
  return { kind, behavioral, missing, unknown };
}

const list = (ids) => ids.slice(0, 5).join(", ") + (ids.length > 5 ? `, and ${ids.length - 5} more` : "");

/** The revert check's verdict on a reverted run that failed. */
export function revertVerdict(attribution) {
  if (attribution.kind === "behavioral") {
    return { status: "pass", attribution: "assertion", caughtBy: attribution.behavioral.slice(0, 20),
      reason: `reverting the production change failed a test on what the code does (${list(attribution.behavioral)}) -- a test catches this regression` };
  }
  return { status: "pass", weak: true, attribution: attribution.kind === "missing" ? "missing-code" : "unattributed",
    reason: attribution.kind === "missing"
      ? `reverting the production change failed only because the tests could no longer load or reach the code (${list(attribution.missing)}): that shows the tests reach the new code, not that they check what it does`
      : "reverting the production change failed the profile, but no failure could be traced to a test checking what the code does (the output couldn't be itemized)" };
}

/**
 * A weak revert result, settled by small mistakes planted in the changed lines
 * (the repository's own mutation run, or a short fallback one).
 */
export function settleWeakRegression(check, mutation) {
  if (!check?.weak) return check;
  const tried = mutation?.tried ?? 0, killed = mutation?.killed ?? 0, survived = mutation?.survived ?? [];
  if (killed > 0) {
    return { ...check, weak: false, attribution: "mutant", mutantsKilled: killed, mutantsTried: tried,
      reason: `${check.reason}; ${killed} of ${tried} small mistakes planted in the changed lines failed a test, so the tests check what the new code does` };
  }
  if (tried >= 2 && survived.length === tried) {
    return { ...check, status: "fail", weak: false, attribution: "mutant", rawRerunStatus: check.rawRerunStatus,
      survived: survived.slice(0, 10),
      reason: `${check.reason}; and all ${tried} small mistakes planted in the changed lines still passed: no test checks what the changed lines do (${survived.slice(0, 3).map((s) => `${s.path}:${s.line} ${s.from} -> ${s.to}`).join(", ")})` };
  }
  return { ...check, reason: `${check.reason}; planted mistakes in the changed lines gave no conclusive result (${tried} tried)` };
}
