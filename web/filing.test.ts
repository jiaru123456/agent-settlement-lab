import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Batch } from "./types.ts";
import { simulateFiling, matchesSource } from "./filing.ts";

const { seed }: { seed: Batch[] } = JSON.parse(
  readFileSync(new URL("./snapshots.json", import.meta.url), "utf8"),
);
const b = seed.find((x) => x.id === "RL-0604")!;
const invoice_id = b.invoices.find((i) => i.status === "active")!.id;
const initial = { invoice_id, version: 0, action: "draft" } as const;
const submit = { invoice_id, version: 1, action: "submit" } as const;
const approve = { invoice_id, version: 1, action: "approve" } as const;
const reject = {
  invoice_id,
  version: 1,
  action: "reject",
  reason: "amount",
} as const;
const first = simulateFiling(b, [], "preparer", initial);
const sent = simulateFiling(b, first, "preparer", submit);
const returned = simulateFiling(b, sent, "reviewer", reject);

test("Returned filings preserve the prior evidence across retry and resubmission", () => {
  assert.equal(simulateFiling(b, first, "preparer", initial), first);
  assert.equal(simulateFiling(b, sent, "preparer", submit), sent);
  assert.equal(simulateFiling(b, returned, "reviewer", reject), returned);
  const second = simulateFiling(b, returned, "preparer", {
    ...initial,
    version: 1,
  });
  const resubmitted = simulateFiling(b, second, "preparer", {
    ...submit,
    version: 2,
  });
  const result = simulateFiling(b, resubmitted, "reviewer", {
    ...approve,
    version: 2,
  });
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], returned[0]);
  assert.equal(result[0].reason, "amount");
  assert.equal(result[1].receipt, "SIM-RL-0604-V2");
  assert.equal(result[1].revised, 2264);
  assert.equal(b.declared_tax, 2050);
  assert.equal(
    simulateFiling(b, result, "reviewer", { ...approve, version: 2 }),
    result,
  );
  assert.throws(() =>
    simulateFiling(b, result, "reviewer", { ...reject, version: 2 }),
  );
  assert.throws(() => simulateFiling(b, resubmitted, "reviewer", approve));
});

test("Filing actions enforce roles, tax difference, current evidence and order", () => {
  assert.throws(() => simulateFiling(b, [], "reviewer", initial));
  assert.throws(() => simulateFiling(b, first, "reviewer", approve));
  assert.throws(() => simulateFiling(b, sent, "preparer", approve));
  assert.throws(() => simulateFiling(b, returned, "preparer", submit));
  assert.throws(() => simulateFiling(b, returned, "reviewer", approve));
  assert.throws(() =>
    simulateFiling(
      { ...b, tax_diff: 0, declared_tax: b.invoice_tax },
      [],
      "preparer",
      initial,
    ),
  );
  const changed = {
    ...b,
    invoices: b.invoices.map((i) => ({ ...i, id: "FP-NEW" })),
  };
  assert.equal(matchesSource(changed, sent[0]), false);
  assert.throws(() => simulateFiling(changed, sent, "reviewer", approve));
  const newer = simulateFiling(changed, sent, "preparer", {
    ...initial,
    invoice_id: "FP-NEW",
    version: 1,
  });
  assert.equal(newer[1].version, 2);
  assert.equal(newer[0].status, "submitted");
});

test("Offline filing payloads cannot supply amounts or non-string review reasons", () => {
  const extra = { ...initial, revised: 1 };
  assert.throws(() => simulateFiling(b, [], "preparer", extra));
  const invalid = { ...reject, reason: ["amount"] } as unknown as typeof reject;
  assert.throws(() => simulateFiling(b, sent, "reviewer", invalid));
});
