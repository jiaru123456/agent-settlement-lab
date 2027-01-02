import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "./offline.ts";
import {
  summarize,
  regressionSet,
  regressions,
  type FeedbackSet,
} from "./feedback.ts";
import { grade } from "./evaluation.ts";
import type { Batch, Answer, Role } from "./types.ts";
import { observed, type History } from "./copilot.ts";

const path = (id: string) => "/api/batches/" + id + "/";
const login = (username: Role) => request("/api/login", { username });
const book = async (id: string) =>
  (await request<Batch[]>("/api/batches")).find((b) => b.id === id)!;
async function ask(id: string, as_of: string, question = "生成对账报告") {
  const a = await request<Answer>(path(id) + "ask", { as_of, question });
  return { action: "propose", investigation_id: a.investigation_id! };
}

test("Offline plans require same scope, complete evidence and latest eligible receipts", async () => {
  await login("preparer");
  const post = (body: object) =>
    request<History>(path("RL-0531") + "copilot", body);
  await assert.rejects(post(await ask("RL-0531", "2026-05-31")));
  await assert.rejects(post(await ask("RL-0531", "2026-06-01", "差额")));
  await assert.rejects(post(await ask("RL-0603", "2026-06-03")));
  await assert.rejects(
    request(path("RL-0604") + "copilot", await ask("RL-0604", "2026-06-04")),
  );
  await login("reviewer");
  const reviewer = await ask("RL-0531", "2026-06-01");
  await assert.rejects(post(reviewer));
  await login("preparer");
  await assert.rejects(post(reviewer));
  const proposal = await ask("RL-0531", "2026-06-01");
  const task = (await post(proposal)).history[0];
  assert.equal(task.status, "waiting");
  assert.deepEqual(task.receipt_ids, ["BK-0531-01", "BK-0601-02"]);
  assert.equal(task.invoice_id, "FP-531-B");
  assert.deepEqual((await post(proposal)).history, [task]);
  await assert.rejects(post(await ask("RL-0531", "2026-06-01")));
  const submission = {
    receipt_ids: task.receipt_ids,
    invoice_id: task.invoice_id,
    revision: 0,
    task_id: task.id,
  };
  await assert.rejects(request(path(task.batch) + "submit", submission));
  const accept = { action: "accept", version: 1, task_id: task.id };
  await login("reviewer");
  await assert.rejects(post(accept));
  await login("preparer");
  const ready = (await post(accept)).history[0];
  assert.equal(ready.status, "ready");
  assert.deepEqual((await post(accept)).history, [ready]);
  assert.deepEqual((await book(task.batch)).vouchers, []);
  await request(path(task.batch) + "submit", submission);
  await request(path(task.batch) + "submit", submission);
  await assert.rejects(
    request(path(task.batch) + "submit", { ...submission, task_id: undefined }),
  );
  assert.equal(
    (await request<History>(path(task.batch) + "copilot")).history[0]
      .submitted_revision,
    1,
  );
  await login("reviewer");
  await assert.rejects(request("/api/feedback", { task_id: task.id }));
  await request(path(task.batch) + "review", { revision: 1 });
  await request(path(task.batch) + "review", { revision: 1 });
  assert.equal((await book(task.batch)).vouchers.length, 2);
});

test("Flagged plans need a safe explanation. Independent review deduplicates anonymous regression topics", async () => {
  await login("preparer");
  const id = "RL-0603";
  const post = (body: object) => request<History>(path(id) + "copilot", body);
  const first = (await post(await ask(id, "2026-06-03"))).history[0];
  const reject = {
    action: "reject",
    version: 1,
    task_id: first.id,
    reason: "请核实收款商户",
    category: "receipt",
  };
  for (const reason of ["", "demo@example.invalid", "换行\n原因"])
    await assert.rejects(post({ ...reject, reason }));
  const rejected = (await post(reject)).history[0];
  assert.deepEqual((await post(reject)).history, [rejected]);
  await assert.rejects(post({ ...reject, action: "modify" }));
  const second = (await post(await ask(id, "2026-06-03"))).history[0];
  const modified = (
    await post({ ...reject, action: "modify", task_id: second.id })
  ).history[0];
  assert.equal(modified.decision, "modify");
  assert.equal(modified.invoice_id, null);
  const promote = (task_id: string) =>
    request<FeedbackSet>("/api/feedback", { task_id });
  await assert.rejects(promote(first.id));
  await login("reviewer");
  await promote(first.id);
  await promote(first.id);
  const cases = await promote(second.id);
  assert.equal(cases.cases.length, 2);
  assert.equal(regressionSet(cases).length, 1);
  assert.ok(!JSON.stringify(cases).includes(reject.reason));
  const summary = summarize([first, rejected, modified]);
  assert.equal(summary.total, 2);
  assert.equal(summary.waiting, 1);
  assert.equal(summary.flags.length, 2);
  assert.equal(summary.counts.reject, 1);
  assert.equal(summary.counts.modify, 1);
  assert.equal(summarize([]).total, 0);
});

test("Each prelabelled synthetic feedback case grades citations, facts and tool paths independently", async () => {
  for (const sample of Object.values(regressions)) {
    const answer = await request<Answer>(path(sample.batch) + "ask", {
      as_of: sample.cutoff,
      question: sample.question,
    });
    assert.ok(grade(sample, "offline", answer).passed, sample.title);
    assert.ok(
      !grade(sample, "offline", { ...answer, evidence: ["wrong"] }).passed,
    );
    assert.ok(!grade(sample, "offline", { ...answer, answer: "" }).passed);
    assert.ok(!grade(sample, "offline", { ...answer, tools: [] }).passed);
  }
});

test("Manual submission invalidates a waiting plan without faking an AI acceptance", async () => {
  await login("preparer");
  const id = "RL-0602",
    url = path(id) + "copilot";
  const task = (await request<History>(url, await ask(id, "2026-06-03")))
    .history[0];
  const manual = {
    revision: 0,
    receipt_ids: task.receipt_ids,
    invoice_id: task.invoice_id,
  };
  const evidence = (await book(id)).evidence_version;
  await assert.rejects(request(path(id) + "submit", manual));
  await assert.rejects(
    request(path(id) + "submit", { ...manual, observed: observed(evidence) }),
  );
  await request(path(id) + "submit", {
    ...manual,
    observed: observed(evidence, task),
  });
  const stale = (await request<History>(url)).history[0];
  assert.equal(stale.status, "stale");
  assert.equal(stale.decision, null);
  assert.equal(stale.submitted_revision, null);
  await assert.rejects(
    request(url, { action: "accept", version: 1, task_id: task.id }),
  );
});

test("Offline snapshot and guarded handoff reject old documents, decisions and post-return drafts", async () => {
  await login("preparer");
  const id = "RL-0604";
  const page = path(id);
  const day = "2026-06-05";
  const before = await request<Batch>(page + "snapshot");
  await request("/api/import", { csv: await request<string>("/api/topup") });
  const batch = await request<Batch>(page + "snapshot");
  assert.notEqual(batch.evidence_version, before.evidence_version);
  await assert.rejects(
    request(page + "ask", {
      question: "生成对账报告",
      as_of: day,
      evidence_version: before.evidence_version,
    }),
  );
  const propose = (data: object) => request<History>(page + "copilot", data);
  const waiting = (await propose({ ...(await ask(id, day)), revision: 0 }))
    .history[0];
  const ready = (
    await propose({
      action: "modify",
      task_id: waiting.id,
      version: 1,
      category: "receipt",
      reason: "补收回单核对",
    })
  ).history[0];
  const submit = {
    revision: 0,
    receipt_ids: ready.receipt_ids,
    invoice_id: ready.invoice_id,
    task_id: ready.id,
    observed: observed(batch.evidence_version, ready),
  };
  for (const old of [
    observed(before.evidence_version, ready),
    observed(batch.evidence_version, waiting),
    observed(batch.evidence_version),
  ])
    await assert.rejects(
      request(page + "submit", { ...submit, observed: old }),
    );
  await assert.rejects(
    request(page + "submit", { ...submit, task_id: undefined }),
  );
  await request(page + "submit", submit);
  await request(page + "submit", submit);
  await assert.rejects(
    request(page + "submit", {
      ...submit,
      observed: observed(batch.evidence_version, waiting),
    }),
  );
  await login("reviewer");
  await request(page + "reject", { revision: 1, reason: "再查一遍" });
  await login("preparer");
  const report = await ask(id, day);
  await assert.rejects(propose(report));
  await assert.rejects(propose({ ...report, revision: 0 }));
  assert.equal(
    (await propose({ ...report, revision: 1 })).history[0].revision,
    1,
  );
});
