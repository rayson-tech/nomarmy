// Which OpenClaw release nomArmy keeps: npm's latest ("latest", the
// default) so new models arrive with each vendor plugin release instead of
// waiting for a nomArmy release, or the tested pin ("tested"), for a machine
// that wants nothing to move. Machine-wide, in limits.yml, like the
// installation it describes. lib/openclaw-auto-update.mjs keeps "latest"
// current without anyone running an update.
//
// "latest" is never below the pin, and an upgrade to it has to prove itself:
// the models the roles use are test-called before and after, and a model
// that answered before and fails after rolls OpenClaw and the vendor plugins
// back to the exact versions that worked.

import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { limitsPath } from "./limits.mjs";
import { PINNED_OPENCLAW_VERSION } from "./openclaw-pin.mjs";
import { parseOpenclawVersion, versionAtLeast } from "./subscription-setup.mjs";
import { repairOpenclaw, runOpenclawCommand, openclawInstallPlan, pluginUpdatePlan, pluginsMissingFromClawhub } from "./openclaw-install.mjs";

export const OPENCLAW_CHANNELS = Object.freeze(["tested", "latest"]);

/** The configured channel: "tested" only when set to it; anything else, or nothing, is "latest". */
export function openclawChannel({ filePath = limitsPath() } = {}) {
  try {
    return YAML.parse(fs.readFileSync(filePath, "utf8"))?.openclaw === "tested" ? "tested" : "latest";
  } catch { return "latest"; }
}

/** Write `openclaw: <channel>`, keeping the rest of limits.yml (comments included). */
export function setOpenclawChannel(channel, { filePath = limitsPath() } = {}) {
  if (!OPENCLAW_CHANNELS.includes(channel)) throw new Error(`openclaw must be ${OPENCLAW_CHANNELS.join(" or ")}, got "${channel}"`);
  const text = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "# Machine-wide settings for nomArmy.\n";
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) throw new Error(`${filePath} is not valid YAML: ${doc.errors[0].message}`);
  if (doc.contents === null) doc.contents = doc.createNode({});
  doc.set("openclaw", channel);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, String(doc));
  return channel;
}

/**
 * The release to install: the pin, or for "latest" npm's latest when it's
 * newer. An npm lookup that fails falls back to the pin, with a note. A
 * release ClawHub lacks a vendor's plugin for is passed over for the newest
 * one it has them all for: upgrading to it fails half-way, then rolls back.
 * @returns {{ target: string, note: string|null }}
 */
export function resolveOpenclawTarget(channel, { run = runOpenclawCommand, skipped = [], installed = null, vendors = [] } = {}) {
  if (channel !== "latest") return { target: PINNED_OPENCLAW_VERSION, note: null };
  const viewed = run("npm", ["view", "openclaw@latest", "version"], { timeoutMs: 60000 });
  const latest = viewed.ok ? parseOpenclawVersion(viewed.stdout) : null;
  if (!latest) return { target: PINNED_OPENCLAW_VERSION, note: `couldn't read npm's latest OpenClaw (${viewed.timedOut ? "timed out" : "npm view failed"}); kept the tested ${PINNED_OPENCLAW_VERSION}` };
  if (skipped.includes(latest.join("."))) {
    const keep = installed && versionAtLeast(parseOpenclawVersion(installed), PINNED_OPENCLAW_VERSION) ? installed : PINNED_OPENCLAW_VERSION;
    return { target: keep, note: `OpenClaw ${latest.join(".")} broke a model here and was rolled back; staying on ${keep} until a newer release` };
  }
  const newest = latest.join("."), have = parseOpenclawVersion(installed ?? "");
  if (versionAtLeast(latest, PINNED_OPENCLAW_VERSION) && !versionAtLeast(have, newest)) {
    const missing = pluginsMissingFromClawhub(run, vendors, newest);
    if (missing.length) {
      const floor = versionAtLeast(have, PINNED_OPENCLAW_VERSION) ? have.join(".") : PINNED_OPENCLAW_VERSION;
      const target = olderReleases(run, { below: newest, above: floor }).filter((v) => !skipped.includes(v)).slice(0, OLDER_RELEASES_TRIED)
        .find((v) => !pluginsMissingFromClawhub(run, vendors, v).length) ?? floor;
      return { target, note: `OpenClaw ${newest} is out, but ClawHub doesn't have ${missing.join(", ")} ${newest} yet; ${target === installed ? "staying on" : "using"} ${target}` };
    }
  }
  return versionAtLeast(latest, PINNED_OPENCLAW_VERSION)
    ? { target: newest, note: null }
    : { target: PINNED_OPENCLAW_VERSION, note: `npm's latest OpenClaw (${latest.join(".")}) is older than the tested ${PINNED_OPENCLAW_VERSION}; kept the tested release` };
}

const OLDER_RELEASES_TRIED = 5;

/** Stable releases on npm between two versions (both left out), newest first. */
function olderReleases(run, { below, above }) {
  const listed = run("npm", ["view", "openclaw", "versions", "--json"], { timeoutMs: 60000 });
  let versions;
  try { versions = JSON.parse(listed.stdout); } catch { return []; }
  if (!listed.ok || !Array.isArray(versions)) return [];
  return versions.filter((v) => /^\d+\.\d+\.\d+$/.test(v) && !versionAtLeast(parseOpenclawVersion(v), below) && !versionAtLeast(parseOpenclawVersion(above), v))
    .sort((a, b) => (versionAtLeast(parseOpenclawVersion(a), b) ? -1 : 1));
}

/**
 * Why a model OpenClaw doesn't list may still be real: the installed OpenClaw
 * predates it. An OpenClaw that doesn't know a ChatGPT-plan model sends it to
 * OpenAI's paid API instead of the plan, so the test call fails for want of
 * an API key (seen with gpt-6.2-sol on 2026.11.3; 2026.11.13 knows it).
 * @returns {string|null}
 */
export function newerOpenclawNote({ installed, latest }) {
  const have = parseOpenclawVersion(installed ?? ""), newest = parseOpenclawVersion(latest ?? "");
  if (!have || !newest || versionAtLeast(have, newest.join("."))) return null;
  return `OpenClaw ${have.join(".")} may not know this model yet, and ${newest.join(".")} is out. Run nomarmy doctor --fix to update OpenClaw, then assign it again`;
}

/** Releases a "latest" upgrade rolled back, in `file` (JSON list). */
export function skippedReleases(file) {
  try { const list = JSON.parse(fs.readFileSync(file, "utf8")); return Array.isArray(list) ? list.filter((v) => typeof v === "string") : []; } catch { return []; }
}
function skipRelease(file, version) {
  if (!file) return;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify([...new Set([...skippedReleases(file), version])])); } catch { /* best-effort */ }
}

/**
 * "provider/model" for every api or subscription model a role or an agent's
 * default names: what an OpenClaw upgrade must keep working. "auto" roles
 * have no fixed model and the local model doesn't go through a vendor plugin.
 */
export function modelsToCheck({ agents = {}, roles = {}, providerOf }) {
  const models = new Set();
  const add = (agent, model) => {
    if (!agent || agent.kind === "local" || !model || model === "auto") return;
    try { const provider = providerOf(agent); if (provider) models.add(`${provider}/${model}`); } catch { /* unknown shape */ }
  };
  for (const role of Object.values(roles)) add(agents[role.agent], role.modelIsAuto ? null : role.model);
  for (const agent of Object.values(agents)) add(agent, agent.model);
  return [...models].sort();
}

async function probeAll(models, probe) {
  const results = await Promise.all(models.map(async (model) => {
    const [provider, ...rest] = model.split("/");
    try { return [model, await probe({ provider, model: rest.join("/") })]; }
    catch (error) { return [model, { ok: false, refused: false, reason: error.message }]; }
  }));
  return Object.fromEntries(results);
}

// A newer release can migrate OpenClaw's state on its first run, and an
// older one then refuses it: 2026.11.1 moved the state database to schema 22,
// and the rollback to 2026.10.5 left OpenClaw unable to start for every
// session ("Use a build that supports schema 22 or newer with this state
// directory"). Then the only release that runs is the newer one.
const STATE_TOO_NEW = /supports schema \d+ or newer|reference\/database-schemas/i;

/** Whether the installed OpenClaw refuses its state as written by a newer release. */
export function stateTooNew(run, command) {
  const r = run(command, ["plugins", "list", "--json"]);
  return STATE_TOO_NEW.test(`${r.stderr ?? ""}\n${r.stdout ?? ""}`);
}

/**
 * Bring OpenClaw and the vendor plugins to the channel's target. On
 * "latest", an actual upgrade is checked against the models in use and
 * rolled back to the exact previous release if one that answered before
 * fails after. `probe({ provider, model })` is lib/model-probe.mjs's probeModel.
 * @returns {Promise<{ ok: boolean, target: string, previous: string|null, changed: string[], declined?: boolean, rolledBack?: boolean, keptNewer?: boolean, fixed?: string[], broke?: object[] }>}
 */
export async function upgradeOpenclaw({
  channel = "tested", run = runOpenclawCommand, command = "openclaw", vendors = [], prefix = null,
  yes = false, isTTY = false, ask = async () => "", print = console.log,
  models = [], probe = null, repair = repairOpenclaw, skipFile = null,
} = {}) {
  const version = run(command, ["--version"]);
  const previous = version.ok ? parseOpenclawVersion(version.stdout)?.join(".") ?? null : null;
  const { target, note } = resolveOpenclawTarget(channel, { run, skipped: skipFile ? skippedReleases(skipFile) : [], installed: previous, vendors });
  if (note) print(`Note: ${note}.`);
  // Plugins carry model support too, so a plugin-only update is checked as well.
  const planned = previous !== null && channel === "latest" && probe && models.length
    && (openclawInstallPlan(version.stdout, { target }).length > 0 || pluginUpdatePlan({ run, command, vendors, target }).length > 0);
  const check = Boolean(planned);
  let before = {};
  if (check) {
    print(`Checking ${models.length} model${models.length === 1 ? "" : "s"} on OpenClaw ${previous} before updating to ${target}...`);
    before = await probeAll(models, probe);
  }
  const result = await repair({ run, command, vendors, prefix, yes, isTTY, ask, print, target });
  const outcome = { ...result, target, previous, changed: result.changed ?? [] };
  // Never below the tested release, whatever was installed before.
  const backTo = previous && versionAtLeast(parseOpenclawVersion(previous), PINNED_OPENCLAW_VERSION) ? previous : PINNED_OPENCLAW_VERSION;
  // Back to backTo; if that release can't read the state the new one
  // migrated, forward to target again, since nothing older will start.
  const rollBack = async () => {
    const back = await repair({ run, command, vendors, prefix, yes: true, isTTY: false, ask, print, target: backTo, exact: true });
    // OpenClaw's own updater (a release-folder install) checks the state
    // before it changes anything and refuses ("agent database ... has schema
    // 48; target supports 47", 2026-12-22), so the new release still runs.
    const now = back.ok ? null : run(command, ["--version"]);
    const stillOnTarget = Boolean(now?.ok) && parseOpenclawVersion(now.stdout)?.join(".") === target;
    if (!stillOnTarget && !stateTooNew(run, command)) return { back, kept: false };
    print(stillOnTarget ? `OpenClaw couldn't go back to ${backTo}, so ${target} is still installed. Finishing its update instead.`
      : `OpenClaw ${target} migrated its state, and ${backTo} can't read it. Reinstalling ${target}, the only release that can.`);
    const forward = await repair({ run, command, vendors, prefix, yes: true, isTTY: false, ask, print, target, exact: true });
    return { back: forward, kept: true };
  };
  // Failed part-way (OpenClaw replaced, a plugin not): put back the exact
  // release that worked rather than leave them mismatched. The release isn't
  // skipped, since the failure may have been the network or a race.
  if (!result.ok && !result.declined && outcome.changed.length && channel === "latest" && previous && previous !== target) {
    print(`Putting back OpenClaw ${backTo} and its plugins, so they match again.`);
    const { back, kept } = await rollBack();
    if (kept) {
      print(back.ok ? `On OpenClaw ${target}, with its plugins.` : `Reinstalling ${target} didn't finish; run: nomarmy doctor --fix`);
      return { ...outcome, ok: back.ok, rolledBack: false, keptNewer: true };
    }
    print(back.ok ? `Back on OpenClaw ${backTo}. Run \`nomarmy doctor --fix\` to try ${target} again.` : `Putting back ${backTo} didn't finish either; run: nomarmy doctor --fix`);
    return { ...outcome, rolledBack: back.ok };
  }
  if (!check || !result.ok || !outcome.changed.length) return outcome;
  const answered = models.filter((model) => before[model]?.ok);
  // A model that failed before is tested again too: an OpenClaw release can
  // fix one (a vendor route, a sign-in), and nothing else would say so.
  const failedBefore = models.filter((model) => before[model] && !before[model].ok);
  if (!answered.length && !failedBefore.length) return outcome;
  print(`Checking the same models on OpenClaw ${target}...`);
  const after = await probeAll([...answered, ...failedBefore], probe);
  const fixed = failedBefore.filter((model) => after[model]?.ok);
  if (fixed.length) {
    print(`Now answering on OpenClaw ${target}, after failing on ${previous}: ${fixed.join(", ")}.`);
    outcome.fixed = fixed;
  }
  if (!answered.length) return outcome;
  // Test calls run at once, and a sandbox that fails to start under that
  // load (crun "mount devpts", seen on the 2026.10.5 check) isn't the
  // release's fault: a model that failed is tried once more, on its own.
  for (const model of answered.filter((m) => !after[m]?.ok)) {
    print(`${model} didn't answer; trying it once more on its own.`);
    Object.assign(after, await probeAll([model], probe));
  }
  const broke = answered.filter((model) => !after[model]?.ok).map((model) => ({ model, reason: after[model]?.reason ?? null }));
  if (!broke.length) { print(`OpenClaw ${target}: every model that worked on ${previous} still answers.`); return outcome; }
  print(`OpenClaw ${target} broke ${broke.map((b) => `${b.model}${b.reason ? ` (${b.reason})` : ""}`).join(", ")}. Rolling back to ${backTo}.`);
  skipRelease(skipFile, target);
  const { back, kept } = await rollBack();
  if (kept) {
    print(back.ok ? `Staying on OpenClaw ${target}. Until a fix, move the roles on ${broke.map((b) => b.model).join(", ")} to another model (nomarmy army assign).` : `Reinstalling ${target} didn't finish; run: nomarmy doctor --fix`);
    return { ...outcome, ok: false, rolledBack: false, keptNewer: true, broke };
  }
  print(back.ok ? `Rolled back to OpenClaw ${backTo}. Updates skip ${target} and try the next newer release.` : `Rolling back to ${backTo} didn't finish; run: nomarmy doctor --fix`);
  return { ...outcome, ok: false, rolledBack: back.ok, broke };
}
