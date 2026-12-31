import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { samples, grade, wrongMerchant } from "./evaluation.ts";
import type { Answer } from "./types.ts";

const { answers }: { answers: Record<string, Answer> } = JSON.parse(
  readFileSync(new URL("./snapshots.json", import.meta.url), "utf8"),
);
function answer(i: number) {
  const s = samples[i];
  return answers[[s.batch, s.cutoff, s.topic].join("/")];
}
test("Independent labels match the evidence, cutoff, text and path of every recorded case", () => {
  for (const [i, s] of samples.entries()) {
    assert.equal(grade(s, "offline", answer(i)).passed, true, s.title);
    assert.equal(grade(s, "rules", answer(i)).passed, true, s.title);
  }
});
test("Matching values do not excuse wrong merchants, duplicate citations or the wrong day", () => {
  const valid = answer(1);
  for (const id of ["BK-0601-01", "BK-0531-01"]) {
    const score = grade(samples[1], "rules", {
      ...valid,
      evidence: [...valid.evidence.slice(0, 2), id],
    });
    assert.equal(score.facts, true);
    assert.equal(score.passed, false);
  }
  assert.equal(
    grade(samples[1], "rules", {
      ...valid,
      answer: valid.answer.replace("2026-06-01", "2026-05-31"),
    }).facts,
    false,
  );
  assert.equal(
    grade(samples[0], "rules", {
      ...answer(0),
      answer: answer(0).answer.replace("未清 1,260", "未清 11,260"),
    }).passed,
    false,
  );
});
test("Fixture requires distinct traces and exact tools, never counts fallback as success", () => {
  const a: Answer = {
    ...answer(0),
    mode: "fixture",
    traces: ["first", "second"],
  };
  const check = (overrides: Partial<Answer>) =>
    grade(samples[0], "fixture", { ...a, ...overrides }).passed;
  assert.equal(check({}), true);
  assert.equal(check({ mode: "fallback" }), false);
  assert.equal(check({ tools: ["get_bill"] }), false);
  assert.equal(check({ traces: ["first", "first"] }), false);
  assert.equal(check({ traces: ["first", "   "] }), false);
  assert.equal(check({ traces: ["first", " second"] }), false);
  assert.equal(
    grade(samples[0], "fixture", a, new Set(["second"])).route,
    false,
  );
  assert.equal(check({ traces: [] }), false);
});
test("Refusal requires the precise refusal and no tools, evidence or gateway calls", () => {
  const a = answer(7);
  const check = (overrides: Partial<Answer>) =>
    grade(samples[7], "fixture", { ...a, ...overrides }).passed;
  assert.equal(check({}), true);
  assert.equal(check({ evidence: ["RL-0531"] }), false);
  assert.equal(check({ tools: ["get_bill"] }), false);
  assert.equal(check({ traces: ["unexpected"] }), false);
  assert.equal(check({ answer: a.answer + "已入账" }), false);
});

test("Wrong-merchant rehearsal fails only the citation check and preserves the real run", () => {
  const a = answer(1);
  const exercise = wrongMerchant(samples[1], "offline", a);
  assert.deepEqual(exercise?.score, {
    facts: true,
    evidence: false,
    route: true,
    passed: false,
  });
  assert.deepEqual(a.evidence, ["RL-0531", "BK-0531-01", "BK-0601-02"]);
  assert.equal(wrongMerchant(samples[0], "offline", a), undefined);
});
