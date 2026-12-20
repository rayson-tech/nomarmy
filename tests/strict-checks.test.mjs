// Strict checks that can only get stricter, and differential checking for
// refactors: what's found, what's refused, and what can't fool them.
import "./helpers/isolate-global-config.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scanSuppressions, scanCheckerConfig, diffLines, parseDiagnostics, newDiagnostics, strictChecksMode, applyStrictChecks, typeChecksFor, baseChecks } from "../lib/strict-checks.mjs";
import { pythonFunctions, moduleFor, differentialPlan, parseDifferential, applyDifferential, baseCopyPath, differentialCommand } from "../lib/differential.mjs";
import { policyAdmissionProblems } from "../lib/outcome.mjs";
import { policySchema } from "../lib/schema.mjs";

const lines = (...texts) => texts.map((text, i) => ({ line: i + 1, text }));
const OK = { outcome: "WORKER_DONE", commitAllowed: true, reviewRequired: false, reasons: [] };

test("suppressions are found in the language they belong to", () => {
  const ts = scanSuppressions("src/a.ts", lines("// @ts-ignore", "/* eslint-disable */", "x(); // eslint-disable-line no-console", "// @ts-expect-error", "/* istanbul ignore next */", "// biome-ignore lint: x"));
  assert.equal(ts.suppressions.length, 6);
  const py = scanSuppressions("app/a.py", lines("x = f()  # type: ignore[arg-type]", "import os  # noqa: F401", "# pyright: ignore", "# pylint: disable=too-many-args", "if x:  # pragma: no cover", "# ruff: noqa"));
  assert.equal(py.suppressions.length, 6);
  // A Python comment marker in TypeScript, or a TS marker in Python, is just text.
  assert.equal(scanSuppressions("src/a.ts", lines("const tag = 'x'; # noqa")).suppressions.length, 0);
  assert.equal(scanSuppressions("app/a.py", lines("msg = 'use // @ts-ignore sparingly'")).suppressions.length, 0);
  // Unchanged prose that merely mentions a word.
  assert.equal(scanSuppressions("app/a.py", lines("# the type is ignored here")).suppressions.length, 0);
});

test("any in a type position is flagged; any in prose or strings isn't", () => {
  const ts = (t) => scanSuppressions("src/a.ts", lines(t)).anys.length;
  for (const t of ["let x: any = 1", "f(y as any)", "const m: Map<string, any> = new Map()", "function g(a: number, b: any) {}", "const xs: any[] = []", "type F = () => any"]) assert.equal(ts(t), 1, t);
  for (const t of ["// if any, skip it", "const label = 'pick any: one'", "anything(1)", "const company = 2", "/* any */ const x = 1"]) assert.equal(ts(t), 0, t);
  assert.equal(scanSuppressions("src/a.js", lines("let x /* : any */ = 1; const y = z as any")).anys.length, 0, "plain JavaScript has no types to weaken");
  const py = (t) => scanSuppressions("app/a.py", lines(t)).anys.length;
  for (const t of ["def f(x: Any) -> int:", "def f(x) -> Any:", "rows: list[Any] = []", "y = cast(typing.Any, z)"]) assert.equal(py(t), 1, t);
  for (const t of ["# Any value works", "msg = 'Any: here'", "AnyThing = 1"]) assert.equal(py(t), 0, t);
});

test("weakened checker configuration is found; strengthening and other settings aren't", () => {
  const tsconfig = scanCheckerConfig("tsconfig.json", { added: lines('    "strict": false,', '    "noImplicitAny": false', '    "target": "es2022"', '    "exclude": ["src/legacy"]'), removed: [{ text: '"strictNullChecks": true,' }] });
  assert.deepEqual(tsconfig.map((f) => f.text), ['"strict": false,', '"noImplicitAny": false', '"exclude": ["src/legacy"]', 'removed: "strictNullChecks": true,']);
  assert.equal(scanCheckerConfig("tsconfig.json", { added: lines('"strict": true'), removed: [] }).length, 0);
  assert.equal(scanCheckerConfig("ui/eslint.config.mjs", { added: lines("      'no-unused-vars': 'off',", "    ignores: ['dist/**'],"), removed: [] }).length, 2);
  // pyproject.toml: only checker sections count, read from the file's head.
  const head = "[project]\nname = \"x\"\n\n[tool.setuptools.packages.find]\nexclude = [\"tests\"]\n\n[tool.mypy]\nignore_errors = true\n\n[tool.ruff.lint]\nignore = [\"E501\"]\n";
  const found = scanCheckerConfig("pyproject.toml", { added: lines(...head.split("\n")), removed: [] }, { headText: head });
  assert.deepEqual(found.map((f) => f.text), ["[tool.mypy]", "ignore_errors = true", "ignore = [\"E501\"]"].filter((t) => t !== "[tool.mypy]"));
  assert.equal(scanCheckerConfig("mypy.ini", { added: lines("[mypy-legacy.*]", "disallow_untyped_defs = False"), removed: [] }).length, 2);
  assert.equal(scanCheckerConfig("package.json", { added: lines('"strict": false'), removed: [] }).length, 0, "not a checker config file");
});

test("diff lines carry their line numbers", () => {
  const d = diffLines("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,0 +4,2 @@\n+one\n+two\n@@ -9 +11 @@\n-old\n+new\n");
  assert.deepEqual(d.added, [{ line: 4, text: "one" }, { line: 5, text: "two" }, { line: 11, text: "new" }]);
  assert.deepEqual(d.removed, [{ text: "old" }]);
});

test("type checker output: complete runs, and runs that prove nothing", () => {
  const tsc = parseDiagnostics("tsc", "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/b.ts(10,1): error TS7006: Parameter 'x' implicitly has an 'any' type.\n__NOMARMY_EXIT__=2\n", { dir: "lambda/api" });
  assert.equal(tsc.complete, true);
  assert.deepEqual(tsc.diagnostics.map((d) => [d.file, d.code]), [["lambda/api/src/a.ts", "TS2322"], ["lambda/api/src/b.ts", "TS7006"]]);
  assert.deepEqual(parseDiagnostics("tsc", "__NOMARMY_EXIT__=0\n"), { complete: true, diagnostics: [] });
  assert.equal(parseDiagnostics("tsc", "error TS5058: The specified path does not exist: 'tsconfig.json'.\n__NOMARMY_EXIT__=1\n").complete, false);
  assert.equal(parseDiagnostics("tsc", "sh: 1: npx: not found\n__NOMARMY_EXIT__=127\n").complete, false);
  assert.equal(parseDiagnostics("tsc", "src/a.ts(3,7): error TS2322: x\n").complete, false, "no exit mark: it didn't finish");
  const mypy = parseDiagnostics("mypy", "app/a.py:4: error: Function is missing a type annotation  [no-untyped-def]\napp/a.py:9: note: Use \"-> None\"\n__NOMARMY_EXIT__=1\n");
  assert.deepEqual(mypy.diagnostics, [{ file: "app/a.py", code: "no-untyped-def", message: "Function is missing a type annotation" }]);
  assert.equal(parseDiagnostics("mypy", "mypy: error: Cannot find implementation or library stub\n__NOMARMY_EXIT__=2\n").complete, false);
  assert.equal(parseDiagnostics("mypy", "sh: 1: /opt/nomarmy-tools/bin/mypy: not found\n__NOMARMY_EXIT__=127\n").complete, false);
  // mypy exit 1 with nothing parsed is a failure to run, not a clean pass.
  assert.equal(parseDiagnostics("mypy", "something odd\n__NOMARMY_EXIT__=1\n").complete, false);
});

test("only diagnostics the base didn't have are new, wherever their lines moved", () => {
  const d = (file, code, message) => ({ file, code, message });
  const base = [d("a.py", "no-untyped-def", "Function is missing a type annotation"), d("a.py", "arg-type", "Argument 1 has incompatible type")];
  const head = [d("a.py", "no-untyped-def", "Function is missing a type annotation"), d("a.py", "no-untyped-def", "Function is missing a type annotation"), d("a.py", "arg-type", "Argument 1 has incompatible type")];
  assert.deepEqual(newDiagnostics(base, head), [d("a.py", "no-untyped-def", "Function is missing a type annotation")], "one more of the same is one new");
  assert.deepEqual(newDiagnostics(base, base), []);
  assert.deepEqual(newDiagnostics(head, base), [], "fixing errors is never new");
  const moved = parseDiagnostics("mypy", "a.py:40: error: Name \"x\" already defined on line 12  [no-redef]\n__NOMARMY_EXIT__=1\n").diagnostics;
  const was = parseDiagnostics("mypy", "a.py:30: error: Name \"x\" already defined on line 2  [no-redef]\n__NOMARMY_EXIT__=1\n").diagnostics;
  assert.deepEqual(newDiagnostics(was, moved), [], "line numbers inside messages don't make a new error");
});

test("which type checks run, and what the base gets", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-strict-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };
  w("api/package.json", JSON.stringify({ devDependencies: { typescript: "5" } })); w("api/tsconfig.json", "{}"); w("api/src/a.ts", "");
  w("tool/package.json", "{}"); w("tool/tsconfig.json", "{}"); w("tool/b.ts", "");
  w("app/a.py", ""); w("tests/test_a.py", "");
  const { checks, skipped } = typeChecksFor(root, { changedFiles: ["api/src/a.ts", "tool/b.ts", "app/a.py", "tests/test_a.py"], productionFiles: ["api/src/a.ts", "tool/b.ts", "app/a.py"] });
  assert.deepEqual(checks.map((c) => [c.tool, c.dir ?? c.files.join()]), [["tsc", "api"], ["mypy", "app/a.py"]]);
  assert.match(checks[0].command, /cd '\\''api'\\'' && npx --no-install tsc --noEmit --pretty false --strict -p tsconfig.json; echo "__NOMARMY_EXIT__=\$\?"'$/);
  assert.match(checks[1].command, /mypy --python-executable .* --strict .* -- '\\''app\/a.py'\\''/);
  assert.deepEqual(skipped, ["tool: its package doesn't declare typescript"]);
  assert.ok(!checks[1].files.includes("tests/test_a.py"), "tests aren't held to strict typing");
  // The base has no app/a.py: no mypy run there, so every error in it is new.
  fs.rmSync(path.join(root, "app/a.py"));
  assert.deepEqual(baseChecks(root, checks).map((c) => c.tool), ["tsc"]);
});

test("strict-check mode: policy wins, stakes: high can't relax, a job can ask for review", () => {
  assert.equal(strictChecksMode({}), "refuse");
  assert.equal(strictChecksMode({ job: "review" }), "review");
  assert.equal(strictChecksMode({ job: "review", stakes: "high" }), "refuse");
  assert.equal(strictChecksMode({ policy: "off", job: "review" }), "off");
  assert.equal(strictChecksMode({ policy: "refuse", job: "review" }), "refuse");
  assert.match(policyAdmissionProblems({ mode: "implement", verification: "q", strict_checks: "review" }, { strict_checks: "refuse" }).join(), /strict_checks: review can't relax it/);
  assert.match(policyAdmissionProblems({ mode: "implement", verification: "q", strict_checks: "review", stakes: "high" }, {}).join(), /stakes: high job can't relax the strict checks/);
  assert.deepEqual(policyAdmissionProblems({ mode: "implement", verification: "q", strict_checks: "review" }, {}), []);
  assert.equal(policySchema.safeParse({ strict_checks: "review" }).success, true);
  assert.equal(policySchema.safeParse({ strict_checks: "lenient" }).success, false);
});

test("applying the findings: refuse, review, off, flags and checks that didn't run", () => {
  const sup = [{ file: "a.py", line: 3, what: "a type error suppression (type: ignore)", blocks: true, text: "x = 1  # type: ignore" }];
  const refused = applyStrictChecks(OK, { mode: "refuse", suppressions: sup });
  assert.equal(refused.commitAllowed, false);
  assert.match(refused.reasons[0], /^SUPPRESSION ADDED: a.py:3/);
  assert.match(refused.commitBlockedReason, /strict checks: suppression added/);
  const review = applyStrictChecks(OK, { mode: "review", suppressions: sup });
  assert.deepEqual([review.commitAllowed, review.reviewRequired], [true, true]);
  assert.equal(applyStrictChecks(OK, { mode: "off", suppressions: sup }), OK);
  const anyOnly = applyStrictChecks(OK, { mode: "refuse", anys: [{ file: "a.ts", line: 1, text: "let x: any" }] });
  assert.deepEqual([anyOnly.commitAllowed, anyOnly.reviewRequired], [true, true], "a new any flags, never refuses");
  const typed = applyStrictChecks(OK, { mode: "refuse", typeChecks: { results: [{ tool: "tsc", dir: "api", fresh: [{ file: "api/a.ts", code: "TS2322", message: "Type 'string' is not assignable" }] }] } });
  assert.equal(typed.commitAllowed, false);
  assert.match(typed.reasons[0], /^NEW TYPE ERRORS \(tsc in api, strict, not on the base\): api\/a.ts TS2322/);
  const notRun = applyStrictChecks(OK, { mode: "refuse", typeChecks: { results: [{ tool: "mypy", notRun: "mypy exited 127" }], skipped: [] } });
  assert.deepEqual([notRun.commitAllowed, notRun.reviewRequired], [true, false]);
  assert.match(notRun.reasons[0], /^STRICT CHECKS NOT RUN: mypy: mypy exited 127. Nothing was checked there; this is not a pass./);
  const blocked = applyStrictChecks({ ...OK, commitAllowed: false, commitBlockedReason: "verification failed" }, { mode: "refuse", suppressions: sup });
  assert.equal(blocked.commitBlockedReason, "verification failed", "an earlier refusal keeps its reason");
});

// ---------------------------------------------------------------------------
test("Python functions: methods, nested functions, signatures over lines", () => {
  const fns = pythonFunctions("import x\n\ndef a(n: int, m: dict[str, int] = {}) -> int:\n    def inner(z):\n        return z\n    return n\n\nclass P:\n    def m(self, total: int,\n          members: int) -> int:\n        return total\n    async def g(self, x: int) -> int:\n        return x\n\ndef untyped(a, b: int):\n    return a\n\ndef star(*args: int) -> int:\n    return 0\n");
  assert.deepEqual(fns.map((f) => [f.name, f.typed, f.async]), [["a", true, false], ["P.m", true, false], ["P.g", true, true], ["untyped", false, false], ["star", false, false]]);
  assert.match(fns[0].text, /def inner/);
});

test("module names follow packages", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-diff-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "src/shop/pricing"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/shop/__init__.py"), ""); fs.writeFileSync(path.join(root, "src/shop/pricing/__init__.py"), "");
  assert.deepEqual(moduleFor(root, "src/shop/pricing/rules.py"), { root: "src", module: "shop.pricing.rules" });
  assert.deepEqual(moduleFor(root, "lambda/handler.py"), { root: "lambda", module: "handler" });
  assert.deepEqual(moduleFor(root, "top.py"), { root: ".", module: "top" });
});

test("the differential plan compares changed, typed functions both commits have", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-diff-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = "def same(x: int) -> int:\n    return x\n\ndef changed(x: int) -> int:\n    return x + 1\n\ndef loose(x):\n    return x\n\nasync def later(x: int) -> int:\n    return x\n";
  const head = base.replace("return x + 1", "return 1 + x").replace("def loose(x):\n    return x", "def loose(x):\n    return x * 1").replace("async def later(x: int) -> int:\n    return x", "async def later(x: int) -> int:\n    return +x");
  fs.writeFileSync(path.join(root, "m.py"), head); fs.writeFileSync(path.join(root, "new.py"), "def f(x: int) -> int:\n    return x\n");
  const plan = differentialPlan(root, { files: ["m.py", "new.py", "README.md"], readBase: (f) => (f === "m.py" ? base : null) });
  assert.deepEqual(plan.targets.map((t) => t.name), ["changed"]);
  assert.deepEqual(plan.skipped, ["m.py:loose: not every parameter has a type", "m.py:later: async", "new.py: new in this job"]);
  const copy = baseCopyPath("m.py", base);
  assert.match(copy, /^_nomarmy_base_[0-9a-f]{8}_m\.py$/);
  assert.equal(differentialPlan(root, { files: [copy], readBase: () => base }).targets.length, 0, "a base copy is never itself a target");
  const command = differentialCommand(root, plan.targets[0]);
  assert.match(command, /python3 -m crosshair diffbehavior '\\''_nomarmy_base_[0-9a-f]{8}_m\.changed'\\'' '\\''m\.changed'\\''/);
  assert.match(command, /PYTHONDONTWRITEBYTECODE=1/);
  const many = Array.from({ length: 10 }, (_, i) => `def f${i}(x: int) -> int:\n    return x\n`).join("\n");
  fs.writeFileSync(path.join(root, "many.py"), many.replaceAll("return x", "return +x"));
  const capped = differentialPlan(root, { files: ["many.py"], readBase: () => many, maxFunctions: 8 });
  assert.equal(capped.targets.length, 8);
  assert.equal(capped.skipped.length, 2);
});

test("CrossHair's output: the same, a difference with its input, bounded, and nothing", () => {
  assert.deepEqual(parseDifferential("No differences found. (attempted 6 iterations)\nAll paths exhausted, functions are likely the same!\n__NOMARMY_EXIT__=0\n"), { verdict: "same", detail: "every path explored" });
  const diff = parseDifferential("Given: (total=101, members=10),\n  pkg._nomarmy_base_pricing.discount : returns 91\n   pkg.pricing.discount : returns 101\n__NOMARMY_EXIT__=1\n");
  assert.deepEqual(diff, { verdict: "different", input: "total=101, members=10", results: ["pkg._nomarmy_base_pricing.discount : returns 91", "pkg.pricing.discount : returns 101"] });
  assert.match(parseDifferential("No differences found. (attempted 64 iterations)\n__NOMARMY_EXIT__=0\n").detail, /no difference found in 64 iterations; not every path was explored/);
  assert.equal(parseDifferential("Unable to load \"pkg.x\": NotFound: Module 'pkg' was not found\n__NOMARMY_EXIT__=0\n").verdict, "not_run", "a load failure exits 0 but is not a pass");
  assert.equal(parseDifferential("No differences found.\nTraceback (most recent call last):\n__NOMARMY_EXIT__=0\n").verdict, "not_run");
  assert.equal(parseDifferential("All paths exhausted").verdict, "not_run", "no exit mark: it didn't finish");
  assert.equal(parseDifferential("/usr/bin/python3: No module named crosshair\n__NOMARMY_EXIT__=1\n").verdict, "not_run");
});

test("a behavior difference refuses a refactor; sameness and gaps are said plainly", () => {
  const different = applyDifferential(OK, { results: [{ file: "p.py", name: "discount", verdict: "different", input: "total=101, members=10", results: ["base : returns 91", "job : returns 101"] }] });
  assert.equal(different.commitAllowed, false);
  assert.match(different.reasons[0], /^REFACTOR CHANGED BEHAVIOR: p.py:discount given \(total=101, members=10\): base : returns 91 vs job : returns 101/);
  const same = applyDifferential(OK, { results: [{ file: "p.py", name: "a", verdict: "same" }, { file: "p.py", name: "b", verdict: "no_difference", detail: "no difference found in 64 iterations; not every path was explored" }], skipped: ["p.py:c: not every parameter has a type"] });
  assert.equal(same.commitAllowed, true);
  assert.match(same.reasons[0], /^REFACTOR CHECKED against the base with CrossHair: p.py:a the same on every path explored; p.py:b no difference found in 64 iterations/);
  assert.match(same.reasons[1], /^REFACTOR NOT COMPARED: p.py:c: not every parameter has a type/);
  assert.equal(applyDifferential(OK, { results: [], skipped: [] }), OK);
});

// ---------------------------------------------------------------------------
// Whole jobs through the real executor, on a real git repository.
import { createVerificationFlow } from "../lib/verification-flow.mjs";
import { createExecutor } from "../lib/execute.mjs";
import { createGitRecord } from "../lib/git-record.mjs";
import { execHostGitSync } from "../lib/worktree-pointer.mjs";

const gitText = (cwd, args) => execHostGitSync(cwd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
const DONE = "STATUS: done\nTESTS: pass\nNOT_DONE: none\nNOTE: done";
const PRICING = "def discount(total: int, members: int) -> int:\n    if members >= 10 and total > 100:\n        return total - total // 10\n    return total\n\ndef legacy(x):\n    return x\n";

function repo(t, { policy = "", pricing = PRICING } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-strictjob-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, "repo"), jobsRoot = path.join(root, "jobs");
  fs.mkdirSync(path.join(projectDir, "app"), { recursive: true }); fs.mkdirSync(jobsRoot);
  gitText(projectDir, ["init", "-q"]); gitText(projectDir, ["config", "user.email", "t@example.com"]); gitText(projectDir, ["config", "user.name", "T"]);
  fs.writeFileSync(path.join(projectDir, ".nomarmy.yml"), `verification:\n  quick:\n    commands:\n      - pytest\n${policy}`);
  fs.writeFileSync(path.join(projectDir, "app/pricing.py"), pricing);
  gitText(projectDir, ["add", "."]); gitText(projectDir, ["commit", "-qm", "base"]);
  const baseSha = gitText(projectDir, ["rev-parse", "HEAD"]).trim();
  const run = async (cmd, args, options = {}) => {
    const out = execHostGitSync(options.cwd ?? projectDir, args, { ...options, encoding: options.encoding === null ? null : "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return { stdout: options.trim === false || Buffer.isBuffer(out) ? out : out.trim(), stderr: "", exitCode: 0 };
  };
  const git = async (args, cwd = projectDir) => gitText(cwd, args).trim();
  const gitRaw = async (args, cwd = projectDir) => gitText(cwd, args);
  const records = createGitRecord({ run, git, gitRaw });
  const flow = createVerificationFlow({ run, git, projectDir, VERSION: "test", ...records, ensureJobsRoot: () => jobsRoot });
  return { projectDir, jobsRoot, baseSha, run, git, gitRaw, ...records, flow };
}

// A stand-in sandbox: tests pass; "mypy" reports each def without a return
// type; "CrossHair" compares discount() in the base copy and the job's file.
function sandbox({ mypy = true, seen = [] } = {}) {
  return async (context) => {
    if (!context.toolCommands) return { status: "pass", basis: "fixture" };
    seen.push({ tool: context.toolName, cwd: context.cwd, files: fs.readdirSync(path.join(context.cwd, "app")) });
    const toolResults = context.toolCommands.map((command) => {
      if (/crosshair/.test(command)) {
        const copy = fs.readdirSync(path.join(context.cwd, "app")).find((f) => f.startsWith("_nomarmy_base_"));
        if (!copy) return { output: "Unable to load: no base copy\n__NOMARMY_EXIT__=0\n" };
        const head = fs.readFileSync(path.join(context.cwd, "app/pricing.py"), "utf8");
        return { output: head.includes("members > 10")
          ? "Given: (total=101, members=10),\n  app._nomarmy_base.discount : returns 91\n  app.pricing.discount : returns 101\n__NOMARMY_EXIT__=1\n"
          : "No differences found. (attempted 6 iterations)\nAll paths exhausted, functions are likely the same!\n__NOMARMY_EXIT__=0\n" };
      }
      if (!mypy) return { output: "sh: 1: /opt/nomarmy-tools/bin/mypy: not found\n__NOMARMY_EXIT__=127\n" };
      const text = fs.readFileSync(path.join(context.cwd, "app/pricing.py"), "utf8");
      const errors = text.split("\n").map((l, i) => [l, i + 1]).filter(([l]) => /^def /.test(l) && !l.includes("->"))
        .map(([, n]) => `app/pricing.py:${n}: error: Function is missing a type annotation  [no-untyped-def]`);
      return { output: `${errors.join("\n")}\n__NOMARMY_EXIT__=${errors.length ? 1 : 0}\n` };
    });
    return { status: "pass", basis: "fixture", toolResults, toolImage: "fixture" };
  };
}

function strictJob(f, { write, args = {}, box = sandbox(), policy = {} }) {
  f.flow.registerVerificationRunner(box);
  return createExecutor({ ...f, ...f.flow, verificationFlow: f.flow, VERSION: "test", ensureJobsRoot: () => f.jobsRoot, assertRepo: async () => {},
    resolveBase: async () => ({ ref: "main", sha: f.baseSha }), sweepStaleSandboxContainers: async () => {}, repoPolicy: () => policy,
    runOpenClaw: async ({ cwd }) => { const file = path.join(cwd, "app/pricing.py"); fs.writeFileSync(file, write(fs.readFileSync(file, "utf8"))); return { final: DONE, provider: "openai", model: "m" }; },
    execution: {}, budgetState: { budgets: { report: { implement: 256 } } }, buildMetrics: () => ({}), recordedBudgets: () => ({}), resolveReasoningApplied: () => "off",
  }).executeJob({ jobId: `j${Math.random().toString(36).slice(2, 8)}`, task: "x", verification: "quick", autoCorrect: false, ...args });
}
const addFn = (code) => (text) => text + "\n" + code;

test("a new untyped function in a clean file is a new type error: refused", async (t) => {
  const clean = PRICING.replace("\ndef legacy(x):\n    return x\n", "");
  const r = await strictJob(repo(t, { pricing: clean }), { write: addFn("def helper(x):\n    return x\n") });
  assert.equal(r.manifest.commit.created, false);
  const mypy = r.manifest.strictChecks.typeChecks.results[0];
  assert.deepEqual([mypy.baseCount, mypy.headCount, mypy.freshCount, mypy.flaggedCount], [0, 1, 1, 0]);
  assert.ok(r.manifest.issues.some((i) => /^NEW TYPE ERRORS \(mypy, strict, not on the base\): app\/pricing.py no-untyped-def/.test(i)), r.manifest.issues.join("\n"));
});

test("a new untyped function in a file that already had errors commits, flagged; the existing one isn't counted", async (t) => {
  const r = await strictJob(repo(t), { write: addFn("def helper(x):\n    return x\n") });
  assert.deepEqual([r.manifest.commit.created, r.manifest.reviewRequired], [true, true], r.manifest.issues.join("\n"));
  const mypy = r.manifest.strictChecks.typeChecks.results[0];
  assert.deepEqual([mypy.baseCount, mypy.headCount, mypy.freshCount, mypy.flaggedCount], [1, 2, 0, 1]);
  assert.ok(r.manifest.issues.some((i) => /^NEW TYPE ERRORS IN CODE THAT ALREADY HAD SOME \(mypy, strict; flagged, not refused\): app\/pricing.py no-untyped-def/.test(i)), r.manifest.issues.join("\n"));
});

test("a fully typed addition passes the type ratchet and commits", async (t) => {
  const r = await strictJob(repo(t), { write: addFn("def helper(x: int) -> int:\n    return x\n") });
  assert.equal(r.manifest.commit.created, true, r.manifest.issues.join("\n"));
  assert.equal(r.manifest.strictChecks.typeChecks.results[0].freshCount, 0);
  assert.ok(!r.manifest.issues.some((i) => /NEW TYPE ERRORS|SUPPRESSION/.test(i)));
});

test("a new type: ignore is refused; strict_checks: review commits it flagged; policy off ignores it", async (t) => {
  const ignore = (text) => text.replace("return total\n\ndef", "return total  # type: ignore\n\ndef");
  const refused = await strictJob(repo(t), { write: ignore });
  assert.equal(refused.manifest.commit.created, false);
  assert.match(refused.manifest.issues.find((i) => i.startsWith("SUPPRESSION ADDED")), /app\/pricing.py:4 a type error suppression/);
  const review = await strictJob(repo(t), { write: ignore, args: { strictChecks: "review" } });
  assert.deepEqual([review.manifest.commit.created, review.manifest.reviewRequired], [true, true]);
  const off = await strictJob(repo(t), { write: ignore, policy: { strict_checks: "off" } });
  assert.equal(off.manifest.commit.created, true);
  assert.equal(off.manifest.strictChecks, undefined, "policy off: nothing checked, nothing recorded");
  const forced = await strictJob(repo(t), { write: ignore, policy: { strict_checks: "refuse" }, args: { strictChecks: "review" } });
  assert.equal(forced.manifest.commit.created, false, "policy refuse wins over the job's ask");
});

test("a checker that isn't installed is reported as not run, never as a pass", async (t) => {
  const r = await strictJob(repo(t), { write: addFn("def helper(x):\n    return x\n"), box: sandbox({ mypy: false }) });
  assert.equal(r.manifest.commit.created, true);
  assert.ok(r.manifest.issues.some((i) => /^STRICT CHECKS NOT RUN: mypy: mypy exited 127.*this is not a pass/.test(i)), r.manifest.issues.join("\n"));
});

test("a refactor that changes behavior is refused with the input that shows it; its base copies never reach the commit", async (t) => {
  const seen = [];
  const r = await strictJob(repo(t), { write: (text) => text.replace("members >= 10", "members > 10"), args: { refactor: true }, box: sandbox({ seen }) });
  assert.equal(r.manifest.commit.created, false);
  assert.match(r.manifest.issues.find((i) => i.startsWith("REFACTOR CHANGED BEHAVIOR")), /app\/pricing.py:discount given \(total=101, members=10\)/);
  assert.ok(seen.find((s) => s.tool === "differential").files.some((f) => f.startsWith("_nomarmy_base_")), "the base copy was there during the run");
  assert.ok(!fs.readdirSync(path.join(r.manifest.worktree, "app")).some((f) => f.startsWith("_nomarmy_base_")), "and is gone after");
});

test("an equivalent refactor commits, says it was compared, and commits no base copy", async (t) => {
  const r = await strictJob(repo(t), { write: (text) => text.replace("    if members >= 10 and total > 100:\n        return total - total // 10\n", "    if members >= 10:\n        if total > 100:\n            return total - total // 10\n"), args: { refactor: true } });
  assert.equal(r.manifest.commit.created, true, r.manifest.issues.join("\n"));
  assert.ok(r.manifest.issues.some((i) => /^REFACTOR CHECKED against the base with CrossHair: app\/pricing.py:discount the same on every path explored/.test(i)));
  const files = gitText(r.manifest.worktree, ["show", "--name-only", "--format=", "HEAD"]).trim().split("\n");
  assert.deepEqual(files, ["app/pricing.py"]);
  assert.deepEqual(r.manifest.differential.results.map((x) => x.verdict), ["same"]);
});

test("classifyFresh: clean files refuse, files with errors flag, new files follow the files beside them", async () => {
  const { classifyFresh, checkScope } = await import("../lib/strict-checks.mjs");
  const d = (file) => ({ file, code: "x", message: "m" });
  const base = [d("old/dirty.py")];
  const fresh = [d("old/dirty.py"), d("old/clean.py"), d("new.py")];
  const mixed = classifyFresh(fresh, { tool: "mypy", base, changedFiles: ["old/dirty.py", "old/clean.py", "new.py"], addedFiles: ["new.py"] });
  assert.deepEqual([mixed.blocking.map((x) => x.file), mixed.flagged.map((x) => x.file)], [["old/clean.py"], ["old/dirty.py", "new.py"]]);
  const cleanBeside = classifyFresh([d("new.py")], { tool: "mypy", base: [], changedFiles: ["old/clean.py", "new.py"], addedFiles: ["new.py"] });
  assert.deepEqual(cleanBeside.blocking.map((x) => x.file), ["new.py"]);
  // Only new files: tsc compiled the whole project at the base, mypy shows nothing about the repository.
  assert.deepEqual(classifyFresh([d("ui/a.ts")], { tool: "tsc", base: [d("ui/env.ts")], changedFiles: ["ui/a.ts"], addedFiles: ["ui/a.ts"] }).blocking.length, 1);
  assert.deepEqual(classifyFresh([d("a.py")], { tool: "mypy", base: [], changedFiles: ["a.py"], addedFiles: ["a.py"] }).flagged.length, 1);
  assert.deepEqual(checkScope({ tool: "tsc", dir: "ui" }, ["ui/a.ts", "ui/b.css", "api/c.ts", "uix/d.ts"]), ["ui/a.ts"]);
  assert.deepEqual(checkScope({ tool: "tsc", dir: "." }, ["ui/a.ts", "b.py"]), ["ui/a.ts"]);
});

test("switching the type checker off refuses; a lint or coverage exception with its reason is flagged", async () => {
  const { scanSuppressions, applyStrictChecks } = await import("../lib/strict-checks.mjs");
  const lines = (texts) => texts.map((text, i) => ({ line: i + 1, text }));
  const lint = scanSuppressions("lambda/a.py", lines(["import duckdb  # noqa: PLC0415 optional feature dependency", "except Exception as exc:  # noqa: BLE001", "x = 1  # pragma: no cover"])).suppressions;
  const ts = scanSuppressions("ui/a.tsx", lines(["}, [a, b]); // eslint-disable-line react-hooks/exhaustive-deps", "// @ts-expect-error legacy"])).suppressions;
  const ok = { outcome: "committed", commitAllowed: true, reasons: [] };
  const flagged = applyStrictChecks(ok, { mode: "refuse", suppressions: [...lint, ts[0]] });
  assert.deepEqual([flagged.commitAllowed, flagged.reviewRequired], [true, true]);
  assert.match(flagged.reasons.join("\n"), /^LINT OR COVERAGE EXCEPTION ADDED: lambda\/a.py:1 a lint rule switched off \(noqa\)/m);
  const refused = applyStrictChecks(ok, { mode: "refuse", suppressions: [...lint, ...ts, ...scanSuppressions("a.py", lines(["y = f()  # type: ignore[arg-type]"])).suppressions] });
  assert.equal(refused.commitAllowed, false);
  assert.match(refused.reasons[0], /^SUPPRESSION ADDED: ui\/a.tsx:2 a TypeScript error suppression.*a.py:1 a type error suppression/);
});
