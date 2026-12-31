# Your repository

## `.nomarmy.yml`

A repo's execution contract: its verification profiles and, optionally, its army and dependency settings. `nomarmy init` proposes one from what it finds (compose files, CI steps, requirements files, test commands) and writes it only after you confirm. nomArmy reads it from your checkout, never from a job's worktree, so a worker can't weaken its own checks.

```yaml
verification:
  quick:
    environment: none
    commands:
      - npm test
```

A profile that runs a proof checker can set `proof: true`; see [Proofs](proofs.md).

`nomarmy validate` checks the file against the schema; `nomarmy scan --check` diffs it against what the repo actually contains.

**Policy: what no job can skip.**

```yaml
policy:
  require_verification: true       # every implement job needs a verification profile; only passing work commits
  require_regression_check: true   # verify_regression can't be switched off per job
  strict_checks: refuse            # refuse (the default), review or off; see "Strict checks" below
```

`nomarmy init` proposes both for new repos. Without them, a job with no verification profile still commits (flagged for review, not blocked), and the General decides per job whether to run the revert check. With them, those are the repo's rules, not the General's judgment calls, and since nomArmy reads this file only from your checkout, neither the General nor a worker can relax it.

**Trust: changes that need a person.**

Declare sensitive paths or changed-line content in `.nomarmy.yml`:

```yaml
trust:
  sensitive:
    - paths: ["lambda/frontend_api/rls/**", "**/auth/**", "migrations/**"]
      reason: access control and tenant data
    - paths: [".github/workflows/**", "infra/**"]
      reason: deploys and CI
    - content: ["DROP TABLE", "TRUNCATE"]
      reason: destructive SQL
  codeowners: true
```

Each `sensitive` rule needs a one-line `reason` and at least one nonempty `paths` or `content` list. `content` matches added or removed diff lines, not unchanged context. With `codeowners: true`, paths owned in the checkout's CODEOWNERS also count as sensitive. nomArmy reads these rules from **your checkout**, never a worker's worktree; changing trust rules or CODEOWNERS is itself gated. A match marks the job `trust.level: human`, records each reason, requires review, and stops `/feature` before integration until you explicitly approve. The job report, run finish result, PR block and stats surface the gate.

The removed-check detector also reviews deleted or changed access guards, denial branches, auth middleware, and tenant filters. In JavaScript, TypeScript and Python, it flags newly added exits (`return`, `raise`, `throw`, `continue`, or `break`, including conditional exits) before an unchanged access guard, tenant filter, assertion or validation in the same enclosing function as `bypass` findings. The reported line is the added exit in the new file. Exits after the check, in another function, or unchanged by the diff do not trigger this check. Built-in tenant columns are `tenant_id`, `org_id`, `owner_id`, `user_id`, `account_id`, `workspace_id`, `company_id`, `customer_id`, `team_id`, and `project_id`. Add project-specific column identifiers in your checkout's `.nomarmy.yml`:

```yaml
trust:
  tenant_columns: [billing_partition, organization_key]
```

These names extend the built-ins; a worker's settings cannot override them. When trust judgment is enabled, diff evidence over 60,000 characters always requires at least review. Jev judges it in parts of up to 60,000 characters (8 at most) and the highest score for each question counts; the job record says how many parts were judged. A model judge skips a diff that large. `trust.judgment: false` in your checkout disables that judgment, but not the deterministic removed-check detector.

The trust layers are cumulative. The checkout-owned sensitive-path, changed-line-content and CODEOWNERS rules set a deterministic human-level floor. The local removed-check detector (`lib/trust-checks.mjs`) looks for literal guard, denial, middleware, validation, policy and tenant-filter patterns in changed code; a removed-check or bypass finding requires at least review and rises to human when it is within a mapped boundary's reach. Test-file findings remain informational. It is a pattern detector, not a proof that every check or control-flow bypass has been found. The accepted [trust map](trust-map.md) adds review for changes to a mapped symbol or a helper it reaches. Static reach cannot resolve dynamic dispatch, so it is left to the judgment rather than certified safe; unresolved mapped symbols and capped scans require review.

If configured, Jev or the model judge evaluates production-code diff hunks for access changes, weakened checks, customer data, and secrets, money or operations that can't be undone. Those hunks go to the configured validator's vendor; the deterministic detector and map/reach checks run locally. Documentation and tests not referenced by production code are excluded from this diff judgment. The task brief is judged separately at admission; a high result raises the job's stakes before work starts. The judgment can only raise a level, never override a floor. Its medium threshold is 0.5 (`review`) and high threshold is 0.8 (`human`), except that touching customer data never asks for more than `review` on its own; Jev scores can vary slightly near a threshold. Set `trust.judgment: false` in the operator checkout's `.nomarmy.yml` to disable this model judgment, including the brief judgment, without disabling deterministic checks or the map.

| Level | Response |
|---|---|
| `normal` | Ordinary verification and acceptance. |
| `review` | Independent review on another vendor, as for `stakes: high`, before acceptance. |
| `human` | Independent review plus a hard stop before integration until the operator decides. |

Run `nomarmy trust map` once for a repository without a map, dispatch its scout brief, then import the scout result and use `nomarmy trust review` to accept, edit or drop each proposal. Only accepted entries in `.nomarmy/trust-map.yml` are active. `trust review` also offers evidence-backed additions from recorded review defects and human rejections; they remain inert until accepted. After a human-level decision, record it with `nomarmy trust ack <job> --accept|--reject --reason ...`. An acknowledgement records the decision; rejection never permits integration. See [trust map and bounded reach](trust-map.md) for the full workflow and its limits.

**Refactors.** Reverting a behavior-preserving change restores code that works, so the revert check can't prove anything about it. A job can declare `refactor: true` instead: nomArmy then commits it only if verification passes **and no test file was added, changed or deleted**. The existing tests passing unchanged is the evidence. A change that alters behavior has to alter tests to show it, so it can't pass as a refactor.

For Python, a refactor is also compared with the base commit directly. For each function the job changed whose parameters all have types, [CrossHair](https://github.com/pschanely/CrossHair) (symbolic execution) searches for an input on which the old and new versions differ. A difference refuses the commit and shows the input (`REFACTOR CHANGED BEHAVIOR: app/pricing.py:discount given (total=101, members=10): ... returns 91 vs ... returns 101`). "The same on every path explored" means CrossHair exhausted every path it models; "no difference found" means it ran out of time first, and the record says which. Untyped, async and new functions aren't compared, and the job says so. TypeScript refactors aren't compared yet.

**Add a check for what unit tests can't see.** A module left out of a deploy bundle passes every unit test and crashes at deploy. When `nomarmy init` sees a bundle or packaging step (Lambda asset scripts, SAM, Serverless, CDK), it suggests a profile that runs it and then imports each entry point from the built bundle.

## Languages and dependencies

See the [harness registry](harnesses.md) for ecosystem detection, network levels, and requirements. Matched harnesses compose the dependency image and supply verification requirements.

The sandbox has no network, so dependencies are installed when its image is built, on your machine, and the image is cached by a hash of the dependency files.

| Repo | Detected by | Sandbox |
|---|---|---|
| Node | every package with its own `package-lock.json` or `npm-shrinkwrap.json`: the root, and any others (a `ui/`, a `lambda/api/`) | `npm ci` for each at build time, under `/deps` at the same path. The root's packages are at `/node_modules`; each other package gets a `node_modules` link into the image, which nomArmy never commits |
| Python | `requirements.txt`, or `environment.python.requirements` | `pip install` at build time |
| Both | both of the above | one image with both |
| Go, Rust | `go.mod`, `Cargo.toml` | the toolchain, built once and cached |
| Lean 4 | `lean-toolchain` | that toolchain, with elan; Lake dependencies such as Mathlib aren't fetched yet (see [Proofs](proofs.md)) |
| anything else | | the base image: Node, Python 3, git, ripgrep |

The worker's own tool calls and nomArmy's verification use the same image. `NOMARMY_AGENT_IMAGE` overrides detection, and `environment.node.install: false` turns the Node install off.

```yaml
environment:
  python:
    requirements:
      - requirements-dev.txt
      - lambda/requirements.txt
```

A package whose install fails is marked and skipped; the rest still install. The [Node harness](../harnesses/node/README.md) supports npm workspaces, yarn, pnpm and bun. Configure private dependency authentication using the build-only registry secrets below.

## Scoping verification to the diff

A command scoped by a hand-maintained filter (`pytest -k`) can silently skip the file a worker changed. Every verification command gets two variables to scope by instead:

| Variable | Contents |
|---|---|
| `NOMARMY_CHANGED_TEST_FILES` | New and modified test files, space-separated |
| `NOMARMY_CHANGED_PRODUCTION_FILES` | Non-test files touched, space-separated |

```yaml
verification:
  python:
    commands:
      - 'if [ -n "$NOMARMY_CHANGED_TEST_FILES" ]; then python3 -m pytest $NOMARMY_CHANGED_TEST_FILES -q; fi'
      - 'if [ -n "$NOMARMY_CHANGED_PRODUCTION_FILES" ]; then python3 -m pytest lambda/tests/ -q; fi'
```

Run the narrow pass on the touched files for a fast, sharp signal, *and* the broad pass whenever production code changed: a shared module can have far more dependents than the files a diff happens to touch. Running the changed tests on their own also catches a test that only passes inside the full suite.

**Quicker tests for the follow-up checks.** After a job passes, nomArmy reverts the change and expects the tests to fail, and may plant small mistakes the tests should catch. Each of those is another run of `commands`. Where the suite is slow, give the profile `recheck_commands`, a smaller set for those runs only:

```yaml
verification:
  python:
    commands:
      - python3 -m pytest lambda/tests/ -q
    recheck_commands:
      - 'if [ -n "$NOMARMY_CHANGED_TEST_FILES" ]; then python3 -m pytest $NOMARMY_CHANGED_TEST_FILES -q; fi'
```

The job itself is still judged by `commands`. nomArmy runs `recheck_commands` on the worker's unchanged work first and uses them only if they pass. They can show that a test catches the change; they can't refuse a commit alone. If they miss a reverted change, or catch none of the mistakes planted to settle a weak revert, the full profile runs before nomArmy decides. The setting needs a nomArmy that knows it: an older one rejects the whole file, so update every machine and restart open sessions before you commit it.

**Both runs stop at the first real failure**, since one is enough. With pytest (pytest-xdist included), a failure that only says the code is gone doesn't count and the run goes on. vitest stops early for planted mistakes only. Other test runners run to the end; put their own option (`jest --bail`) in `recheck_commands`. If some tests already fail on the base, nothing stops early.

**Workers run focused tests, not these suites.** The brief shows a worker the profile's commands so it can copy their settings, and tells it to run only the tests it adds or changes and those that cover its code. nomArmy runs the full profile right after. A `proof: true` profile is the exception: the worker runs the prover itself.

**Both variables are empty when nothing changed**, as in `mode: verify` on a branch, so guarded commands like these exit 0 without running anything. nomArmy counts such a command as skipped, not passed: it exits 0, prints nothing, and every `NOMARMY_CHANGED_*` variable it names is empty. If every command in a profile skipped, verification is `not_run`, never a pass. Keep an unscoped profile (`python3 -m pytest tests/ -q`) for running the full suite on demand.

**Verification commands can write in the checkout** (`tsc -b` with project references, fixtures, caches). Afterwards nomArmy puts the worktree back the way it found it, so nothing a command wrote reaches the job's commit. Files your `.gitignore` covers are left as they are, since they're never committed. On Linux with rootless Podman this needs Podman 4.3 or later; older versions run commands as a user that can't write your files, so they fail with `EACCES`.

## What else nomArmy checks

- **Tests that prove nothing.** With `verify_regression` (on whenever a job has a verification profile), nomArmy reverts the production change and re-runs the tests: a test that still passes is flagged. A failure counts only when a test failed on what the code does. When the revert fails only because the code is gone (`ModuleNotFoundError`, `Cannot find module`, a test file that couldn't load), that shows the tests reach the new code, not that they check it. nomArmy then plants up to three small mistakes in the changed lines: one that fails a test settles it, all of them passing refuses the commit, and nothing conclusive commits with a `REGRESSION EVIDENCE WEAK` review flag.
- **Strict checks that only get stricter.** A job can't switch the type checker off (`# type: ignore`, `@ts-ignore`, `@ts-expect-error`, `# pyright: ignore`, ...), weaken checker configuration (`"strict": false`, a new `exclude`, `ignore_errors = true`), or add a type error to code that was clean. TypeScript projects that hold a changed file get `tsc --strict`, and changed Python production files get `mypy --strict` (calls into existing untyped code and implicit re-exports allowed), on both the base and the job; only new errors count, so existing ones can stay. Each of these refuses the commit. A new error in a file that already had errors is flagged instead: strict mode on legacy code reports mostly missing annotations, and on a real codebase refusing those refused half of all commits. A new lint or coverage exception (`noqa`, `eslint-disable`, `pragma: no cover`) and a new `any` (or `typing.Any`) are flagged too. A checker that couldn't run says `STRICT CHECKS NOT RUN`, never a pass. A job can pass `strict_checks: review` to turn the refusals into review flags when the brief needs one (say why); `policy.strict_checks` sets the repository's rule, and `stakes: high` jobs can't relax it. mypy and CrossHair are installed, pinned, in each Python sandbox image that installs dependencies.
- **Checks rewritten to pass.** `.nomarmy.yml` never comes from the worker's worktree. It's your checkout's, or, for a job that starts at an older commit (a `continue_from` or `base_ref` job), that commit's, so the commands match the files they run against. If that commit has no such profile, your checkout's runs and the job is flagged `VERIFICATION CONTRACT FROM CHECKOUT`, and admission notes a starting commit whose profile differs from yours. The files the commands run come from the worker's worktree. A diff that changes what a verification command runs blocks the commit: a script the command names (`node check.js`, `bash scripts/verify.sh`), a Makefile or justfile under `make` or `just`, or the `package.json` script that `npm test` (or `pnpm`, `yarn`, `bun run`) calls. Test files a command names are left to the test-change review below, and changed test-runner configuration (`conftest.py`, `pytest.ini`, `[tool.pytest]`, jest or vitest config) is flagged for review.
- **Where the time went.** Each implement and verify job's record has `steps`: the seconds in each step (setup, worker, verification, revert check, planted mistakes, strict checks, ...) and every command nomArmy ran inside it. Implement jobs also have `workerTests`: the test runs the worker made itself, how long they took, and how many repeated one of the profile's own test commands (null when the agent leaves no transcript nomArmy can read). `local_worker_status` with `report: true` gives the short form as `time`.
- **Tests that don't pin the change down** (opt in). With `mutation:` in `.nomarmy.yml`, nomArmy plants small mistakes in the changed lines and checks the tests catch each one. See [mutation testing](validators.md#mutation-testing).
- **Tests made to pass.** New skip markers, stubbed imports, fake modules named like a dependency, and stray backup files are flagged for review.
- **Code wired to nothing.** A new function or class that nothing outside its own test calls is flagged (heuristic and review-only).
- **Proofs that skip the proof.** With a verification profile marked `proof: true`, nomArmy refuses proof escape hatches the checker would accept (`sorry`, `assume`, `axiom`, `external_body`, ...) and records a pass as proved. Spec-first jobs freeze the contracts so the build can't weaken them. See [Proofs](proofs.md).
- **Secrets.** Every diff and report is scanned for known secret shapes (secretlint's recommended preset) before a commit is allowed; a match blocks it.

## Deeper checks: validators

Three optional checks go beyond the ones above: [mutation testing](validators.md#mutation-testing) (do the tests pin down the changed lines?), [Jev](validators.md#jev) (do cited lines support a finding, does a report match its diff?) and a [model judge](validators.md#model-judge) (acceptance criteria, weakened tests). Each only adds review flags. See [Validators](validators.md).

## Browser verification and evidence

For a repository with a real Playwright end-to-end gate, select the `browser`
profile (`npx playwright test`). The browser-playwright harness installs the
repository's matching Chromium version and declares 1024 MB memory / 512 MB
shared memory. See [the browser harness](../harnesses/browser-playwright/README.md)
for offline setup and OpenClaw's `--disable-dev-shm-usage` launch option.
Usually the General checks UI changes itself after merging.

After independent implement verification and `mode: verify`, matching
`test-results/**` and `playwright-report/**` files (including screenshots and
traces) are copied into the job's `artifacts/` directory. Job records list
job-relative paths in `verification.artifacts`. Collection skips symlinks and
is capped at 200 files / 50 MB; `verification.artifactsCapped` and the detail
report when the cap is reached.

## Opt-in harnesses

Use the top-level `harnesses` list to enable registry harnesses in addition to
those detected from your repository:

```yaml
harnesses: [mock-oidc]
verification:
  auth:
    commands: [npm test]
```

Unknown names are refused with the available registry list. A `services`
harness runs its pinned fake services on a private, internal Podman network
only during nomArmy verification, with bounded health checks and cleanup.
Its non-secret `env` values are exported to the verification container; see
[mock-oidc](../harnesses/mock-oidc/README.md) for issuer configuration.
No ports are published and workers stay offline (`--network none`). On Linux, Podman's CNI backend needs its `dnsname` plugin for the containers to find each other by name; without it, verification is `not_run` and says so.
`allowlist` harnesses cannot be enabled by committed `.nomarmy.yml`; that rung
requires the operator-local opt-in described below.

To leave out a harness nomArmy detected, list it under `exclude_harnesses`. For
example, a repository whose end-to-end suite runs in its own Playwright
container doesn't need Chromium in the sandbox image:

```yaml
exclude_harnesses: [browser-playwright]
```

An unknown name, or one listed under both keys, is refused.

## Verification-only external services

If you need access this does not cover, such as AWS SSO credentials or access while the worker builds, open a [Nom access issue](https://github.com/rayson-tech/nomarmy/issues/new?template=nom-access.yml).

Prefer the offline `services` harnesses. If a test genuinely needs a real
external service, opt in from your coordinator checkout's **untracked,
gitignored `.nomarmy.local.yml`**, never the committed `.nomarmy.yml`:

```yaml
verification_network:
  allow: [dev-12345.okta.com, api.stripe.com:443]
  env:
    OKTA_CLIENT_SECRET: NOMARMY_TEST_OKTA_SECRET
```

Set `NOMARMY_TEST_OKTA_SECRET` in the host environment before running nomArmy.
YAML contains variable **names**, never credential values. Restart the
coordinator after changing the local policy: authority is snapshotted when the
verification runner is created, never read from a worker's worktree. A missing
or empty source variable makes verification `not_run`, naming that variable.

**Use a dedicated test tenant with throwaway credentials, never production.**
Verification executes worker-written code, which can abuse the test credential
or send data to an allowed destination. Exact hostnames and ports restrict the
route, not what that remote service permits. With credentials in use, command
stdout/stderr are **withheld by default**, including failure details. The log
retains exit codes, timing, and proxy verdicts. Operator-local
`verification_network.keep_output: true` restores redacted output (literal,
base64/base64url, hex, and percent-encoded credentials); arbitrary transformed
output cannot be reliably redacted.

Credentialed commands run against a disposable copy of the worktree, deleted
after verification. Test writes cannot enter the worker's worktree or a commit.
Artifacts are collected from that copy; files containing credential bytes or
the encodings above are dropped with a note. The job record includes
`verification.network.reached` (successfully connected host:port pairs) alongside
the allowlist, including regression-check reruns whose verdict logs are merged
into the job log.

An omitted port means 443; specify `:80` explicitly for HTTP. Wildcards, IP
literals, localhost and private names are refused. The proxy resolves each
request itself, rejects any answer containing private/loopback/link-local or
metadata addresses, and connects directly to the checked address. It does not
follow redirects on behalf of tests: each new destination needs its own entry.

Only the proxy joins an external network. Verification stays on its per-run
internal network, with HTTP(S) proxy variables in both cases and `NO_PROXY` for
service aliases. Tools that ignore proxies cannot reach the internet. The proxy
runs non-root with all capabilities dropped and no-new-privileges, using the
base sandbox image; that image must already be installed. Networks and
containers are removed after the run, including failures. Workers remain on
`network none`; test credentials reach neither workers, image builds nor the
proxy. The job's verification record lists allowed host:ports and credential
variable names, includes a network-access issue line, and retains proxy target
verdicts (never request payloads) in the verification log. An incomplete audit
log (including the 4 MiB capture limit or a log write failure) makes verification
`not_run`, never a silent pass.

This boundary has had an independent security review and a live Podman check:
an allowed host is reached, an unlisted one is refused, and the credential
never appears in output.

## Private registries

Declare build credentials **only in the gitignored `.nomarmy.local.yml`**, never
in `.nomarmy.yml` or `.nomarmy.yaml` (both reject `registries`). No credential
values belong in YAML. Paths must be absolute, `~/...`, or explicitly relative
(`./...` or `../...`, resolved against the repository root), and must identify
existing readable regular files. Keep the files outside the repository.

```yaml
registries:
  npm: ~/.npmrc
  pip: ~/.config/pip/pip.conf
  go:
    netrc: ~/.netrc
    private: "github.com/acme/*"
  cargo: ~/.cargo/credentials.toml
```

For uv, use a netrc instead of pip.conf:

```yaml
registries:
  pip:
    netrc: ~/.netrc
```

A pip path whose basename is `.netrc` or `netrc` also selects netrc mode.
`pip.conf` configures pip, **not**
uv's own index selection or authentication. Declare credential-free
index/source URLs in the project's manager configuration and use netrc for
uv. npm, pnpm, Yarn Classic and bun use the mounted `.npmrc`.
Yarn Berry does not read `.npmrc`; a credentialed Berry build is currently
rejected explicitly rather than silently installing without authentication.
Cargo registry names/index URLs must likewise be configured without tokens in
project metadata; the mounted credentials file supplies authentication.

Credentials are used only when dependency inputs match the operator's trusted
checkout (the MCP server's project directory) byte for byte, including the set
of manifest, lockfile, workspace-member and Cargo configuration paths. Keep that
checkout under operator control: it is the operator's **live working tree**, not
a clean snapshot, and its contents (including uncommitted edits) are trusted by
definition. Credentialed installs run no package code. npm-family installs use
`--ignore-scripts`; lifecycle scripts run in a separate following RUN without
credentials (`pnpm rebuild` for pnpm, `npm rebuild` for npm, Yarn Classic and
Bun's npm-compatible node_modules tree). `bun pm untrusted` only lists scripts,
so it is not used to execute them. Both install and rebuild failures leave markers.
Private Python packages must ship **wheels**: pip uses `--only-binary=:all:` and
uv uses `--no-build`; source-only packages fail with an install marker. Poetry
cannot guarantee build-free installs, so credentialed Poetry builds are refused;
use uv or wheels via pip. Poetry and Yarn Berry are not supported with registries
yet. Credentialed pip requirements and pyproject dependency lists reject VCS,
direct URLs, local paths/archives and editable requirements before Podman runs.
Repository-contained `-r`/`-c` includes are followed and checked; escaping includes
are refused. Requirements options are limited to HTTPS `--index-url`/`-i`,
`--extra-index-url`, `--find-links`, plus `--trusted-host`, `--require-hashes`
and `--hash`. Binary-policy overrides and all other options are refused.
uv locks with git, URL or path dependency sources are also refused.
Preflight TOML validation requires Python 3.11+ on the build host and fails
closed if the parser is unavailable.
These restrictions prevent dependency build code from executing with credentials.
Corepack fetches pnpm/Yarn in an earlier unmounted RUN as the install user;
its populated cache remains available and its network/download prompts are disabled
under the mount. Bun is installed globally as root before any mount. uv is pinned
to 0.8.22 and installed binary-only from PyPI in an unmounted RUN; only its frozen,
build-free dependency sync runs with credentials. Recipe previews read no declared
credential paths; only build calls with a trusted checkout read its declarations.
A changed dependency input, or an unavailable trusted
checkout, produces an uncredentialed build with no secret flags or mounts.
Without a trusted checkout, only the local YAML `registries` key is detected;
declared credential files are not inspected or read.
Private installs may fail; verification detail and job issues name the changed
paths and explain that private-registry credentials were not used.

Use a **read-only, least-privilege token**, restricted to the packages needed by
this repository. The credential files stay on the host: Podman receives only
`--secret id=...,src=...` file references. A secret is mounted read-only for its
built-in dependency-install RUN only, never COPYed into the build context or
image. npm and Cargo mounts belong to node (uid 1000); Python installs run as
root. Go gets a node-owned netrc and RUN-local `GOPRIVATE` and `GONOSUMDB`.
Custom harness RUNs receive no secrets. Worker and verification containers get
neither mounts nor credential environment variables. Local declarations are
not merged into the returned job config or composition metadata.

Tags hash the declaration and a one-way SHA-256 file digest. Install RUNs also
include a one-way cache salt: rotating a credential invalidates the install
layer, not just the tag. Changing a lockfile also rebuilds. Install output and
credentialed build-error details are withheld; package-manager temporary files
and authentication/log caches use tmpfs. An install can still leave the usual
failure marker, so use verification to check that dependencies were installed.
A credential selected as a dependency input (including a symlink or hardlink)
is rejected before building.

**Trust boundary:** build secrets are available to the package manager during
its download/install RUN, with dependency scripts and source builds disabled.
The package manager itself remains trusted; Podman secret mounts cannot stop a
compromised installer from copying or exfiltrating a secret. Dependency lifecycle
scripts run later without credentials, but are not otherwise made safe. Independent security review is required before merging
this feature, including package-manager-specific credential/cache behavior.

### Manual credential-isolation check

Unit tests stub Podman; they prove recipe, context, argument, error and cache
invariants, not the behavior of a real engine or package manager. Before merge,
use a dedicated, revocable read-only canary credential to install one private
dependency with each supported manager:

1. Build the composed image; check that verification can use the dependency
   offline. Repeat after rotating the canary and confirm the install RUN executes
   again (not just a new image tag).
2. Save `podman history --no-trunc IMAGE` and `podman image inspect IMAGE` to
   private temporary files. Check that neither contains the canary bytes or
   credential environment values. RUN text may name a mount target or digest;
   it must not contain the token.
3. Use `podman create IMAGE` (do not start it) and `podman export --output
   rootfs.tar CONTAINER` to inspect the final filesystem. Also use `podman save
   --format docker-archive --output image.tar IMAGE` and inspect **every unpacked
   layer**, not just the merged filesystem. Search file contents for the canary
   with a local scanner that returns only pass/fail, never matching secret lines.
   Check credential targets and manager caches/logs explicitly; no credential
   bytes may exist, even in a deleted lower-layer file.
4. Repeat with an intentional authentication failure. Capture build errors and
   job records/status/logs privately and check that no canary appears. Inspect
   the worker/verification container configuration for credential mounts or
   environment variables. Remove the inspection container and private archives,
   and revoke the canary when finished.
