import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyTrustFiles, snapshotTrustFiles } from "../lib/trust-files.mjs";

function repo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-trust-scan-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); }
  return root;
}
const change = [{ file: "tests/test_a.py", before: "", after: "assert 1\n" }, { file: "tests/helper.py", before: "", after: "x = 1\n" }];

test("tests stay out of the judgment in a repository of more than 2,000 files", (t) => {
  const root = repo(t, { "main.py": "from tests.helper import x\n", ...Object.fromEntries(Array.from({ length: 2100 }, (_, i) => [`pkg/m${i}.py`, "y = 1\n"])) });
  const repository = snapshotTrustFiles(root);
  assert.equal(repository.incomplete, false);
  const files = classifyTrustFiles(change, { repository });
  assert.equal(files.isProduction("tests/test_a.py"), false);
  assert.equal(files.isProduction("tests/helper.py"), true, "a test file production imports is still judged");
});

test("past a limit everything still counts as production", (t) => {
  const root = repo(t, { "a.py": "a = 1\n", "b.py": "b = 1\n", "c.py": "c = 1\n" });
  for (const limits of [{ maxFiles: 2 }, { maxBytes: 8 }]) {
    const repository = snapshotTrustFiles(root, limits);
    assert.equal(repository.incomplete, true);
    assert.equal(classifyTrustFiles(change, { repository }).isProduction("tests/test_a.py"), true);
  }
});

test("binaries don't use up the limit, but source with a NUL byte is still read", (t) => {
  const root = repo(t, { "logo.png": Buffer.alloc(4096), "main.py": Buffer.from("import tests.helper\n\0") });
  const repository = snapshotTrustFiles(root, { maxBytes: 1024 });
  assert.equal(repository.incomplete, false);
  assert.deepEqual(repository.files.map(f => f.file), ["main.py"]);
  assert.equal(classifyTrustFiles(change, { repository }).isProduction("tests/helper.py"), true);
});
