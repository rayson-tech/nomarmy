// nomArmy `.nomarmy.yml` schema (v1.3).
//
// This module owns the *shape* of a repository's environment contract and
// nothing else: no filesystem access, no YAML. `lib/config.mjs` is the only
// place that touches either, so the parser stays swappable.
//
// Design rules the rest of the system depends on:
//   * Every object is strict. A field belonging to another service source is a
//     configuration error, never a silently ignored key.
//   * `shared` and `remote` services are elevated: validation accepts them, but
//     the caller is handed a structured list so it can require explicit policy
//     approval before the job runs. See `collectElevated`.

import { z } from "zod";
import { typeError, isMissingField, isUnknownDiscriminator } from "./zod-issues.mjs";
import { armySchema } from "./army.mjs";

export const SERVICE_SOURCES = Object.freeze([
  "compose",
  "image",
  "process",
  "shared",
  "remote",
]);

/** Sources that reach outside the job's own sandbox and need policy approval. */
export const ELEVATED_SERVICE_SOURCES = Object.freeze(["shared", "remote"]);

export const ENVIRONMENT_LEVELS = Object.freeze([
  "none",
  "basic",
  "integration",
  "e2e",
]);

export const RETENTION_ACTIONS = Object.freeze(["destroy", "logs", "retain"]);

export const DEFAULT_RETENTION = Object.freeze({
  success: "destroy",
  failure: "logs",
  debug: "retain",
});

/** The field each service source owns, keyed by source. */
export const SERVICE_FIELDS = Object.freeze({
  compose: "service",
  image: "image",
  process: "command",
  shared: "endpoint",
  remote: "endpoint_env",
});

// ---------------------------------------------------------------------------
// primitives
// ---------------------------------------------------------------------------

// Error messages omit the field name on purpose: `formatIssues` always prefixes
// the dotted path, so repeating it reads as stutter.
const requiredString = () =>
  z
    .string({ error: typeError("a string") })
    .refine((value) => value.trim().length > 0, { message: "must not be empty" });

const enumOf = (values) =>
  z.enum(values, {
    error: `must be one of ${values.join(", ")}`,
  });

// A plain hostname: no scheme, no path, no port, no whitespace.
const HOSTNAME_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/**
 * Why a value is not a usable bare hostname, or null when it is fine.
 * Ordered so the most specific explanation wins (a URL trips scheme, not port).
 * @param {unknown} value
 * @returns {string|null}
 */
export function hostnameProblem(value) {
  if (typeof value !== "string") return "must be a string hostname";
  if (value.length === 0) return "must not be empty";
  if (/\s/.test(value)) return `must not contain whitespace (got "${value}")`;
  if (SCHEME_RE.test(value)) return `must not include a URI scheme (got "${value}")`;
  if (value.includes("/")) return `must not include a path or slash (got "${value}")`;
  if (value.includes(":")) return `must not include a port (got "${value}")`;
  if (value.length > 253) return "must be at most 253 characters";
  if (!HOSTNAME_RE.test(value)) return `must be a plain hostname (got "${value}")`;
  return null;
}

const hostnameSchema = z
  .string({ error: typeError("a string hostname") })
  .superRefine((value, ctx) => {
    const problem = hostnameProblem(value);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

// Service names become DNS names on the job network, so keep them boring.
const serviceNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
    "service name must start alphanumeric and use only letters, digits, hyphen, underscore or dot",
  );

// ---------------------------------------------------------------------------
// services (discriminated on `source`, every branch strict)
// ---------------------------------------------------------------------------

export const composeServiceSchema = z
  .object({
    source: z.literal("compose"),
    service: requiredString(),
  })
  .strict();

export const imageServiceSchema = z
  .object({
    source: z.literal("image"),
    image: requiredString(),
  })
  .strict();

export const processServiceSchema = z
  .object({
    source: z.literal("process"),
    command: requiredString(),
  })
  .strict();

export const sharedServiceSchema = z
  .object({
    source: z.literal("shared"),
    endpoint: requiredString(),
  })
  .strict();

export const remoteServiceSchema = z
  .object({
    source: z.literal("remote"),
    endpoint_env: requiredString(),
  })
  .strict();

export const serviceSchema = z.discriminatedUnion("source", [
  composeServiceSchema,
  imageServiceSchema,
  processServiceSchema,
  sharedServiceSchema,
  remoteServiceSchema,
]);

// ---------------------------------------------------------------------------
// environment
// ---------------------------------------------------------------------------

// Which requirements file(s) a Python repo's sandbox image should install --
// see lib/sandbox-images.mjs's pythonRequirementsFor(). Paths are relative to
// the repository root; this schema only validates shape, never touches the
// filesystem (no "does this file exist" check belongs here).
export const pythonEnvironmentSchema = z
  .object({
    requirements: z
      .array(requiredString(), { error: typeError("an array of strings") })
      .min(1, "must list at least one requirements file"),
  })
  .strict();

export const environmentSchema = z
  .object({
    compose: z.object({ file: requiredString() }).strict().optional(),
    services: z.record(serviceNameSchema, serviceSchema).optional(),
    application: z
      .object({
        command: requiredString(),
        healthcheck: requiredString().optional(),
      })
      .strict()
      .optional(),
    browser: z.object({ base_url: requiredString() }).strict().optional(),
    allowed_hosts: z.array(hostnameSchema).optional(),
    python: pythonEnvironmentSchema.optional(),
    // lib/sandbox-images.mjs: install: false turns off the npm lockfile installs.
    node: z.object({ install: z.boolean().optional() }).strict().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// policy
// ---------------------------------------------------------------------------

// What the repo requires of every implement job, whatever the General
// decides per job. This file is read from the operator's checkout, never a
// job's worktree, so neither the General nor a worker can relax it.
//   require_verification     a job needs a verification profile, and nomArmy
//                            commits only when that verification passed
//   require_regression_check verify_regression can't be switched off
//   strict_checks            refuse (the default), review or off: new
//                            suppressions, weakened checker config and new
//                            type errors (lib/strict-checks.mjs). Set here,
//                            a job can't change it.
export const policySchema = z
  .object({
    require_verification: z.boolean().optional(),
    require_regression_check: z.boolean().optional(),
    strict_checks: z.enum(["refuse", "review", "off"]).optional(),
  })
  .strict();

// Repository-declared deterministic floor. Keep rule context on every error,
// including strict-object errors, so an operator can find the offending rule.
const sensitiveRuleSchema = z.object({
  paths: z.array(requiredString().refine((value) => !value.startsWith("/") && !value.includes("\\") && !/^[A-Za-z]:/.test(value) && !value.split("/").includes(".."),
    { message: "must be a repo-relative glob using forward slashes" })).min(1, "must contain at least one path").optional(),
  content: z.array(requiredString()).min(1, "must contain at least one substring").optional(),
  reason: requiredString(),
}).strict().refine((rule) => rule.paths?.length || rule.content?.length, {
  message: "must specify paths or content",
});

export const trustSchema = z.object({
  sensitive: z.array(z.unknown().transform((value, ctx) => {
    const result = sensitiveRuleSchema.safeParse(value);
    if (result.success) return result.data;
    const reason = typeof value?.reason === "string" ? value.reason : "missing reason";
    for (const issue of result.error.issues) {
      ctx.addIssue({ code: "custom", path: issue.path,
        message: `rule (${reason}): ${formatIssues({ issues: [issue] })[0]}` });
    }
    return z.NEVER;
  })).optional(),
  codeowners: z.boolean().optional(),
  judgment: z.boolean().optional(),
  tenant_columns: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a column identifier")).optional(),
}).strict();

// ---------------------------------------------------------------------------
// verification
// ---------------------------------------------------------------------------

export const verificationProfileSchema = z
  .object({
    environment: enumOf(ENVIRONMENT_LEVELS).default("none"),
    commands: z
      .array(requiredString(), { error: typeError("an array of strings") })
      .min(1, "must list at least one command"),
    // Quicker tests for the revert check and planted mistakes, which otherwise
    // run `commands` again each time (lib/verification-flow.mjs).
    recheck_commands: z
      .array(requiredString(), { error: typeError("an array of strings") })
      .min(1, "must list at least one command")
      .optional(),
    // The commands run a proof checker (lib/proof-contracts.mjs): a pass is
    // recorded as proved when the change adds no proof escape hatch, and
    // spec-first and frozen-spec jobs need such a profile.
    proof: z.boolean({ error: typeError("true or false") }).optional(),
  })
  .strict();

export const verificationSchema = z.record(
  z.string().min(1, "verification profile name must not be empty"),
  verificationProfileSchema,
);

// ---------------------------------------------------------------------------
// retention
// ---------------------------------------------------------------------------

export const environmentRetentionSchema = z
  .object({
    success: enumOf(RETENTION_ACTIONS).default(DEFAULT_RETENTION.success),
    failure: enumOf(RETENTION_ACTIONS).default(DEFAULT_RETENTION.failure),
    debug: enumOf(RETENTION_ACTIONS).default(DEFAULT_RETENTION.debug),
  })
  .strict()
  .prefault({});

// ---------------------------------------------------------------------------
// root
// ---------------------------------------------------------------------------

// Mutation testing on the changed lines (lib/mutation.mjs): opt in per repo,
// since every mutant costs one run of the verification profile.
export const mutationSchema = z
  .object({
    mutants: z.number({ error: typeError("a number") }).int("must be a whole number").min(1, "must be at least 1").max(20, "must be at most 20").default(5),
    max_seconds: z.number({ error: typeError("a number") }).int("must be a whole number").min(30, "must be at least 30").max(3600, "must be at most 3600").default(300),
  })
  .strict();

export const configSchema = z
  .object({
    harnesses: z.array(z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)).optional(),
    // Detected harnesses this repo doesn't want in its sandbox image, e.g. a
    // browser for an e2e suite that runs outside nomArmy.
    exclude_harnesses: z.array(z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)).optional(),
    environment: environmentSchema.optional(),
    verification: verificationSchema.optional(),
    environment_retention: environmentRetentionSchema,
    // Who the General calls for what in this repo. Owned by lib/army.mjs,
    // which merges it with the global and .nomarmy.local.yml layers.
    army: armySchema.optional(),
    policy: policySchema.optional(),
    trust: trustSchema.optional(),
    mutation: mutationSchema.optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** A fresh, empty elevated-services record. */
export function emptyElevated() {
  return { shared: [], remote: [] };
}

/**
 * Structured list of every service that reaches outside the job sandbox.
 * Declaration order is preserved so the list reads like the file.
 * @param {object|null|undefined} config validated config
 * @returns {{ shared: string[], remote: string[] }}
 */
export function collectElevated(config) {
  const elevated = emptyElevated();
  const services = config && config.environment && config.environment.services;
  if (!services) return elevated;
  for (const [name, definition] of Object.entries(services)) {
    if (!definition) continue;
    if (definition.source === "shared") elevated.shared.push(name);
    else if (definition.source === "remote") elevated.remote.push(name);
  }
  return elevated;
}

/**
 * Turn a ZodError into readable `path: message` lines. Never leak a raw dump.
 * @param {import("zod").ZodError} error
 * @returns {string[]}
 */
export function formatIssues(error) {
  const lines = [];
  for (const issue of error.issues) {
    const where = issue.path.length > 0 ? issue.path.join(".") : "config";
    if (issue.code === "unrecognized_keys") {
      const keys = (issue.keys || []).map((key) => `"${key}"`).join(", ");
      lines.push(`${where}: unexpected field(s) ${keys}`);
      continue;
    }
    if (isUnknownDiscriminator(issue)) {
      lines.push(`${where}: must be one of ${SERVICE_SOURCES.join(", ")}`);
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
