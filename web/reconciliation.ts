import type { Batch, Invoice } from "./types.ts";

export function daysFor(batch: Batch) {
  const dates = [
    batch.date,
    ...batch.receipts.map((r) => r.booked_on),
    ...batch.invoices.map((i) => i.issued_on),
  ];
  return [...new Set(dates)].filter((d) => d >= batch.date).sort();
}

/** Cutoff filters the document list before summing and resolving replacement links.
 * A later invoice must not change the visible label on a historical statement.
 * All posting rules still run independently on the server. */
export function statement(
  b: Batch,
  day: string,
  receiptIds: string[],
  invoiceId: string | null,
) {
  const receipts = b.receipts.filter((r) => r.booked_on <= day);
  const invoices = b.invoices.filter((i) => i.issued_on <= day);
  const replaced = new Set(invoices.map((i) => i.replaces).filter(Boolean));
  const matched = receipts
    .filter((r) => r.eligible)
    .reduce((sum, r) => sum + r.amount, 0);
  const pending = b.expected - matched;
  const selected = receipts.filter(
    (r) => receiptIds.includes(r.id) && r.eligible,
  );
  const chosen = selected.reduce((sum, r) => sum + r.amount, 0);
  const latest = day === daysFor(b).at(-1);
  const candidates = invoices.filter(
    (i) => !replaced.has(i.id) && i.status !== "void",
  );
  // A future correction changes the stored status and eligibility of its
  // predecessor. Historical labels follow only evidence visible on this day.
  const invoiceIssue = (i: Invoice) => {
    if (replaced.has(i.id)) return "已替换";
    if (i.status === "void") return "已作废";
    if (candidates.length !== 1) return "待核验";
    if (i.issued_on < b.date) return "开票早于结算";
    if (i.total !== b.fee) return "金额不符";
    if (latest && (i.status !== "active" || !i.eligible)) return "待核验";
    return "";
  };
  const invoiceState = (i: Invoice) =>
    invoiceIssue(i) || (i.replaces ? "有效更正票" : "有效");
  // Displaying historical validity must never make an old bill selectable.
  const bill = latest
    ? invoices.find((i) => i.id === invoiceId && !invoiceIssue(i))
    : undefined;
  const invalidNoFee =
    !b.fee && invoices.some((i) => i.status === "active" && i.total > 0);
  const ready =
    latest &&
    b.status === "draft" &&
    selected.length > 0 &&
    chosen === b.expected &&
    !invalidNoFee &&
    (!b.fee || !!bill);
  return {
    receipts,
    invoices,
    matched,
    pending,
    selected,
    chosen,
    bill,
    ready,
    invoiceIssue,
    invoiceState,
  };
}

export function csvText(rows: (string | number | null)[][]) {
  const quote = (cell: string | number | null) => {
    if (typeof cell === "number") return String(cell);
    const raw = cell ?? "";
    const text = /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
    return '"' + text.replace(/"/g, '""') + '"';
  };
  return rows.map((row) => row.map(quote).join(",")).join("\r\n");
}

/** Read-only what-if. Mirrors the service's per-batch half-up rounding in fen.
 * BigInt keeps the intermediate product exact even for the largest allowed CSV amounts. */
export function scenario(net: number, originalFee: number, text: string) {
  if (!/^[0-9]{1,4}$/.test(text) || !Number.isSafeInteger(net) || net < 0)
    return null;
  const bps = Number(text);
  const fee = Number((BigInt(net) * BigInt(bps) + 5_000n) / 10_000n);
  return { bps, fee, expected: net - fee, difference: fee - originalFee };
}
