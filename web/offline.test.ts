import assert from "node:assert/strict";
import { test } from "node:test";
import { request } from "./offline.ts";
import type { Batch, Role } from "./types.ts";

const login = (username: Role) => request("/api/login", { username });
async function getBatch(id: string) {
  const book = await request<Batch[]>("/api/batches");
  return book.find((b) => b.id === id)!;
}

test("An offline retry is idempotent until rejection; resubmission requires the new draft revision", async () => {
  await login("preparer");
  const id = "RL-0603",
    path = "/api/batches/" + id;
  const submit = (revision: number) =>
    request(path + "/submit", {
      revision,
      receipt_ids: ["BK-0603-02"],
      invoice_id: null,
    });
  await submit(0);
  await submit(0);
  let b = await getBatch(id);
  assert.equal(b.revision, 1);
  assert.equal(b.audit.at(-1)?.outcome, "duplicate");
  await login("reviewer");
  await request(path + "/reject", { revision: 1, reason: "核对回单" });
  await login("preparer");
  await assert.rejects(submit(0), /版本已过期/);
  b = await getBatch(id);
  assert.equal(b.status, "draft");
  assert.equal(b.vouchers.length, 0);
  await submit(1);
  b = await getBatch(id);
  assert.equal(b.status, "submitted");
  assert.equal(b.revision, 2);
});

test("Simulated import times include later evidence and do not rewrite the previous event", async () => {
  await login("preparer");
  const before = await getBatch("RL-0604");
  const topup = await request<string>("/api/topup");
  await request("/api/import", { csv: topup });
  const b = await getBatch(before.id);
  assert.deepEqual(b.audit.slice(0, -1), before.audit);
  assert.equal(b.audit.at(-1)?.at_utc.slice(0, 10), "2026-06-05");
  assert.ok(b.audit.at(-1)!.at_utc > before.audit.at(-1)!.at_utc);
  await request("/api/import", { csv: topup });
  assert.deepEqual((await getBatch(b.id)).audit, b.audit);
  for (const item of await request<Batch[]>("/api/batches")) {
    const date = item.audit
      .filter((a) => a.outcome === "imported")
      .at(-1)!
      .at_utc.slice(0, 10);
    assert.ok(item.receipts.every((r) => r.booked_on <= date));
    assert.ok(item.invoices.every((i) => i.issued_on <= date));
  }
});
