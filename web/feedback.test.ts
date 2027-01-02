import assert from "node:assert/strict";
import { test } from "node:test";
import { request } from "./offline.ts";
import { regressionSet, summarize, type FeedbackSnapshot } from "./feedback.ts";
import type { Category, History } from "./copilot.ts";
import type { Answer, Role } from "./types.ts";

const url = "/api/feedback-snapshot";
const batch = "/api/batches/RL-0531/";
const login = (username: Role) => request("/api/login", { username });

async function reject(category: Category) {
  const report = await request<Answer>(batch + "ask", {
    question: "生成对账报告",
    as_of: "2026-06-01",
  });
  const proposal = await request<History>(batch + "copilot", {
    action: "propose",
    investigation_id: report.investigation_id,
    revision: 0,
  });
  const task = proposal.history[0];
  await request(batch + "copilot", {
    action: "reject",
    task_id: task.id,
    version: task.version,
    category,
    reason: "核对合成样例",
  });
  return { task_id: task.id };
}

test("Offline feedback always pairs decisions with their confirmed categories", async () => {
  await login("preparer");
  const first = await reject("receipt");
  const old = await request<FeedbackSnapshot>(url);
  await assert.rejects(request(url, first));
  const second = await reject("invoice");
  await login("reviewer");
  await request(url, second);
  const current = await request<FeedbackSnapshot>(url, first);
  assert.equal(summarize(old.history).total, 1);
  assert.equal(regressionSet(old).length, 0);
  assert.equal(summarize(current.history).total, 2);
  assert.equal(regressionSet(current).length, 2);
  assert.deepEqual(await request(url), current);
  assert.deepEqual(await request(url, first), current);
  assert.deepEqual(await request("/api/feedback"), { cases: current.cases });
});
