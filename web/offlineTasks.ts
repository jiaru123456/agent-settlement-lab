import type { Answer, Batch, Role } from "./types.ts";
import { daysFor, statement } from "./reconciliation.ts";
import { reasonError } from "./disclosure.ts";
import {
  categoryNames,
  type Observed,
  type Task,
  type TaskAction,
  type Category,
} from "./copilot.ts";

type Source = {
  batch: Batch;
  revision: number;
  day: string;
  evidence: string[];
};

type Submission = {
  receipt_ids: string[];
  invoice_id: string | null;
  task_id?: string;
  observed?: Observed;
};

function sameSelection(a: Submission, b: Submission) {
  return (
    a.invoice_id === b.invoice_id &&
    a.receipt_ids.length === b.receipt_ids.length &&
    a.receipt_ids.every((id) => b.receipt_ids.includes(id))
  );
}
function validSelection(b: Batch, day: string) {
  const receipt_ids = b.receipts.filter((r) => r.eligible).map((r) => r.id);
  const invoice_id = b.fee
    ? (b.invoices.find((i) => i.eligible)?.id ?? null)
    : null;
  const state = statement(b, day, receipt_ids, invoice_id);
  if (!state.ready)
    throw new Error(
      "仅在最新日期、回单齐全且票据有效时生成建议，请核对后重新调查",
    );
  return { receipt_ids, invoice_id };
}
const labels = { accept: "accepted", modify: "modified", reject: "declined" };

/** Mirrors the server transitions. State stays in one demo tab, never localStorage. */
export class OfflineTasks {
  private sources = new Map<string, Source>();
  private tasks: Task[] = [];
  private submitted = new Map<string, Observed>();
  private cases: {
    task_id: string;
    category: Category;
    confirmed_at: string;
  }[] = [];

  remember(b: Batch, actor: Role, day: string, id: string, answer: Answer) {
    if (
      actor !== "preparer" ||
      b.status !== "draft" ||
      day !== daysFor(b).at(-1) ||
      !["get_bill", "list_receipts", "check_invoice"].every((t) =>
        answer.tools.includes(t),
      )
    )
      return;
    this.sources.set(id, {
      batch: b,
      day,
      revision: b.revision,
      evidence: [...answer.evidence],
    });
    if (this.sources.size > 50)
      this.sources.delete(this.sources.keys().next().value!);
  }
  history(b?: Batch) {
    return { history: this.tasks.filter((t) => !b || t.batch === b.id) };
  }
  change(b: Batch, actor: Role, cmd: TaskAction, now: string) {
    if (actor !== "preparer") throw new Error("仅制单人可处理建议");
    const log = (outcome: string, reason: string) =>
      b.audit.push({ actor, at_utc: now, outcome, reason });
    if (cmd.action === "propose") {
      if ((cmd.revision === undefined ? 0 : cmd.revision) !== b.revision)
        throw new Error("草稿版本已过期，请刷新后核对");
      const previous = this.tasks.find(
        (t) => t.investigation_id === cmd.investigation_id && t.batch === b.id,
      );
      if (previous?.status === "waiting") return false;
      const origin = this.sources.get(cmd.investigation_id);
      if (
        !origin ||
        origin.batch !== b ||
        origin.revision !== b.revision ||
        previous
      )
        throw new Error("调查已失效，请重新生成处理方案");
      if (
        this.tasks.some(
          (t) =>
            t.batch === b.id &&
            (t.status === "waiting" || t.status === "ready"),
        )
      )
        throw new Error("已有待处理的建议，请先完成当前任务");
      const plan = validSelection(b, origin.day);
      if (
        ![
          ...plan.receipt_ids,
          ...(plan.invoice_id ? [plan.invoice_id] : []),
        ].every((id) => origin.evidence.includes(id))
      )
        throw new Error("建议引用不完整，请重新调查");
      const id = "demo-" + (this.tasks.length + 1);
      this.tasks.unshift({
        id,
        batch: b.id,
        investigation_id: cmd.investigation_id,
        revision: b.revision,
        version: 1,
        status: "waiting",
        ...plan,
        as_of: origin.day,
        decision: null,
        reason: null,
        category: null,
        created_at: now,
        decided_at: null,
        submitted_revision: null,
        evidence: origin.evidence,
        traces: [],
        mode: "offline",
      });
      log("proposed", id + " · 等待人工确认");
      return true;
    }
    if (!["accept", "modify", "reject"].includes(cmd.action))
      throw new Error("未知的处理方式");
    const task = this.tasks.find(
      (t) => t.batch === b.id && t.id === cmd.task_id,
    );
    const edit = cmd.action !== "accept";
    if (edit) {
      if (!Object.hasOwn(categoryNames, cmd.category))
        throw new Error("请选择反馈分类");
      const error = reasonError(cmd.reason);
      if (error) throw new Error(error);
    } else if ("reason" in cmd || "category" in cmd)
      throw new Error("采纳时无需填写反馈");
    const reason = edit ? cmd.reason.trim() : null;
    const category = edit ? cmd.category : null;
    if (
      !task ||
      cmd.version !== 1 ||
      task.status === "stale" ||
      task.status === "submitted" ||
      task.revision !== b.revision ||
      b.status !== "draft"
    )
      throw new Error("任务已过期，请刷新核对");
    if (task.status !== "waiting") {
      if (
        task.decision === cmd.action &&
        task.reason === reason &&
        task.category === category
      )
        return false;
      throw new Error("该建议已经处理");
    }
    if (!sameSelection(task, validSelection(b, task.as_of)))
      throw new Error("单据已变化，请重新调查");
    task.decision = cmd.action;
    task.decided_at = now;
    task.reason = reason;
    task.category = category;
    task.version = 2;
    task.status = cmd.action === "reject" ? "rejected" : "ready";
    log(
      labels[cmd.action],
      task.id + (category ? " · " + categoryNames[category] : ""),
    );
    return true;
  }

  // Finish after all existing selection checks, before committing in-memory changes.
  bind(b: Batch, p: Submission) {
    const task = this.tasks.find((t) => t.batch === b.id && t.id === p.task_id);
    if (b.status !== "draft") {
      const linked = this.tasks.find(
        (t) => t.batch === b.id && t.submitted_revision === b.revision,
      );
      const original = this.submitted.get(b.id);
      if (
        linked?.id !== p.task_id ||
        (p.observed !== undefined &&
          (original?.evidence_version !== p.observed.evidence_version ||
            original.task_id !== p.observed.task_id ||
            original.task_version !== p.observed.task_version))
      )
        throw new Error("该次提交关联的建议不同");
      return;
    }
    const current = this.tasks.find((t) => t.batch === b.id);
    if (
      p.observed === undefined &&
      !p.task_id &&
      current &&
      (current.status === "ready" || current.status === "waiting")
    )
      throw new Error("存在未核对的处理建议，请重新核对后再提交");
    if (p.observed !== undefined) {
      if (
        (current?.status === "ready" && p.task_id !== current.id) ||
        p.observed.evidence_version !== b.evidence_version ||
        p.observed.task_id !== (current?.id ?? null) ||
        p.observed.task_version !== (current?.version ?? null)
      )
        throw new Error("单据或处理建议已变更，请刷新账套后核对。");
    }
    if (p.task_id !== undefined) {
      if (
        !task ||
        task.status !== "ready" ||
        task.revision !== b.revision ||
        !sameSelection(task, p)
      )
        throw new Error("建议未确认、已过期或与所选单据不符");
      task.status = "submitted";
      task.submitted_revision = b.revision + 1;
      task.version = 3;
    }
    if (p.observed) this.submitted.set(b.id, { ...p.observed });
    else this.submitted.delete(b.id);
    for (const t of this.tasks) {
      if (t.batch === b.id && (t.status === "waiting" || t.status === "ready"))
        t.status = "stale";
    }
  }

  feedback(actor: Role, taskId?: string) {
    if (taskId !== undefined) {
      if (actor !== "reviewer") throw new Error("仅复核人可确认回归样例");
      const task = this.tasks.find((t) => t.id === taskId);
      if (
        !task?.category ||
        (task.decision !== "modify" && task.decision !== "reject")
      )
        throw new Error("仅可确认修改或拒绝过的建议");
      if (!this.cases.some((c) => c.task_id === taskId))
        this.cases.unshift({
          task_id: taskId,
          category: task.category,
          confirmed_at: new Date().toISOString(),
        });
    }
    return { cases: this.cases };
  }
}
