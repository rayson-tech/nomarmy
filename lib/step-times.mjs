// Where a job's time went, step by step, on the job's own record. Working it
// out used to mean lining up log timestamps (a real Senti report).
//
// A job moves through its steps in order, so each start() ends the step
// before it and the steps add up to the whole job. Every sandbox run nomArmy
// makes meanwhile is recorded under the step it ran in, found through async
// context so no caller has to pass a clock along.
import { AsyncLocalStorage } from "node:async_hooks";

const current = new AsyncLocalStorage();
const MAX_COMMAND_CHARS = 300;
const clip = (command) => { const text = String(command ?? "").replace(/\s+/g, " ").trim(); return text.length > MAX_COMMAND_CHARS ? `${text.slice(0, MAX_COMMAND_CHARS - 3)}...` : text; };
const seconds = (ms) => Math.round(ms / 100) / 10;

export function createStepClock({ now = Date.now, startedMs = now() } = {}) {
  const steps = [];
  let open = { step: "setup", startedMs, runs: [] };
  const close = () => { if (open) { open.ms = Math.max(0, now() - open.startedMs); steps.push(open); open = null; } };
  return {
    start(step) { if (open?.step === step) return; close(); open = { step, startedMs: now(), runs: [] }; },
    addRun(run) { open?.runs.push(run); },
    /** Every step so far, the open one included. A step entered twice is one line. */
    summary() {
      const all = [...steps, ...(open ? [{ ...open, ms: Math.max(0, now() - open.startedMs) }] : [])];
      const merged = new Map();
      for (const { step, ms, runs } of all) {
        const into = merged.get(step) ?? { step, ms: 0, runs: [] };
        into.ms += ms; into.runs.push(...runs);
        merged.set(step, into);
      }
      return [...merged.values()].map(({ step, ms, runs }) => ({ step, seconds: seconds(ms), ...(runs.length ? { runs } : {}) }));
    },
  };
}

export const withStepClock = (clock, fn) => current.run(clock, fn);

/** One sandbox run of nomArmy's own, under the current job's current step. */
export function recordRun({ name, status, elapsedMs, waitedMs = 0, commandTimes = [] }) {
  current.getStore()?.addRun({ name, status, seconds: seconds(elapsedMs),
    ...(waitedMs >= 1000 ? { waitedSeconds: seconds(waitedMs) } : {}),
    commands: commandTimes.map(({ command, ms, ...rest }) => ({ command: clip(command), seconds: Number.isFinite(ms) ? seconds(ms) : null, ...rest })) });
}

// Test runners, type checkers excluded: what a nom spends proving its work.
const TEST_RUNNER = /\b(?:pytest|py\.test|vitest|jest|mocha|playwright test|node (?:\S+ )*--test|(?:npm|pnpm|yarn) (?:run )?test\S*|go test|cargo (?:test|nextest)|unittest|tox|nox|rspec|phpunit|mvn (?:\S+ )*test|gradlew? (?:\S+ )*test)\b/;
const squash = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
const MAX_LISTED = 40;

/**
 * A nom's own test runs, from its timed commands (lib/transcript.mjs).
 * `profileCommands`: a run that contains one of the profile's own test
 * commands whole is marked, since nomArmy runs those itself afterwards.
 */
export function workerTestRuns(commands, { profileCommands = [] } = {}) {
  const full = profileCommands.map(squash).filter((c) => TEST_RUNNER.test(c));
  const tests = (commands ?? []).filter((c) => TEST_RUNNER.test(c.command));
  const runs = tests.map((c) => {
    const text = squash(c.command), at = Math.max(0, text.search(TEST_RUNNER) - 40);
    return { command: clip(text.slice(at)), seconds: c.ms == null ? null : seconds(c.ms), exitCode: c.exitCode ?? null,
      ...(full.some((f) => text.includes(f)) ? { profileCommand: true } : {}) };
  });
  return { count: runs.length, seconds: seconds(tests.reduce((sum, c) => sum + (c.ms ?? 0), 0)),
    profileCommandRuns: runs.filter((r) => r.profileCommand).length,
    runs: [...runs].sort((a, b) => (b.seconds ?? 0) - (a.seconds ?? 0)).slice(0, MAX_LISTED) };
}
