import type { Batch, Invoice } from "./types.ts";

export function evidenceIssue(b: Batch) {
  const current = b.invoices.find((i) => i.status === "active");
  if ((b.fee || b.declared_tax) && !current) return "缺少当前手续费发票";
  if (current && !current.eligible) return current.reason || "当前票据待核验";
  if (
    b.invoice_tax !== (current?.tax ?? 0) ||
    b.tax_diff !== b.invoice_tax - b.declared_tax
  )
    return "票税快照不一致，请刷新";
  return "";
}

export const invoiceStatus = (i: Invoice) =>
  i.status === "replaced"
    ? "已替换"
    : i.status === "void"
      ? "已作废"
      : i.eligible
        ? "当前票"
        : "当前票待核验";

type Trial = { change: number; revised: number; remaining: number };

/** The user enters an unsigned amount in yuan. Direction follows the signed
 * difference. Do not allow overshoot, invalid evidence or fractional fen. */
export function taxTrial(b: Batch, input: string): Trial | null {
  if (!/^(0|[1-9]\d{0,9})(?:\.\d{1,2})?$/.test(input)) return null;
  const [yuan, fraction = ""] = input.split(".");
  const magnitude = Number(yuan) * 100 + Number(fraction.padEnd(2, "0"));
  if (magnitude > Math.abs(b.tax_diff) || (magnitude && evidenceIssue(b)))
    return null;
  const change = magnitude ? Math.sign(b.tax_diff) * magnitude : 0;
  return {
    change,
    revised: b.declared_tax + change,
    remaining: b.tax_diff - change,
  };
}

export const fullDifference = (b: Batch) => {
  const fen = Math.abs(b.tax_diff);
  return Math.floor(fen / 100) + "." + String(fen % 100).padStart(2, "0");
};

/** Store totals only once, separate from per-invoice evidence. */
export function worksheet(b: Batch, trial: Trial, note: string) {
  return [
    ["模拟票税核对底稿", "待人工复核", "未写入账套，未提交申报"],
    [
      "批次",
      "结算日",
      "商户",
      "渠道",
      "手续费(分)",
      "票面税额(分)",
      "申报样例(分)",
      "原差异(分)",
      "模拟调整(分)",
      "试算申报额(分)",
      "剩余差异(分)",
      "票据核查",
      "核查说明",
    ],
    [
      b.id,
      b.date,
      b.merchant,
      b.channel,
      b.fee,
      b.invoice_tax,
      b.declared_tax,
      b.tax_diff,
      trial.change,
      trial.revised,
      trial.remaining,
      evidenceIssue(b) || (b.fee ? "已匹配手续费" : "免手续费"),
      note.trim(),
    ],
    [],
    [
      "票号",
      "开票日",
      "更正前票号",
      "状态",
      "价税合计(分)",
      "税额(分)",
      "计入当前票面税额",
      "核验备注",
    ],
    ...b.invoices.map((i) => [
      i.id,
      i.issued_on,
      i.replaces,
      invoiceStatus(i),
      i.total,
      i.tax,
      i.status === "active" ? "是" : "否",
      i.reason,
    ]),
  ];
}
