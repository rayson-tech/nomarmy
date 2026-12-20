// Strict checks that can only get stricter: a job can't add a way around a
// type checker or linter, weaken their configuration, or add a type error the
// base commit didn't have. Existing problems are allowed to stay, so this works
// on any repository without first cleaning it up. Every verdict is mechanical.

import fs from "node:fs";
import { OUTCOMES } from "./outcomes.mjs";
import path from "node:path";

const TS = /\.(?:ts|tsx|mts|cts)$/;
const JS_FAMILY = /\.(?:[cm]?[jt]sx?)$/;
const PY = /\.pyi?$/;

// Comments that switch a checker off for a line, a block or a file. Switching
// the type checker off refuses the commit; a lint or coverage exception is a
// judgment call (Senti's are lazy imports and broad catches, each with its
// reason written beside it), so it's flagged for review.
const SUPPRESSIONS = [
  { test: JS_FAMILY, re: /@ts-(?:ignore|nocheck|expect-error)\b/, what: "a TypeScript error suppression", blocks: true },
  { test: JS_FAMILY, re: /\beslint-disable(?:-next-line|-line)?\b/, what: "an ESLint rule switched off" },
  { test: JS_FAMILY, re: /\bbiome-ignore\b|\bdeno-lint-ignore\b|\boxlint-disable\b/, what: "a linter rule switched off" },
  { test: JS_FAMILY, re: /\b(?:istanbul|c8|v8)\s+ignore\b/, what: "code excluded from coverage" },
  { test: PY, re: /#\s*type:\s*ignore\b/, what: "a type error suppression (type: ignore)", blocks: true },
  { test: PY, re: /#\s*(?:pyright|pyre|mypy)\s*:\s*(?:ignore|ignore-errors|basic|strict\s*=\s*false)/, what: "a type checker switched off", blocks: true },
  { test: PY, re: /#\s*(?:ruff\s*:\s*)?noqa\b/, what: "a lint rule switched off (noqa)" },
  { test: PY, re: /#\s*pylint\s*:\s*disable\b/, what: "a lint rule switched off (pylint)" },
  { test: PY, re: /#\s*pragma:\s*no\s*(?:cover|branch)\b/, what: "code excluded from coverage" },
];

/** A line with its comments and string literals blanked, for code-only checks. */
function codeOnly(text, python) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (python ? c === "#" : text.startsWith("//", i)) break;
    if (!python && text.startsWith("/*", i)) { const end = text.indexOf("*/", i + 2); if (end < 0) break; i = end + 1; out += " "; continue; }
    if (c === "\"" || c === "'" || (!python && c === "`")) {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      out += c + c; i = j; continue;
    }
    out += c;
  }
  return out;
}

// `any` in a type position (TypeScript) or `Any` (Python typing): not a
// suppression, but it turns checking off for everything it touches.
const TS_ANY = /(?:[:<,|(]\s*|\bas\s+|=>\s*)any\b(?![\w$])|\bany\s*\[\s*\]/;
const PY_ANY = /(?:[:\[,(]\s*|->\s*)(?:typing\.)?Any\b/;

/** Added lines of a `git diff -U0` for one file, with their text. */
export function diffLines(diff) {
  const added = [], removed = [];
  let line = 0;
  for (const raw of String(diff ?? "").split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (raw.startsWith("+++") || raw.startsWith("---")) continue;
    if (raw.startsWith("+")) added.push({ line: line++, text: raw.slice(1) });
    else if (raw.startsWith("-")) removed.push({ text: raw.slice(1) });
  }
  return { added, removed };
}

/** Suppressions and `any` in the lines a job added to one source file. */
export function scanSuppressions(file, added) {
  const suppressions = [], anys = [];
  for (const { line, text } of added) {
    const hit = SUPPRESSIONS.find((s) => s.test.test(file) && s.re.test(text));
    if (hit) suppressions.push({ file, line, what: hit.what, blocks: hit.blocks === true, text: text.trim().slice(0, 160) });
    if (TS.test(file) && TS_ANY.test(codeOnly(text, false))) anys.push({ file, line, text: text.trim().slice(0, 160) });
    if (PY.test(file) && PY_ANY.test(codeOnly(text, true))) anys.push({ file, line, text: text.trim().slice(0, 160) });
  }
  return { suppressions, anys };
}

// Checker and linter configuration, and what weakens it.
const CONFIG_FILE = /(?:^|\/)(?:t|j)sconfig[^/]*\.json$|(?:^|\/)pyrightconfig\.json$|(?:^|\/)biome\.jsonc?$|(?:^|\/)\.eslintrc(?:\.[a-z]+)?$|(?:^|\/)eslint\.config\.[cm]?[jt]s$|(?:^|\/)\.?mypy\.ini$|(?:^|\/)setup\.cfg$|(?:^|\/)pyproject\.toml$|(?:^|\/)\.?ruff\.toml$|(?:^|\/)\.flake8$|(?:^|\/)tox\.ini$|(?:^|\/)\.pylintrc$/;
const WEAKENED = [
  /"(?:strict\w*|noImplicit\w*|noUnchecked\w*|exactOptional\w*|useUnknownInCatchVariables|alwaysStrict|checkJs|noPropertyAccessFromIndexSignature|noFallthroughCasesInSwitch)"\s*:\s*false/,
  /"typeCheckingMode"\s*:\s*"(?:off|basic)"/,
  /"report\w+"\s*:\s*(?:false|"none")/,
  /"(?:exclude|ignorePatterns|ignores)"\s*:/,
  /\b(?:ignores|ignorePatterns)\s*:/,
  /["']?[\w@/-]+["']?\s*:\s*(?:["']off["']|0)\s*[,}]?\s*$/,
  /^\s*(?:ignore_errors|ignore_missing_imports|allow_untyped_\w+|allow_incomplete_defs|implicit_optional|allow_redefinition)\s*=\s*(?:true|True|1)/,
  /^\s*(?:strict|disallow_\w+|check_untyped_defs|warn_\w+|strict_\w+)\s*=\s*(?:false|False|0)/,
  /^\s*(?:follow_imports)\s*=\s*["']?(?:skip|silent)/,
  /^\s*(?:extend-)?(?:ignore|exclude|extend-exclude|per-file-ignores|disable_error_code|disable)\s*=/,
  /^\s*\[(?:tool\.)?mypy-[^\]]+\]/,
];
const STRENGTHENED_REMOVED = [
  /"(?:strict\w*|noImplicit\w*|noUnchecked\w*|exactOptional\w*|useUnknownInCatchVariables|alwaysStrict|checkJs)"\s*:\s*true/,
  /^\s*(?:strict|disallow_\w+|check_untyped_defs|warn_\w+|strict_\w+)\s*=\s*(?:true|True|1)/,
  /"typeCheckingMode"\s*:\s*"strict"/,
  /"extends"\s*:/,
];

export const isCheckerConfig = (file) => CONFIG_FILE.test(file);
// Shared files (pyproject.toml, setup.cfg, tox.ini) hold much more than
// checker settings: only their checker sections count.
const SHARED = /(?:^|\/)(?:pyproject\.toml|setup\.cfg|tox\.ini)$/;
const CHECKER_SECTION = /^\s*\[(?:tool\.)?(?:mypy|ruff|pyright|pylint|flake8|pytype|pyre|basedpyright)\b/;

/** The section header a line of an INI or TOML file sits under. */
function sectionOf(text, line) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) if (/^\s*\[/.test(lines[i])) return lines[i];
  return "";
}

/** Lines that weaken a checker or linter's configuration file. */
export function scanCheckerConfig(file, { added, removed }, { headText = null } = {}) {
  if (!CONFIG_FILE.test(file)) return [];
  const found = [];
  const counts = (line, text) => !SHARED.test(file) || CHECKER_SECTION.test(text) || CHECKER_SECTION.test(sectionOf(headText, line));
  for (const { line, text } of added) if (counts(line, text) && WEAKENED.some((re) => re.test(text))) found.push({ file, line, text: text.trim().slice(0, 160) });
  for (const { text } of removed) if (!SHARED.test(file) && STRENGTHENED_REMOVED.some((re) => re.test(text))) found.push({ file, line: null, text: `removed: ${text.trim().slice(0, 150)}` });
  return found;
}

// ---------------------------------------------------------------------------
// Type checkers on the base and on the job: new diagnostics only.

export const TOOLS_DIR = "/opt/nomarmy-tools";
const EXIT_MARK = "__NOMARMY_EXIT__=";
const shq = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
// Each tool runs as one command that always succeeds and prints its own exit
// code, so one tool's failure never stops the next.
const wrap = (command) => `sh -c ${shq(`${command}; echo "${EXIT_MARK}$?"`)}`;

const tscCommand = (dir) => wrap(`cd ${shq(dir)} && npx --no-install tsc --noEmit --pretty false --strict -p tsconfig.json`);
const mypyCommand = (files) => wrap(`${TOOLS_DIR}/bin/mypy --python-executable "$(command -v python3)" --strict --allow-untyped-calls --implicit-reexport --follow-imports=silent --ignore-missing-imports --no-error-summary --show-error-codes --no-pretty --no-color-output --cache-dir=/tmp/.nomarmy-mypy -- ${files.map(shq).join(" ")}`);

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function declaresTypescript(pkg) {
  return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some((f) => pkg?.[f]?.typescript);
}

/**
 * Which type checks to run for these changed files, as commands the sandbox
 * runs from the repository root. TypeScript: each tsconfig.json project that
 * holds a changed file, when its package declares typescript; strict on.
 * Python: mypy --strict on the changed production files.
 */
export function typeChecksFor(cwd, { changedFiles, productionFiles, maxProjects = 4 }) {
  const checks = [], skipped = [];
  const projects = new Set();
  for (const file of changedFiles.filter((f) => TS.test(f))) {
    let dir = path.posix.dirname(file);
    for (;;) {
      if (fs.existsSync(path.join(cwd, dir, "tsconfig.json"))) { projects.add(dir); break; }
      if (dir === "." || dir === "") break;
      dir = path.posix.dirname(dir);
    }
  }
  for (const dir of [...projects].sort()) {
    let pkgDir = dir, pkg = null;
    for (;;) {
      pkg = readJson(path.join(cwd, pkgDir, "package.json"));
      if (pkg || pkgDir === "." || pkgDir === "") break;
      pkgDir = path.posix.dirname(pkgDir);
    }
    if (!declaresTypescript(pkg)) { skipped.push(`${dir}: its package doesn't declare typescript`); continue; }
    if (checks.length >= maxProjects) { skipped.push(`${dir}: more than ${maxProjects} TypeScript projects changed`); continue; }
    checks.push({ tool: "tsc", dir, command: tscCommand(dir) });
  }
  const py = productionFiles.filter((f) => /\.py$/.test(f) && fs.existsSync(path.join(cwd, f))).sort();
  if (py.length) {
    checks.push({ tool: "mypy", files: py, command: mypyCommand(py) });
  }
  return { checks, skipped };
}

/** The same checks for the base commit: only files and projects it has. */
export function baseChecks(baseCwd, checks) {
  return checks.flatMap((c) => {
    if (c.tool === "tsc") return fs.existsSync(path.join(baseCwd, c.dir, "tsconfig.json")) ? [c] : [];
    const files = c.files.filter((f) => fs.existsSync(path.join(baseCwd, f)));
    return files.length ? [{ ...c, files, command: mypyCommand(files) }] : [];
  });
}

const normalizeMessage = (m) => m.replace(/\bline \d+\b/g, "line N").replace(/\(\d+,\d+\)/g, "").replace(/\s+/g, " ").trim();

/**
 * One tool run's diagnostics. complete is false when the tool didn't run or
 * stopped on something other than type errors: that run proves nothing.
 */
export function parseDiagnostics(tool, output, { dir = "." } = {}) {
  const text = String(output ?? "").replace(/\x1b\[[0-9;]*m/g, "");
  const mark = new RegExp(`${EXIT_MARK}(\\d+)\\s*$`, "m").exec(text);
  if (!mark) return { complete: false, reason: "the check didn't finish", diagnostics: [] };
  const exit = Number(mark[1]);
  const diagnostics = [];
  for (const line of text.split(/\r?\n/)) {
    if (tool === "tsc") {
      const m = /^(.+?)\(\d+,\d+\): error (TS\d+): (.*)$/.exec(line);
      if (m) diagnostics.push({ file: path.posix.normalize(path.posix.join(dir, m[1])), code: m[2], message: normalizeMessage(m[3]) });
      else if (/^error (TS\d+): (.*)$/.test(line)) return { complete: false, reason: `tsc couldn't check the project: ${line.slice(0, 200)}`, diagnostics: [] };
    } else {
      const m = /^(.+?):\d+(?::\d+)?: error: (.*?)(?:\s+\[([\w-]+)\])?$/.exec(line);
      if (m) diagnostics.push({ file: m[1], code: m[3] ?? "error", message: normalizeMessage(m[2]) });
    }
  }
  if (exit === 0 && !diagnostics.length) return { complete: true, diagnostics };
  if ((tool === "tsc" && (exit === 1 || exit === 2) && diagnostics.length) || (tool === "mypy" && exit === 1 && diagnostics.length)) return { complete: true, diagnostics };
  const tail = text.replace(new RegExp(`${EXIT_MARK}\\d+\\s*$`), "").trim().split("\n").slice(-2).join(" ").slice(0, 200);
  return { complete: false, reason: `${tool} exited ${exit}${tail ? `: ${tail}` : ""}`, diagnostics: [] };
}

const identity = (d) => `${d.file}\u0000${d.code}\u0000${d.message}`;

/** Diagnostics the job has more of than the base: a multiset difference. */
export function newDiagnostics(base, head) {
  const counts = new Map();
  for (const d of base) counts.set(identity(d), (counts.get(identity(d)) ?? 0) + 1);
  const fresh = [];
  for (const d of head) {
    const n = counts.get(identity(d)) ?? 0;
    if (n > 0) counts.set(identity(d), n - 1);
    else fresh.push(d);
  }
  return fresh;
}

/**
 * Split a check's new diagnostics by where they landed. In a file the base had
 * no errors in, a new one refuses the commit: that code was clean and this
 * makes it worse. In a file that already had errors, it's flagged: strict
 * mode on legacy code reports mostly missing annotations and guards it can't
 * follow, which isn't worth refusing work over (measured on Senti: 21 of 40
 * commits refused, nearly all for annotations). A new file counts as clean
 * when the other changed files this check covers were; when it changed no
 * existing file, as clean for tsc (the whole project compiled at the base)
 * and not for mypy (nothing shows the repository is strict-clean).
 * @returns {{ blocking: object[], flagged: object[] }}
 */
export function classifyFresh(fresh, { tool, base = [], changedFiles = [], addedFiles = [] }) {
  const dirty = new Set(base.map((d) => d.file));
  const added = new Set(addedFiles);
  const existing = changedFiles.filter((f) => !added.has(f));
  const newFilesClean = existing.length ? existing.every((f) => !dirty.has(f)) : tool === "tsc";
  const blocking = [], flagged = [];
  for (const d of fresh) {
    const clean = added.has(d.file) ? newFilesClean : !dirty.has(d.file);
    (clean ? blocking : flagged).push(d);
  }
  return { blocking, flagged };
}

/** The files a check covers among the changed ones. */
export function checkScope(check, changedFiles) {
  if (check.tool === "mypy") return check.files;
  const prefix = check.dir === "." ? "" : `${check.dir}/`;
  return changedFiles.filter((f) => TS.test(f) && f.startsWith(prefix));
}

const MODES = ["refuse", "review", "off"];
/** The mode this job runs under: the repo's policy wins over the job's ask. */
export function strictChecksMode({ policy = null, job = null, stakes = null }) {
  if (MODES.includes(policy)) return policy;
  if (stakes === "high") return "refuse";
  return job === "review" ? "review" : "refuse";
}

const sample = (items, render, n = 5) => items.slice(0, n).map(render).join("; ") + (items.length > n ? `; and ${items.length - n} more` : "");

/**
 * Apply the findings to an outcome. Suppressions, weakened configuration and
 * new type errors refuse the commit (or flag it, in review mode); a new `any`
 * only flags it; a check that couldn't run is noted, never counted as passed.
 */
export function applyStrictChecks(outcome, { mode, suppressions = [], anys = [], config = [], typeChecks = null }) {
  if (mode === "off") return outcome;
  const blocking = [], flags = [];
  const typeOff = suppressions.filter((s) => s.blocks), exceptions = suppressions.filter((s) => !s.blocks);
  if (typeOff.length) blocking.push(`SUPPRESSION ADDED: ${sample(typeOff, (s) => `${s.file}:${s.line} ${s.what} (${s.text})`)}`);
  if (config.length) blocking.push(`CHECKER CONFIG WEAKENED: ${sample(config, (c) => `${c.file}${c.line ? ":" + c.line : ""} ${c.text}`)}`);
  for (const r of typeChecks?.results ?? []) {
    if (r.fresh?.length) blocking.push(`NEW TYPE ERRORS (${r.tool}${r.dir ? " in " + r.dir : ""}, strict, not on the base): ${sample(r.fresh, (d) => `${d.file} ${d.code} ${d.message.slice(0, 140)}`)}`);
    if (r.flagged?.length) flags.push(`NEW TYPE ERRORS IN CODE THAT ALREADY HAD SOME (${r.tool}${r.dir ? " in " + r.dir : ""}, strict; flagged, not refused): ${sample(r.flagged, (d) => `${d.file} ${d.code} ${d.message.slice(0, 140)}`)}`);
  }
  if (exceptions.length) flags.push(`LINT OR COVERAGE EXCEPTION ADDED: ${sample(exceptions, (s) => `${s.file}:${s.line} ${s.what} (${s.text})`)}. Check the reason given beside it holds.`);
  if (anys.length) flags.push(`NEW any: ${sample(anys, (a) => `${a.file}:${a.line} ${a.text}`)}. It turns type checking off for what it touches; prefer a real type.`);
  const notRun = [...(typeChecks?.results ?? []).filter((r) => r.notRun).map((r) => `${r.tool}${r.dir ? " in " + r.dir : ""}: ${r.notRun}`), ...(typeChecks?.skipped ?? []), ...(typeChecks?.problem ? [typeChecks.problem] : [])];
  const notes = notRun.length ? [`STRICT CHECKS NOT RUN: ${notRun.join("; ")}. Nothing was checked there; this is not a pass.`] : [];
  if (!blocking.length && !flags.length) return notes.length ? { ...outcome, reasons: [...outcome.reasons, ...notes] } : outcome;
  const refuse = mode === "refuse" && blocking.length && outcome.commitAllowed;
  return {
    ...outcome,
    ...(refuse ? { outcome: OUTCOMES.NEEDS_REVIEW, commitAllowed: false, commitBlockedReason: `strict checks: ${blocking[0].split(":")[0].toLowerCase()} (set strict_checks: review on the job only if this is deliberate, and say why)` } : {}),
    reviewRequired: true,
    reasons: [...outcome.reasons, ...blocking, ...flags, ...notes],
  };
}
