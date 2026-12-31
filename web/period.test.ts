import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, attachEvidence, monthlyText, type Period } from "./period.ts";
import type { Batch } from "./types.ts";

const {
  periods,
  seed,
  extra,
  filled,
}: {
  periods: Record<string, Period[]>;
  seed: Batch[];
  extra: Batch[];
  filled: Batch;
} = JSON.parse(
  readFileSync(new URL("./snapshots.json", import.meta.url), "utf8"),
);

test("Monthly report carries May forward, excludes the wrong merchant, and drills down at cutoff", () => {
  const [may, june] = attachEvidence(periods.seed, seed);
  assert.equal(may.rows[0].day, "2026-05-31");
  assert.equal(june.rows[0].day, "2026-06-01");
  const all = analyze(june.rows);
  assert.equal(all.previous, 126000);
  assert.equal(all.total.closing, 500000);
  assert.equal(all.receiptCount, 6);
  assert.deepEqual(
    all.pending.map((r) => r.id),
    ["RL-0604"],
  );
  const rows = june.rows.filter((r) => r.batch.channel === "A");
  const text = monthlyText(june.month, "渠道 A", rows, String);
  assert.equal(analyze(rows).total.received, 7586000);
  assert.match(text, /BK-0601-02/);
  assert.doesNotMatch(text, /BK-0601-01|BK-0602-01/);
});

test("All four CSV states use consistent snapshots; a receipt does not clear the tax difference", () => {
  const withTopup = seed.map((b) => (b.id === filled.id ? filled : b));
  for (const [key, batches] of Object.entries({
    seed,
    extra: [...seed, ...extra],
    filled: withTopup,
    both: [...withTopup, ...extra],
  })) {
    const [may, june, july, aug] = attachEvidence(periods[key], batches);
    const cleared = key === "filled" || key === "both";
    assert.equal(may.closing, 126000);
    assert.equal(june.closing, cleared ? 0 : 500000);
    assert.equal(
      june.rows.find((r) => r.id === "RL-0604")?.batch.tax_diff,
      214,
    );
    if (aug) {
      assert.equal(july.closing, june.closing);
      assert.equal(aug.opening, june.closing);
      assert.equal(aug.rows.filter((r) => r.net).length, 2);
    }
  }
});

test("Stale or invalid summaries cannot be coupled with another snapshot", () => {
  assert.throws(() => attachEvidence(periods.filled, seed), /刷新账套/);
  assert.throws(
    () => attachEvidence(periods.seed, [...seed, ...extra]),
    /刷新账套/,
  );
  const swapped = structuredClone(periods.seed);
  swapped[1].rows[0].receipt_ids = ["BK-0601-01"];
  assert.throws(() => attachEvidence(swapped, seed), /刷新账套/);
  const drift = structuredClone(periods.seed);
  drift[0].closing++;
  assert.throws(() => attachEvidence(drift, seed), /刷新账套/);
});
