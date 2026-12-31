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
  const issued = statement(b, "2026-06-02", ids, "FP-602-A");
  assert.deepEqual(
    issued.invoices.map((i) => i.id),
    ["FP-602-A"],
  );
  assert.equal(issued.invoiceIssue(issued.invoices[0]), "");
  assert.equal(issued.invoiceState(issued.invoices[0]), "有效");
  assert.equal(issued.bill, undefined);
  assert.equal(issued.ready, false);
  assert.equal(b.invoices[0].eligible, false);
  assert.equal(b.invoices[0].status, "replaced");
  const old = statement(b, "2026-06-03", ids, "FP-602-A");
  assert.equal(old.invoiceState(old.invoices[0]), "已替换");
  assert.equal(old.bill, undefined);
  assert.equal(old.ready, false);
  const next = statement(b, "2026-06-03", ids, "FP-602-B");
  assert.equal(next.invoiceState(next.invoices[1]), "有效更正票");
  assert.equal(next.bill?.id, "FP-602-B");
  assert.equal(next.ready, true);
  assert.equal(next.selected.length, 3);
});

test("Each correction takes effect on its own day, even after all receipts arrive", () => {
  const b = structuredClone(getBatch("RL-0602"));
  const ids = b.receipts.map((r) => r.id);
  const second = b.invoices[1];
  b.invoices.push({
    ...second,
    id: "FP-602-C",
    issued_on: "2026-06-04",
    replaces: second.id,
  });
  second.status = "replaced";
  second.eligible = false;
  const intermediate = statement(b, "2026-06-03", ids, second.id);
  assert.deepEqual(intermediate.invoices.map(intermediate.invoiceState), [
    "已替换",
    "有效更正票",
  ]);
  assert.equal(intermediate.pending, 0);
  assert.equal(intermediate.ready, false);
  assert.equal(intermediate.bill, undefined);
  const last = statement(b, "2026-06-04", ids, "FP-602-C");
  assert.deepEqual(last.invoices.map(last.invoiceState), [
    "已替换",
    "已替换",
    "有效更正票",
  ]);
  assert.equal(last.ready, true);
});

test("Never restore void, pre-settlement, ambiguous or ineligible invoices", () => {
  const b = structuredClone(getBatch("RL-0602"));
  const ids = b.receipts.map((r) => r.id);
  const [first, second] = b.invoices;
  const historicalLabel = () =>
    statement(b, b.date, ids, first.id).invoiceState(first);
  first.issued_on = "2026-06-01";
  assert.equal(historicalLabel(), "开票早于结算");
  first.issued_on = b.date;
  first.status = "void";
  assert.equal(historicalLabel(), "已作废");
  first.status = "replaced";
  b.invoices.push({
    ...second,
    id: "FP-602-D",
    issued_on: b.date,
    replaces: null,
  });
  assert.equal(historicalLabel(), "待核验");
  b.invoices.pop();
  second.eligible = false;
  const latest = statement(b, second.issued_on, ids, second.id);
  assert.equal(latest.invoiceState(second), "待核验");
  assert.equal(latest.ready, false);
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
