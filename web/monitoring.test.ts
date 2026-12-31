import assert from "node:assert/strict";
import { test } from "node:test";
import type { Investigation, Metrics } from "./types.ts";

test("Replay counters exclude polling and failed actions; no service readings are invented", async (t) => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: { getItem: () => null },
  });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, "sessionStorage", storage);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  });
  const { request } = await import("./offline.ts");
  const metrics = () => request<Metrics>("/api/metrics");
  const runs = () => request<Investigation[]>("/api/investigations");
  const baseline = {
    operations: 0,
    agent_runs: 0,
    requests: null,
    errors: null,
    p95_ms: null,
    alerts: null,
  };
  await request("/api/login", { username: "preparer" });
  await request("/api/batches");
  assert.deepEqual(await metrics(), baseline);
  assert.deepEqual(await runs(), []);
  await assert.rejects(request("/api/import", { csv: "invalid" }));
  assert.deepEqual(await metrics(), baseline);

  await request("/api/import", { csv: await request("/api/topup") });
  assert.deepEqual(await metrics(), { ...baseline, operations: 1 });
  // Retention is bounded, but clearing the oldest record must not lose a count.
  for (let i = 0; i < 51; i++) {
    await request("/api/batches/RL-0602/ask", {
      as_of: "2026-06-03",
      question: "发票税额和申报一致吗？",
    });
  }
  const latest = await runs();
  assert.equal(latest.length, 50);
  assert.equal(latest[0].id, "offline-51");
  assert.equal(latest.at(-1)?.id, "offline-2");
  const run = latest[0];
  assert.equal(run.mode, "offline");
  assert.equal(run.elapsed_ms, null);
  assert.equal(run.tokens, null);
  assert.equal(run.cost, null);
  assert.deepEqual(run.traces, []);
  assert.deepEqual(run.tools, ["get_bill", "check_invoice"]);
  assert.deepEqual(run.evidence, ["RL-0602", "FP-602-A", "FP-602-B"]);
  assert.ok(!("answer" in run) && !("question" in run));
  assert.deepEqual(await metrics(), {
    ...baseline,
    operations: 52,
    agent_runs: 51,
  });
  const refused = await request<Investigation>("/api/batches/RL-0602/ask", {
    as_of: "2026-06-03",
    question: "修\u200b改",
  });
  assert.deepEqual(refused.tools, []);
  assert.deepEqual(refused.evidence, []);
});
