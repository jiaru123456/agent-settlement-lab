import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Batch } from "./types.ts";
import { csvText } from "./reconciliation.ts";
import { evidenceIssue, fullDifference, taxTrial, worksheet } from "./tax.ts";

const { seed }: { seed: Batch[] } = JSON.parse(
  readFileSync(new URL("./snapshots.json", import.meta.url), "utf8"),
);
const specimen = (id: string) => seed.find((b) => b.id === id)!;
const b = specimen("RL-0604");

test("Tax trial in fen supports partial, matched and downward changes without updating the source", () => {
  assert.equal(fullDifference(b), "2.14");
  assert.deepEqual(taxTrial(b, "1.1"), {
    change: 110,
    revised: 2160,
    remaining: 104,
  });
  assert.deepEqual(taxTrial(b, fullDifference(b)), {
    change: 214,
    revised: 2264,
    remaining: 0,
  });
  assert.equal(b.declared_tax, 2050);
  assert.equal(b.pending, 500000);
  const over = { ...b, declared_tax: 2265, tax_diff: -1 };
  assert.equal(fullDifference(over), "0.01");
  assert.deepEqual(taxTrial(over, "0.01"), {
    change: -1,
    revised: 2264,
    remaining: 0,
  });
});

test("Tax trial rejects malformed amounts, overshoots, missing and mismatched evidence", () => {
  for (const invalid of [
    "",
    "2.15",
    "01",
    "-1",
    "2e0",
    " 1",
    "0.001",
    "1.",
    "1,2",
  ])
    assert.equal(taxTrial(b, invalid), null);
  for (const broken of [
    { ...b, invoices: [] },
    { ...b, invoices: b.invoices.map((i) => ({ ...i, eligible: false })) },
    { ...b, invoice_tax: 2263 },
  ]) {
    assert.ok(evidenceIssue(broken));
    assert.equal(taxTrial(broken, "0.01"), null);
    assert.equal(taxTrial(broken, "0")?.change, 0);
  }
  assert.equal(evidenceIssue(specimen("RL-0603")), "");
});

test("A declaration without an invoice needs review even if the fee is zero", () => {
  const missing = { ...specimen("RL-0603"), declared_tax: 50, tax_diff: -50 };
  assert.equal(evidenceIssue(missing), "缺少当前手续费发票");
  assert.equal(taxTrial(missing, "0.50"), null);
  assert.equal(taxTrial(missing, "0")?.change, 0);
});

test("A pending worksheet distinguishes the current invoice and preserves the replacement chain and note safely", () => {
  const corrected = specimen("RL-0531");
  const rows = worksheet(corrected, taxTrial(corrected, "0")!, "  =1+2  ");
  assert.deepEqual(
    rows.slice(5).map((r) => [r[0], r[2], r[6]]),
    [
      ["FP-531-A", null, "否"],
      ["FP-531-B", "FP-531-A", "是"],
    ],
  );
  assert.match(csvText(rows), /"'=1\+2"/);
  assert.equal(rows[2][5], 3623);
});
