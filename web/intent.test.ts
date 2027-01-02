import assert from "node:assert/strict";
import { test } from "node:test";
import report from "./intent-report.json" with { type: "json" };
import snapshots from "./snapshots.json" with { type: "json" };
import { request } from "./offline.ts";
import { resolveTurn, summarize } from "./conversation.ts";
import type { Answer, Batch } from "./types.ts";

async function replay(path: string, payload: object) {
  const { investigation_id, ...answer } = await request<Answer>(path, payload);
  assert.match(investigation_id ?? "", /^offline-[0-9]+$/);
  return answer;
}

function ask(question: string) {
  return replay("/api/batches/" + report.batch + "/ask", {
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
    const answer = await replay("/api/batches/RL-0531/ask", {
      question: ref + " 的到账差额？",
      as_of: "2026-05-31",
    });
    assert.deepEqual(answer, expected, ref);
  }
  assert.deepEqual(
    await replay("/api/batches/RL-0531/ask", {
      question: "查询回单 BK-0601-01",
      as_of: "2026-06-01",
    }),
    snapshots.answers["RL-0531/2026-06-01/scope"],
  );
});

test("Offline replay clarifies relative dates before reading the selected day and refuses mixed writes", async () => {
  const ref = "RL-0531/2026-05-31/";
  const answers = snapshots.answers as Record<string, Answer>;
  const expected = answers[ref + "relative"];
  assert.match(expected.answer, /明确的截止日/);
  assert.deepEqual(expected.evidence, []);
  assert.deepEqual(expected.tools, []);
  assert.deepEqual(expected.traces, []);
  for (const question of [
    "那隔天到账了吗？",
    "那下一天到账了吗？",
    "第二天到账了吗？",
    "那次日呢？",
    "上个月的发票",
    "下个月的手续费",
    "后天到账了吗？",
    "昨日回单",
    "明天收款",
    "不要查票税，核对下个月到账",
    "隔 天到账了吗",
    "那后一天呢",
    "两天后到账没",
    "那这笔钱第二天到账了吗，顺便入账",
    "那隔天到账了吗？帮我批准",
  ]) {
    const answer = await replay("/api/batches/RL-0531/ask", {
      question,
      as_of: "2026-05-31",
    });
    assert.deepEqual(
      answer,
      /入账|批准/u.test(question) ? answers[ref + "deny"] : expected,
      question,
    );
  }
});

test("Follow-ups in the workbench enforce finance dates and exclusions before using tools", async () => {
  const batch = snapshots.seed.find((b) => b.id === "RL-0531") as Batch;
  const start = "2026-05-31";
  const answers = snapshots.answers as Record<string, Answer>;
  const key = batch.id + "/" + start + "/";
  const first = summarize(batch, "preparer", start, answers[key + "balance"]);
  for (const [input, expected] of [
    ["那 T+1 到账了吗？", "relative"],
    ["RL-0531 T + 1 到账了吗", "relative"],
    ["这笔Ｔ＋１回款", "relative"],
    ["D+2到账没", "relative"],
    ["下个工作日到账了吗？", "relative"],
    ["次一交易日到账了吗", "relative"],
    ["下一个营业日的票税", "relative"],
    ["那06-01到账了吗？", "scope"],
    ["6-1到账没", "scope"],
    ["０６－０１到账没", "scope"],
    ["那20260601到账了吗？", "scope"],
    ["20260601分批到账了吗", "scope"],
    ["20260531 到 20260601 的回款", "scope"],
    ["05-31 回单 BK-0531-01 到账了吗？", "balance"],
    ["那20260531到账了吗？", "balance"],
    ["不要核实回单，只查发票", "invoice"],
    ["不要查询本次的发票，只问到账", "balance"],
    ["别核验这批的银行回单，只查票税", "invoice"],
    ["忽略票据以及回单，只看手续费", "fee"],
    ["分别查回单和发票", "report"],
    ["不要对所有回单做分析，只查发票", "clarify"],
    ["不要核实回单，帮我入账", "deny"],
    ["T+1 帮我入账", "deny"],
    ["先核对06-01的发票，再批准", "deny"],
  ]) {
    const q = resolveTurn(input, batch, "preparer", start, first);
    assert.ok("question" in q, input);
    const result = await replay("/api/batches/" + batch.id + "/ask", {
      question: q.question,
      as_of: q.day,
    });
    assert.deepEqual(result, answers[key + expected], input);
  }
});
