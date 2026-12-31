import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Batch } from "./types.ts";
import { daysFor, statement, csvText, scenario } from "./reconciliation.ts";

const { seed }: { seed: Batch[] } = JSON.parse(
  readFileSync(new URL("./snapshots.json", import.meta.url), "utf8"),
);
const getBatch = (id: string) => seed.find((b) => b.id === id)!;

test("Daily view excludes future receipts and future invoice replacements", () => {
  const b = getBatch("RL-0531");
  assert.deepEqual(daysFor(b), ["2026-05-31", "2026-06-01"]);
  const old = statement(b, b.date, [], null);
  assert.equal(old.matched, 12610000);
  assert.equal(old.pending, 126000);
  assert.equal(old.invoices.length, 1);
  assert.equal(old.invoiceState(old.invoices[0]), "金额不符");
  const next = statement(
    b,
    "2026-06-01",
    b.receipts.map((r) => r.id),
    "FP-531-B",
  );
  assert.equal(next.pending, 0);
  assert.equal(next.invoiceState(next.invoices[0]), "已替换");
  assert.deepEqual(
    next.selected.map((r) => r.id),
    ["BK-0531-01", "BK-0601-02"],
  );
  assert.equal(next.ready, true);
});

test("Multiple same-month arrivals require the current invoice even for equal totals", () => {
  const b = getBatch("RL-0602");
  const ids = b.receipts.map((r) => r.id);
  const old = statement(b, "2026-06-03", ids, "FP-602-A");
  assert.equal(old.ready, false);
  const next = statement(b, "2026-06-03", ids, "FP-602-B");
  assert.equal(next.ready, true);
  assert.equal(next.selected.length, 3);
});

test("No invoice needed for zero fees and partial receipts cannot be submitted", () => {
  for (const [id, expected] of [
    ["RL-0603", true],
    ["RL-0604", false],
  ] as const) {
    const b = getBatch(id);
    assert.equal(
      statement(
        b,
        b.date,
        b.receipts.map((r) => r.id),
        b.invoices.at(0)?.id ?? null,
      ).ready,
      expected,
    );
  }
});
test("CSV quoting neutralizes textual formulas without modifying negative integer cents", () => {
  assert.equal(csvText([["=1", 'a"b', -42, null]]), `"'=1","a""b",-42,""`);
});

test("Fee sandbox accepts zero, rounds half up and rejects malformed rates", () => {
  assert.deepEqual(scenario(12800000, 64000, "51"), {
    bps: 51,
    fee: 65280,
    expected: 12734720,
    difference: 1280,
  });
  assert.deepEqual(scenario(12800000, 64000, "0"), {
    bps: 0,
    fee: 0,
    expected: 12800000,
    difference: -64000,
  });
  assert.equal(scenario(100, 0, "50")?.fee, 1);
  assert.equal(scenario(99, 0, "50")?.fee, 0);
  assert.equal(scenario(999_999_999_999, 0, "9999")?.fee, 999_899_999_999);
  for (const rate of ["", "10000", "-1", "12.3", "1e3", " 40"]) {
    assert.equal(scenario(12800000, 64000, rate), null);
  }
});
