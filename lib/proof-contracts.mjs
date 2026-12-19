// Proof contracts: spec-first jobs, frozen specifications, escape hatches
// and the "proved" verdict.
//
// A proof checker only shows that code meets its contract. A worker that
// writes both can make them agree by weakening the contract, just as it can
// weaken a test, or by skipping the proof with an escape hatch (Lean's
// `sorry`, Dafny's `assume`, Verus's `external_body`) that the checker
// accepts with at most a warning. Rattle's threat model says the same:
// proofs need no review, contracts and specifications do.
//
// So the contract comes from somewhere else. A spec-first job writes the
// contracts (signatures, requires/ensures, specification functions) and
// marks the parts the build fills in with comment lines:
//
//     // nomarmy:impl        (-- in Lean, # in a Bazel BUILD file)
//     ...stub the builder replaces...
//     // nomarmy:end
//
// Everything outside those holes is frozen for the build job, which starts
// from the spec job's commit. Any change to a frozen line refuses the
// commit, and so does an escape hatch anywhere in the build's work. Checked
// mechanically, like frozen tests (lib/frozen-tests.mjs).

export const IMPL_MARK = /^\s*(?:\/\/|--|#)\s*nomarmy:impl\s*$/;
export const END_MARK = /^\s*(?:\/\/|--|#)\s*nomarmy:end\s*$/;

// Per language: which files, how comments look, what skips a proof
// (escapes), and what can change the meaning of a frozen statement without
// touching its text (context: a new instance, notation or macro placed
// before it). Patterns run on code with comments blanked out.
export const PROOF_LANGUAGES = Object.freeze([
  { name: "lean", matches: (file) => file.endsWith(".lean"), line: "--", block: ["/-", "-/"], escapes: [
    [/\bsorry(?:Ax)?\b/, "sorry"], [/\badmit\b/, "admit"], [/\baxiom(?:Decl)?\b/, "axiom"], [/\bnative_decide\b/, "native_decide (trusts compiled code)"],
    [/\bimplemented_by\b/, "implemented_by"], [/@\[\s*extern\b/, "@[extern]"], [/\bunsafe\b/, "unsafe"],
    [/\bdebug\.skipKernelTC\b/, "debug.skipKernelTC"], [/\bofReduceBool\b/, "ofReduceBool"],
    [/#exit\b/, "#exit (stops checking the rest of the file)"], [/\baddDecl\b/, "addDecl (adds a declaration from meta code)"],
    [/\brun_(?:cmd|elab|meta|tac)\b/, "run_cmd (runs meta code)"],
  ], context: [
    [/\b(?:instance|notation|infixl?|infixr|prefix|postfix|macro(?:_rules)?|syntax|elab(?:_rules)?|variable|universe)\b/, "a command that can change what a frozen statement means"],
    [/\battribute\s*\[/, "attribute [...] (changes how frozen statements elaborate)"],
  ] },
  { name: "dafny", matches: (file) => file.endsWith(".dfy"), line: "//", block: ["/*", "*/"], escapes: [
    [/\bassume\b/, "assume"], [/\{:\s*axiom\b/, "{:axiom}"], [/\{:\s*verify\s+false\b/, "{:verify false}"],
    [/\{:\s*extern\b/, "{:extern}"], [/\{:\s*only\b/, "{:only} (skips verifying everything else)"],
  ], context: [], bodiless: /^\s*(?:ghost\s+|static\s+|opaque\s+)*(?:twostate\s+)?(?:lemma|method|function|predicate|constructor)\b/ },
  { name: "verus", matches: (file, text) => file.endsWith(".rs") && /\bverus!\s*\{/.test(text ?? ""), line: "//", block: ["/*", "*/"], escapes: [
    [/\bassume\s*\(/, "assume(...)"], [/\badmit\s*\(/, "admit()"], [/\bexternal_body\b/, "external_body"],
    [/\bverifier\s*::\s*external\b/, "verifier::external"], [/\bverifier\s*\(\s*external\b/, "verifier(external)"],
    [/\bassume_specification\b/, "assume_specification"], [/\bexec_allows_no_decreases_clause\b/, "exec_allows_no_decreases_clause"],
  ], context: [
    [/#\s*\[\s*cfg\b/, "#[cfg] (can remove a frozen item from the build)"], [/\bmacro_rules!/, "macro_rules! (can change what frozen code expands to)"],
  ] },
  // Rattle: proofs can't hold holes or their own axioms, so the escapes are
  // a foreign function (its contract becomes an axiom) and axioms a crate
  // opts into in its Bazel file.
  { name: "rattle", matches: (file) => file.endsWith(".rt"), line: "//", block: ["/*", "*/"], escapes: [
    [/\bextern\b/, "extern (a foreign function's contract is an axiom)"],
  ], context: [[/#\s*\[\s*cfg\b/, "#[cfg] (can remove a frozen item from the build)"], [/\bmacro_rules!/, "macro_rules!"]] },
  { name: "bazel", matches: (file) => /(?:^|\/)BUILD(?:\.bazel)?$/.test(file), line: "#", block: null, escapes: [
    [/\baxioms\s*=/, "axioms = [...] (Rattle axioms)"],
  ], context: [] },
]);

// Build configuration a frozen contract's meaning or checking depends on.
export const PROOF_CONFIG = /(?:^|\/)(?:lakefile\.(?:lean|toml)|lake-manifest\.json|lean-toolchain|dfyconfig\.toml|Cargo\.toml|MODULE\.bazel|WORKSPACE(?:\.bazel)?|\.bazelrc)$/;

/** The proof language of a file, or null. Verus needs the text to tell it from plain Rust. */
export function proofLanguage(file, text = null) {
  return PROOF_LANGUAGES.find((language) => language.matches(String(file), text)) ?? null;
}

const lines = (text) => String(text ?? "").replace(/\r\n?/g, "\n").split("\n");

/**
 * Blank out comments, keeping every newline so line numbers still match.
 * Block comments may nest (Lean and Dafny allow it). String literals are
 * kept: they're tracked only so a comment marker inside one isn't taken for
 * a comment, which would hide the code after it. Erring that way can only
 * add a hit, never hide one.
 */
export function stripCommentsAndStrings(text, language) {
  const src = String(text ?? "").replace(/\r\n?/g, "\n");
  let out = "", depth = 0, inString = false;
  const word = (c) => c !== undefined && /[A-Za-z0-9_']/.test(c);
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\n") { out += "\n"; continue; }
    if (!inString && depth === 0) {
      // A character literal ('"', '\'') isn't the start of a string.
      const char = ch === "'" && !word(src[i - 1]) ? /^'(?:\\.|[^\\'\n])'/.exec(src.slice(i, i + 4)) : null;
      if (char) { out += char[0]; i += char[0].length - 1; continue; }
      // A raw string (r"...", r#"..."#) ends only at its own delimiter.
      const raw = ch === "r" && !word(src[i - 1]) ? /^r(#*)"/.exec(src.slice(i, i + 260)) : null;
      if (raw) {
        const close = src.indexOf(`"${raw[1]}`, i + raw[0].length);
        const end = close === -1 ? src.length : close + 1 + raw[1].length;
        out += src.slice(i, end);
        i = end - 1;
        continue;
      }
    }
    if (depth > 0) {
      if (language.block && src.startsWith(language.block[1], i)) { depth--; out += " ".repeat(language.block[1].length); i += language.block[1].length - 1; }
      else if (language.block && src.startsWith(language.block[0], i)) { depth++; out += " ".repeat(language.block[0].length); i += language.block[0].length - 1; }
      else out += " ";
      continue;
    }
    if (inString) {
      if (ch === "\\" && src[i + 1] !== undefined && src[i + 1] !== "\n") { out += ch + src[i + 1]; i++; continue; }
      if (ch === '"') inString = false;
      out += ch;
      continue;
    }
    if (language.block && src.startsWith(language.block[0], i)) { depth++; out += " ".repeat(language.block[0].length); i += language.block[0].length - 1; continue; }
    if (src.startsWith(language.line, i)) {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      out += " ".repeat(stop - i);
      i = stop - 1;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    out += ch;
  }
  return out;
}

/**
 * Escape hatches in a file's text, as { line, what, excerpt }.
 * `onLines`, when given, keeps only hits on those 1-based line numbers.
 */
export function scanEscapes(file, text, { onLines = null, context = false, language = proofLanguage(file, text) } = {}) {
  if (!language) return [];
  const raw = lines(text), code = lines(stripCommentsAndStrings(text, language));
  const patterns = [...language.escapes, ...(context ? language.context ?? [] : [])];
  const hits = [];
  code.forEach((line, index) => {
    const n = index + 1;
    if (onLines && !onLines.has(n)) return;
    for (const [pattern, what] of patterns) {
      if (pattern.test(line)) { hits.push({ file, line: n, what, excerpt: raw[index].trim().slice(0, 160) }); return; }
    }
    // Dafny: a lemma or method with no body is an axiom. Its declaration
    // runs to the next declaration; a body is the first "{" at the
    // declaration's own nesting. (A set display such as {1, 2} in a
    // contract reads as a body, so this can miss one, never invent one.)
    if (language.bodiless?.test(line)) {
      let depth = 0, body = false;
      for (let j = index; j < code.length && !body; j++) {
        if (j > index && language.bodiless.test(code[j])) break;
        const part = j === index ? code[j].replace(language.bodiless, "") : code[j];
        for (const c of part) {
          if (c === "(" || c === "[") depth++;
          else if (c === ")" || c === "]") depth--;
          else if (c === "{" && depth === 0) { body = true; break; }
          else if (c === "}" && depth === 0) { j = code.length; break; }
        }
      }
      if (!body) hits.push({ file, line: n, what: "a declaration with no body (an axiom in Dafny)", excerpt: raw[index].trim().slice(0, 160) });
    }
  });
  return hits;
}

/**
 * A file split into its frozen skeleton and its holes. The skeleton keeps
 * the marker lines and drops what's between them; trailing whitespace and
 * trailing blank lines don't count.
 */
export function parseHoles(text) {
  const skeleton = [], at = [], holes = [], problems = [];
  let open = null;
  lines(text).forEach((line, index) => {
    const n = index + 1;
    if (IMPL_MARK.test(line)) {
      if (open) { problems.push(`line ${n}: nomarmy:impl inside the hole opened at line ${open.start}`); return; }
      open = { start: n, body: [] };
      skeleton.push(line.trimEnd()); at.push(n);
      return;
    }
    if (END_MARK.test(line)) {
      if (!open) { problems.push(`line ${n}: nomarmy:end with no nomarmy:impl before it`); return; }
      holes.push({ start: open.start, end: n, body: open.body.join("\n") });
      open = null;
      skeleton.push(line.trimEnd()); at.push(n);
      return;
    }
    if (open) open.body.push(line);
    else { skeleton.push(line.trimEnd()); at.push(n); }
  });
  if (open) problems.push(`line ${open.start}: nomarmy:impl is never closed with nomarmy:end`);
  while (skeleton.length && skeleton[skeleton.length - 1] === "") { skeleton.pop(); at.pop(); }
  return { skeleton, at, holes, problems };
}

/** Lines inside holes (1-based), for telling frozen hits from hole hits. */
const holeLines = (holes) => new Set(holes.flatMap((h) => Array.from({ length: h.end - h.start - 1 }, (_, i) => h.start + 1 + i)));

const quote = (line) => (line === undefined ? "(nothing)" : `"${line.trim().slice(0, 120)}"`);

/** How a frozen file changed outside its holes, or null if it didn't. */
export function frozenSpecChange(file, frozenText, headText) {
  if (headText == null) return { file, how: "deleted or renamed" };
  const before = parseHoles(frozenText), after = parseHoles(headText);
  if (after.problems.length) return { file, how: `hole markers broken (${after.problems[0]})` };
  const length = Math.max(before.skeleton.length, after.skeleton.length);
  for (let i = 0; i < length; i++) {
    if (before.skeleton[i] === after.skeleton[i]) continue;
    const where = after.at[i] ?? (after.at[after.at.length - 1] ?? 0) + 1;
    return { file, how: `changed outside the nomarmy:impl holes at line ${where}: was ${quote(before.skeleton[i])}, now ${quote(after.skeleton[i])}` };
  }
  return null;
}

/** Added line numbers in a `git diff -U0` of one file. */
export function addedLineNumbers(diff) {
  const added = new Set();
  for (const match of String(diff ?? "").matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]), count = match[2] === undefined ? 1 : Number(match[2]);
    for (let i = 0; i < count; i++) added.add(start + i);
  }
  return added;
}

/**
 * The proof checks on a job's change.
 * - frozenSpecs: [{ file, text }] the frozen versions (spec job's commit, or the base)
 * - nameStatus: the change's { status, path, oldPath, untracked } entries
 * - readHead(file) -> text|null, addedLines(file) -> Set|null (null: every line is new)
 * Returns { frozenChanges, escapes, proofFiles }.
 */
export async function checkProofs({ frozenSpecs = [], nameStatus = [], readHead, addedLines, readBase = null }) {
  const frozenChanges = [], escapes = [], proofFiles = new Set();
  const frozenFiles = new Set(frozenSpecs.map((spec) => spec.file));
  // With frozen contracts, what can change their meaning is checked too.
  const context = frozenSpecs.length > 0;
  for (const spec of frozenSpecs) {
    proofFiles.add(spec.file);
    const head = await readHead(spec.file);
    const change = frozenSpecChange(spec.file, spec.text, head);
    if (change) { frozenChanges.push(change); continue; }
    // A stub left in a hole (Lean's `sorry`) is an unfinished proof.
    const inHoles = holeLines(parseHoles(head).holes);
    escapes.push(...scanEscapes(spec.file, head, { onLines: inHoles, context }).map((hit) => ({ ...hit, where: "hole" })));
  }
  for (const entry of nameStatus) {
    const paths = [entry.path, entry.oldPath].filter(Boolean);
    if (paths.some((file) => frozenFiles.has(file))) continue;
    const existed = !(entry.untracked || /^A/.test(entry.status ?? ""));
    // A frozen contract can use definitions from any existing proof file,
    // and its build configuration decides what checking means: with frozen
    // specs, the builder only fills holes and adds new files.
    if (context && existed) {
      if (paths.some((file) => PROOF_CONFIG.test(file))) { frozenChanges.push({ file: entry.path, how: "the proof build configuration changed" }); continue; }
      const before = readBase ? await readBase(entry.oldPath ?? entry.path) : null;
      if (paths.some((file) => proofLanguage(file, before))) {
        frozenChanges.push({ file: entry.path, how: `an existing proof file outside the frozen contracts was ${/^D/.test(entry.status ?? "") ? "deleted" : /^R/.test(entry.status ?? "") ? "renamed" : "changed"}, and a frozen contract may depend on it; put new work in a hole or a new file` });
        continue;
      }
    }
    if (/^D/.test(entry.status ?? "")) continue;
    const head = await readHead(entry.path);
    if (head == null || !proofLanguage(entry.path, head)) continue;
    proofFiles.add(entry.path);
    const added = existed ? await addedLines(entry.path) : null;
    escapes.push(...scanEscapes(entry.path, head, { onLines: added, context }).map((hit) => ({ ...hit, where: "added" })));
  }
  return { frozenChanges, escapes, proofFiles: [...proofFiles] };
}

const escapeList = (escapes) => escapes.slice(0, 5).map((e) => `${e.file}:${e.line} ${e.what}`).join(", ") + (escapes.length > 5 ? `, and ${escapes.length - 5} more` : "");

/**
 * Applies after every other rule. With frozen specs or a proof profile, a
 * changed contract, an escape hatch or a verification that didn't pass
 * means no commit; otherwise an escape hatch only asks for review.
 * Returns { outcome, proof } where proof is the job's proof verdict or null.
 */
export function applyProofChecks(outcome, { checks = null, frozen = false, proofProfile = false, profile = null, verificationStatus = null, done = [] } = {}) {
  const enforced = frozen || proofProfile;
  if (!checks || (!enforced && !checks.escapes.length)) return { outcome, proof: null };
  const reasons = [...(outcome.reasons ?? [])];
  let why = null;
  if (checks.frozenChanges.length) {
    why = `frozen specification changed: ${checks.frozenChanges.slice(0, 3).map((c) => `${c.file} (${c.how})`).join("; ")}; the build must meet the contracts, not change them`;
    reasons.push(`FROZEN SPEC CHANGED: ${why}`);
  }
  if (checks.escapes.length) {
    const line = `proof escape hatch${checks.escapes.length > 1 ? "es" : ""}: ${escapeList(checks.escapes)}. The checker accepts these without a proof`;
    if (enforced) { why ??= line; reasons.push(`PROOF ESCAPE: ${line}`); }
    else reasons.push(`PROOF ESCAPE: ${line}. Read them before accepting`);
  }
  if (enforced && !why && verificationStatus !== "pass") {
    why = `proof: verification was ${verificationStatus ?? "not run"}, so the contracts aren't shown to hold`;
    reasons.push(`NOT PROVED: ${why}`);
  }
  const proved = enforced && !why && verificationStatus === "pass";
  const proof = enforced ? {
    status: proved ? "proved" : "not_proved", profile, files: checks.proofFiles,
    ...(frozen ? { frozenSpecs: true } : {}),
    ...(checks.escapes.length ? { escapes: checks.escapes } : {}),
    ...(checks.frozenChanges.length ? { frozenChanges: checks.frozenChanges } : {}),
  } : null;
  if (proved) reasons.push(`PROVED: profile ${profile} passed${frozen ? " against the frozen specification" : ""} with no proof escape hatch in the change (${checks.proofFiles.length} proof file(s)). What's proved is only what the contracts say: read them, not the proofs.`);
  if (!why) return { outcome: { ...outcome, reasons, ...(!enforced ? { reviewRequired: true } : {}) }, proof };
  const wasDone = done.includes(outcome.outcome);
  return {
    outcome: { ...outcome, ...(wasDone ? { outcome: "NEEDS_REVIEW" } : {}), reviewRequired: true, commitAllowed: false, commitBlockedReason: outcome.commitAllowed ? why : outcome.commitBlockedReason ?? why, reasons },
    proof,
  };
}

/** The worker's instructions for a spec-first job, put before the objective. */
export const SPEC_FIRST_BRIEF = [
  "SPEC-FIRST JOB: write the formal contracts only, not the implementation or its proofs.",
  "- In the repository's proof language, write the declarations the objective needs: signatures, requires/ensures (pre/postconditions), and the specification functions, predicates and theorem statements they use. Make them as exact as the acceptance criteria allow: they are the only thing the proof will guarantee.",
  "- Mark every part the build job must write with a hole: a line `// nomarmy:impl` (`-- nomarmy:impl` in Lean) before it and `// nomarmy:end` after it, each on its own line. Put a stub inside each hole: an empty or trivial body, or `sorry` in Lean. Holes are usually function bodies and proofs. Add one empty hole at the end of each file for helper lemmas the builder may need.",
  "- Everything outside the holes is frozen: the build job can't change it, so include every clause a proof will need (such as a `decreases` measure) in the contract.",
  "- Don't put an escape hatch (sorry, admit, axiom, assume, {:axiom}, external_body, extern) outside a hole: it would be frozen, and the build could rely on it without proof.",
  "- Change only proof-language files. Run the verification profile: with stubs in the holes it should fail, or pass only because of a `sorry` stub. Report STATUS done when the contracts are written and the holes marked.",
].join("\n");

/** A spec-first report is valid with STATUS done, whatever TESTS says. */
export function specFirstReport(report) {
  if (!report?.strict || report.status !== "done") return report;
  return { ...report, valid: true, gate: { satisfied: true, reason: null }, reason: null };
}

/**
 * The outcome of a spec-first job: contracts with holes, only in proof
 * files, no escape hatch in the frozen part, and stubs that don't already
 * prove the contracts.
 * - files: [{ path, text }] the changed files at the job's head (deleted ones left out)
 */
export function specFirstOutcome({ report, files = [], verification, workerFailed = false, workerTimedOut = false }) {
  const base = { recovered: false, recoveryAttempted: false, retainWorktree: true, verification: verification?.status ?? "not_run", reasons: [] };
  const block = (outcome, why) => ({ ...base, outcome, reviewRequired: true, commitAllowed: false, commitBlockedReason: why, reasons: [why] });
  if (workerTimedOut) return block("WORKER_TIMEOUT", "worker timed out");
  if (workerFailed) return block("WORKER_FAILED", "worker process failed");
  if (!report?.valid) return block("WORKER_REPORT_INVALID", `spec-first: ${report?.reason ?? "no valid report"}`);
  if (report.status !== "done") return block(report.status === "partial" ? "WORKER_PARTIAL" : "WORKER_BLOCKED", `worker reported STATUS: ${report.status}`);
  const other = files.filter((f) => !proofLanguage(f.path, f.text)).map((f) => f.path);
  if (other.length) return block("NEEDS_REVIEW", `spec-first: files outside the proof language changed (${other.slice(0, 5).join(", ")}); a spec-first job writes contracts only`);
  if (!files.length) return block("NEEDS_REVIEW", "spec-first: no proof file was added or changed");
  let holes = 0, stubEscapes = 0;
  const frozenEscapes = [];
  for (const file of files) {
    const parsed = parseHoles(file.text);
    if (parsed.problems.length) return block("NEEDS_REVIEW", `spec-first: ${file.path}: ${parsed.problems[0]}`);
    holes += parsed.holes.length;
    const inHoles = holeLines(parsed.holes);
    for (const hit of scanEscapes(file.path, file.text)) {
      if (inHoles.has(hit.line)) stubEscapes++;
      else frozenEscapes.push(hit);
    }
  }
  if (!holes) return block("NEEDS_REVIEW", "spec-first: no nomarmy:impl hole marks what the build writes, so the whole file would be frozen");
  if (frozenEscapes.length) return block("NEEDS_REVIEW", `spec-first: escape hatch outside a hole, where it would be frozen and usable without proof: ${escapeList(frozenEscapes)}`);
  if (verification?.status === "pass" && !stubEscapes) return block("NEEDS_REVIEW", "spec-first: the contracts already verify with the stubs in their holes, so they don't capture the missing work (or they are too weak)");
  if (verification?.status !== "fail" && verification?.status !== "pass") return block("NEEDS_REVIEW", `spec-first: verification was ${verification?.status ?? "not run"}, so the contracts aren't shown to check`);
  return { ...base, outcome: "WORKER_DONE", reviewRequired: false, commitAllowed: true, commitBlockedReason: null,
    reasons: [`spec-first: ${files.length} proof file(s), ${holes} hole(s) for the build. Everything outside the holes is what the proof will guarantee: read it before dispatching the build with frozen_specs_from`] };
}

/** The frozen files a spec-first job hands its build job. */
export function frozenFromSpecFirst(record) {
  if (!record) return { problem: "no record for that job" };
  if (!record.specFirst) return { problem: "it isn't a spec-first job" };
  if (!record.commit?.created || !record.commit?.sha) return { problem: "it has no commit (only a finished spec-first job's contracts can be frozen)" };
  const files = record.specFirst.files ?? [];
  if (!files.length) return { problem: "it changed no proof files" };
  return { commit: record.commit.sha, files, vendor: record.worker?.provider ? { provider: record.worker.provider, model: record.worker.model ?? null } : null };
}

/** The build job's brief line about its frozen contracts. */
export function frozenSpecsBrief(files) {
  return `FROZEN SPECS: ${files.join(", ")}. Write code and proofs only between the \`nomarmy:impl\` and \`nomarmy:end\` lines (put helper lemmas in a hole too); every other line is frozen, and changing one refuses the commit. Replace every stub. Any proof escape hatch in your work (sorry, admit, axiom, assume, {:axiom}, {:verify false}, external_body, extern, ...) also refuses the commit: prove it instead.`;
}
