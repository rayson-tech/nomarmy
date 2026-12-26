// nomArmy api provider-entry schema (v1.3).
//
// This module owns the per-provider rules for an api agent: which provider
// types exist, which need base_url, how the generic `openclaw` type names
// its provider id. lib/agents.mjs validates every `kind: api` agent in
// agents.yml as one of these entries (a one-entry pool, the shape the
// dispatch path was written for). No filesystem access, no YAML.
//
// Design rules (same as lib/schema.mjs):
//   * Every object is strict. An unrecognized field is a configuration
//     error, never a silently ignored key.
//   * A provider entry never carries a raw credential -- only `auth_env`,
//     the NAME of an environment variable nomArmy reads at dispatch time.
//     The credential itself lives in the operator's shell/secrets manager,
//     never in a file nomArmy writes or reads back.

import { z } from "zod";
import { typeError, isMissingField, isUnknownDiscriminator } from "./zod-issues.mjs";
import { THINKING_LEVELS } from "./thinking.mjs";

const requiredString = () =>
  z
    .string({ error: typeError("a string") })
    .refine((value) => value.trim().length > 0, { message: "must not be empty" });

// Exported (not just used internally) so bin/nomarmy.mjs's interactive
// `agents add` wizard can validate as-you-type and re-prompt immediately,
// instead of only failing via schema validation after every question has
// already been answered -- a real confusion this caused live: a user typed
// their actual API key into the "Entry id" prompt (which looks like the
// first free-text field after picking a provider) and only found out it was
// invalid at the very end, with no indication which answer was the problem.
export const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const AUTH_ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

/**
 * `z.record()` silently drops a key literally named "__proto__" (verified
 * live: no prototype pollution results, since a computed-key object
 * literal is spec-safe, but the pool and every entry in it vanish with no
 * validation error at all -- the opposite of this schema's own "unknown
 * field is a hard error, never silently ignored" rule). Checked on the RAW,
 * not-yet-validated object's own keys, because by the time any
 * `.superRefine` could see `pools` the record step has already dropped it;
 * callers run this before `dispatchConfigSchema.safeParse`.
 */
export const RESERVED_POOL_NAMES = Object.freeze(["__proto__", "constructor", "prototype"]);
export function findReservedPoolName(candidate) {
  const pools = candidate && typeof candidate === "object" ? candidate.pools : null;
  if (!pools || typeof pools !== "object") return null;
  return RESERVED_POOL_NAMES.find((name) => Object.prototype.hasOwnProperty.call(pools, name)) ?? null;
}

/**
 * Provider types nomArmy knows how to register with OpenClaw (see
 * scripts/configure-openclaw.sh). `llama-cpp` is the only one with no
 * `auth_env` -- it shares the already-configured local server's
 * credential-free setup. `anthropic`/`openai`/`xai`/`deepinfra` register
 * through OpenClaw's own native onboarding flags (--anthropic-api-key, etc);
 * `openclaw` is the generic form of that for any OTHER provider OpenClaw
 * knows, or gets from a plugin (DeepSeek, Mistral, Groq, ...), named by
 * `openclaw_provider` so nomArmy never has to enumerate them;
 * `bedrock` and `azure-openai` register as a custom endpoint with an
 * explicit base URL, the same mechanism this codebase already uses for
 * Bedrock. `openai-compatible` is the escape hatch for anything else with an
 * OpenAI-shaped endpoint and always needs its own `base_url`.
 */
export const PROVIDER_TYPES = Object.freeze([
  "llama-cpp",
  "bedrock",
  "anthropic",
  "openai",
  "xai",
  "deepinfra",
  "openclaw",
  "azure-openai",
  "openai-compatible",
]);

/** Provider types with a native OpenClaw onboarding flag -- no base_url. */
export const NATIVE_PROVIDER_TYPES = Object.freeze(["anthropic", "openai", "xai", "deepinfra"]);

/** OpenClaw provider ids: lowercase letters, digits, dot, underscore, hyphen. */
export const OPENCLAW_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * The provider id OpenClaw itself knows this entry by -- what goes in front
 * of the model (`<id>/<model>`) and what its credential is stored under.
 * Every type is its own id except the generic `openclaw` one, and a custom
 * endpoint (bedrock, azure-openai, openai-compatible), which setup registers
 * under the agent's own name so two endpoints of one type can't overwrite
 * each other. Using the type there failed every job "Unknown model" unless
 * the agent happened to be named after it.
 */
export function openclawProviderId(entry) {
  if (CUSTOM_ENDPOINT_PROVIDER_TYPES.includes(entry.provider)) return entry.id ?? entry.provider;
  return entry.provider === "openclaw" ? entry.openclaw_provider : entry.provider;
}

/** Types that register straight onto an existing OpenClaw provider id, with no custom endpoint to define first. */
export function isNativeProviderType(type) {
  return type === "openclaw" || NATIVE_PROVIDER_TYPES.includes(type);
}

/** Provider types that register as a custom endpoint and therefore require
 * `base_url` (bedrock's default is derived from its region at setup time
 * the same way it already is today; azure-openai and openai-compatible have
 * no sensible default at all -- every Azure deployment has its own URL). */
export const CUSTOM_ENDPOINT_PROVIDER_TYPES = Object.freeze(["bedrock", "azure-openai", "openai-compatible"]);

const idSchema = z
  .string({ error: typeError("a string") })
  .regex(ID_RE, "must be 1-64 characters of letters, numbers, dot, underscore or hyphen");

const weightSchema = z
  .number({ error: typeError("a number") })
  .positive("must be a positive number")
  .finite("must be a finite number");

// Static, operator-declared ceiling on how many jobs may run against this
// one entry at once -- a stand-in for real rate-limit-aware admission (see
// README's dispatch-pool section for why that's out of scope for now).
const maxConcurrentSchema = z
  .number({ error: typeError("a number") })
  .int("must be a whole number")
  .positive("must be a positive number")
  .default(2);

const authEnvSchema = z
  .string({ error: typeError("a string") })
  .regex(
    AUTH_ENV_NAME_RE,
    "must be an environment variable NAME (uppercase letters, digits, underscores), never the credential itself",
  );

const urlSchema = () =>
  z
    .string({ error: typeError("a string") })
    .url("must be a valid URL");

// Whether/how the entry's model uses a thinking/reasoning mode. `true`
// (default) mirrors config/common.env's NOMARMY_MODEL_THINKING -- pass
// through whatever `reasoning` level the job requested. `false` means this
// model has no reasoning mode at all, same as before this existed. A
// specific level ("low"/"medium"/"high") means this ENTRY always requests
// that level regardless of what the job asked for -- for a pool tier that
// exists specifically for harder work (e.g. "capable") and should never
// settle for less reasoning than its own declared floor. If the model
// doesn't actually support the requested level, OpenClaw says so in its own
// error and mcp/server.mjs's runOpenClaw retries once with whatever level
// OpenClaw names as supported (see parseUnsupportedThinkingError) -- so a
// level this schema accepts is never a guarantee the provider/model
// combination honors it today, only what to keep asking for.
const thinkingSchema = z.union([z.boolean(), z.enum(THINKING_LEVELS)]).default(true);

// Optional override for the model's real context window, in tokens. Absent
// (the common case), lib/dispatch-config.mjs looks this up from OpenClaw's
// own model catalog at dispatch time instead -- this field exists for the
// gap that lookup can't cover: a model newer than OpenClaw's cached catalog
// knows about yet (see lib/model-catalog.mjs), or an operator who wants to
// be more conservative than the model's rated maximum.
const contextWindowSchema = z
  .number({ error: typeError("a number") })
  .int("must be a whole number")
  .positive("must be a positive number")
  .optional();

/** What the vendor charges, in dollars per million tokens, for an endpoint OpenClaw has no prices for. */
export const priceSchema = z.object({
  input: z.number({ error: typeError("a number") }).nonnegative("can't be negative"),
  output: z.number({ error: typeError("a number") }).nonnegative("can't be negative"),
}).strict().refine((p) => p.input + p.output > 0, "needs a price above 0").optional();

function hostedProviderSchema(providerType, { requireBaseUrl }) {
  const shape = {
    id: idSchema,
    provider: z.literal(providerType),
    model: requiredString(),
    weight: weightSchema,
    max_concurrent: maxConcurrentSchema,
    auth_env: authEnvSchema,
    thinking: thinkingSchema,
    context_window: contextWindowSchema,
    price: priceSchema,
  };
  if (requireBaseUrl) shape.base_url = urlSchema();
  return z.object(shape).strict();
}

const llamaCppEntrySchema = z
  .object({
    id: idSchema,
    provider: z.literal("llama-cpp"),
    // Omitted -> falls back to NOMARMY_WORKER_MODEL/NOMARMY_MODEL_THINKING,
    // the exact same defaults a job gets today with no `pool` at all.
    model: requiredString().optional(),
    weight: weightSchema,
    max_concurrent: maxConcurrentSchema,
  })
  .strict();

// Any other OpenClaw provider. `plugin` is the install spec when the
// provider isn't stock (e.g. "clawhub:@openclaw/deepseek-provider");
// `agents add` installs it before registering the key.
const genericOpenclawEntrySchema = hostedProviderSchema("openclaw", { requireBaseUrl: false }).extend({
  openclaw_provider: z
    .string({ error: typeError("a string") })
    .regex(OPENCLAW_PROVIDER_ID_RE, "must be an OpenClaw provider id (lowercase letters, digits, dot, underscore, hyphen)")
    .refine((id) => !PROVIDER_TYPES.includes(id) || NATIVE_PROVIDER_TYPES.includes(id), "names a nomArmy provider type with its own setup -- use that type instead"),
  plugin: z.string().regex(/^\S+$/, "must be one plugin install spec, e.g. clawhub:@openclaw/deepseek-provider").optional(),
}).strict();

export const providerEntrySchema = z.discriminatedUnion("provider", [
  llamaCppEntrySchema,
  genericOpenclawEntrySchema,
  ...NATIVE_PROVIDER_TYPES.map((type) => hostedProviderSchema(type, { requireBaseUrl: false })),
  ...CUSTOM_ENDPOINT_PROVIDER_TYPES.map((type) => hostedProviderSchema(type, { requireBaseUrl: true })),
]);

export const poolsSchema = z.record(
  z.string().min(1, "pool name must not be empty"),
  z
    .array(providerEntrySchema, { error: typeError("an array of provider entries") })
    .min(1, "must list at least one provider entry"),
);

export const dispatchConfigSchema = z
  .object({
    pools: poolsSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    // Ids double as the OpenClaw provider id and the per-entry admission/
    // metrics key -- a collision across pools would be genuinely ambiguous,
    // not just untidy, so this is a hard error rather than a lint.
    const seenAt = new Map();
    for (const [poolName, entries] of Object.entries(data.pools || {})) {
      entries.forEach((entry, index) => {
        if (seenAt.has(entry.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["pools", poolName, index, "id"],
            message: `id "${entry.id}" is already used by pool "${seenAt.get(entry.id)}" -- provider ids must be unique across every pool`,
          });
        } else {
          seenAt.set(entry.id, poolName);
        }
      });
    }
  });

/**
 * Turn a ZodError from `dispatchConfigSchema` into readable `path: message`
 * lines. A sibling of lib/schema.mjs's own formatIssues, kept separate
 * because the discriminator values differ (PROVIDER_TYPES, not
 * SERVICE_SOURCES) -- duplicating this one small function is cheaper and
 * safer than parameterizing the shared one for a single call site.
 */
export function formatDispatchIssues(error) {
  const lines = [];
  for (const issue of error.issues) {
    const where = issue.path.length > 0 ? issue.path.join(".") : "config";
    if (issue.code === "unrecognized_keys") {
      const keys = (issue.keys || []).map((key) => `"${key}"`).join(", ");
      lines.push(`${where}: unexpected field(s) ${keys}`);
      continue;
    }
    if (isUnknownDiscriminator(issue)) {
      lines.push(`${where}: must be one of ${PROVIDER_TYPES.join(", ")}`);
      continue;
    }
    if (isMissingField(issue)) {
      lines.push(`${where}: is required`);
      continue;
    }
    lines.push(`${where}: ${issue.message}`);
  }
  return [...new Set(lines)];
}

/**
 * Providers whose worker runs its own tools on this machine, outside
 * nomArmy's sandbox. OpenClaw runs the Claude CLI (claude-cli) as the real
 * `claude` binary on the host and approves its built-in Bash, Edit and
 * Write itself: probed live, its shell reported Darwin, the real worktree
 * path and network access (HTTP 200), where every other route (local, xai,
 * openai via Codex, meta) reported Linux, /workspace and no network. A real
 * Senti job on it ran `npm install` on the host and replaced the worktree's
 * dependency link with macOS binaries. An api `anthropic` key runs through
 * OpenClaw's own loop and is sandboxed like the rest.
 */
export const HOST_TOOL_PROVIDERS = Object.freeze(["claude-cli"]);
// OpenClaw names a provider it runs through a local CLI "<vendor>-cli", and a
// subscription can now be any provider OpenClaw signs in to. Until a route
// is probed, assume one named like that runs its tools on the host too.
const CLI_BACKED_PROVIDER = /(?:^|-)cli$/;
export function agentRunsToolsOnHost(agent) {
  return Boolean(agent && agent.kind === "subscription"
    && (HOST_TOOL_PROVIDERS.includes(agent.provider) || CLI_BACKED_PROVIDER.test(agent.provider ?? "")));
}
