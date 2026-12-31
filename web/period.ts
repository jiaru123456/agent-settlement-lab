import type { Batch } from "./types.ts";
import { daysFor } from "./reconciliation.ts";

type Totals = {
  opening: number;
  net: number;
  fee: number;
  expected: number;
  received: number;
  closing: number;
};
export type PeriodRow = Totals & { id: string; receipt_ids: string[] };
export type Period = Totals & { month: string; rows: PeriodRow[] };
export type Line = PeriodRow & { batch: Batch; day: string };
const empty = (): Totals => ({
  opening: 0,
  net: 0,
  fee: 0,
  expected: 0,
  received: 0,
  closing: 0,
});
const keys = Object.keys(empty()) as (keyof Totals)[];

export function sumRows(rows: Totals[]) {
  const totals = empty();
  for (const r of rows) for (const k of keys) totals[k] += r[k];
  return totals;
}

// Requests for the report and the batch list can straddle another user's import.
// Never attach a stale receipt list or invented evidence to a new balance.
export function attachEvidence(periods: Period[], batches: Batch[]) {
  const byId = new Map(batches.map((b) => [b.id, b]));
  function stale(): never {
    throw new Error("报表和单据版本不一致，请刷新账套后重试。");
  }
  const represented = new Set<string>();
  const output = periods.map((p) => {
    const rows = p.rows.map((r) => {
      const b = byId.get(r.id);
      if (!b) return stale();
      represented.add(b.id);
      const day = daysFor(b)
        .filter((d) => d.slice(0, 7) <= p.month)
        .at(-1);
      const current = b.date.startsWith(p.month);
      const eligible = b.receipts.filter((t) => t.eligible);
      const ids = eligible
        .filter((t) => t.booked_on.startsWith(p.month))
        .map((t) => t.id);
      const collected = (month: string) =>
        eligible.reduce(
          (sum, t) => (t.booked_on.slice(0, 7) <= month ? sum + t.amount : sum),
          0,
        );
      if (
        !day ||
        ids.length !== r.receipt_ids.length ||
        !ids.every((id) => r.receipt_ids.includes(id)) ||
        r.expected !== (current ? b.expected : 0) ||
        r.net !== (current ? b.net : 0) ||
        r.fee !== (current ? b.fee : 0) ||
        r.closing !== b.expected - collected(p.month) ||
        r.received !==
          eligible.reduce(
            (s, t) => s + (ids.includes(t.id) ? t.amount : 0),
            0,
          ) ||
        r.opening + r.expected - r.received !== r.closing
      )
        return stale();
      return { ...r, batch: b, day };
    });
    const totals = sumRows(rows);
    if (keys.some((k) => totals[k] !== p[k])) return stale();
    return { ...p, rows };
  });
  const last = periods.at(-1)?.month;
  if (
    represented.size !== batches.length ||
    batches.some((b) =>
      b.receipts.some(
        (t) => t.eligible && (!last || t.booked_on.slice(0, 7) > last),
      ),
    )
  )
    return stale();
  return output;
}

export function analyze(lines: Line[]) {
  const total = sumRows(lines);
  const pending = lines.filter((r) => r.closing > 0);
  const brought = lines.filter(
    (r) => r.batch.date.slice(0, 7) !== r.day.slice(0, 7) && r.received > 0,
  );
  return {
    total,
    pending,
    toCollect: sumRows(pending).closing,
    previous: sumRows(brought).received,
    receiptCount: lines.reduce((n, r) => n + r.receipt_ids.length, 0),
  };
}

export function monthlyText(
  month: string,
  scope: string,
  lines: Line[],
  amount: (n: number) => string,
) {
  const {
    total: t,
    pending,
    toCollect,
    previous,
    receiptCount,
  } = analyze(lines);
  return [
    month + " 收款核对简报 · " + scope,
    "本期涉及 " + lines.length + " 个批次，匹配 " + receiptCount + " 张回单。",
    "订单净额 " +
      amount(t.net) +
      " 元，扣除手续费 " +
      amount(t.fee) +
      " 元，新增应收 " +
      amount(t.expected) +
      " 元。",
    "期初未清 " +
      amount(t.opening) +
      " 元，加本期应收，减本期到账 " +
      amount(t.received) +
      " 元，期末净未清 " +
      amount(t.closing) +
      " 元。",
    "本期收到以前月份的回款 " + amount(previous) + " 元，已含在本期到账中。",
    pending.length
      ? pending.length + " 笔待收，共 " + amount(toCollect) + " 元。"
      : "本期无未清款项。",
    ...pending.map(
      (r) => r.id + " 待收 " + amount(r.closing) + " 元，跟进补收回单。",
    ),
    "本期到账依据",
    ...lines.map(
      (r) => r.id + " · " + (r.receipt_ids.join("、") || "无匹配回单"),
    ),
    "按单据日期和合格回单汇总，含未入账批次。仅供核对，不执行关账或申报。",
  ].join("\n");
}
