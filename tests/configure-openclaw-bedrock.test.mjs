import "./helpers/isolate-global-config.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The Bedrock profiles passed --auth-choice openai-compatible-existing-server,
// which OpenClaw 2026.12.17 refuses, so installing one stopped there.
for (const [profile, model] of [["bedrock", "qwen.qwen3-coder-next"], ["bedrock-cheap", null]]) {
  test(`configure-openclaw.sh ${profile}: registers a custom endpoint under the id jobs ask for`, { skip: process.platform === "win32" }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nomarmy-bedrock-"));
    try {
      const log = path.join(dir, "log");
      fs.writeFileSync(path.join(dir, "openclaw"), `#!/usr/bin/env node
const fs = require("node:fs"), argv = process.argv.slice(2);
const stdin = argv.includes("paste-api-key") ? fs.readFileSync(0, "utf8").trim() : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, stdin }) + "\\n");
if (argv[0] === "config" && argv[1] === "get") console.log("none");
if (argv.includes("openai-compatible-existing-server")) { console.error("Unknown --auth-choice"); process.exit(1); }
`, { mode: 0o755 });
      const env = { ...process.env, HOME: dir, PATH: `${dir}${path.delimiter}${process.env.PATH}`, AWS_BEARER_TOKEN_BEDROCK: "test-key", NOMARMY_BEDROCK_REGION: "us-east-1" };
      for (const k of ["NOMARMY_BEDROCK_API_KEY", "NOMARMY_BEDROCK_BASE_URL", "NOMARMY_EXECUTION", "NOMARMY_PROFILE"]) delete env[k];
      const r = spawnSync("bash", [path.join(root, "scripts/configure-openclaw.sh"), profile], { encoding: "utf8", env });
      assert.equal(r.status, 0, r.stderr);
      const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const onboard = calls.find((c) => c.argv[0] === "onboard").argv;
      const flag = (name) => onboard[onboard.indexOf(name) + 1];
      assert.equal(flag("--auth-choice"), "custom-api-key");
      assert.equal(flag("--custom-provider-id"), "bedrock");
      assert.equal(flag("--custom-base-url"), "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1");
      if (model) assert.equal(flag("--custom-model-id"), model);
      const paste = calls.find((c) => c.argv.includes("paste-api-key"));
      assert.equal(paste.argv[paste.argv.indexOf("--provider") + 1], "bedrock");
      assert.equal(paste.stdin, "test-key");
      assert.ok(!calls.some((c) => c.argv.join(" ").includes("test-key")), "the key never appears in argv");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
