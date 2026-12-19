// Later jobs use the operator's promises and the worker's import graph.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import { createVerificationRunner } from "./verify.mjs";
import { acceptanceEvidence } from "./acceptance-result.mjs";
import { loadContracts, contractDisplayPath } from "./acceptance.mjs";
import { toPosix } from "./path-utils.mjs";

const MAX_DEPTH = 8;
const MAX_FILES = 2000;

// Ignore comments and unrelated strings. Keep literal import/require operands;
// no module is evaluated while building this graph.
function imports(source) {
  const tokens = source.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/g) ?? [];
  const result = [];
  const literal = token => token && /^["']/.test(token) ? token.slice(1, -1) : null;
  const clean = tokens.filter(t => !t.startsWith("//") && !t.startsWith("/*"));
  for (let i = 0; i < clean.length; i++) {
    const token = clean[i];
    let specifier = null;
    if ((token === "import" || token === "require") && clean[i + 1] === "(" && clean[i + 3] === ")") {
      specifier = literal(clean[i + 2]);
    } else if (token === "import") {
      specifier = literal(clean[i + 1]);
      if (!specifier) {
        for (let j = i + 1; j < clean.length && ![";", "import", "export"].includes(clean[j]); j++) {
          if (clean[j] === "from") { specifier = literal(clean[j + 1]); break; }
        }
      }
    } else if (token === "export") {
      for (let j = i + 1; j < clean.length && ![";", "import", "export"].includes(clean[j]); j++) {
        if (clean[j] === "from") { specifier = literal(clean[j + 1]); break; }
      }
    }
    if (specifier?.startsWith("./") || specifier?.startsWith("../")) result.push(specifier);
  }
  return result;
}

/** Bounds are shared across criteria. An incomplete traversal is conservatively affected. */
export function affectedContracts({ contracts, worktree, changedFiles }) {
  const root = path.resolve(worktree);
  const changed = new Set(changedFiles.map(file => path.resolve(root, file)));
  const cache = new Map();
  const hits = new Set();
  const inside = file => file === root || (!path.relative(root, file).startsWith(".." + path.sep) && path.relative(root, file) !== ".." && !path.isAbsolute(path.relative(root, file)));
  const resolve = (file, specifier) => {
    const base = path.resolve(path.dirname(file), specifier);
    const candidates = [base, ...[".mjs", ".js", ".cjs"].map(ext => base + ext), ...["index.mjs", "index.js", "index.cjs"].map(name => path.join(base, name))];
    for (const candidate of candidates) {
      if (!inside(candidate)) continue;
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* try fallbacks */ }
      // Deleted imports still connect their test to the change.
      if (changed.has(candidate)) return candidate;
    }
    return null;
  };
  const reachesChange = start => {
    const queue = [[path.resolve(root, start), 0]], visited = new Set();
    let incomplete = false;
    for (let index = 0; index < queue.length; index++) {
      const [file, depth] = queue[index];
      if (changed.has(file)) return true;
      if (visited.has(file) || !inside(file)) continue;
      visited.add(file);
      if (!cache.has(file)) {
        if (cache.size >= MAX_FILES) { hits.add("files"); incomplete = true; continue; }
        let source = "";
        try { source = fs.readFileSync(file, "utf8"); } catch { /* a missing reference is checked when affected */ }
        cache.set(file, imports(source).map(specifier => resolve(file, specifier)).filter(Boolean));
      }
      const next = cache.get(file).filter(dependency => !visited.has(dependency));
      if (depth >= MAX_DEPTH && next.length) { hits.add("depth"); incomplete = true; continue; }
      queue.push(...next.map(dependency => [dependency, depth + 1]));
    }
    return incomplete;
  };
  const selected = changed.size ? contracts.map(contract => ({
    ...contract,
    criteria: contract.criteria.filter(criterion => criterion.status !== "retired"
      && criterion.proven_by.some(ref => ("file" in ref && reachesChange(ref.file)) || ("proof" in ref && changed.has(path.resolve(root, ref.proof))))),
  })).filter(contract => contract.criteria.length) : [];
  return { contracts: selected, ...(hits.size ? { bounded: { depth: MAX_DEPTH, files: MAX_FILES, hit: [...hits].sort() } } : {}) };
}

/** Snapshot operator contracts outside the worker tree and check inside verification's sandbox. */
export async function runContractChecks({ contracts, worktree, projectDir, jobDir, jobId,
  timeoutMs, verify = createVerificationRunner({ hostProjectDir: projectDir,
    ...(timeoutMs === undefined ? {} : { commandTimeoutMs: timeoutMs, overallTimeoutMs: timeoutMs }) }) }) {
  const directory = fs.mkdtempSync(path.join(jobDir ?? os.tmpdir(), "acceptance-contracts-"));
  try {
    fs.chmodSync(directory, 0o755);
    contracts.forEach(({ file, ...contract }, index) => {
      fs.writeFileSync(path.join(directory, `${index}.yml`), JSON.stringify(contract), { mode: 0o644 });
    });
    const checked = acceptanceEvidence(await verify({ cwd: worktree, jobId,
      profile: "acceptance-contracts", acceptanceContractsDir: directory }));
    // The checker reports mount-relative paths. Match by snapshot filename, not
    // criterion IDs (IDs need only be unique within each contract).
    if (checked.contracts.length !== contracts.length) throw new Error("incomplete acceptance result");
    return contracts.map((contract, index) => {
      const result = checked.contracts.find(entry => typeof entry.file === "string" && path.posix.basename(entry.file) === `${index}.yml`);
      if (!result || JSON.stringify(result.criteria.map(c => c.id)) !== JSON.stringify(contract.criteria.map(c => c.id))) {
        throw new Error("incomplete acceptance result");
      }
      return { file: contract.file, results: result.criteria };
    });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

/** No contracts or affected criteria means no sandbox run. */
/** `contracts` are the operator's at the job's base commit; without them, the working tree's. */
export async function checkJobContracts({ projectDir, worktree, changedFiles, timeoutMs, jobDir, jobId, verify, run = runContractChecks, contracts = loadContracts(projectDir) }) {
  const impact = affectedContracts({ contracts, worktree, changedFiles });
  const criteria = impact.contracts.flatMap(contract => contract.criteria.map(({ id, text }) => ({
    id, text, file: contractDisplayPath(projectDir, contract.file),
  })));
  const record = { affected: criteria.map(criterion => criterion.id), broken: [], ...(impact.bounded ? { bounded: impact.bounded } : {}) };
  if (!criteria.length) return { record, criteria, issues: [] };
  let checked;
  try { checked = await run({ contracts: impact.contracts, worktree, projectDir, timeoutMs, jobDir, jobId, verify }); }
  catch (error) {
    // A check that couldn't run proves nothing either way. It still forces
    // review, but it isn't a broken promise: one line per contract file, with
    // the reason, instead of a CONTRACT BROKEN line per criterion.
    record.unchecked = impact.contracts.map(contract => ({
      file: contractDisplayPath(projectDir, contract.file), ids: contract.criteria.map(criterion => criterion.id), reason: error.message,
    }));
    const issues = record.unchecked.map(({ file, ids, reason }) =>
      `CONTRACT NOT CHECKED: ${ids.join(", ")} (${file}): couldn't run: ${reason}. Nothing is known about these promises; check them by hand or rerun.`);
    return { record, criteria, issues };
  }
  for (const contract of checked) {
    for (const result of contract.results) {
      if (result.status === "broken" || result.status === "missing") record.broken.push({
        id: result.id, file: contractDisplayPath(projectDir, contract.file), failures: result.failures,
      });
    }
  }
  const issues = record.broken.map(({ id, file, failures }) =>
    `CONTRACT BROKEN: ${id} (${file}): ${failures.map(ref => ref.file ? `${ref.file}: ${ref.test}` : ref.proof ? `${ref.proof} (${ref.command})` : ref.command ?? ref.detail).join("; ")}`);
  return { record, criteria, issues };
}

/** Trigger on both sides of every change, independent of test classification. */
export function touchesAcceptance(nameStatus) {
  return nameStatus.some(entry => [entry.path, entry.oldPath].some(file =>
    typeof file === "string" && /^acceptance\//i.test(file.replaceAll("\\", "/").replace(/^\.\//, ""))));
}

/** Compare the loader's complete declarations without executing either side's proofs.
 * Git supplies the base tree, never the operator's possibly modified worktree.
 * Accumulate failures and findings before reporting, including unexpected errors.
 */
export async function changedContractWeakening({ worktree, baseSha, nameStatus = [], gitRaw, load = loadContracts }) {
  const weakened = [], errors = [];
  let files = [], directory;
  const fail = error => {
    let message = toPosix(error.message ?? String(error));
    for (const root of [directory, worktree].filter(Boolean).map(toPosix).sort((a, b) => b.length - a.length)) {
      message = message.replaceAll(`${root.replace(/\/$/, "")}/`, "");
    }
    errors.push(message);
  };
  try {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "acceptance-base-"));
    const paths = (await gitRaw(["ls-tree", "-r", "--name-only", "-z", baseSha], worktree)).split("\0").filter(Boolean);
    for (const file of paths.filter(file => /^acceptance\//i.test(file))) {
      try {
        const target = path.resolve(directory, file);
        if (!target.startsWith(directory + path.sep)) throw new Error("invalid base contract path");
        const source = await gitRaw(["show", `${baseSha}:${file}`], worktree);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, source);
      } catch (error) { fail(error); }
    }
    const before = load(directory, { onError: fail });
    const after = load(worktree, { onError: fail });
    const changed = new Set(nameStatus.map(entry => entry.path));
    files = after.map(contract => contractDisplayPath(worktree, contract.file)).filter(file => changed.has(file));
    const index = new Map();
    for (const contract of after) {
      for (const criterion of contract.criteria) {
        if (index.has(criterion.id)) fail(new Error(`duplicate criterion ${criterion.id}`));
        else index.set(criterion.id, criterion);
      }
    }
    const normalizedText = text => text.trim().replace(/\s+/g, " ");
    const rank = { met: 3, unproven: 2, broken: 1, missing: 1, retired: 0 };
    for (const contract of before) {
      for (const criterion of contract.criteria) {
        const changes = [];
        try {
          const next = index.get(criterion.id);
          if (!next) changes.push("criterion removed");
          else {
            if (normalizedText(criterion.text) !== normalizedText(next.text)) {
              changes.push(`text changed from ${JSON.stringify(criterion.text)} to ${JSON.stringify(next.text)}`);
            }
            if (criterion.security === true && next.security !== true) changes.push("security protection removed");
            if (rank[next.status] < rank[criterion.status]) changes.push(`${criterion.status} status changed to ${next.status}`);
            if (criterion.proven_by.some(ref => !next.proven_by.some(value => isDeepStrictEqual(ref, value)))) changes.push("proofs removed");
          }
        } catch (error) { fail(error); }
        if (changes.length) weakened.push({ id: criterion.id, file: contractDisplayPath(directory, contract.file), changes });
      }
    }
  } catch (error) { fail(error); }
  finally {
    if (directory) {
      try { fs.rmSync(directory, { recursive: true, force: true }); }
      catch (error) { fail(error); }
    }
  }
  const issues = weakened.map(({ id, file, changes }) =>
    `CONTRACT WEAKENED: ${id} (${file}): ${changes.join("; ")}`);
  if (errors.length) issues.push(`CONTRACT CHECK ERROR: ${errors.join("; ")}`);
  return { weakened, issues, files };
}
