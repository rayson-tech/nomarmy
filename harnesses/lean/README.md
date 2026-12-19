# lean

Installs the Lean 4 toolchain that the repository's `lean-toolchain` file names, with [elan](https://github.com/leanprover/elan) (pinned, checksummed), so workers and verification can run `lake build` or `lean` with no network.

Mark the profile that runs the checker `proof: true` in `.nomarmy.yml`. nomArmy then records a pass as **proved** when the change adds no proof escape hatch (`sorry`, `admit`, `axiom`, `native_decide`, `implemented_by`, `unsafe`, ...). Lean accepts `sorry` with only a warning, so without that check a build that passes proves nothing.

```yaml
verification:
  proof:
    proof: true
    commands:
      - lake build
```

Limits:

- Only the toolchain is installed. Lake package dependencies (such as Mathlib) aren't fetched into the image yet, so a project that requires them can't build offline.
- elan downloads the toolchain from the Lean releases at image build time; elan itself is pinned by checksum.
