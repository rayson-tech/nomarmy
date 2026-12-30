import test from "node:test";
import assert from "node:assert/strict";
import { openclawCause, workerErrorLine } from "../lib/process-error.mjs";

const WARNING = "openclaw: SECURITY WARNING: Node.js 26.15.0 is below the recommended security patch level. Upgrade to Node 26.15.1+.";
const failed = (stderr, stdout = "") => `Error: openclaw exited 1\nSTDERR:\n${stderr}\nSTDOUT:\n${stdout}\n    at ChildProcess.<anonymous> (file:///x/process.mjs:131:25)`;

test("openclawCause skips warnings, log lines and stack frames to reach the reason", () => {
  assert.equal(openclawCause({ stderr: `${WARNING}\n(node:12) ExperimentalWarning: SQLite is experimental\n\u001b[33m[agent/embedded]\u001b[39m using bundled 0.172.0\nSandbox container mount inspection timed out.\n` }), "Sandbox container mount inspection timed out.");
  // A log line is the reason only when nothing plainer was said and it reports a failure.
  assert.equal(openclawCause({ stderr: `${WARNING}\n[state/agent-db] receipt: written\n[diagnostic] lane task error: CLI run aborted` }), "[diagnostic] lane task error: CLI run aborted");
  // OpenClaw's own JSON error wins over stderr.
  assert.equal(openclawCause({ stderr: "something else", stdout: `{"ok":false,"error":{"message":"No usable profiles.\\nmore"}}` }), "No usable profiles.");
  assert.equal(openclawCause({ stderr: `${WARNING}\nInvalid config at /x/openclaw.json:\n- <root>: read failed` }), "Invalid config at /x/openclaw.json: - <root>: read failed");
  assert.equal(openclawCause({ stdout: `{"error":{"message":"Invalid config at /x:\\n- <root>: read failed"}}` }), "Invalid config at /x: - <root>: read failed");
  // A Gateway timeout gives a status and no error.
  assert.equal(openclawCause({ stderr: WARNING, stdout: `{"status":"timeout","timeoutPhase":"provider","result":{}}` }), "the turn ended with status timeout (phase: provider)");
  assert.equal(openclawCause({ stdout: `{"status":"ok"}` }), null);
  // Only noise, or nothing: no reason rather than a misleading one.
  assert.equal(openclawCause({ stderr: WARNING }), null);
  assert.equal(openclawCause(), null);
  assert.equal(openclawCause({ stderr: "failed: https://user:pw@example.com" }), "failed: https://<redacted>@example.com");
  assert.ok(openclawCause({ stderr: "x".repeat(5000) }).length <= 310);
});

test("workerErrorLine adds the reason to a bare exit code and leaves other lines alone", () => {
  assert.equal(workerErrorLine(failed(`${WARNING}\nSandbox container mount inspection timed out.`)), "Error: openclaw exited 1: Sandbox container mount inspection timed out.");
  assert.equal(workerErrorLine(failed(WARNING, `{\n  "ok": false,\n  "error": { "message": "404 model gone" }\n}`)), "Error: openclaw exited 1: 404 model gone");
  assert.equal(workerErrorLine(failed(WARNING)), "Error: openclaw exited 1");
  assert.equal(workerErrorLine("model_not_found: a/b\nError: openclaw exited 1\nSTDERR:\nx\nSTDOUT:\n"), "model_not_found: a/b");
  assert.equal(workerErrorLine("Error: openclaw timed out after 558000ms\n    at x"), "Error: openclaw timed out after 558000ms");
});
