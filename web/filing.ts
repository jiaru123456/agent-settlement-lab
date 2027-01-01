import { evidenceIssue } from "./tax.ts";
import type { Batch, Role } from "./types.ts";

export const filingStatus = {
  draft: "草稿",
  submitted: "待复核",
  returned: "已退回",
  approved: "复核通过",
};
export const returnReasons = {
  evidence: "请复查票据依据",
  amount: "请复查调整金额",
};
export type FilingVersion = {
  version: number;
  status: keyof typeof filingStatus;
  invoice_id: string;
  original: number;
  revised: number;
  receipt: string | null;
  reason: keyof typeof returnReasons | null;
  created_at: string;
  submitted_at: string | null;
  reviewed_at: string | null;
};
export type FilingChange = { version: number; invoice_id: string } & (
  | { action: "draft" | "submit" | "approve"; reason?: never }
  | { action: "reject"; reason: keyof typeof returnReasons }
);
export function filingSource(b: Batch) {
  const invoice = b.invoices.find((i) => i.status === "active");
  const issue =
    evidenceIssue(b) ||
    (!b.tax_diff ? "票税一致，无需更正" : !invoice ? "缺少有效票据" : "");
  return { invoice, issue };
}
export function matchesSource(b: Batch, item: FilingVersion) {
  const { invoice, issue } = filingSource(b);
  return (
    !issue &&
    item.invoice_id === invoice?.id &&
    item.original === b.declared_tax &&
    item.revised === b.invoice_tax
  );
}

// The public demo keeps immutable snapshots in this tab only.
export function simulateFiling(
  b: Batch,
  history: FilingVersion[],
  actor: Role,
  p: FilingChange,
): FilingVersion[] {
  const { invoice, issue } = filingSource(b);
  const last = history.at(-1);
  const n = last?.version ?? 0;
  const at = new Date().toISOString();
  const { action, version, invoice_id } = p;
  if (
    Object.keys(p).some(
      (k) => !["action", "invoice_id", "reason", "version"].includes(k),
    ) ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    version > 2147483647
  )
    throw Error("无效的申报参数");
  if (
    actor !==
    (action === "draft" || action === "submit" ? "preparer" : "reviewer")
  )
    throw Error("当前角色无权执行");
  if (
    action === "reject"
      ? typeof p.reason !== "string" || !Object.hasOwn(returnReasons, p.reason)
      : p.reason !== undefined
  )
    throw Error("无效的退回原因");
  if (issue || !invoice || invoice.id !== invoice_id)
    throw Error(issue || "票据已更换，请重新核对");
  const current = last && matchesSource(b, last);
  if (action === "draft") {
    if (current && last.status === "draft" && version === n - 1) return history;
    if (version !== n || (current && last.status !== "returned"))
      throw Error("申报版本或状态已变化");
    return [
      ...history,
      {
        version: n + 1,
        status: "draft",
        invoice_id,
        original: b.declared_tax,
        revised: b.invoice_tax,
        created_at: at,
        submitted_at: null,
        reviewed_at: null,
        reason: null,
        receipt: null,
      },
    ];
  }
  if (!current || version !== n) throw Error("申报版本已过期");
  const replace = (patch: Partial<FilingVersion>): FilingVersion[] => [
    ...history.slice(0, -1),
    { ...last, ...patch },
  ];
  if (action === "submit") {
    if (last.status === "submitted") return history;
    if (last.status === "draft")
      return replace({ status: "submitted", submitted_at: at });
  }
  if (action === "reject") {
    if (last.status === "returned" && last.reason === p.reason) return history;
    if (last.status === "submitted")
      return replace({ status: "returned", reason: p.reason, reviewed_at: at });
  }
  if (action === "approve") {
    if (last.status === "approved") return history;
    if (last.status === "submitted")
      return replace({
        status: "approved",
        receipt: "SIM-" + b.id + "-V" + n,
        reviewed_at: at,
      });
  }
  throw Error("申报状态已变化，请刷新");
}
