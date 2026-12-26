// Metadata-only checks for the runtime used by nomArmy's real test calls.
import { agentModelProvider } from "./agents.mjs";
// The migration first writes a backup archive of OpenClaw's state, which
// holds credentials, and by default into the current directory: a failure
// when that isn't writable ("Backup output directory is not writable: /"),
// and credential-bearing state left wherever the command ran. So the backup
// goes next to OpenClaw's state directory, not inside it: OpenClaw 2026.10.3
// refuses an archive inside a path it backs up ("Backup output must not be
// written inside a source path").
// The backup goes into a directory, where OpenClaw names each archive by
// its time: given a file path, a second import fails with "Refusing to
// overwrite existing backup archive". ~/.openclaw-backups was that file path
// through beta.20, and is still an archive on machines that imported then.
// --overwrite: without it, a re-import after a fresh `codex login` keeps
// OpenClaw's existing (expiring) profile and reports success. OpenClaw backs
// up each item before overwriting it.
export const CODEX_BACKUP_DIR = "~/.openclaw-codex-backups";
export const CODEX_IMPORT_RECOVERY = `mkdir -p -m 700 ${CODEX_BACKUP_DIR} && openclaw migrate apply codex --from ~/.codex --agent main --include-secrets --item auth:openai --backup-output ${CODEX_BACKUP_DIR} --overwrite --yes`;
// The fix nomArmy prints. The import above only runs with OpenClaw's Gateway
// stopped (OpenClaw 2026.11: "requires exclusive offline state ownership"),
// and a Gateway installed as a service runs all the time, so a printed raw
// command failed for anyone with one. `nomarmy login codex` signs in to
// Codex, stops the Gateway (asking first), imports, starts it again, removes
// expired imports and runs a test call.
export const CODEX_LOGIN_FIX = "nomarmy login codex";
export function codexImportRecovery({ profiles = [] } = {}) {
  return emailOpenaiProfiles(profiles).length ? `${CODEX_LOGIN_FIX} --remove-email-profiles` : CODEX_LOGIN_FIX;
}

export const CODEX_IMPORT_ARGS = ["migrate", "apply", "codex", "--from", "~/.codex", "--agent", "main", "--include-secrets", "--item", "auth:openai", "--backup-output", CODEX_BACKUP_DIR, "--overwrite", "--yes"];
export function emailOpenaiProfiles(profiles) {
  return profiles.filter((p) => /^openai:.*@/.test(p.id ?? ""));
}
export function shellId(id) {
  return /^[\w@.+:-]+$/.test(id) ? id : "'" + id.replaceAll("'", "'\\''") + "'";
}
const isCodexImport = (p) => p.provider === "openai" && /^openai:account-/.test(p.id ?? "") &&
  [p.label, p.name, p.displayName].some((s) => typeof s === "string" && s.includes("(Codex import)"));
// OpenClaw's own verdict counts: when a refresh fails it marks the profile
// "expired" and drops its expiry ("expires unknown"), which read as usable.
const importExpired = (p, now) => p.status === "expired" || (p.expiresAt != null && !(Date.parse(p.expiresAt) > now));
export function usableCodexImport(profiles, now = Date.now()) {
  return profiles.some((p) => isCodexImport(p) && !importExpired(p, now));
}
/** Expired Codex imports, which OpenClaw may still pick over a fresh one. */
export function staleCodexImports(profiles, now = Date.now()) {
  return profiles.filter((p) => isCodexImport(p) && importExpired(p, now));
}
export function codexImportIssues(profiles, { now = Date.now() } = {}) {
  const issues = [];
  const emails = emailOpenaiProfiles(profiles);
  const fix = codexImportRecovery({ profiles });
  if (!usableCodexImport(profiles, now)) issues.push({
    id: "codex-import:missing", severity: "error", title: "Codex has no unexpired account-ID (Codex import) profile",
    detail: "The Codex app-server cannot use an email-keyed OpenAI login. Confirm Codex CLI login, then re-import it.",
    fix, short: "Codex import missing",
  });
  if (emails.length) issues.push({
    id: "codex-import:shadowed", severity: "error", title: "Email-keyed OpenAI profiles capture the Codex import",
    detail: `Remove before importing: ${emails.map((p) => p.id).join(", ")}. A models status probe is not an app-server login test.`,
    fix, short: "Codex import shadowed",
  });
  return issues;
}
export function modelPolicyIssues({ policies, paths, agents = {}, armySummary = null, modelsInUse = null }) {
  const models = new Set(modelsInUse ?? []);
  for (const [name, a] of Object.entries(agents ?? {})) {
    const provider = agentModelProvider(name, a);
    if (provider && a.model && a.model !== "auto") models.add(`${provider}/${a.model}`);
  }
  for (const role of Object.values(armySummary?.roles ?? {})) {
    const provider = agentModelProvider(role.agent, agents?.[role.agent]);
    if (provider && role.model && role.model !== "auto" && !role.modelIsAuto) models.add(`${provider}/${role.model}`);
  }
  return policies.flatMap((result, i) => {
    let allow;
    try { allow = result.ok ? JSON.parse(result.stdout) : null; } catch { return []; }
    if (!Array.isArray(allow)) return [];
    const missing = [...models].filter((m) => !allow.includes(m)).sort();
    if (!missing.length) return [];
    return [{ id: `model-policy:${paths[i]}`, severity: "error", title: `OpenClaw model policy excludes: ${missing.join(", ")}`,
      detail: `${paths[i]} refuses models used by nomArmy agents or roles.`,
      fix: `openclaw config unset ${paths[i].replace(/\.allow$/, "")} (or add the missing models to ${paths[i]})`, short: "models blocked" }];
  });
}
