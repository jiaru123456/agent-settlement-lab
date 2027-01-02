/** Wire contract shared by the signed-in service and the isolated walkthrough. */
export type Category = "receipt" | "invoice" | "amount" | "other";
export type Decision = "accept" | "modify" | "reject";
export type Task = {
  id: string;
  batch: string;
  investigation_id: string;
  as_of: string;
  revision: number;
  version: number;
  status: "waiting" | "ready" | "rejected" | "submitted" | "stale";
  receipt_ids: string[];
  invoice_id: string | null;
  decision: Decision | null;
  category: Category | null;
  reason: string | null;
  created_at: string;
  decided_at: string | null;
  submitted_revision: number | null;
  mode: string;
  traces: string[];
  evidence: string[];
};
export type History = { history: Task[] };
// What the preparer saw before sending, independent of the optional link
// to an accepted suggestion. Even a manual submission carries this guard.
export type Observed = {
  evidence_version: string;
  task_id: string | null;
  task_version: number | null;
};
export function observed(evidence: string, latest?: Task): Observed {
  return {
    evidence_version: evidence,
    task_id: latest?.id ?? null,
    task_version: latest?.version ?? null,
  };
}

export type TaskAction =
  | { action: "propose"; investigation_id: string; revision: number }
  | { action: "accept"; task_id: string; version: number }
  | {
      action: "modify" | "reject";
      task_id: string;
      version: number;
      category: Category;
      reason: string;
    };
export const categoryNames: Record<Category, string> = {
  receipt: "回单归属",
  invoice: "票据与税额",
  amount: "金额差异",
  other: "其他",
};
export const decisionNames: Record<Decision, string> = {
  accept: "采纳",
  modify: "修改",
  reject: "拒绝",
};
