import { execHostGitSync, registeredWorktree } from "./worktree-pointer.mjs";
import { assertWorktreePath, removeWorktreeEntry } from "./worktree-write.mjs";
// nomArmy's sandbox images, composed from the harnesses a repo matches.
//
// The base sandbox has python3/pip and Node, but not a repo's own packages
// (boto3, pandas, a lockfile's dependencies) or other toolchains (Go, Rust),
// and it can't: those are repo-specific. So each repo gets one image built
// from a shared base plus a layer per matching harness (harnesses/, loaded
// by lib/harnesses.mjs): toolchains first, so Podman's layer cache shares
// them across repos, then Python, then Node, then declarative harnesses,
// respecting each harness's `after`. A Go backend with a Node frontend gets
// both.
//
// Images are built lazily, on first use, and tagged by a hash of the
// Dockerfile and every file copied into it, so a lockfile change rebuilds
// once and is cached from then on. The build needs network to fetch
// packages; that happens once, on the HOST, via `podman build`. The
// containers jobs and verification run in still get --network none: install
// at build time, which has network, never at run time, which doesn't.
import crypto from "node:crypto";
import { requirementsInputs, validatePythonProject } from "./registry-python.mjs";
import { readRegistrySecrets, hasRegistryDeclarations, assertNoRegistryCopies, registryInstallRun } from "./registry-secrets.mjs";
import { parse as parseYaml } from "yaml";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_ROOT, loadHarnesses, matchHarnesses } from "./harnesses.mjs";
import { execFileSync } from "node:child_process";
import { toPosix } from "./path-utils.mjs";

// The Node base every sandbox image starts from, read from docker/Dockerfile
// so there's one place to change it (and Dependabot's bumps reach the
// generated Python and Node dependency images too, which it can't see).
const FALLBACK_BASE = "node:26-bookworm-slim";
export function baseImage(dockerfile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docker", "Dockerfile")) {
  try {
    const m = /^FROM\s+(\S+)/m.exec(fs.readFileSync(dockerfile, "utf8"));
    return m ? m[1] : FALLBACK_BASE;
  } catch { return FALLBACK_BASE; }
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
// lib/ and docker/ are always siblings, whether running from the dev
// checkout or the installed copy under ~/.local/share/nomarmy-local-worker
// (installMcpCopy copies both) -- resolving relative to this file's own
// location works in either case with no extra configuration.
const DOCKER_DIR = path.join(HERE, "..", "docker");

/** Legacy standalone toolchain builders; resolution uses composed harnesses. */
export const LANGUAGE_IMAGES = Object.freeze({
  go: { image: "openclaw-nomarmy-coder-go:bookworm", dockerfile: "Dockerfile.go", markers: ["go.mod"] },
  rust: { image: "openclaw-nomarmy-coder-rust:bookworm", dockerfile: "Dockerfile.rust", markers: ["Cargo.toml"] },
});

/**
 * Extra PATH entries a language's image needs for OpenClaw's own `exec` tool
 * to find that toolchain -- verified live: `podman exec` on a freshly built
 * Go image resolves `go` fine (the image's own baked ENV PATH includes it),
 * but the SAME container driven through `openclaw agent exec` reported
 * "go: not found" until `tools.exec.pathPrepend` carried these paths
 * explicitly. OpenClaw's exec tool does not inherit a sandbox image's own
 * ENV PATH on its own; this is the config knob that closes that gap. Paths
 * match each Dockerfile's own ENV lines (Dockerfile.go's GOPATH=/home/node/go,
 * Dockerfile.rust's CARGO_HOME=/home/node/.cargo). Python project managers use /deps/python/.venv/bin; requirements-only
 * repos retain their system pip entry points.
 */
// Where a Node repo's installed packages live in its dependency image
// (nodeDependencyFiles below). /node_modules links here: Node's resolver,
// TypeScript's and `npm run`'s PATH all search parent folders up to /, so
// /workspace resolves packages from it without touching the worktree.
export const NODE_DEPS_ROOT = "/deps";
export const NODE_DEPS_DIR = `${NODE_DEPS_ROOT}/node_modules`;
export const NODE_DEPS_BIN = `${NODE_DEPS_DIR}/.bin`;
// npm inside a sandbox: its cache in /tmp, never the worktree, and no
// update check. With the cache resolving relative to the working directory,
// `cd lambda/x && npx tsc` left lambda/x/.npm/_update-notifier-last-checked
// in a real Senti commit. Environment variables beat any .npmrc.
export const SANDBOX_NPM_ENV = Object.freeze({
  NPM_CONFIG_CACHE: "/tmp/.npm", npm_config_cache: "/tmp/.npm",
  NPM_CONFIG_UPDATE_NOTIFIER: "false", npm_config_update_notifier: "false",
});

export const EXEC_PATH_PREPEND = Object.freeze({
  go: ["/usr/local/go/bin", "/home/node/go/bin"],
  rust: ["/home/node/.cargo/bin"],
  python: ["/deps/python/.venv/bin"],
  node: [NODE_DEPS_BIN],
  "python+node": [NODE_DEPS_BIN],
});

/**
 * Which requirements file(s) a Python repo's sandbox image should install:
 * `.nomarmy.yml`'s `environment.python.requirements` if declared (a repo
 * with several requirements files -- app, dev, a sub-package's own -- has no
 * single conventional name this could guess), otherwise bare
 * `requirements.txt` if no higher-priority root project manager applies.
 * Project manifests are handled separately by the composed Python layer;
 * they must never be passed to the legacy pip -r builders.
 */
export function pythonRequirementsFor(cwd, config) {
  const declared = config?.environment?.python?.requirements;
  if (Array.isArray(declared) && declared.length > 0) {
    declared.forEach(source => assertRepositorySource(cwd, source, true));
    return declared;
  }
  if (pythonProjectManager(cwd)) return [];
  return cwd && fs.existsSync(path.join(cwd, "requirements.txt")) ? ["requirements.txt"] : [];
}

/** Root manager precedence; explicit requirements are resolved by the caller. */
function pythonProjectManager(cwd) {
  if (!cwd || typeof cwd !== "string" || !fs.existsSync(cwd)) return null;
  if (repositoryFile(cwd, "uv.lock")) return "uv";
  const manifest = repositoryFile(cwd, "pyproject.toml")
    ? fs.readFileSync(path.join(cwd, "pyproject.toml"), "utf8") : "";
  if (repositoryFile(cwd, "poetry.lock") || /^\s*\[tool\.poetry\]\s*(?:#.*)?$/m.test(manifest)) return "poetry";
  return /^\s*\[project\]\s*(?:#.*)?$/m.test(manifest) ? "pyproject" : null;
}

function pythonProjectLayer(cwd, manager, files, secrets = []) {
  const credentialed = secrets.some(secret => secret.ecosystem === "pip");
  if (credentialed && manager === "poetry") {
    throw new Error("registries: poetry installs can't be made build-free; use uv, or wheels via pip");
  }
  if (credentialed) validatePythonProject(cwd, manager);
  for (const source of ["pyproject.toml", ...(manager === "uv" ? ["uv.lock"] : manager === "poetry" ? ["poetry.lock"] : [])]) {
    if (repositoryFile(cwd, source)) files.push({ source: toPosix(source), destination: toPosix(`py/${source}`) });
  }
  // Parse TOML with Python 3.11's standard library, not shell interpolation or
  // an approximation of dependency strings. Never install the project itself.
  const readProject = 'import tomllib; d=tomllib.load(open("pyproject.toml", "rb")); ';
  let install;
  if (manager === "uv") {
    install = credentialed ? "uv sync --frozen --no-install-project --all-groups --no-build" : "pip3 install --no-cache-dir --break-system-packages uv && uv sync --frozen --no-install-project --all-groups";
  } else if (manager === "poetry") {
    const dev = readProject + 'p=d.get("tool", {}).get("poetry", {}); print("--with dev" if "dev" in p.get("group", {}) else "")';
    install = `pip3 install --no-cache-dir --break-system-packages poetry && poetry install --no-root --no-interaction $(python3 -c ${shellQuote(dev)})`;
  } else {
    const deps = readProject + 'import subprocess; p=d.get("project", {}); extras=p.get("optional-dependencies", {}); deps=p.get("dependencies", []) + [dep for name in ("test", "tests", "dev") for dep in extras.get(name, [])]; subprocess.check_call(["/deps/python/.venv/bin/python", "-m", "pip", "install", "--no-cache-dir", ' + (credentialed ? '"--only-binary=:all:", ' : '') + '"--", *deps]) if deps else None';
    install = `python3 -c ${shellQuote(deps)}`;
  }
  return `COPY py/ /deps/python/
ENV UV_PROJECT_ENVIRONMENT=/deps/python/.venv
ENV POETRY_VIRTUALENVS_CREATE=false
${credentialed ? "RUN python3 -m venv /deps/python/.venv\n" + (manager === "uv" ? "RUN pip3 install --no-cache-dir --break-system-packages --only-binary=:all: --index-url https://pypi.org/simple uv==0.8.22\n" : "") : ""}${registryInstallRun(`cd /deps/python && (${credentialed ? "" : "python3 -m venv /deps/python/.venv && "}${manager === "poetry" ? "export VIRTUAL_ENV=/deps/python/.venv && " : ""}${install} || touch .nomarmy-${manager}-install-failed)`, "pip", secrets)}
RUN chown -R node:node /deps/python`;
}

const NODE_LOCKS = ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json"];

/** Resolve workspace globs against real directories, never following symlinks. */
function workspaceMembers(root, patterns) {
  if (!patterns.length) return [];
  const regex = (glob) => {
    let out = "";
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i];
      if (c === "*" && glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; out += "(?:.*/)?"; }
        else out += ".*";
      } else if (c === "*") out += "[^/]*";
      else if (c === "?") out += "[^/]";
      else if (c === "{") out += "(?:";
      else if (c === "}") out += ")";
      else if (c === ",") out += "|";
      else out += c.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    }
    return new RegExp("^" + out + "$");
  };
  const globs = patterns.filter((p) => typeof p === "string").map((p) => ({
    exclude: p.startsWith("!"), re: regex(p.replace(/^!/, "").replace(/^\.\//, "").replace(/\/$/, "")),
  }));
  const members = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
      const rel = dir ? dir + "/" + e.name : e.name;
      if (globs.some((g) => !g.exclude && g.re.test(rel)) &&
          !globs.some((g) => g.exclude && g.re.test(rel)) &&
          fs.existsSync(path.join(root, rel, "package.json"))) members.push(rel);
      walk(rel);
    }
  };
  walk("");
  return members;
}

function nodePackageAt(cwd, dir) {
  const at = (f) => path.join(cwd, dir, f), rel = (f) => (dir === "." ? f : dir + "/" + f);
  if (!fs.existsSync(at("package.json"))) return { files: [], reason: "no package.json" };
  const lock = NODE_LOCKS.find((f) => fs.existsSync(at(f)));
  if (!lock) return { files: [], reason: "no package-lock.json" };
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(at("package.json"), "utf8")); }
  catch { return { files: [], reason: "package.json doesn't parse" }; }
  const manager = lock === "pnpm-lock.yaml" ? "pnpm" : lock === "yarn.lock"
    ? (fs.existsSync(at(".yarnrc.yml")) || /^__metadata:/m.test(fs.readFileSync(at(lock), "utf8")) ? "yarn-berry" : "yarn")
    : lock.startsWith("bun.") ? "bun" : "npm";
  const files = [rel("package.json"), rel(lock)];
  let patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
  const workspace = Boolean(pkg.workspaces) || fs.existsSync(at("pnpm-workspace.yaml"));
  if (fs.existsSync(at("pnpm-workspace.yaml"))) {
    files.push(rel("pnpm-workspace.yaml"));
    patterns = parseYaml(fs.readFileSync(at("pnpm-workspace.yaml"), "utf8"))?.packages ?? [];
  }
  if (fs.existsSync(at(".yarnrc.yml"))) files.push(rel(".yarnrc.yml"));
  const members = workspaceMembers(at("."), Array.isArray(patterns) ? patterns : []).map(rel);
  files.push(...members.map((m) => m + "/package.json"));
  return { files, manager, workspace, members, yarnFallback: !pkg.packageManager && manager.startsWith("yarn") ? (manager === "yarn" ? "1" : "stable") : null, reason: null };
}

// Every directory holding a supported lockfile: git's tracked files when this is
// a checkout (which skips node_modules and anything ignored), else a
// shallow walk.
function lockfileDirs(cwd) {
  const isLock = (f) => NODE_LOCKS.includes(path.posix.basename(f)) && !/(^|\/)node_modules\//.test(f);
  let files = null;
  try {
    files = execHostGitSync(cwd, ["ls-files", "-z", "--", ...NODE_LOCKS.map((name) => "*" + name)], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean);
  } catch (error) { if (error.message.includes("worktree Git pointer integrity failure")) throw error; /* not a checkout */ }
  if (files === null) {
    files = [];
    const walk = (dir, depth) => {
      let entries = [];
      try { entries = fs.readdirSync(path.join(cwd, dir), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const rel = dir === "." ? e.name : `${dir}/${e.name}`;
        if (e.isDirectory()) { if (depth < 4 && e.name !== "node_modules" && !e.name.startsWith(".")) walk(rel, depth + 1); }
        else files.push(rel);
      }
    };
    walk(".", 0);
  }
  return [...new Set(files.filter(isLock).map((f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ".")))].sort();
}

/**
 * A Node repo's lockfile installs: { files, packages, skipped, reason }.
 * The sandbox has no network, so without this every JS/TS repo's tsc and
 * tests failed on their first import (a real Senti review). Every package
 * with its own npm lockfile is installed, not just the root: a frontend in
 * ui/ and backends under lambda/, each with its own lockfile and no npm
 * workspaces, is a common layout, and installing only the root left
 * `cd ui && tsc` failing on every file (the same review, one step later).
 *
 * `packages` are the directories ("." for the root) that will install;
 * `files` their package.json and lockfile paths; `skipped` those that
 * won't, each with its reason. Workspace members share their root install.
 * `installs` selects each root's manager; `links` includes workspace members.
 * `environment.node.install: false` turns it off.
 */
export function nodeDependencyFiles(cwd, config) {
  const none = (reason) => ({ files: [], packages: [], skipped: [], reason });
  if (!cwd) return none("no package.json");
  if (config?.environment?.node?.install === false) return none("environment.node.install is false");
  const dirs = lockfileDirs(cwd);
  if (!dirs.includes(".")) dirs.unshift(".");
  const packages = [], skipped = [], files = [], installs = [], links = [];
  const covered = new Set();
  for (const dir of dirs) {
    if (covered.has(dir)) continue;
    try {
      // Operator checkouts may use a symlink spelling. Worker roots may not.
      const root = registeredWorktree(cwd) ? cwd : fs.realpathSync(cwd);
      assertWorktreePath(root, path.join(root, dir, "package.json"), { allowMissing: true });
    }
    catch (error) {
      if (error.code === "ENOENT" || error.message.startsWith("refusing missing parent")) continue;
      if (!error.message.includes("symlinked parent")) throw new Error("sandbox dependency source must be a repository-contained regular file (no absolute or escaping paths)");
      skipped.push({ dir, reason: error.message }); continue;
    }
    const found = nodePackageAt(cwd, dir);
    if (found.files.length) {
      packages.push(dir); files.push(...found.files);
      installs.push({ dir, manager: found.manager, yarnFallback: found.yarnFallback });
      links.push(...(dir !== "." || found.workspace ? [dir] : []), ...found.members);
      for (const member of found.members) covered.add(member);
    }
    else if (dir !== "." || fs.existsSync(path.join(cwd, "package.json"))) skipped.push({ dir, reason: found.reason });
  }
  const reason = packages.length ? null : (skipped[0]?.reason ?? "no package.json");
  return { files: [...new Set(files)], packages, skipped, reason, installs, links: [...new Set(links)] };
}

/**
 * Give each non-root package and workspace root/member a node_modules that resolves to
 * its install in the dependency image: a symlink to /deps/<dir>/node_modules,
 * dangling on the host, valid in the sandbox (both mount the worktree at
 * /workspace). Node and TypeScript look for node_modules beside the package
 * first, and /node_modules only covers the root. Never replaces a
 * node_modules that's already there; nomArmy never commits these (see
 * isRuntimeJunk in mcp/server.mjs). Returns the links it made.
 */
export function linkNodePackages(worktree, config, { env = process.env, depsRoot = null } = {}) {
  // depsRoot: a host copy of the image's /deps (hostDepsRoot below), for workers whose tools run on this machine.
  if (env.NOMARMY_AGENT_IMAGE && !depsRoot) return []; // someone else's image: /deps may not exist
  const root = depsRoot ?? NODE_DEPS_ROOT;
  const made = [];
  const dirs = [...(nodeDependencyFiles(worktree, config).links ?? [])];
  // In the sandbox /node_modules covers the root package; the host has no such link.
  if (depsRoot && !dirs.includes(".") && fs.existsSync(path.join(worktree, "package.json"))) dirs.unshift(".");
  for (const dir of dirs) {
    const link = path.join(worktree, dir, "node_modules");
    try { assertWorktreePath(worktree, link, { allowMissing: true }); } catch { continue; }
    try { fs.lstatSync(link); continue; } catch { /* nothing there yet */ }
    try { fs.symlinkSync(dir === "." ? `${root}/node_modules` : `${root}/${dir}/node_modules`, link, "dir"); made.push(dir === "." ? "node_modules" : `${dir}/node_modules`); } catch { /* best-effort */ }
  }
  return made;
}

const DEPS_IMAGE = /^(?:localhost\/)?(openclaw-nomarmy-coder-deps-[0-9a-f]{8}:bookworm)$/;
// A copy is about 350 MB for a mid-sized repo; one no job used for this long goes.
export const HOST_DEPS_MAX_IDLE_MS = 7 * 24 * 3600000;

/** Whether this host can use a dependency image's packages directly: Linux only. */
export function hostDepsSupported(platform = process.platform) { return platform === "linux"; }

/**
 * A copy of a dependency image's /deps on this machine, for workers whose
 * tools run on the host (claude-cli with allow_host_tools). linkNodePackages
 * points node_modules at /deps, which exists only inside the sandbox, so on
 * the host every import failed: a Base's Claude builders could not load a
 * single package or run tsc, reported partial, and nothing was committed.
 * Linux only: the image's packages, native ones included, were installed for
 * Linux on this machine's CPU architecture (a native addon can still fail if
 * the host's Node differs from the image's). Copied once per image tag (the
 * tag already hashes the dependency files) into cacheRoot/<tag>/deps; returns
 * that directory, or null when there is no dependency image or the host
 * can't use it. `run(cmd, args)` returns stdout, or a promise of
 * { stdout } (lib/process.mjs), so the copy doesn't block the MCP server.
 */
export async function hostDepsRoot(image, cacheRoot, { run = defaultRun, platform = process.platform, now = Date.now() } = {}) {
  const tag = typeof image === "string" ? image.match(DEPS_IMAGE)?.[1] : null;
  if (!hostDepsSupported(platform) || !tag) return null;
  const stdout = async (cmd, args) => { const out = await run(cmd, args); return typeof out === "string" ? out : String(out?.stdout ?? ""); };
  const target = path.join(cacheRoot, tag.replace(":", "-"));
  const complete = path.join(target, ".complete");
  sweepHostDeps(cacheRoot, { keep: target, now });
  if (fs.existsSync(complete)) {
    try { fs.utimesSync(complete, new Date(now), new Date(now)); } catch { /* best-effort: only ages the copy */ }
    return path.join(target, "deps");
  }
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(cacheRoot, ".staging-"));
  let container = null;
  try {
    container = (await stdout("podman", ["create", "--network=none", tag, "/bin/true"])).trim();
    await stdout("podman", ["cp", `${container}:${NODE_DEPS_ROOT}`, path.join(staging, "deps")]);
    fs.writeFileSync(path.join(staging, ".complete"), `${tag}\n`);
    // A copy that died part-way has no .complete; clear it so this one can land.
    if (fs.existsSync(target) && !fs.existsSync(complete)) fs.rmSync(target, { recursive: true, force: true });
    try { fs.renameSync(staging, target); }
    catch (error) { if (!fs.existsSync(complete)) throw error; } // a parallel job finished first
    return path.join(target, "deps");
  } finally {
    if (container) { try { await stdout("podman", ["rm", "-f", container]); } catch { /* best-effort */ } }
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Removes host copies no job used for HOST_DEPS_MAX_IDLE_MS (a copy's
 * .complete is touched on each use), and staging folders a crash left
 * behind, never `keep`. Returns the names removed.
 */
export function sweepHostDeps(cacheRoot, { keep = null, now = Date.now(), maxIdleMs = HOST_DEPS_MAX_IDLE_MS } = {}) {
  let names = [];
  try { names = fs.readdirSync(cacheRoot); } catch { return []; }
  const removed = [];
  for (const name of names) {
    const dir = path.join(cacheRoot, name);
    if (dir === keep) continue;
    let used;
    try { used = fs.statSync(name.startsWith(".staging-") ? dir : path.join(dir, ".complete")).mtimeMs; } catch { used = 0; }
    if (now - used < maxIdleMs) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); removed.push(name); } catch { /* in use or gone */ }
  }
  return removed;
}

/**
 * Point node_modules links made for a host-tools worker (into depsRoot) back
 * at /deps, so independent verification, which runs in the sandbox, resolves
 * them. Leaves every other link and directory alone; returns the links it re-made.
 */
export function restoreSandboxLinks(worktree, config, depsRoot) {
  for (const dir of new Set([".", ...(nodeDependencyFiles(worktree, config).links ?? [])])) {
    const link = path.join(worktree, dir, "node_modules");
    let target;
    // The link itself points outside the worktree by design; check the directory holding it.
    try { if (dir !== ".") assertWorktreePath(worktree, path.join(worktree, dir)); if (!fs.lstatSync(link).isSymbolicLink()) continue; target = fs.readlinkSync(link); } catch { continue; }
    if (target === depsRoot || target.startsWith(`${depsRoot}/`)) fs.unlinkSync(link);
  }
  return linkNodePackages(worktree, config);
}

/** Which of LANGUAGE_IMAGES' languages this worktree root looks like, or
 * "python" if it declares/has installable Python dependencies, or null for
 * anything else (including Node, which uses the default image and needs no
 * detection at all). `config` is the already-loaded, already-validated
 * .nomarmy.yml (or null) -- this never loads or parses it itself. */
export function detectPrimaryLanguage(cwd, config = null) {
  if (!cwd || typeof cwd !== "string") return null;
  for (const [lang, spec] of Object.entries(LANGUAGE_IMAGES)) {
    if (spec.markers.some((m) => fs.existsSync(path.join(cwd, m)))) return lang;
  }
  const python = pythonRequirementsFor(cwd, config).length > 0;
  const node = nodeDependencyFiles(cwd, config).files.length > 0;
  if (python && node) return "python+node";
  if (python) return "python";
  if (node) return "node";
  return null;
}

// A build blocks the job that needs it (and, being synchronous, the process
// running it), so one that hangs must end with a reason instead of never.
export function imageBuildTimeoutMs(env = process.env) {
  const minutes = Number(env.NOMARMY_IMAGE_BUILD_TIMEOUT_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60_000;
}

const PLAYWRIGHT_INSTALL_TIMEOUT_S = 300;
// Exits 0 when the installed Playwright is older than 1.60 and Node is 24.16
// or later: Playwright's browser extraction never finishes on that pairing
// (nodejs/node#63487), so the install swaps in the system unzip for it.
const PLAYWRIGHT_UNZIP_PRELOAD = "/opt/nomarmy-playwright-unzip.cjs";
const PLAYWRIGHT_EXTRACT_HANG_CHECK = 'const v=s=>s.split(".").map(Number),[a,b]=v(require("playwright-core/package.json").version),[n,m]=v(process.versions.node);process.exit(a===1&&b<60&&(n>24||(n===24&&m>=16))?0:1)';

function defaultRun(cmd, args) {
  const build = cmd === "podman" && args[0] === "build";
  const timeout = build ? imageBuildTimeoutMs() : undefined;
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout });
  } catch (error) {
    if (build && error.code === "ETIMEDOUT") {
      throw new Error(`dependency image build exceeded ${timeout / 60_000} minutes and was stopped (raise NOMARMY_IMAGE_BUILD_TIMEOUT_MINUTES if a slow network needs longer)`);
    }
    throw error;
  }
}

function imageExists(image, run) {
  try {
    return run("podman", ["images", "-q", image]).trim().length > 0;
  } catch {
    // Podman missing/unreachable is not this function's problem to solve --
    // the caller's own sandbox-start path already handles that absence.
    return false;
  }
}

/** Builds LANGUAGE_IMAGES[lang]'s image if Podman doesn't already have it
 * tagged. Idempotent and safe to call on every job -- the existence check
 * is what makes repeat calls a no-op, not a memoized flag, so it is
 * correct even across separate processes/restarts. Throws with a clear
 * reason on failure; never silently falls back to a different image, since
 * running Go/Rust commands in an image without that toolchain would look
 * like a genuine test failure rather than the infrastructure gap it is. */
export function ensureLanguageImageBuilt(lang, { run = defaultRun } = {}) {
  const spec = LANGUAGE_IMAGES[lang];
  if (!spec) throw new Error(`unknown sandbox language: ${lang}`);
  if (imageExists(spec.image, run)) return spec.image;
  const dockerfilePath = path.join(DOCKER_DIR, spec.dockerfile);
  try {
    run("podman", ["build", "-t", spec.image, "-f", dockerfilePath, DOCKER_DIR]);
  } catch (error) {
    throw new Error(`failed to build the ${lang} sandbox image (${spec.image}): ${error.message}`);
  }
  return spec.image;
}

/**
 * Unlike Go/Rust (one static image for every repo, since the toolchain is
 * repo-independent), Python's problem is the repo's OWN dependencies -- a
 * generic python3/pip image still fails on `import boto3`. So the image is
 * built FROM the worktree as its context (so a Dockerfile COPY can reach the
 * real requirements files at their real relative paths) and tagged by a hash
 * of their content, not a fixed name: a dependency change is a cache miss
 * (rebuilds once, then cached like every other job), and an unchanged
 * requirements file across different repos or branches is a cache hit
 * against the exact same tag, no coordination needed to make that happen.
 */
export function pythonImageTag(cwd, requirements) {
  const hash = crypto.createHash("sha256");
  for (const rel of requirements) {
    hash.update(rel);
    hash.update("\0");
    // A requirements file the tag-computation can't read is not this
    // function's problem to solve -- the build step right after will fail
    // on the same missing file, with a real, specific error, instead of
    // this one guessing at a substitute hash.
    try { hash.update(fs.readFileSync(path.join(cwd, rel))); } catch { /* surfaces at build time */ }
    hash.update("\0");
  }
  return `openclaw-nomarmy-coder-python-${hash.digest("hex").slice(0, 8)}:bookworm`;
}

function pythonDockerfile(requirements) {
  const copies = requirements.map((rel, i) => `COPY ${rel} /tmp/reqs/req-${i}.txt`).join("\n");
  const reqFlags = requirements.map((_, i) => `-r /tmp/reqs/req-${i}.txt`).join(" ");
  // Same base as docker/Dockerfile plus build-essential: pandas/pyarrow/
  // psycopg2-binary all ship manylinux wheels so compiling should not be
  // needed, but a requirements file this hasn't been tested against might
  // need it -- cheap insurance, same reasoning as the Rust image. bookworm's
  // packaged pip refuses to install into the system environment at all
  // (PEP 668) without --break-system-packages; this container IS the
  // dedicated environment, there is no venv to prefer it over.
  return `FROM ${baseImage()}
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \\
    bash ca-certificates curl git jq python3 python3-pip python3-venv ripgrep build-essential \\
    && rm -rf /var/lib/apt/lists/*
${copies}
RUN pip3 install --no-cache-dir --break-system-packages ${reqFlags}
USER node
WORKDIR /workspace
CMD ["sleep", "infinity"]
`;
}

/** Builds this worktree's Python dependency image if Podman doesn't already
 * have it tagged. Returns null (never throws) when there is nothing to
 * install -- the caller falls back to the default image, unchanged from
 * before this existed. A build failure DOES throw, same as
 * ensureLanguageImageBuilt and for the same reason: running against the
 * wrong image would look like a genuine test failure, not the
 * infrastructure gap it actually is. */
export function ensurePythonImageBuilt(cwd, config, { run = defaultRun } = {}) {
  const requirements = pythonRequirementsFor(cwd, config);
  if (!requirements.length) return null;
  const image = pythonImageTag(cwd, requirements);
  if (imageExists(image, run)) return image;
  const dockerfilePath = path.join(os.tmpdir(), `nomarmy-python-${crypto.randomBytes(6).toString("hex")}.Dockerfile`);
  fs.writeFileSync(dockerfilePath, pythonDockerfile(requirements));
  try {
    run("podman", ["build", "-t", image, "-f", dockerfilePath, cwd]);
  } catch (error) {
    throw new Error(`failed to build the python sandbox image (${image}) from ${requirements.join(", ")}: ${error.message}`);
  } finally {
    fs.rmSync(dockerfilePath, { force: true });
  }
  return image;
}

/**
 * A repo's dependency image for Node, or Python and Node together: npm ci
 * (and pip) at build time, on the host, which has network. Tagged by a hash
 * of every dependency file, like pythonImageTag. The build context is a
 * temp folder holding only those files, never the repo (whose own
 * node_modules alone can be gigabytes).
 */
export function dependencyImageTag(cwd, files) {
  const hash = crypto.createHash("sha256");
  for (const rel of files) {
    hash.update(rel); hash.update("\0");
    try { hash.update(fs.readFileSync(path.join(cwd, rel))); } catch { /* surfaces at build time */ }
    hash.update("\0");
  }
  return `openclaw-nomarmy-coder-deps-${hash.digest("hex").slice(0, 8)}:bookworm`;
}

export function dependencyDockerfile({ requirements = [], nodeFiles = [], nodePackages = null, nodeInstalls = null, secrets = [], requirementCount = requirements.length, requirementIndexes = requirements.map((_, i) => i) }) {
  const reqRoot = secrets.some((s) => s.ecosystem === "pip") ? "/deps/requirements" : "/tmp/reqs";
  const reqCopies = Array.from({ length: requirementCount }, (_, i) => `COPY py/req-${i}.txt ${reqRoot}/req-${i}.txt`).join("\n");
  const pip = requirements.length ? registryInstallRun(`pip3 install --no-cache-dir --break-system-packages ${secrets.some(s => s.ecosystem === "pip") ? "--only-binary=:all: " : ""}${requirementIndexes.map(i => `-r ${reqRoot}/req-${i}.txt`).join(" ")}${secrets.some(s => s.ecosystem === "pip") ? " || touch /deps/requirements/.nomarmy-pip-install-failed" : ""}`, "pip", secrets) : "";
  const packages = nodePackages ?? (nodeFiles.length ? ["."] : []);
  // Owned by the sandbox's "node" user from the start and installed as it,
  // so a tool that writes a cache under node_modules (vite, babel) can, and
  // no chown -R layer doubles the image.
  const managers = nodeInstalls ?? packages.map((dir) => ({ dir, manager: "npm" }));
  const setup = [
    ...(managers.some(({ manager }) => manager === "pnpm" || manager.startsWith("yarn")) ? ["RUN npm install -g corepack && corepack enable"] : []),
    ...(managers.some(({ manager }) => manager === "bun") ? ["RUN npm install -g bun"] : []),
  ];
  const nodeCopies = packages.length ? [...setup, `RUN mkdir -p ${NODE_DEPS_ROOT} && chown node:node ${NODE_DEPS_ROOT}`, ...nodeFiles.map((f) => `COPY --chown=node:node node/${f} ${NODE_DEPS_ROOT}/${f}`), "USER node"].join("\n") : "";
  // One layer per package, each laid out at its repo path under /deps. A
  // package that can't install (a private registry, say) leaves a marker
  // instead of failing the image, so the others still work.
  const installs = managers.map(({ dir, manager, yarnFallback, packageManager }) => {
    if (manager === "yarn-berry" && secrets.some((secret) => secret.ecosystem === "npm")) {
      throw new Error("registries: Yarn Berry does not read .npmrc; private registry builds currently require Yarn Classic");
    }
    const at = dir === "." ? NODE_DEPS_ROOT : `${NODE_DEPS_ROOT}/${dir}`;
    const command = { pnpm: "pnpm install --frozen-lockfile", yarn: "yarn install --frozen-lockfile",
      "yarn-berry": "YARN_NODE_LINKER=node-modules yarn install --immutable", bun: "bun install --frozen-lockfile" }[manager];
    if (secrets.some(secret => secret.ecosystem === "npm")) {
      const marker = manager === "npm" ? ".nomarmy-npm-ci-failed" : `.nomarmy-${manager}-install-failed`;
      const install = command ?? "npm ci --no-audit --no-fund";
      // Bun creates an npm-compatible node_modules tree. npm rebuild actually
      // runs its dependency lifecycle scripts; bun pm untrusted only lists them.
      const rebuild = manager === "pnpm" ? "pnpm rebuild" : "npm rebuild";
      return [
        ...((manager === "pnpm" || manager.startsWith("yarn")) ? [`RUN cd ${shellQuote(at)} && ${packageManager ? "corepack install" : `${yarnFallback ? `corepack prepare yarn@${yarnFallback} --activate && ` : ""}${manager} --version`}`] : []),
        registryInstallRun(`cd ${shellQuote(at)} && (${install} --ignore-scripts || touch ${marker})`, "npm", secrets),
        // The mount must be gone before any dependency code executes. No
        // scripts can copy its contents during the preceding install.
        `RUN cd ${shellQuote(at)} && ((test ! -e /home/node/.npmrc && test ! -L /home/node/.npmrc) || { touch ${marker}; exit 1; }) && (${rebuild} || touch ${marker})`,
      ].join("\n");
    }
    if (command) return registryInstallRun(`cd ${shellQuote(at)} && (${yarnFallback ? `corepack prepare yarn@${yarnFallback} --activate && ` : ""}${command} || touch .nomarmy-${manager}-install-failed)`, "npm", secrets);
    return registryInstallRun(`cd ${at} && (npm ci --no-audit --no-fund || touch .nomarmy-npm-ci-failed) && npm cache clean --force`, "npm", secrets);
  }).join("\n");
  // The root's packages are reachable from anywhere under /workspace via
  // /node_modules; each other package gets a worktree link (linkNodePackages).
  const root = packages.length ? ["USER root", ...(packages.includes(".") ? [`RUN ln -s ${NODE_DEPS_DIR} /node_modules`, `ENV PATH=${NODE_DEPS_BIN}:$PATH`] : [])].join("\n") : "";
  return `FROM ${baseImage()}
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \\
    bash ca-certificates curl git jq python3 python3-pip python3-venv ripgrep build-essential \\
    && rm -rf /var/lib/apt/lists/*
${[reqCopies, pip, nodeCopies, installs, root].filter(Boolean).join("\n")}
USER node
WORKDIR /workspace
CMD ["sleep", "infinity"]
`;
}

/** Builds the dependency image if Podman doesn't have it; null when there's nothing to install. Throws on a failed build, like ensurePythonImageBuilt. */
export function ensureDependencyImageBuilt(cwd, config, { run = defaultRun } = {}) {
  const requirements = pythonRequirementsFor(cwd, config);
  const node = nodeDependencyFiles(cwd, config), nodeFiles = node.files;
  if (!nodeFiles.length) return requirements.length ? ensurePythonImageBuilt(cwd, config, { run }) : null;
  const all = [...requirements, ...nodeFiles];
  const image = dependencyImageTag(cwd, all);
  if (imageExists(image, run)) return image;
  const context = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-deps-"));
  try {
    fs.mkdirSync(path.join(context, "py")); fs.mkdirSync(path.join(context, "node"));
    requirements.forEach((rel, i) => fs.copyFileSync(path.join(cwd, rel), path.join(context, "py", `req-${i}.txt`)));
    for (const f of nodeFiles) {
      fs.mkdirSync(path.dirname(path.join(context, "node", f)), { recursive: true });
      fs.copyFileSync(path.join(cwd, f), path.join(context, "node", f));
    }
    fs.writeFileSync(path.join(context, "Dockerfile"), dependencyDockerfile({ requirements, nodeFiles, nodePackages: node.packages, nodeInstalls: node.installs }));
    run("podman", ["build", "-t", image, "-f", path.join(context, "Dockerfile"), context]);
  } catch (error) {
    throw new Error(`failed to build the dependency sandbox image (${image}) from ${all.join(", ")}: ${error.message}`);
  } finally {
    fs.rmSync(context, { recursive: true, force: true });
  }
  return image;
}

/** Matched registry layers plus the existing config-only Python and shrinkwrap installs. */
export function sandboxHarnesses(cwd, config = null, harnesses = loadHarnesses().harnesses) {
  if (!cwd || typeof cwd !== "string") return { harnesses, matched: [] };
  const excluded = config?.exclude_harnesses ?? [];
  const matched = matchHarnesses(cwd, harnesses, config?.harnesses ?? [], excluded);
  for (const [name, needed] of [["python", pythonRequirementsFor(cwd, config).length], ["node", nodeDependencyFiles(cwd, config).files.length]]) {
    if (needed && harnesses[name] && !matched.includes(name) && !excluded.includes(name)) matched.push(name);
  }
  return { harnesses, matched };
}

// A priority topological sort: explicit after edges take precedence over
// cache-friendly defaults. Unmatched predecessors do not force an install.
function imageHarnessOrder(harnesses, matched) {
  const rank = (name) => ({ go: 0, rust: 1, python: 2, node: 3 }[harnesses[name].image.builtin] ?? 4);
  const pending = new Set(matched), order = [];
  while (pending.size) {
    const ready = [...pending].filter((name) => !(harnesses[name].after ?? []).some((parent) => pending.has(parent)));
    ready.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (!ready.length) throw new Error(`sandbox harness after cycle: ${[...pending].join(", ")}`);
    order.push(ready[0]); pending.delete(ready[0]);
  }
  return order;
}

// Cache folders tools write inside node_modules. The worker sandbox's root is
// read-only, and each package's node_modules is the image's /deps copy, so a
// write there fails: Vite bundles vite.config.ts into node_modules/.vite-temp
// and only falls back on EACCES, so `vite build` died on EROFS/ENOENT (a real
// Senti job, lambda/mcp_server/widgets). Vitest and Vite's dependency cache
// use node_modules/.vite.
export const NODE_MODULES_CACHE_DIRS = Object.freeze([".vite", ".vite-temp"]);

/** A writable tmpfs target for each cache folder of each installed Node package. */
export function nodeCacheTmpfs(cwd, config = null) {
  const { packages = [] } = nodeDependencyFiles(cwd, config);
  return packages.flatMap((dir) => {
    const modules = dir === "." ? NODE_DEPS_DIR : `${NODE_DEPS_ROOT}/${dir}/node_modules`;
    return NODE_MODULES_CACHE_DIRS.map((name) => `${modules}/${name}`);
  });
}

export function sandboxPathEntries(cwd, config = null, selection = sandboxHarnesses(cwd, config)) {
  const entries = [...new Set(imageHarnessOrder(selection.harnesses, selection.matched)
    .flatMap((name) => {
      const builtin = selection.harnesses[name].image.builtin;
      if (builtin === "python" && (pythonRequirementsFor(cwd, config).length || !pythonProjectManager(cwd))) return [];
      return EXEC_PATH_PREPEND[builtin] ?? [];
    }))];
  const pythonBin = EXEC_PATH_PREPEND.python[0];
  return entries.includes(pythonBin) ? [pythonBin, ...entries.filter((entry) => entry !== pythonBin)] : entries;
}

const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

// Only regular, repository-contained inputs enter the build context. In
// particular, workspace paths must not pull files from outside the checkout.
function assertRepositorySource(cwd, source, allowMissing = false) {
  const fail = () => { throw new Error("sandbox dependency source must be a repository-contained regular file (no absolute or escaping paths)"); };
  if (typeof source !== "string" || !source || path.isAbsolute(source) ||
      source.split(/[\\/]/).includes("..")) fail();
  if (repositoryFile(cwd, source)) return;
  if (allowMissing) {
    // Language detection also accepts not-yet-created requirements. Check the
    // nearest existing ancestor, including symlinks, before allowing absence.
    const root = fs.realpathSync(cwd);
    let target = path.resolve(cwd, source);
    while (target.startsWith(path.resolve(cwd) + path.sep)) {
      try {
        fs.lstatSync(target);
      } catch (error) {
        if (error.code !== "ENOENT") fail();
        target = path.dirname(target);
        continue;
      }
      let real;
      try { real = fs.realpathSync(target); } catch { fail(); }
      if (target !== path.resolve(cwd, source) &&
          real.startsWith(root + path.sep) && fs.statSync(target).isDirectory()) return;
      fail();
    }
    if (target === path.resolve(cwd) && target !== path.resolve(cwd, source)) return;
  }
  fail();
}

function repositoryFile(cwd, rel) {
  const root = fs.realpathSync(cwd);
  const target = path.resolve(cwd, rel);
  if (path.isAbsolute(rel) || !target.startsWith(path.resolve(cwd) + path.sep)) return false;
  try {
    return fs.realpathSync(target).startsWith(root + path.sep) && fs.statSync(target).isFile();
  } catch { return false; }
}

// elan, pinned like Go (docker/Dockerfile.go): bump ELAN_VERSION by hand,
// with both SHA256 values of the release's linux tarballs.
export const ELAN_VERSION = "v4.5.0";
const ELAN_SHA256 = Object.freeze({
  arm64: ["aarch64", "bcbd317af7c5b6a14c55cbaa601045f4bd2513ec36ae38cc0764bd894e270695"],
  amd64: ["x86_64", "797beeb1244d07a6887942f85b32b5c03339c5a69adbb24ffa6ca747eb6bd5e4"],
});
// A toolchain name as lean-toolchain gives it, e.g. leanprover/lean4:v4.15.0.
export const LEAN_TOOLCHAIN = /^[A-Za-z0-9][A-Za-z0-9._/:+-]{0,199}$/;

/**
 * The Lean toolchain the repository's lean-toolchain file names, installed
 * with elan under /opt/elan (read-only in the sandbox, which elan only reads).
 * elan 4 installs a toolchain on first use, which the read-only sandbox
 * can't do, so the image installs it explicitly.
 */
// nomArmy's own Python checkers (lib/strict-checks.mjs, lib/differential.mjs),
// pinned, in their own environment so they never change the repository's.
// A failed install leaves a marker: the checks then report "not run".
// z3-solver is pinned to the newest release with Linux arm64 and x86-64
// wheels for bookworm's glibc 2.36; newer ones would compile from source
// and fail. CrossHair needs 4.13 or later.
export const PYTHON_TOOLS = Object.freeze({ mypy: "2.5.0", "crosshair-tool": "0.0.118", "z3-solver": "4.15.4.0" });
export function pythonToolsLayer() {
  const pins = Object.entries(PYTHON_TOOLS).map(([name, version]) => `${name}==${version}`).join(" ");
  return `RUN (python3 -m venv /opt/nomarmy-tools && /opt/nomarmy-tools/bin/pip install --no-cache-dir ${pins} && chmod -R a+rX /opt/nomarmy-tools) || touch /opt/.nomarmy-tools-install-failed`;
}

export function leanToolchainLayer(cwd, files) {
  let toolchain = "";
  try { toolchain = fs.readFileSync(path.join(cwd, "lean-toolchain"), "utf8").trim(); } catch { /* no file: elan only */ }
  if (toolchain && !LEAN_TOOLCHAIN.test(toolchain)) throw new Error(`lean-toolchain names "${toolchain.slice(0, 80)}", which isn't a toolchain name`);
  const cases = Object.entries(ELAN_SHA256).map(([arch, [target, sha]]) => `${arch}) TARGET=${target}; SHA256=${sha} ;;`).join(" ");
  return `ENV ELAN_HOME=/opt/elan
RUN ARCH="$(dpkg --print-architecture)" \\
    && case "$ARCH" in ${cases} *) echo "unsupported architecture for elan: $ARCH" >&2; exit 1 ;; esac \\
    && curl -fsSL "https://github.com/leanprover/elan/releases/download/${ELAN_VERSION}/elan-$TARGET-unknown-linux-gnu.tar.gz" -o /tmp/elan.tgz \\
    && echo "$SHA256  /tmp/elan.tgz" | sha256sum -c - \\
    && tar -C /tmp -xzf /tmp/elan.tgz && /tmp/elan-init -y --no-modify-path --default-toolchain none \\
${toolchain ? `    && /opt/elan/bin/elan toolchain install ${JSON.stringify(toolchain)} && /opt/elan/bin/elan default ${JSON.stringify(toolchain)} \\\n` : ""}    && rm -f /tmp/elan.tgz /tmp/elan-init && chmod -R a+rX /opt/elan
ENV PATH="/opt/elan/bin:\${PATH}"`;
}

function goDependencyLayer(cwd, files, secrets = []) {
  const offline = "ENV GOPROXY=off\nENV GOSUMDB=off";
  if (fs.existsSync(path.join(cwd, "vendor"))) return offline;
  const inputs = new Set(["go.mod", "go.sum", "go.work", "go.work.sum"]);
  if (repositoryFile(cwd, "go.work")) {
    // Go work files allow use ./dir, use ( ... ), and quoted paths.
    const tokens = fs.readFileSync(path.join(cwd, "go.work"), "utf8")
      .match(/"(?:\\.|[^"\\])*"|`[^`]*`|\/\/[^\n]*|[^\s()]+|[()]/g) ?? [];
    let use = false, block = false;
    for (const token of tokens) {
      if (token.startsWith("//")) continue;
      if (token === "use") { use = true; continue; }
      if (!use) continue;
      if (token === "(") { block = true; continue; }
      if (token === ")") { use = block = false; continue; }
      let dir = token;
      if (token.startsWith('"')) { try { dir = JSON.parse(token); } catch { continue; } }
      else if (token.startsWith("`")) dir = token.slice(1, -1);
      for (const name of ["go.mod", "go.sum"]) inputs.add(path.posix.join(dir, name));
      if (!block) use = false;
    }
  }
  const copied = [...inputs].filter((rel) => repositoryFile(cwd, rel));
  if (!copied.some((rel) => rel === "go.mod" || rel === "go.work")) return offline;
  // Dockerfile COPY sources and Linux-container destinations use POSIX separators.
  for (const source of copied) files.push({ source: toPosix(source), destination: toPosix(`go/${source}`) });
  return `COPY --chown=node:node go/ /deps/go/
USER node
${registryInstallRun("cd /deps/go && (go mod download || touch .nomarmy-go-mod-download-failed)", "go", secrets)}
${offline}`;
}

function rustDependencyLayer(cwd, files, secrets = []) {
  const manifests = [];
  const walk = (dir, depth) => {
    for (const entry of fs.readdirSync(path.join(cwd, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory() && depth < 4 && entry.name !== "target" && !entry.name.startsWith(".")) walk(rel, depth + 1);
      else if (entry.isFile() && entry.name === "Cargo.toml") manifests.push(rel);
    }
  };
  walk("", 0);
  for (const source of manifests) files.push({ source: toPosix(source), destination: toPosix(`rust/${source}`) });
  // Private registry names/indexes are project metadata, not credentials.
  for (const source of [".cargo/config", ".cargo/config.toml"]) {
    if (repositoryFile(cwd, source)) files.push({ source: toPosix(source), destination: toPosix(`rust/${source}`) });
  }
  const locked = repositoryFile(cwd, "Cargo.lock");
  if (locked) files.push({ source: "Cargo.lock", destination: "rust/Cargo.lock" });
  const stubs = new Map();
  for (const manifest of manifests) {
    const text = fs.readFileSync(path.join(cwd, manifest), "utf8");
    if (!/^\s*\[package\]/m.test(text)) continue; // virtual workspace
    const dir = path.posix.dirname(manifest);
    const add = (target, content) => {
      const rel = path.posix.normalize(path.posix.join(dir, target));
      if (path.posix.isAbsolute(target) || rel === ".." || rel.startsWith("../")) return;
      stubs.set(`rust/${rel}`, content);
    };
    add("src/lib.rs", "// Dependency-fetch placeholder.\n");
    add("src/main.rs", "fn main() {}\n");
    // Explicit lib/bin/example/test/bench targets may live outside src/.
    let section = "";
    for (const line of text.split("\n")) {
      const header = line.match(/^\s*\[\[?([^\]]+)\]\]?/);
      if (header) section = header[1].trim();
      if (!["lib", "bin", "example", "test", "bench"].includes(section)) continue;
      const target = line.match(/^\s*path\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)')/);
      if (target) add(target[1] ?? target[2], section === "lib" ? "// Dependency-fetch placeholder.\n" : "fn main() {}\n");
    }
  }
  for (const [destination, content] of stubs) {
    if (!files.some((file) => file.destination === destination)) files.push({ destination, content });
  }
  return `${manifests.length ? `COPY --chown=node:node rust/ /deps/rust/
USER node
${registryInstallRun(`cd /deps/rust && (cargo fetch${locked ? " --locked" : ""} || touch .nomarmy-cargo-fetch-failed)`, "cargo", secrets)}
` : ""}ENV CARGO_NET_OFFLINE=true`;
}

/** Pure recipe composition except for reading its input files. No image builds.
 * files maps repository paths to their small, isolated build-context paths.
 */
export function composeSandboxImage(cwd, config = null, selection = sandboxHarnesses(cwd, config), options = null) {
  // No options means a recipe preview (never a build). Build callers must
  // supply options, even when trustedDir is unavailable: that fails closed.
  if (options === null) return composeWithRegistrySecrets(cwd, config, selection, []);
  // A build-shaped call reads declarations the way ensureComposedImageBuilt does.
  return trustedComposition(cwd, config, selection, options.trustedDir ? readRegistrySecrets(options.trustedDir) : [], options.trustedDir).composed;
}

function trustedComposition(cwd, config, selection, secrets, trustedDir) {
  const plain = composeWithRegistrySecrets(cwd, config, selection, []);
  if (!trustedDir) {
    const note = "private-registry credentials were not used: this job changed dependency inputs (trusted checkout unavailable)";
    return { composed: plain && hasRegistryDeclarations(cwd) ? { ...plain, note } : plain, secrets: [] };
  }
  if (!plain || !secrets.length) return { composed: plain, secrets: [] };
  // Even an uncredentialed build must never COPY a declared credential.
  assertNoRegistryCopies(cwd, plain.files, secrets);
  let changed;
  if (!trustedDir) changed = ["trusted checkout unavailable"];
  else {
    const trusted = composeWithRegistrySecrets(trustedDir, config, sandboxHarnesses(trustedDir, config), []);
    const inputs = (recipe) => new Set((recipe?.files ?? []).filter(f => f.source).map(f => f.source));
    const actual = inputs(plain), expected = inputs(trusted);
    changed = [...new Set([...actual, ...expected])].sort().filter(source => {
      if (!actual.has(source) || !expected.has(source)) return true;
      try {
        return !fs.readFileSync(path.join(cwd, source)).equals(fs.readFileSync(path.join(trustedDir, source)));
      } catch { return true; }
    });
  }
  if (!changed.length) return { composed: composeWithRegistrySecrets(trustedDir, config, sandboxHarnesses(trustedDir, config), secrets), secrets };
  const note = `private-registry credentials were not used: this job changed dependency inputs (${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ", ..." : ""})`;
  return { composed: { ...plain, note }, secrets: [] };
}

function composeWithRegistrySecrets(cwd, config, selection, secrets) {
  const order = imageHarnessOrder(selection.harnesses, selection.matched);
  if (!order.length) return null;
  const footer = 'USER node\nWORKDIR /workspace\nCMD ["sleep", "infinity"]\n';
  const base = dependencyDockerfile({}).slice(0, -footer.length).trimEnd() + "\n";
  const dependencyLayer = (options) => dependencyDockerfile({ ...options, secrets }).slice(base.length, -footer.length).trim();
  const layers = [], files = [];
  let pythonVenv = false;
  for (const name of order) {
    const { image } = selection.harnesses[name];
    let layer = "";
    if (image.builtin === "go" || image.builtin === "rust") {
      const source = fs.readFileSync(path.join(DOCKER_DIR, `Dockerfile.${image.builtin}`), "utf8");
      const begin = image.builtin === "go" ? "ENV GO_VERSION=" : "USER node";
      layer = source.slice(source.indexOf(begin), source.indexOf("WORKDIR /workspace")).trim();
      layer += "\n" + (image.builtin === "go" ? goDependencyLayer(cwd, files, secrets) : rustDependencyLayer(cwd, files, secrets));
    } else if (image.builtin === "lean") {
      layer = leanToolchainLayer(cwd, files);
    } else if (image.builtin === "python") {
      const requirements = pythonRequirementsFor(cwd, config);
      const manager = requirements.length ? null : pythonProjectManager(cwd);
      if (manager) {
        layer = pythonProjectLayer(cwd, manager, files, secrets);
        pythonVenv = true;
      } else {
        const inputs = requirementsInputs(cwd, requirements, secrets.some(s => s.ecosystem === "pip"));
        files.push(...inputs.files);
        layer = dependencyLayer({ requirements, requirementCount: inputs.files.length, requirementIndexes: inputs.indexes });
      }
      // Only beside a dependency layer: a project with nothing to install keeps
      // the default image, and the Python checks report that they didn't run.
      if (layer) layer = `${pythonToolsLayer()}\n${layer}`;
    } else if (image.builtin === "node") {
      const node = nodeDependencyFiles(cwd, config);
      node.files.forEach((source) => files.push({ source: toPosix(source), destination: toPosix(`node/${source}`) }));
      const installs = node.installs?.map(install => ({ ...install,
        packageManager: Boolean(JSON.parse(fs.readFileSync(path.join(cwd, install.dir, "package.json"), "utf8")).packageManager),
      }));
      layer = dependencyLayer({ nodeFiles: node.files, nodePackages: node.packages, nodeInstalls: installs });
    } else if (image.builtin === "playwright") {
      const node = nodeDependencyFiles(cwd, config);
      const dirs = [...new Set([...node.packages, ...(node.links ?? [])])].filter((dir) => {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(cwd, dir, "package.json"), "utf8"));
          return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some((field) => pkg[field]?.["@playwright/test"]);
        } catch { return false; }
      });
      const marker = "/ms-playwright/.nomarmy-playwright-install-failed";
      layer = "ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright\nRUN mkdir -p /ms-playwright\n";
      if (dirs.length) {
        files.push({ destination: "playwright/unzip-extract.cjs", content: fs.readFileSync(path.join(HARNESS_ROOT, "browser-playwright", "unzip-extract.cjs")) });
        layer += `COPY playwright/unzip-extract.cjs ${PLAYWRIGHT_UNZIP_PRELOAD}\n`;
        layer += dirs.map((dir) =>
          // Each attempt is bounded and retried once: a stalled install must
          // end with the failure marker, never hold up the build.
          `RUN (cd ${shellQuote(path.posix.join("/deps", dir))} && if node -e ${shellQuote(PLAYWRIGHT_EXTRACT_HANG_CHECK)} 2>/dev/null; then export NODE_OPTIONS="--require=${PLAYWRIGHT_UNZIP_PRELOAD}"; command -v unzip >/dev/null || { apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*; }; fi; for attempt in 1 2; do timeout -k 30 ${PLAYWRIGHT_INSTALL_TIMEOUT_S} npx --no-install playwright install --with-deps chromium && exit 0; done; exit 1) || touch ${marker}`
        ).join("\n");
        layer += `\nRUN rm -f ${PLAYWRIGHT_UNZIP_PRELOAD}`;
      } else layer += `RUN touch ${marker}`;
      layer += "\nRUN chmod -R a+rX /ms-playwright";
    } else if (image.builtin) {
      throw new Error(`unknown sandbox builtin for harness ${name}: ${image.builtin}`);
    } else {
      // Run a child shell so even an explicit exit produces a named failure.
      const commands = [
        ...(image.apt.length ? [`apt-get update && apt-get install -y --no-install-recommends ${image.apt.map(shellQuote).join(" ")} && rm -rf /var/lib/apt/lists/*`] : []),
        ...image.run,
      ];
      layer = commands.map((command) => `RUN ${JSON.stringify(["/bin/sh", "-ec", `/bin/sh -ec ${shellQuote(command)} || { echo ${shellQuote(`sandbox harness ${name} failed`)} >&2; exit 1; }`])}`).join("\n");
    }
    if (layer) layers.push(`USER root\n# harness: ${name}\n${layer}`);
  }
  if (!layers.length) return null; // Matched metadata may have no supported install.
  const runtime = pythonVenv ? 'ENV VIRTUAL_ENV=/deps/python/.venv\nENV PATH="/deps/python/.venv/bin:${PATH}"\n' : "";
  for (const { source } of files) if (source !== undefined) assertRepositorySource(cwd, source);
  assertNoRegistryCopies(cwd, files, secrets);
  const dockerfile = (secrets.length ? "# syntax=docker/dockerfile:1\n" : "") + base + layers.join("\n") + "\n" + runtime + footer;
  const hash = crypto.createHash("sha256").update(dockerfile).update("\0");
  for (const { ecosystem, source, format, privatePatterns, digest } of secrets) {
    hash.update(JSON.stringify({ ecosystem, source, format, privatePatterns, digest })).update("\0");
  }
  for (const { source, destination, content } of files) {
    hash.update(source ?? "").update("\0").update(destination).update("\0")
      .update(content ?? fs.readFileSync(path.join(cwd, source))).update("\0");
  }
  return { dockerfile, files, image: `openclaw-nomarmy-coder-deps-${hash.digest("hex").slice(0, 8)}:bookworm`, pathEntries: sandboxPathEntries(cwd, config, selection) };
}

export function ensureComposedImageBuilt(cwd, config, { run = defaultRun, trustedDir, onNote = () => {} } = {}) {
  // With a trusted checkout, declarations come only from it: a job's worktree
  // is worker-writable, and a .nomarmy.local.yml there must never choose
  // which host file gets mounted into a build. Without one, a declaration is
  // detected by its YAML key only; credential paths are never inspected.
  const declared = trustedDir ? readRegistrySecrets(trustedDir) : [];
  const { composed, secrets } = trustedComposition(cwd, config, sandboxHarnesses(cwd, config), declared, trustedDir);
  if (!composed) return null;
  if (composed.note) onNote(composed.note);
  if (imageExists(composed.image, run)) return composed.image;
  const context = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-harnesses-"));
  try {
    for (const { source, destination, content } of composed.files) {
      const target = path.join(context, destination);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (content !== undefined) fs.writeFileSync(target, content);
      else fs.copyFileSync(path.join(secrets.length ? trustedDir : cwd, source), target);
    }
    fs.writeFileSync(path.join(context, "Dockerfile"), composed.dockerfile);
    run("podman", ["build", ...secrets.flatMap(({ id, source }) => ["--secret", `id=${id},src=${source}`]), "-t", composed.image, "-f", path.join(context, "Dockerfile"), context]);
  } catch (error) {
    throw new Error(`failed to build sandbox harness image (${composed.image}): ${declared.length ? "credentialed build failed (output withheld)" : error.message}${composed.note ? "; " + composed.note : ""}`);
  } finally {
    fs.rmSync(context, { recursive: true, force: true });
  }
  return composed.image;
}

/** Worker and verification share this resolver; explicit overrides always win. */
export function resolveSandboxImage({ cwd, explicitImage, defaultImage, config = null, run = defaultRun, trustedDir, onNote }) {
  if (explicitImage) return explicitImage;
  return ensureComposedImageBuilt(cwd, config, { run, trustedDir, onNote }) ?? defaultImage;
}

/** What each npm package's node_modules is right now: "link", "dir" or "none", by package dir ("." is the root). */
export function nodeModulesState(worktree, config) {
  const out = {};
  const node = nodeDependencyFiles(worktree, config);
  for (const dir of new Set([...node.packages, ...(node.links ?? [])])) {
    try { out[dir] = fs.lstatSync(path.join(worktree, dir, "node_modules")).isSymbolicLink() ? "link" : "dir"; } catch { out[dir] = "none"; }
  }
  return out;
}

/**
 * Packages whose node_modules became a real directory during the job. In
 * the sandbox nothing can install (no network), so a new real node_modules
 * means a tool ran outside it: a real Senti job on the Claude CLI ran
 * `npm install` on the host, replacing the dependency link with macOS
 * binaries, and verification then failed on them. The directories are
 * removed and the links restored so verification runs against the image
 * (they're never committed either way); the caller flags the job for review.
 */
export function repairHostInstalls(worktree, config, before) {
  const after = nodeModulesState(worktree, config);
  const replaced = Object.keys(after).filter((dir) => after[dir] === "dir" && before?.[dir] !== "dir");
  const refused = [];
  for (const dir of new Set([...Object.keys(before ?? {}), ...replaced])) {
    if (after[dir] === "link") continue;
    try { assertWorktreePath(worktree, path.join(worktree, dir, "node_modules"), { allowMissing: true }); }
    catch (error) { refused.push(`${dir}/node_modules (refused: ${error.message})`); }
  }
  for (const dir of replaced) {
    try {
      assertWorktreePath(worktree, path.join(worktree, dir, "node_modules"));
      removeWorktreeEntry(worktree, path.join(worktree, dir, "node_modules"));
    } catch (error) { refused.push(`${dir}/node_modules (refused: ${error.message})`); }
  }
  for (const entry of nodeDependencyFiles(worktree, config).skipped) {
    if (entry.reason.startsWith("refusing")) refused.push(`${entry.dir}/node_modules (refused: ${entry.reason})`);
  }
  if (replaced.length) linkNodePackages(worktree, config);
  return [...new Set([...replaced.map((dir) => (dir === "." ? "node_modules" : `${dir}/node_modules`)), ...refused])];
}

