// Differential checking for refactors: the base commit's code is a reference
// that already exists. For each Python function a refactor job changed,
// CrossHair (symbolic execution) searches for an input on which the old and
// new versions behave differently. A difference found is a concrete input that
// nomArmy shows the General; "all paths exhausted" is equivalence over every
// path CrossHair modeled; anything else is a bounded search, said as such.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { OUTCOMES } from "./outcomes.mjs";
import { TOOLS_DIR } from "./strict-checks.mjs";

const EXIT_MARK = "__NOMARMY_EXIT__=";
const shq = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
export const BASE_PREFIX = "_nomarmy_base_";

/** Split a parameter list at top-level commas. */
function params(text) {
  const out = [];
  let depth = 0, cur = "";
  for (const c of text) {
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (c === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Functions and methods in a Python source: qualified name, whether every
 * parameter is annotated (CrossHair needs the types to make inputs), and the
 * function's full text, to tell whether it changed.
 */
export function pythonFunctions(source) {
  const lines = String(source).split(/\r?\n/);
  const found = [];
  const open = []; // enclosing blocks: { indent, kind: "class" | "def", name }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.search(/\S/);
    while (open.length && open.at(-1).indent >= indent) open.pop();
    const cls = /^\s*class\s+(\w+)/.exec(line);
    if (cls) { open.push({ indent, kind: "class", name: cls[1] }); continue; }
    const def = /^\s*(?:async\s+)?def\s+(\w+)\s*\(/.exec(line);
    if (!def) continue;
    const enclosing = open.map((b) => b.kind).join(",");
    open.push({ indent, kind: "def", name: def[1] });
    // Module-level functions and methods of a module-level class only.
    if (enclosing !== "" && enclosing !== "class") continue;
    let sig = line.slice(line.indexOf("(") + 1), j = i, depth = 1, k = 0;
    for (;;) {
      for (; k < sig.length && depth; k++) { if (sig[k] === "(") depth++; else if (sig[k] === ")") depth--; }
      if (!depth || j + 1 >= lines.length) break;
      sig += "\n" + lines[++j];
    }
    const list = params(sig.slice(0, k - 1)).filter((p) => !["self", "cls", "*", "/"].includes(p.split(":")[0].trim()));
    const typed = list.every((p) => p.includes(":") && !p.startsWith("*"));
    let end = j + 1;
    while (end < lines.length && (!lines[end].trim() || lines[end].search(/\S/) > indent)) end++;
    found.push({ name: enclosing === "class" ? `${open.at(-2).name}.${def[1]}` : def[1], typed,
      text: lines.slice(i, end).join("\n").trimEnd(), async: /^\s*async\s/.test(line) });
  }
  return found;
}

/** The import root and dotted module name of a Python file. */
export function moduleFor(cwd, file) {
  let dir = path.posix.dirname(file);
  const parts = [path.posix.basename(file, ".py")];
  while (dir !== "." && dir !== "" && fs.existsSync(path.join(cwd, dir, "__init__.py"))) {
    parts.unshift(path.posix.basename(dir));
    dir = path.posix.dirname(dir);
  }
  return { root: dir === "" ? "." : dir, module: parts.join(".") };
}

/**
 * What to compare: each changed, fully annotated function in the changed
 * production Python files that both commits have. Skipped ones say why.
 */
export function differentialPlan(cwd, { files, readBase, maxFunctions = 8 }) {
  const targets = [], skipped = [];
  for (const file of files.filter((f) => /\.py$/.test(f) && !path.posix.basename(f).startsWith(BASE_PREFIX))) {
    let head;
    try { head = fs.readFileSync(path.join(cwd, file), "utf8"); } catch { continue; }
    const base = readBase(file);
    if (base == null) { skipped.push(`${file}: new in this job`); continue; }
    const before = new Map(pythonFunctions(base).map((f) => [f.name, f]));
    for (const fn of pythonFunctions(head)) {
      const old = before.get(fn.name);
      if (!old || old.text === fn.text) continue;
      if (!fn.typed || !old.typed) { skipped.push(`${file}:${fn.name}: not every parameter has a type`); continue; }
      if (fn.async || old.async) { skipped.push(`${file}:${fn.name}: async`); continue; }
      if (targets.length >= maxFunctions) { skipped.push(`${file}:${fn.name}: more than ${maxFunctions} changed functions`); continue; }
      targets.push({ file, name: fn.name, base });
    }
  }
  return { targets, skipped };
}

/** Where the base copy of a file goes: beside it, so its imports resolve. */
export function baseCopyPath(file, base) {
  const tag = crypto.createHash("sha256").update(base).digest("hex").slice(0, 8);
  return path.posix.join(path.posix.dirname(file), `${BASE_PREFIX}${tag}_${path.posix.basename(file)}`);
}

export function differentialCommand(cwd, target, { seconds = 30 } = {}) {
  const head = moduleFor(cwd, target.file);
  const copy = moduleFor(cwd, baseCopyPath(target.file, target.base));
  // The repository's interpreter, with nomArmy's tools importable. Bytecode
  // isn't written, so nothing lands in the worktree.
  const script = `cd ${shq(head.root)} && TOOLS=$(ls -d ${TOOLS_DIR}/lib/python3*/site-packages 2>/dev/null | head -1) && `
    + `PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$TOOLS\${PYTHONPATH:+:$PYTHONPATH}" timeout ${seconds + 15} python3 -m crosshair diffbehavior `
    + `${shq(`${copy.module}.${target.name}`)} ${shq(`${head.module}.${target.name}`)} --max_uninteresting_iterations 64 --per_path_timeout 2 --per_condition_timeout ${seconds}`;
  return `sh -c ${shq(`${script}; echo "${EXIT_MARK}$?"`)}`;
}

/** One CrossHair run: same, no difference found, a difference, or not run. */
export function parseDifferential(output) {
  const text = String(output ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  if (!new RegExp(EXIT_MARK).test(text)) return { verdict: "not_run", detail: "the check didn't finish" };
  const given = /^Given: \((.*)\),?\s*$/m.exec(text);
  if (given) {
    const results = text.slice(given.index).split(/\r?\n/).slice(1).filter((l) => /:\s*(?:returns|raises)\b/.test(l)).map((l) => l.trim().replace(/\s+/g, " "));
    return { verdict: "different", input: given[1], results: results.slice(0, 2) };
  }
  if (/All paths exhausted, functions are likely the same!/.test(text)) return { verdict: "same", detail: "every path explored" };
  if (/No differences found/.test(text) && !/Unable to load|Traceback|Error:/.test(text)) {
    const n = /attempted (\d+) iterations/.exec(text);
    return { verdict: "no_difference", detail: `no difference found in ${n ? n[1] + " iterations" : "the time allowed"}; not every path was explored` };
  }
  const why = text.split(/\r?\n/).find((l) => /Unable to load|Error|No module named|not found/.test(l)) ?? text.replace(new RegExp(`${EXIT_MARK}\\d+`), "").trim().split("\n").at(-1);
  return { verdict: "not_run", detail: String(why ?? "").trim().slice(0, 200) || "CrossHair produced no verdict" };
}

/** Apply the differential results to a refactor job's outcome. */
export function applyDifferential(outcome, { results = [], skipped = [], problem = null }) {
  const different = results.filter((r) => r.verdict === "different");
  const same = results.filter((r) => r.verdict === "same");
  const bounded = results.filter((r) => r.verdict === "no_difference");
  const notRun = results.filter((r) => r.verdict === "not_run");
  const reasons = [];
  if (different.length) {
    reasons.push(`REFACTOR CHANGED BEHAVIOR: ${different.slice(0, 3).map((r) => `${r.file}:${r.name} given (${r.input}): ${r.results.join(" vs ")}`).join("; ")}. A refactor must behave the same on every input; drop refactor: true if this change is intended.`);
  }
  if (same.length || bounded.length) {
    reasons.push(`REFACTOR CHECKED against the base with CrossHair: ${[...same.map((r) => `${r.file}:${r.name} the same on every path explored`), ...bounded.map((r) => `${r.file}:${r.name} ${r.detail}`)].slice(0, 6).join("; ")}`);
  }
  const missed = [...notRun.map((r) => `${r.file}:${r.name}: ${r.detail}`), ...skipped, ...(problem ? [problem] : [])];
  if (missed.length) reasons.push(`REFACTOR NOT COMPARED: ${missed.slice(0, 6).join("; ")}${missed.length > 6 ? `; and ${missed.length - 6} more` : ""}. Their unchanged tests passing is the only evidence there.`);
  if (!reasons.length) return outcome;
  return {
    ...outcome,
    ...(different.length && outcome.commitAllowed ? { outcome: OUTCOMES.NEEDS_REVIEW, commitAllowed: false, commitBlockedReason: "the refactor changed behavior: CrossHair found an input where the base and the job differ" } : {}),
    ...(different.length ? { reviewRequired: true } : {}),
    reasons: [...outcome.reasons, ...reasons],
  };
}
