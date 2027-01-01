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
