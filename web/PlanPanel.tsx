import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  CirclePause,
  ClipboardCheck,
  ListChecks,
  PencilLine,
} from "lucide-react";
import type { Batch, Role } from "./types";
import { request } from "./api";
import { reasonError } from "./disclosure";
import { daysFor } from "./reconciliation";
import {
  detail,
  modes,
  money,
  Message,
  Modal,
  pathFor,
  shortDay,
} from "./shared";
import {
  categoryNames,
  decisionNames,
  type Category,
  type History,
  type Task,
  type TaskAction,
} from "./copilot.ts";
import "./copilot.css";

const stateNames: Record<Task["status"], string> = {
  waiting: "待人工确认",
  ready: "草稿已生成",
  rejected: "已拒绝",
  submitted: "已关联送审",
  stale: "建议已失效",
};

// Another tab may change a draft between GET /batches and GET /copilot.
// Do not display, apply or attach a plan from another snapshot.
function checkSource(batch: Batch, task?: Task) {
  if (!task) return;
  const latest = daysFor(batch).at(-1)!;
  const bound =
    task.submitted_revision === batch.revision && batch.status !== "draft";
  const open = task.status === "waiting" || task.status === "ready";
  if (
    task.as_of > latest ||
    task.revision > batch.revision ||
    (task.submitted_revision ?? 0) > batch.revision ||
    (open && (batch.status !== "draft" || batch.revision !== task.revision))
  )
    throw new Error("送审版本已变更，请刷新账套后核对。");
  if (!open && !bound) return;
  const eligible = batch.receipts.filter((r) => r.eligible);
  if (
    task.as_of !== latest ||
    eligible.length !== task.receipt_ids.length ||
    !eligible.every((r) => task.receipt_ids.includes(r.id)) ||
    eligible.reduce((sum, r) => sum + r.amount, 0) !== batch.expected ||
    (batch.fee
      ? !batch.invoices.some((i) => i.id === task.invoice_id && i.eligible)
      : task.invoice_id !== null)
  )
    throw new Error("建议与当前单据不符，请刷新账套后核对。");
}

// Keep the server's task list separate from the batch. A response from a
// previous view must never update the current selection or its submission.
export function useCopilot(batch: Batch) {
  const [history, setHistory] = useState<Task[]>([]);
  const [audit, setAudit] = useState<Batch["audit"]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const path = pathFor(batch, "copilot");
  async function sync(action?: TaskAction) {
    const turn = ++seq.current;
    setLoading(true);
    setError("");
    try {
      const data = await request<
        History &
          Pick<Batch, "audit" | "status" | "revision" | "evidence_version">
      >(path, action);
      if (turn !== seq.current) return;
      if (data.history.some((t) => t.batch !== batch.id))
        throw new Error("建议与批次不一致，请刷新账套");
      if (
        data.revision !== batch.revision ||
        data.status !== batch.status ||
        data.evidence_version !== batch.evidence_version
      )
        throw new Error("批次单据或送审版本已变更，请刷新账套后核对。");
      checkSource(batch, data.history[0]);
      setAudit(data.audit);
      setHistory(data.history);
      return data.history;
    } catch (e) {
      if (turn !== seq.current) return;
      // Preserve the source of an open decision dialog until the user dismisses
      // its error. No stale action may be submitted from the workbench.
      if (action?.action !== "modify" && action?.action !== "reject")
        setHistory([]);
      setAudit(undefined);
      setError(detail(e));
      // Proposal/feedback errors also belong in their initiating conversation/dialog.
      if (action && action.action !== "accept") throw e;
    } finally {
      if (turn === seq.current) setLoading(false);
    }
  }
  useEffect(() => {
    setHistory([]);
    setAudit(undefined);
    void sync();
    return () => {
      seq.current++;
    };
  }, [batch]);
  return { history, audit, loading, error, sync };
}

export function decisionText(task: Task) {
  if (task.decision === "modify")
    return "制单人修改 · " + (task.category && categoryNames[task.category]);
  if (task.decision === "reject")
    return "制单人拒绝 · " + (task.category && categoryNames[task.category]);
  return task.decision
    ? "制单人" + decisionNames[task.decision] + " · 常规复核"
    : "常规复核";
}

function TaskDetails({ task }: { task: Task }) {
  const mode = modes[task.mode as keyof typeof modes];
  return (
    <div className="cp-details">
      <span>
        {mode} · 截至 {task.as_of}
      </span>
      <span>调查号 {task.investigation_id}</span>
      <span>
        建议编号 {task.id} · V{task.version}
      </span>
      <span>引用单据 {task.evidence.join("、")}</span>
      {task.traces.length > 0 && <span>网关追踪 {task.traces.join("、")}</span>}
      <span>生成时间 {task.created_at.slice(0, 19).replace("T", " ")} UTC</span>
      {task.decided_at && (
        <span>
          决定时间 {task.decided_at.slice(0, 19).replace("T", " ")} UTC
        </span>
      )}
    </div>
  );
}

function HistoryList({ items }: { items: Task[] }) {
  if (!items.length) return null;
  return (
    <details className="cp-history">
      <summary>建议与人工决定（{items.length}）</summary>
      {items.map((t) => (
        <div key={t.id}>
          <b>
            {t.submitted_revision
              ? "关联第 " + t.submitted_revision + " 次送审"
              : stateNames[t.status]}
          </b>
          {t.decision && (
            <p>
              {decisionText(t)}
              {t.reason && " · " + t.reason}
            </p>
          )}
          <TaskDetails task={t} />
        </div>
      ))}
    </details>
  );
}

export function CopilotAudit({
  batch,
  tasks,
}: {
  batch: Batch;
  tasks: ReturnType<typeof useCopilot>;
}) {
  const { history, error, loading, sync } = tasks;
  const linked = history.find((t) => t.submitted_revision === batch.revision);
  if (error)
    return (
      <div className="cp-log">
        <Message warn text={error} />
        <button onClick={() => void sync()} disabled={loading}>
          重读建议记录
        </button>
      </div>
    );
  if (!history.length) return null;
  return (
    <section className="cp-log">
      <h3>协同记录</h3>
      {linked && (
        <p>
          第 {linked.submitted_revision} 次送审 · {decisionText(linked)}
          {linked.reason && " · " + linked.reason}
        </p>
      )}
      <HistoryList items={history} />
    </section>
  );
}

type Feedback = "modify" | "reject";

function FeedbackDialog({
  action,
  busy,
  close,
  decide,
}: {
  action: Feedback;
  busy: boolean;
  close: () => void;
  decide: (category: Category, reason: string) => Promise<void>;
}) {
  const [category, setCategory] = useState<Category>("receipt");
  const [reason, setReason] = useState("");
  const [issue, setIssue] = useState("");
  const invalid = reasonError(reason);
  const modify = action === "modify";
  return (
    <Modal title={modify ? "修改建议" : "拒绝建议"} close={close} busy={busy}>
      <p>
        {modify
          ? "把常规复核改为重点核查。说明会随草稿交给复核人，原始单据和金额保持不变。"
          : "此建议将结束，不生成草稿。你仍可手工制单或重新调查。"}
      </p>
      <div className="cp-fields">
        <label className="reason">
          反馈分类
          <select
            aria-label="反馈分类"
            disabled={busy}
            value={category}
            onChange={(e) => setCategory(e.target.value as Category)}
          >
            {Object.entries(categoryNames).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="reason">
          处理说明
          <textarea
            aria-label="处理说明"
            rows={3}
            disabled={busy}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            aria-invalid={!!reason && !!invalid}
            placeholder={
              modify
                ? "请写明需复核的事项，如核对同额回单的商户"
                : "请简述拒绝建议的原因"
            }
          />
        </label>
        {reason && invalid ? (
          <small className="amber" role="alert">
            {invalid}
          </small>
        ) : (
          <small>限单行 160 字，仅使用模拟数据。说明保存在本地。</small>
        )}
      </div>
      {issue && <Message warn text={issue} />}
      <div className="buttons end">
        <button disabled={busy} onClick={close}>
          取消
        </button>
        <button
          className={modify ? "primary" : "danger"}
          disabled={busy || !!invalid}
          onClick={async () => {
            setIssue("");
            try {
              await decide(category, reason.trim());
              close();
            } catch (e) {
              setIssue(detail(e));
            }
          }}
        >
          {modify ? "确认修改" : "确认拒绝"}
        </button>
      </div>
    </Modal>
  );
}

export function CopilotPanel({
  batch,
  role,
  latest,
  day,
  tasks,
  busy,
  find,
  showLatest,
  apply,
  reveal,
}: {
  batch: Batch;
  role: Role;
  latest: string;
  day: string;
  tasks: ReturnType<typeof useCopilot>;
  busy: boolean;
  find: (id: string) => void;
  showLatest: () => void;
  apply: (task: Task) => void;
  reveal: number;
}) {
  const { history, loading, error, sync } = tasks;
  const [dialog, setDialog] = useState<Feedback>();
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (reveal) panel.current?.scrollIntoView({ block: "nearest" });
  }, [reveal]);
  const current = history[0];
  if (!current && !error) return null;
  if (day !== latest && !error) {
    if (!current || !["waiting", "ready", "submitted"].includes(current.status))
      return null;
    return (
      <section className="card copilot cp-reminder row">
        <span>最新日期有协同记录</span>
        <button className="link" onClick={showLatest}>
          查看最新建议
          <ArrowRight size={15} />
        </button>
      </section>
    );
  }
  if (error && !dialog)
    return (
      <section className="card copilot">
        <Message warn text={error} />
        <button onClick={() => void sync()} disabled={loading}>
          重读建议记录
        </button>
      </section>
    );
  const bound =
    batch.status !== "draft" && current.submitted_revision === batch.revision;
  const active =
    batch.status === "draft" && current.revision === batch.revision;
  const pending = active && current.status === "waiting";
  const canDecide = pending && role === "preparer";
  const ready = active && current.status === "ready";
  const linked = bound || pending || ready;
  const selected = new Set(current.receipt_ids);
  const receipts = batch.receipts.filter(
    (r) => selected.has(r.id) && r.eligible,
  );
  const excluded = batch.receipts.filter((r) => !r.eligible);
  const disabled = busy || loading;
  const status =
    current.status === "submitted" && !bound
      ? "历史送审"
      : stateNames[current.status];

  async function decide(action: TaskAction) {
    const updated = await sync(action);
    const next = updated?.find((t) => t.id === current.id);
    if (next?.status === "ready") apply(next);
  }

  return (
    <section className="card copilot" aria-label="处理建议" ref={panel}>
      <div className="row cp-title">
        <h2>
          <ListChecks size={18} />
          处理建议
        </h2>
        <span
          role="status"
          className={
            "pill " + (pending ? "draft" : linked ? "posted" : "reversed")
          }
        >
          {pending && <CirclePause size={13} />} {status}
        </span>
      </div>
      {linked ? (
        <>
          <p className="cp-action">
            {pending ? "建议认领" : "认领"} {receipts.length} 张回单，共{" "}
            <strong>
              {money(receipts.reduce((sum, r) => sum + r.amount, 0))}
            </strong>
            {current.invoice_id
              ? "，关联票据 " + current.invoice_id
              : "，无需费用票据"}
            。
          </p>
          <div className="evidence-chips">
            {[
              ...current.receipt_ids,
              ...(current.invoice_id ? [current.invoice_id] : []),
            ].map((id) => (
              <button key={id} onClick={() => find(id)} title="查看建议单据">
                {id}
                <ArrowUpRight size={12} />
              </button>
            ))}
          </div>
          <small className="cp-check">
            商户 {batch.merchant} · 渠道 {batch.channel} · 回单合计与应到账一致
            {excluded.length > 0 &&
              " · 已排除 " + excluded.length + " 张不匹配回单"}
          </small>
          {batch.tax_diff !== 0 && (
            <small className="amber">
              票税差额 {money(batch.tax_diff)} 需单独核查。
            </small>
          )}
          {current.decision && (
            <p className="cp-note">
              <b>{decisionText(current)}</b>
              {current.reason && <span>{current.reason}</span>}
            </p>
          )}
          <details>
            <summary>
              调查来源与证据 · {shortDay(current.as_of)} ·{" "}
              {modes[current.mode as keyof typeof modes]}
            </summary>
            <TaskDetails task={current} />
          </details>
          {pending && (
            <p className="cp-next">
              {canDecide
                ? "任务已暂停。采纳或修改后恢复校验并生成草稿，仍需人工提交。"
                : "任务已暂停，等待制单人处理。"}
            </p>
          )}
          {ready && (
            <p className="cp-next">
              <ClipboardCheck size={14} />
              已恢复并校验单据，等待制单人提交复核。
            </p>
          )}
          {canDecide && (
            <div className="buttons cp-controls">
              <button
                disabled={disabled}
                className="primary"
                onClick={() =>
                  void decide({
                    action: "accept",
                    task_id: current.id,
                    version: current.version,
                  })
                }
              >
                <Check size={15} />
                采纳建议
              </button>
              <button disabled={disabled} onClick={() => setDialog("modify")}>
                <PencilLine size={14} />
                修改建议
              </button>
              <button
                disabled={disabled}
                className="link"
                onClick={() => setDialog("reject")}
              >
                拒绝建议
              </button>
            </div>
          )}
        </>
      ) : current.status === "rejected" ? (
        <p className="cp-action">
          此建议已结束，未生成草稿。
          {batch.status === "draft" &&
            role === "preparer" &&
            "可重新调查或手工制单。"}
        </p>
      ) : (
        <p className="cp-action">历史建议仅供查阅，与当前送审流程无关。</p>
      )}
      <HistoryList items={linked ? history.slice(1) : history} />
      {dialog && (
        <FeedbackDialog
          action={dialog}
          busy={disabled}
          close={() => setDialog(undefined)}
          decide={(category, reason) =>
            decide({
              action: dialog,
              task_id: current.id,
              version: current.version,
              category,
              reason,
            })
          }
        />
      )}
    </section>
  );
}
