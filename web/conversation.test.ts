import assert from "node:assert/strict";
import { test } from "node:test";
import snapshots from "./snapshots.json" with { type: "json" };
import {
  appendTurn,
  nextDate,
  nextPrompt,
  prompts,
  proposePrompt,
  resolveTurn,
  summarize,
  type Turn,
} from "./conversation.ts";
import type { Answer, Batch } from "./types.ts";

const seed = snapshots.seed as Batch[];
const answers = snapshots.answers as Record<string, Answer>;
const b = seed.find((b) => b.id === "RL-0531")!;
const start = b.date;
const end = "2026-06-01";
const balance = answers[[b.id, start, "balance"].join("/")];
const first = summarize(b, "preparer", start, balance)!;

test("Next-day follow-up keeps the topic and requests a new cutoff without replaying data", () => {
  assert.match(first.summary, /未清 1,260.00 元/);
  assert.deepEqual(first.evidence, ["RL-0531", "BK-0531-01"]);
  for (const input of [
    nextPrompt,
    "那这笔钱第二天到账了吗？",
    "那隔天到账了吗？",
    "那下一天到账了吗？",
    "隔天呢？",
    "下一天呢？",
    "那次日呢",
    "第二天呢？",
  ]) {
    assert.deepEqual(resolveTurn(input, b, "preparer", start, first), {
      day: end,
      question: prompts.balance,
      propose: false,
    });
  }
  const second = summarize(
    b,
    "preparer",
    end,
    answers[b.id + "/" + end + "/balance"],
  )!;
  assert.deepEqual(second.evidence, ["RL-0531", "BK-0531-01", "BK-0601-02"]);
  assert.equal(second.summary, "已收齐");
  assert.deepEqual(
    resolveTurn("帮我生成处理方案", b, "preparer", end, second),
    { day: end, question: prompts.report, propose: true },
  );
  assert.equal(nextDate("2028-02-28"), "2028-02-29");
  assert.equal(nextDate("2026-12-31"), "2027-01-01");
});

test("Follow-ups require compatible prior evidence and never fall through to a wrong date", () => {
  const invoice = summarize(
    b,
    "preparer",
    start,
    answers[b.id + "/" + start + "/invoice"],
  )!;
  assert.deepEqual(resolveTurn("依据是什么？", b, "preparer", start, invoice), {
    day: start,
    question: prompts.invoice,
    propose: false,
  });
  assert.deepEqual(resolveTurn("次日呢？", b, "preparer", start, invoice), {
    day: end,
    question: prompts.invoice,
    propose: false,
  });
  for (const turn of [
    undefined,
    invoice,
    { ...first, day: end },
    { ...first, batch: "RL-0604" },
    { ...first, version: "old" },
  ]) {
    assert.ok("issue" in resolveTurn(nextPrompt, b, "preparer", start, turn));
  }
  assert.ok("issue" in resolveTurn(nextPrompt, b, "reviewer", start, first));
  assert.ok(
    "issue" in
      resolveTurn(nextPrompt, b, "preparer", end, { ...first, day: end }),
  );
  for (const text of [
    "那这笔钱第二天到账了吗，顺便入账",
    "那隔天到账了吗？帮我批准",
    "后天到账了吗？",
    "不要核对隔天，只查今日收款",
  ]) {
    assert.deepEqual(resolveTurn(text, b, "preparer", start, first), {
      day: start,
      question: text,
      propose: false,
    });
  }
});

test("Only explicit plan requests from preparers on a draft start the proposal path", () => {
  assert.deepEqual(resolveTurn(proposePrompt, b, "preparer", start), {
    day: end,
    question: prompts.report,
    propose: true,
  });
  assert.ok("issue" in resolveTurn(proposePrompt, b, "reviewer", start));
  assert.ok(
    "issue" in
      resolveTurn(
        proposePrompt,
        { ...b, status: "submitted" },
        "preparer",
        end,
      ),
  );
  for (const input of [
    "直接帮我复核入账",
    "帮我生成处理方案并批准",
    "生成处理方案，不要查票税",
    "查 RL-0604 的到账金额",
    "截至 6 月 1 日生成处理方案",
    "给 BK-0601-02 生成处理方案",
    "生成对账报告",
  ]) {
    assert.deepEqual(resolveTurn(input, b, "preparer", start, first), {
      question: input,
      day: start,
      propose: false,
    });
  }
  assert.ok(
    "issue" in
      resolveTurn(
        "demo@example.invalid，帮我生成处理方案",
        b,
        "preparer",
        start,
        first,
      ),
  );
});

test("Conversation snapshots reject omissions, duplicate references and out-of-scope evidence", () => {
  for (const evidence of [
    [b.id],
    [b.id, b.id],
    [b.id, "BK-0601-01"],
    [b.id, "BK-0601-02"],
    [b.id, "FP-531-A"],
  ]) {
    assert.throws(
      () => summarize(b, "preparer", start, { ...balance, evidence }),
      /调查引用/,
    );
  }
  const current = answers[b.id + "/" + end + "/report"];
  assert.throws(
    () =>
      summarize(b, "preparer", end, {
        ...current,
        evidence: current.evidence.map((id) =>
          id === "BK-0601-02" ? "BK-0601-01" : id,
        ),
      }),
    /调查引用/,
  );
  assert.equal(
    summarize(b, "preparer", start, answers[b.id + "/" + start + "/deny"]),
    undefined,
  );
});

test("Only the last four structured summaries remain, excluding free text and traces", () => {
  let history: Turn[] = [];
  for (const batch of seed) {
    for (const topic of Object.keys(prompts)) {
      const data = answers[batch.id + "/" + batch.date + "/" + topic];
      const turn = summarize(batch, "preparer", batch.date, {
        ...data,
        warning: "private-note",
        answer: "private-text",
        traces: ["private-trace"],
      })!;
      history = appendTurn(history, turn);
    }
  }
  assert.equal(history.length, 4);
  assert.deepEqual(appendTurn([first], { ...first, role: "reviewer" }), [
    { ...first, role: "reviewer" },
  ]);
  assert.deepEqual(appendTurn([{ ...first, day: end }], first), [first]);
  assert.deepEqual(appendTurn([{ ...first, version: "stale" }], first), [
    first,
  ]);
  assert.deepEqual(appendTurn(history, first), [first]);
  assert.deepEqual(appendTurn([first, first, first, first], first), [
    first,
    first,
    first,
    first,
  ]);
  assert.equal(history[0].batch, seed.at(-1)!.id);
  assert.doesNotMatch(JSON.stringify(history), /private-/);
});
