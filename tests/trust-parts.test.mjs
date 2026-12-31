import test from "node:test";
import assert from "node:assert/strict";
import { evaluateDiffTrust, splitTrustHunks, trustDiffEvidence, TRUST_EVIDENCE_CHARS, TRUST_MAX_PARTS } from "../lib/trust-judgment.mjs";
import { resetJevBreaker } from "../lib/validators.mjs";

const file = (name, chars, text = "x") => ({ file: name, before: "", after: `${text}\n${"y".repeat(chars)}\n` });
const reply = (p = {}) => ({ answers: Object.fromEntries(["access", "checks", "data", "harm"].map(key => [key, { probabilities: { yes: p[key] ?? 0 } }])) });
async function judge(fileChanges, askJev, extra = {}) {
  resetJevBreaker();
  const sent = [];
  const trust = await evaluateDiffTrust({ fileChanges, jev: { key: "fixture" }, askJev: async ({ state }) => { sent.push(state.diff); return askJev(state.diff); }, ...extra });
  resetJevBreaker();
  return { trust, sent };
}
const reasons = trust => trust.reasons.map(r => r.reason);

test("a diff over the limit is judged in parts, and one risky part decides", async () => {
  const changes = [file("a.mjs", 40000), file("b.mjs", 40000), file("c.mjs", 40000, "RISKY")];
  const { trust, sent } = await judge(changes, diff => reply(diff.includes("RISKY") ? { access: 0.95 } : { access: 0.1, data: 0.3 }));
  assert.equal(sent.length, 3);
  assert.ok(sent.every(diff => diff.length <= TRUST_EVIDENCE_CHARS && diff.startsWith("--- a/")));
  assert.equal(sent.join(""), trustDiffEvidence(changes), "nothing is lost or sent twice");
  assert.equal(trust.level, "human");
  assert.deepEqual(trust.judgment, { status: "available", validator: "jev", answers: { access: 0.95, checks: 0, data: 0.3, harm: 0 }, error: null, parts: { judged: 3, total: 3 } });
  // It names the risky part, not every edit in the diff.
  assert.deepEqual(reasons(trust), [
    `the diff is too large to judge at once (${trustDiffEvidence(changes).length} characters); 3 of 3 parts were judged separately; review it`,
    "The diff may change access control at c.mjs:1 (jev, probability 0.95).",
  ]);
});

test("a split diff needs review even when every part looks harmless, and never lowers a level", async () => {
  const changes = [file("a.mjs", 40000), file("b.mjs", 40000)];
  assert.equal((await judge(changes, () => reply())).trust.level, "review");
  assert.equal((await judge(changes, () => reply(), { previous: { level: "human", reasons: [] } })).trust.level, "human");
});

test("a failed part is reported as partial, and the finished parts still count", async () => {
  const changes = [file("a.mjs", 40000, "RISKY"), file("b.mjs", 40000, "BROKEN")];
  const { trust } = await judge(changes, async diff => {
    if (diff.includes("BROKEN")) { await new Promise(r => setTimeout(r, 20)); throw Error("offline"); }
    return reply({ checks: 0.9 });
  });
  assert.equal(trust.level, "human");
  assert.equal(trust.judgment.status, "partial");
  assert.equal(trust.judgment.error, "1 of 2 parts judged; offline");
  assert.match(reasons(trust)[0], /1 of 2 parts were judged separately; review it$/);
  const none = (await judge(changes, async () => { throw Error("offline"); })).trust;
  assert.equal(none.level, "review");
  assert.equal(none.judgment.status, "unavailable");
  assert.match(reasons(none)[0], /^the diff is too large to judge \(\d+ characters\); review it$/);
});

test("a hunk no part can hold is flagged by location, not dropped", async () => {
  const { trust, sent } = await judge([file("huge.mjs", 70000), file("b.mjs", 100)], () => reply());
  assert.equal(sent.length, 1);
  assert.equal(trust.level, "review");
  assert.equal(trust.judgment.status, "partial");
  assert.equal(trust.judgment.error, "1 of 2 parts judged; too large to judge: huge.mjs:1");
});

test("the number of parts and the total time are capped", async () => {
  const many = Array.from({ length: TRUST_MAX_PARTS + 2 }, (_, i) => file(`f${i}.mjs`, 40000));
  const { trust, sent } = await judge(many, () => reply());
  assert.equal(sent.length, TRUST_MAX_PARTS);
  assert.equal(trust.judgment.error, `${TRUST_MAX_PARTS} of ${many.length} parts judged; only the first ${TRUST_MAX_PARTS} parts are judged`);
  const late = await judge(many, () => reply(), { partsBudgetMs: 0 });
  assert.equal(late.sent.length, 0);
  assert.equal(late.trust.level, "review");
  assert.match(late.trust.judgment.error, /^0 of 10 parts judged; Trust validator ran out of time\./);
});

test("a diff at the limit is one request, and an opted-out or judge-only repo sends no parts", async () => {
  const at = [{ file: "a.mjs", before: "", after: "x".repeat(TRUST_EVIDENCE_CHARS - trustDiffEvidence([{ file: "a.mjs", before: "", after: "x" }]).length + 1) }];
  assert.equal(trustDiffEvidence(at).length, TRUST_EVIDENCE_CHARS);
  const one = await judge(at, () => reply());
  assert.equal(one.sent.length, 1);
  assert.deepEqual(one.trust, { level: "normal", reasons: [], checks: [], judgment: { status: "available", validator: "jev", answers: { access: 0, checks: 0, data: 0, harm: 0 }, error: null } });
  const big = [file("a.mjs", 40000), file("b.mjs", 40000)];
  assert.equal((await judge(big, () => assert.fail("opted out"), { judgment: false })).trust.judgment.status, "disabled");
  const judged = await judge(big, () => assert.fail("no Jev"), { jev: null, judge: {}, askJudge: async () => assert.fail("not split for a judge") });
  assert.equal(judged.trust.judgment.error, "Trust evidence exceeds the validator budget.");
});

test("splitting keeps a file's hunks together where they fit", () => {
  const hunk = (name, line, size) => ({ file: name, line, text: "z".repeat(size) });
  const names = parts => parts.map(part => part.map(h => `${h.file}:${h.line}`));
  const { parts, oversized } = splitTrustHunks([hunk("a", 1, 50), hunk("b", 1, 30), hunk("b", 9, 30), hunk("c", 1, 80), hunk("c", 9, 80), hunk("d", 1, 500)], 110);
  assert.deepEqual(names(parts), [["a:1"], ["b:1", "b:9"], ["c:1"], ["c:9"]]);
  assert.deepEqual(names([oversized]), [["d:1"]]);
});
