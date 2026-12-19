# Proofs and stronger evidence

Tests show that code works on the inputs someone chose. A proof checker (Lean, Dafny, Verus, Rattle) shows that code meets its contract on every input. nomArmy can use a proof checker as a job's verification, and it guards the two ways a worker could fake a proof:

- **Weakening the contract.** A worker that writes both the code and its contract can make them agree by changing either, just as it can weaken a test. Spec-first jobs keep the contract and the code apart.
- **Skipping the proof.** Every checker has escape hatches it accepts without a proof: Lean's `sorry` is only a warning, and `lake build` still succeeds. nomArmy refuses them.

What a proof guarantees is only what the contract says. Anthropic's [Rattle threat model](https://github.com/anthropics/rattle/blob/main/rattle/docs/THREAT_MODEL.md) puts it plainly: you can trust a program without reading its proofs, but you still need to review its contracts and the specifications they use. nomArmy is built around that: review the contracts, not the proofs.

## A proof profile

Mark a verification profile that runs a proof checker with `proof: true`:

```yaml
verification:
  proof:
    proof: true
    environment: none
    commands:
      - lake build
```

With a proof profile, a job's change is scanned for escape hatches. One anywhere in the lines the job added refuses the commit. A pass with none is recorded as **proved** in the job record (`proof.status`) and in its issues (`PROVED: ...`). Without `proof: true`, an escape hatch in a proof file only flags the job for review.

`proof:` is new in this version: an older nomArmy rejects a `.nomarmy.yml` that has it, so upgrade every machine that reads the file before adding it.

## Spec-first jobs

Run it in two jobs, ideally on two vendors:

1. **`mode: spec-first`** writes the contracts in the repository's proof language: signatures, pre and postconditions (`requires` and `ensures`), the specification functions they use, theorem statements. It doesn't write the implementation or the proofs. Instead it marks each part the build must write with a **hole**:

   ```lean
   def myMax (a b : Nat) : Nat :=
     -- nomarmy:impl
     0
     -- nomarmy:end

   /-- The result is at least each argument. -/
   theorem myMax_ge (a b : Nat) : a ≤ myMax a b ∧ b ≤ myMax a b := by
     -- nomarmy:impl
     sorry
     -- nomarmy:end

   -- nomarmy:impl
   -- nomarmy:end
   ```

   A hole is a line `// nomarmy:impl` (`--` in Lean, `#` in a Bazel file) and a line `// nomarmy:end`, each alone on its line, with a stub between them. The empty hole at the end is room for helper lemmas.

   The job commits only when:
   - it changed nothing but proof files
   - it marked at least one hole
   - no escape hatch sits outside a hole (it would be frozen, and the build could rely on it)
   - the contracts don't already verify with the stubs in place (stubs that pass mean the contracts are too weak), unless a stub is itself an escape hatch such as `sorry`

   **Read what it froze before you go on.** Everything outside the holes is the guarantee you're about to get.

2. **The build job** passes `frozen_specs_from: <spec job id>`. It starts from the spec job's commit, and every line outside the holes is frozen. The job commits only when:
   - no frozen line changed (adding, removing or moving a hole marker counts as a change)
   - every stub was replaced, with no escape hatch in the holes or in any new file
   - no existing proof file outside the frozen contracts, and no proof build configuration (`lakefile.*`, `lean-toolchain`, `lake-manifest.json`, `dfyconfig.toml`, `Cargo.toml`, Bazel workspace files), changed. A frozen contract can use definitions from those files, so changing them could change what the contract means.
   - nothing in the work can change what a frozen statement means, such as a new instance, notation or macro (see the table)
   - the proof profile passed

   A pass is recorded as proved against the frozen specification. When the spec job and the build ran on one vendor, the job says so (`SPECS AND CODE FROM ONE VENDOR`).

`frozen_specs: [paths]` freezes proof files that already exist at the base commit, outside their holes, for a build without a spec-first job. Both need a profile marked `proof: true`; admission refuses them otherwise.

An automatic correction round keeps the specs frozen.

## Escape hatches nomArmy refuses

Comments don't count; string literals do, because misreading where a string ends must never hide code.

| Language | Files | Skips a proof | Can change a frozen statement's meaning (checked next to frozen specs) |
|---|---|---|---|
| Lean 4 | `.lean` | `sorry`, `sorryAx`, `admit`, `axiom`, `native_decide`, `implemented_by`, `@[extern]`, `unsafe`, `debug.skipKernelTC`, `ofReduceBool`, `#exit`, `addDecl`, `run_cmd` and the other `run_` commands | `instance`, `notation`, `infix`, `prefix`, `postfix`, `macro`, `syntax`, `elab`, `variable`, `universe`, `attribute [...]` |
| Dafny | `.dfy` | `assume`, `{:axiom}`, `{:verify false}`, `{:extern}`, `{:only}`, a lemma, method or function with no body | |
| Verus | `.rs` files with `verus!` | `assume(...)`, `admit()`, `external_body`, `verifier::external`, `assume_specification`, `exec_allows_no_decreases_clause` | `#[cfg(...)]`, `macro_rules!` |
| Rattle | `.rt` | `extern` (a foreign function's contract is an axiom) | `#[cfg(...)]`, `macro_rules!` |
| Rattle's Bazel files | `BUILD`, `BUILD.bazel` | `axioms = [...]` | |

Limits:

- **This is a scan, not a parse.** It errs toward flagging. A Dafny set display (`{1, 2}`) in a contract can look like a body, so a bodiless declaration right after one can be missed. Recent Dafny versions warn about bodiless declarations themselves.
- **Not every axiom is visible.** Lean axioms that come from a library, and Rattle's printed axioms (`NAME.verdict.axioms`), still need reading.
- **Rattle can't run here.** It builds with Bazel and targets x86-64 Linux, and nomArmy has no Rattle harness yet. Its escape hatches are scanned, but its checker can't run in the sandbox.

## Lean in the sandbox

The `lean` harness (detected by a `lean-toolchain` file) installs the toolchain that file names, using a pinned and checksummed elan, so `lake build` runs with no network. Lake package dependencies such as Mathlib aren't fetched into the image yet, so a project that needs them can't build offline. See [the harness](../harnesses/lean/README.md).

For Dafny and Verus, point `NOMARMY_AGENT_IMAGE` at an image with the checker installed. Dafny has no prebuilt Linux arm64 release, which is what Podman runs on an Apple silicon Mac.

## How strong a criterion's evidence is

An acceptance criterion that's met also reports how strong its evidence is, strongest first: `proved`, `property`, `tested`, `manual`. `nomarmy acceptance check` prints `met (proved)` and `met (property)`; `--json` has `strength` on every met criterion.

- **proved**: a proof reference passed:

  ```yaml
  proven_by:
    - proof: Demo/Max.lean
      command: lake build Demo.Max
  ```

  The command must pass, and the proof file must hold no escape hatch. An escape hatch breaks the criterion without running the checker, which would accept it.
- **property**: a property-based test, which checks a rule over many generated inputs instead of a few chosen examples. nomArmy recognizes a named `{ file, test }` test that calls fast-check (`fc.assert`, `fc.property`) in its own block, in a file that imports `fast-check`.
- **tested**: example tests or commands.
- **manual**: only a manual check.

For ordinary code, nomArmy also checks a refactor against the base commit with CrossHair, and refuses new type errors and suppressions; see [What else nomArmy checks](your-repo.md#what-else-nomarmy-checks). For code that isn't proved, property-based tests are the realistic middle ground: Hypothesis for Python, fast-check for TypeScript. Strict type checking (`tsc --strict --noEmit`, `mypy --strict`) belongs in a verification profile too, as one more command that must pass.
