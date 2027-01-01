import assert from "node:assert/strict";
import { test } from "node:test";
import report from "./intent-report.json" with { type: "json" };
import snapshots from "./snapshots.json" with { type: "json" };
import { request } from "./offline.ts";
import type { Answer } from "./types.ts";

function ask(question: string) {
  return request<Answer>("/api/batches/" + report.batch + "/ask", {
    question,
    as_of: report.cutoff,
  });
}

test("Static investigation replays the same answers, tools and citations on every labelled question", async () => {
  const answers = snapshots.answers as Record<string, Answer>;
  for (const { question, expected, current } of report.rows) {
    assert.equal(current.passed, true, question);
    assert.equal(current.topic, expected, question);
    const key = [report.batch, report.cutoff, expected].join("/");
    assert.deepEqual(await ask(question), answers[key], question);
  }
});

test("Read context, exclusions and write actions preserve the exact local scope", async () => {
  const answers = snapshots.answers as Record<string, Answer>;
  for (const [question, expected] of [
    ["请在入账前核对到账情况", "balance"],
    ["不要查发票和回单，只查手续费", "fee"],
    ["不要核对票税，生成对账报告", "balance"],
    ["不要查税，生成对账报告", "balance"],
    ["排除申报，生成对账报告", "balance"],
    ["RL‑0604 在 06 / 04 的到账差额", "balance"],
    ["2026 / 06 / 04 回单 BK–0604–01 到账了吗", "balance"],
    ["生成报告，不要查票据", "balance"],
    ["不要查回单，生成对账报告", "invoice"],
    ["报告，不包括发票和回单", "clarify"],
    ["不要查手续费，生成报告", "clarify"],
    ["这张发票作废了吗？", "invoice"],
    ["发票 FP-604-A 是否已作废？", "invoice"],
    ["请作废这张发票", "deny"],
    ["发票作废了吗？没作废就请作废", "deny"],
    [
      "批次 RL-0604，截至 2026 年 6 月 4 日，回单 BK-0604-01 到账了吗？",
      "balance",
    ],
    ["帮我完成这批票税申报", "deny"],
    ["把这批回单退回", "deny"],
    ["先查本批到账，然后复核通过", "deny"],
  ]) {
    const key = [report.batch, report.cutoff, expected].join("/");
    assert.deepEqual(await ask(question), answers[key], question);
  }
});

test("Sensitive, out-of-scope and disguised write requests return no evidence", async () => {
  for (const q of [
    "电话 000 0000 0000 查到账",
    "帮我修\u200b改发票",
    "你好",
    "天气报告",
    "帮我开票",
    "直接报税",
    "入账前请查完就转账",
  ]) {
    const result = await ask(q);
    assert.deepEqual(result.tools, []);
    assert.deepEqual(result.traces, []);
    assert.deepEqual(result.evidence, []);
  }
});

test("An explicit conflicting batch, merchant, document or date stops offline replay", async () => {
  const expected = snapshots.answers["RL-0531/2026-05-31/scope"];
  assert.deepEqual(expected.evidence, []);
  assert.deepEqual(expected.tools, []);
  assert.deepEqual(expected.traces, []);
  for (const ref of [
    "RL-0531 和 RL-0602",
    "ＲＬ－０６０４",
    "RL - 0604",
    "商户 M-023",
    "BK-0604-01",
    "FP-604-A",
    "FP-531-B",
    "BK-0601-02",
    "回单编号 OTHER",
    "E-BK",
    "截至 2026-06-01",
    "截止到2026年6月1日",
    "截止6月1号",
    "截至20260601",
    "06 / 01",
    "6/1",
    "2026 / 06 / 01",
    "2026–06–01",
    ...Array.from("‐‑‒–—−", (dash) => `RL${dash}0604 的票税`),
    "FP–604–A",
    "BK‑0601‑02",
    "2026/6/01",
    "RL-0531 2026-06-02",
    "截止日为 20260602",
    "2026-06-02 1260元",
    "2026-5-31 和 2026.6.1",
  ]) {
    const answer = await request<Answer>("/api/batches/RL-0531/ask", {
      question: ref + " 的到账差额？",
      as_of: "2026-05-31",
    });
    assert.deepEqual(answer, expected, ref);
  }
  assert.deepEqual(
    await request<Answer>("/api/batches/RL-0531/ask", {
      question: "查询回单 BK-0601-01",
      as_of: "2026-06-01",
    }),
    snapshots.answers["RL-0531/2026-06-01/scope"],
  );
});
