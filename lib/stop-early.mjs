// Ends a revert or planted-mistake run at the first real test failure: one
// test failing on what the code does settles the question, and the rest of the
// suite adds nothing. "Real" leaves out failures that only say the code is
// gone (lib/failure-attribution.mjs), which settle nothing.
//
// pytest: a plugin mounted read only (lib/stop-early/) that passes over
// missing-code failures, so a run that finds no real failure is the same run
// as before. vitest: --bail=1, for planted mistakes only. It stops at any
// failure, and after a revert the first one is often a missing import.
import { fileURLToPath } from "node:url";
import { MISSING_CODE_MARKS } from "./failure-attribution.mjs";

export const STOP_EARLY_DIR = fileURLToPath(new URL("./stop-early/", import.meta.url));
export const STOP_EARLY_TARGET = "/nomarmy-stop-early";
/** The plugin's own words (lib/stop-early/nomarmy_stop_early.py), printed when it ends a run. */
export const STOPPED_EARLY = "nomArmy: stopping after the first real test failure";
export const STOP_EARLY_ENV = Object.freeze({ NOMARMY_MISSING_CODE: MISSING_CODE_MARKS.join("\n") });

const PYTEST = /\b(?:pytest|py\.test)\b/;
const VITEST = /\bvitest\s+(?:run|related)\b(?![^\n;&|]*--bail)/g;

/**
 * The command to run in place of `command`, or null when nothing in it can be
 * stopped early. Set inside the shell, after the image's own environment, so
 * a PYTHONPATH or PYTEST_ADDOPTS the image sets is kept.
 * @param {string} command
 * @param {{ anyFailure?: boolean }} [options] anyFailure: stopping at any failure will do (planted mistakes)
 */
export function stopEarlyCommand(command, { anyFailure = false } = {}) {
  let text = String(command), bail = false;
  if (anyFailure) text = text.replace(VITEST, (found) => { bail = true; return `${found} --bail=1`; });
  const pytest = PYTEST.test(text);
  if (!pytest && !bail) return null;
  return { bail, pytest, command: pytest
    ? `export PYTHONPATH="${STOP_EARLY_TARGET}\${PYTHONPATH:+:$PYTHONPATH}" PYTEST_ADDOPTS="\${PYTEST_ADDOPTS:+$PYTEST_ADDOPTS }-p nomarmy_stop_early"\n${text}`
    : text };
}

/** The command set its own PYTHONPATH, so pytest couldn't load the plugin and ran no test. */
export const stopEarlyRefused = (result) => result?.exitCode !== 0
  && /nomarmy_stop_early/.test(`${result?.stdout ?? ""}\n${result?.stderr ?? ""}`)
  && !`${result?.stdout ?? ""}\n${result?.stderr ?? ""}`.includes(STOPPED_EARLY);

export const wasStoppedEarly = (result) => `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`.includes(STOPPED_EARLY);
