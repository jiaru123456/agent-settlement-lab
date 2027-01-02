import { useState } from "react";
import {
  Check,
  ArrowRight,
  ArrowUpRight,
  FileText,
  Landmark,
  Wallet,
  AlertCircle,
  Download,
  BookOpen,
  ClipboardCheck,
  Undo2,
  Info,
  ChevronDown,
} from "lucide-react";
import { reasonError } from "./disclosure";
import { daysFor, statement, scenario } from "./reconciliation";
import { Investigator } from "./Investigator";
import { observed } from "./copilot";
import { useCheckedExport } from "./useCheckedExport";
import { CopilotPanel, decisionText, useCopilot } from "./PlanPanel";
import type { Batch, Config, Role } from "./types";
import {
  amount,
  money,
  csv,
  shortDay,
  Message,
  Modal,
  type Mutation,
  type View,
} from "./shared";

type Props = {
  batch: Batch;
  initialDay?: string;
  role: Role;
  config: Config;
  busy: boolean;
  submit: (m: Mutation) => void;
  issue: string;
  clear: () => void;
  go: (v: View, batch?: Batch) => void;
  switchAccount: () => void;
};
type Action = "submit" | "review" | "reverse" | "reject";
const labels = {
  submit: "提交复核",
  review: "确认入账",
  reject: "退回修改",
  reverse: "冲正凭证",
};

function FeeScenario({ batch: b }: { batch: Batch }) {
  const [raw, setRaw] = useState(String(b.fee_bps));
  const next = scenario(b.net, b.fee, raw);
  return (
    <section className="sandbox">
      <div className="row">
        <h3>费率试算</h3>
        <button className="link" onClick={() => setRaw(String(b.fee_bps))}>
          还原费率
        </button>
      </div>
      <label>
        费率（基点）
        <input
          inputMode="numeric"
          aria-label="试算费率（基点）"
          aria-invalid={!next}
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
        />
        <span>{next ? (next.bps / 100).toFixed(2) + "%" : "—"}</span>
      </label>
      {next ? (
        <dl aria-live="polite">
          <div>
            <dt>试算手续费</dt>
            <dd>{money(next.fee)}</dd>
          </div>
          <div>
            <dt>试算应到账</dt>
            <dd>{money(next.expected)}</dd>
          </div>
          <div className="green">
            <dt>与原手续费的差额</dt>
            <dd>
              {next.difference > 0 ? "+" : next.difference < 0 ? "−" : ""}
              {money(Math.abs(next.difference))}
            </dd>
          </div>
        </dl>
      ) : (
        <Message warn text="请输入 0 到 9999 之间的整数基点" />
      )}
      <small>仅在本页试算，不写入账套，也不会更改原批次。</small>
    </section>
  );
}

function MapLines() {
  return (
    <svg
      className="route-art"
      aria-hidden="true"
      viewBox="0 0 450 200"
      fill="none"
    >
      <defs>
        <pattern id="dots" width="18" height="18" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1" fill="#8bedda" opacity=".26" />
        </pattern>
        <linearGradient id="route">
          <stop stopColor="#089580" stopOpacity="0" />
          <stop offset="1" stopColor="#86ffe0" />
        </linearGradient>
      </defs>
      <rect width="450" height="200" fill="url(#dots)" />
      <g stroke="#a4fff1" opacity=".13" strokeWidth="1.2">
        <path d="M1 122h102q10 0 17-7L237-2M95 205L275 25q6-6 15-6h160M177 205L395-13M218 53l94 94q7 7 18 7h144M29 175h157q10 0 17-7l36-36q7-7 17-7h215M243 205l88-88q8-7 17-7h111M84 9h47q10 0 17 7l190 191M121 205l89-89M355 205L158 8" />
      </g>
      <path
        d="M0 150h112q14 0 24-10l43-43q9-9 21-9h75q11 0 19-8l34-34q10-10 23-10h99"
        stroke="url(#route)"
        strokeWidth="3.5"
      />
      <g stroke="#7de7c5" strokeWidth="2.5" fill="#13404e">
        <circle cx="200" cy="88" r="4" />
        <circle cx="275" cy="88" r="4" />
        <circle
          cx="313"
          cy="61"
          r="18"
          fill="#56e5be"
          opacity=".25"
          stroke="none"
        />
        <circle cx="313" cy="61" r="9" stroke="#cefff5" fill="#33bd9d" />
      </g>
    </svg>
  );
}

function Summary({
  batch,
  day,
  setDay,
  received,
}: {
  batch: Batch;
  day: string;
  setDay: (v: string) => void;
  received: number;
}) {
  const days = daysFor(batch),
    pending = batch.expected - received;
  return (
    <section className="hero">
      <MapLines />
      <div className="row hero-top">
        <span>
          截至 {shortDay(day)} · {pending < 0 ? "多收金额" : "未清金额"}（元）
        </span>
        {days.length > 1 && (
          <div className="dates">
            {days.length > 3 ? (
              <label className="choice">
                {day}
                <ChevronDown size={13} />
                <select
                  aria-label="选择截止日期"
                  value={day}
                  onChange={(e) => setDay(e.target.value)}
                >
                  {days.map((d) => (
                    <option key={d}>{d}</option>
                  ))}
                </select>
              </label>
            ) : (
              days.map((d) => (
                <button
                  aria-pressed={day === d}
                  className={day === d ? "chosen" : ""}
                  key={d}
                  onClick={() => setDay(d)}
                >
                  {d.slice(5).replace("-", " / ")}
                </button>
              ))
            )}
          </div>
        )}
      </div>
      <div className="total">
        <small>¥</small>
        {amount(Math.abs(pending))}
      </div>
      <div className="equation">
        <div>
          订单净额<strong>{money(batch.net)}</strong>
        </div>
        <span>−</span>
        <div>
          渠道手续费<strong>{money(batch.fee)}</strong>
        </div>
        <span>−</span>
        <div>
          匹配到账<strong>{money(received)}</strong>
        </div>
      </div>
    </section>
  );
}

export function Workbench({
  batch: b,
  initialDay,
  role,
  config,
  submit,
  busy,
  issue,
  clear,
  go,
  switchAccount,
}: Props) {
  const days = daysFor(b),
    latest = days.at(-1)!;
  const draft = b.status === "draft";
  const [day, changeDay] = useState(
    initialDay && days.includes(initialDay)
      ? initialDay
      : draft
        ? b.date
        : latest,
  );
  const [receiptIds, setReceiptIds] = useState(
    draft
      ? b.receipts.filter((r) => r.eligible).map((r) => r.id)
      : b.selected_receipts,
  );
  const [invoiceId, setInvoiceId] = useState(
    draft && b.fee
      ? (b.invoices.find((i) => i.eligible)?.id ?? null)
      : b.selected_invoice,
  );
  const [dialog, setDialog] = useState<Action>();
  const [reason, setReason] = useState("");
  const [doc, setDoc] = useState<string>();
  const tasks = useCopilot(b);
  const sheet = useCheckedExport(b, day);
  const [reveal, setReveal] = useState(0);
  const task = tasks.history[0];
  const isLatest = day === latest;
  const active = draft && task?.revision === b.revision;
  const waiting = active && task.status === "waiting";
  const assisted = active && task.status === "ready";
  const linked = !draft && task?.submitted_revision === b.revision;
  const proposalBusy = tasks.loading || !!tasks.error;
  async function propose(investigation_id: string) {
    const updated = await tasks.sync({
      action: "propose",
      investigation_id,
      revision: b.revision,
    });
    if (!updated) throw new Error("批次状态已变化，请刷新账套后核对。");
    setReveal((x) => x + 1);
  }
  const editable = draft && role === "preparer" && isLatest;
  const {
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
  } = statement(b, day, receiptIds, invoiceId);
  const rate = (b.fee_bps / 100).toFixed(2) + "%";
  const bankDoc = receipts.find((r) => r.id === doc);
  const invoiceDoc = invoices.find((i) => i.id === doc);
  const missingDoc = doc !== b.id && !bankDoc && !invoiceDoc;
  function show(action: Action) {
    clear();
    setDialog(action);
    setReason("");
  }
  function confirm() {
    if (!dialog || reasonBlocked) return;
    if (dialog === "submit")
      submit({
        action: dialog,
        ...(assisted ? { task_id: task.id } : {}),
        observed: observed(b.evidence_version, task),
        revision: b.revision,
        receipt_ids: selected.map((r) => r.id),
        invoice_id: bill?.id ?? null,
      });
    else if (dialog === "review")
      submit({ action: dialog, revision: b.revision });
    else
      submit({ action: dialog, revision: b.revision, reason: reason.trim() });
  }
  function exportSheet() {
    csv(b.id + "-" + day + "-核对底稿.csv", [
      [
        "批次",
        "截止日",
        "商户",
        "渠道",
        "订单净额(分)",
        "手续费(分)",
        "预计到账(分)",
        "匹配到账(分)",
        "未清(分)",
      ],
      [
        b.id,
        day,
        b.merchant,
        b.channel,
        b.net,
        b.fee,
        b.expected,
        matched,
        pending,
      ],
      [],
      ["类型", "单据号", "日期", "金额(分)", "核验"],
      ...receipts.map((r) => [
        "回单",
        r.id,
        r.booked_on,
        r.amount,
        r.eligible ? "匹配" : r.reason,
      ]),
      ...invoices.map((i) => [
        "票据",
        i.id,
        i.issued_on,
        i.total,
        invoiceState(i),
      ]),
    ]);
  }
  const askOther = (
    <button className="primary" disabled={busy} onClick={switchAccount}>
      {config.demo
        ? "切换为" + (draft ? "制单人" : "复核人")
        : "退出并切换账号"}
      <ArrowRight size={15} />
    </button>
  );
  const needsReason = dialog === "reverse" || dialog === "reject";
  const reasonIssue = needsReason ? reasonError(reason) : "";
  const reasonBlocked = !!reasonIssue;
  const note = !isLatest
    ? "当前为历史截面，切到最新日期后可制单。"
    : draft
      ? role !== "preparer"
        ? "等待制单人提交。"
        : ready
          ? assisted
            ? "将同时提交已确认的建议与核查说明。"
            : waiting
              ? "建议待确认。直接手工提交会使建议失效。"
              : "已预选匹配单据，请核对后提交。"
          : chosen !== b.expected
            ? "已选回单与应到账相差 " + money(Math.abs(b.expected - chosen))
            : "请核对有效手续费票据。"
      : b.status === "submitted"
        ? "待独立复核 · 第 " + b.revision + " 次提交"
        : b.status === "posted"
          ? "已生成 " + b.vouchers.length + " 张凭证"
          : "已冲正，原始凭证保留。";
  const nextDay = days.find((d) => d > day);
  return (
    <div className="workspace">
      <div className="column">
        <Summary batch={b} day={day} received={matched} setDay={changeDay} />
        <CopilotPanel
          batch={b}
          role={role}
          latest={latest}
          day={day}
          tasks={tasks}
          busy={busy || !!dialog}
          find={setDoc}
          showLatest={() => changeDay(latest)}
          apply={(accepted) => {
            setReceiptIds(accepted.receipt_ids);
            setInvoiceId(accepted.invoice_id);
          }}
          reveal={reveal}
        />
        <section className="card documents">
          <div className="heading row">
            <h2>核对单据</h2>
            <button
              className="link"
              disabled={sheet.busy || sheet.stale}
              onClick={() => sheet.run(exportSheet)}
            >
              <Download size={15} />
              导出底稿
            </button>
          </div>
          {sheet.error && <Message warn text={sheet.error} />}
          <div className="doc-row">
            <span className="doc-icon">
              <Wallet size={17} />
            </span>
            <div>
              <button className="doc-id" onClick={() => setDoc(b.id)}>
                渠道账单 <ArrowUpRight size={13} />
              </button>
              <small>
                实付 {money(b.paid)}　退款 {money(b.refunded)}
              </small>
            </div>
            <strong>{money(b.net)}</strong>
            <span className="flag">
              <Check size={13} />
              净额
            </span>
          </div>
          {receipts.map((r) => (
            <div key={r.id} className={"doc-row " + (!r.eligible ? "bad" : "")}>
              <span className="doc-icon">
                <Landmark size={17} />
              </span>
              <div>
                <button className="doc-id" onClick={() => setDoc(r.id)}>
                  回单 {r.id}
                  <ArrowUpRight size={13} />
                </button>
                <small>
                  {r.booked_on}　{r.merchant}
                  {!r.eligible && " · " + r.reason}
                </small>
              </div>
              <strong>{money(r.amount)}</strong>
              {r.eligible ? (
                <label className="flag">
                  <input
                    type="checkbox"
                    checked={receiptIds.includes(r.id)}
                    aria-label={"认领 " + r.id}
                    disabled={!editable}
                    onChange={(e) =>
                      setReceiptIds(
                        e.target.checked
                          ? [...receiptIds, r.id]
                          : receiptIds.filter((id) => id !== r.id),
                      )
                    }
                  />
                  {receiptIds.includes(r.id) ? "匹配" : "未选"}
                </label>
              ) : (
                <span className="flag warning">已排除</span>
              )}
            </div>
          ))}
          {!receipts.length && (
            <div className="line-note">截止当日暂无银行回单</div>
          )}
          {invoices.map((i) => (
            <div
              key={i.id}
              className={"doc-row " + (invoiceIssue(i) ? "bad" : "")}
            >
              <span className="doc-icon">
                <FileText size={17} />
              </span>
              <div>
                <button className="doc-id" onClick={() => setDoc(i.id)}>
                  票据 {i.id}
                  <ArrowUpRight size={13} />
                </button>
                <small>
                  {i.issued_on}　税额 {money(i.tax)}
                  {i.replaces ? " · 替换 " + i.replaces : ""}
                </small>
              </div>
              <strong>{money(i.total)}</strong>
              {isLatest && !invoiceIssue(i) && b.fee > 0 ? (
                <label className="flag">
                  <input
                    type="radio"
                    name="invoice"
                    checked={invoiceId === i.id}
                    aria-label={"关联 " + i.id}
                    disabled={!editable}
                    onChange={() => setInvoiceId(i.id)}
                  />
                  {invoiceState(i)}
                </label>
              ) : (
                <span className={invoiceIssue(i) ? "flag warning" : "flag"}>
                  {invoiceState(i)}
                </span>
              )}
            </div>
          ))}
          {!invoices.length && (
            <div className="line-note">
              {b.fee || b.declared_tax
                ? "截止当日暂无票据"
                : "零手续费，本批次无需费用票据。"}
            </div>
          )}
          {isLatest && b.tax_diff !== 0 && (
            <button className="tax-link" onClick={() => go("tax", b)}>
              <AlertCircle size={15} />
              票税差额 {money(b.tax_diff)}，查看核对表 <ArrowRight size={14} />
            </button>
          )}
          <div className="actions row">
            <span>{note}</span>
            <div className="buttons">
              {!isLatest && nextDay ? (
                <button className="primary" onClick={() => changeDay(nextDay)}>
                  查看 {shortDay(nextDay)} 单据
                  <ArrowRight size={15} />
                </button>
              ) : draft ? (
                role === "preparer" ? (
                  <button
                    className="primary"
                    disabled={!ready || busy || proposalBusy}
                    onClick={() => show("submit")}
                  >
                    <ClipboardCheck size={16} />
                    提交复核
                  </button>
                ) : (
                  askOther
                )
              ) : b.status === "submitted" ? (
                role === "reviewer" ? (
                  <>
                    <button onClick={() => show("reject")} disabled={busy}>
                      退回
                    </button>
                    <button
                      className="primary"
                      onClick={() => show("review")}
                      disabled={busy || proposalBusy}
                    >
                      复核入账
                    </button>
                  </>
                ) : (
                  askOther
                )
              ) : (
                <>
                  {b.status === "posted" && role === "reviewer" && (
                    <button onClick={() => show("reverse")} disabled={busy}>
                      <Undo2 size={15} />
                      冲正
                    </button>
                  )}
                  <button className="primary" onClick={() => go("journal")}>
                    <BookOpen size={15} />
                    查看凭证
                  </button>
                </>
              )}
            </div>
          </div>
        </section>
      </div>
      <aside className="column">
        <Investigator
          role={role}
          onDayChange={changeDay}
          onPropose={
            draft &&
            role === "preparer" &&
            !waiting &&
            !assisted &&
            !proposalBusy &&
            !busy &&
            !dialog
              ? propose
              : undefined
          }
          mode={config.agent}
          day={day}
          batch={b}
          find={setDoc}
        />
        <section className="card statement">
          <div className="row">
            <h2>结算核算</h2>
            <small>{day}</small>
          </div>
          <dl>
            <div>
              <dt>订单净额</dt>
              <dd>{money(b.net)}</dd>
            </div>
            <div>
              <dt>减手续费（{rate}）</dt>
              <dd>{money(b.fee)}</dd>
            </div>
            <div className="sum">
              <dt>应到账</dt>
              <dd>{money(b.expected)}</dd>
            </div>
            <div>
              <dt>匹配回单合计</dt>
              <dd>{money(matched)}</dd>
            </div>
            <div className={"sum " + (pending ? "amber" : "green")}>
              <dt>{pending < 0 ? "多收金额" : "未清金额"}</dt>
              <dd>{money(Math.abs(pending))}</dd>
            </div>
          </dl>
          <div className="row sub-links">
            <button className="link" onClick={() => setDoc(b.id)}>
              <Info size={14} />
              费率规则
            </button>
            <button className="link" onClick={() => go("journal")}>
              凭证与审计
              <ArrowRight size={14} />
            </button>
          </div>
        </section>
      </aside>
      {doc && missingDoc && (
        <Modal title="无法查看单据" close={() => setDoc(undefined)}>
          <p>当前视图没有这张单据，请刷新账套后重新调查。</p>
        </Modal>
      )}
      {doc && !missingDoc && (
        <Modal
          title={bankDoc ? "银行回单" : invoiceDoc ? "手续费票据" : "渠道账单"}
          close={() => setDoc(undefined)}
        >
          <dl>
            <div>
              <dt>单据编号</dt>
              <dd>{doc}</dd>
            </div>
            {bankDoc ? (
              <>
                <div>
                  <dt>到账日期</dt>
                  <dd>{bankDoc.booked_on}</dd>
                </div>
                <div>
                  <dt>商户 / 渠道</dt>
                  <dd>
                    {bankDoc.merchant} / {bankDoc.channel}
                  </dd>
                </div>
                <div>
                  <dt>金额</dt>
                  <dd>{money(bankDoc.amount)}</dd>
                </div>
                <div>
                  <dt>匹配结果</dt>
                  <dd>{bankDoc.eligible ? "可认领" : bankDoc.reason}</dd>
                </div>
              </>
            ) : invoiceDoc ? (
              <>
                <div>
                  <dt>开票日期</dt>
                  <dd>{invoiceDoc.issued_on}</dd>
                </div>
                <div>
                  <dt>价税合计</dt>
                  <dd>{money(invoiceDoc.total)}</dd>
                </div>
                <div>
                  <dt>票面税额</dt>
                  <dd>{money(invoiceDoc.tax)}</dd>
                </div>
                <div>
                  <dt>核验结果</dt>
                  <dd>{invoiceState(invoiceDoc)}</dd>
                </div>
                {invoiceDoc.replaces && (
                  <div>
                    <dt>被替换原票</dt>
                    <dd>{invoiceDoc.replaces}</dd>
                  </div>
                )}
              </>
            ) : (
              <>
                <div>
                  <dt>商户 / 渠道</dt>
                  <dd>
                    {b.merchant} / {b.channel}
                  </dd>
                </div>
                <div>
                  <dt>订单净额</dt>
                  <dd>{money(b.net)}</dd>
                </div>
                <div>
                  <dt>规则版本</dt>
                  <dd>{b.rule_version}</dd>
                </div>
                <div>
                  <dt>净额 × {rate}</dt>
                  <dd>{money(b.fee)}</dd>
                </div>
                <p>
                  按批次汇总实付减退款，乘以 {b.fee_bps} 个基点，四舍五入到分。
                </p>
              </>
            )}
          </dl>
          {!bankDoc && !invoiceDoc && <FeeScenario batch={b} />}
        </Modal>
      )}
      {dialog && (
        <Modal
          title={labels[dialog]}
          close={() => {
            setDialog(undefined);
            clear();
          }}
          busy={busy}
        >
          <p>
            {b.id} · {b.merchant} · 渠道 {b.channel}
          </p>
          <dl>
            <div>
              <dt>回单合计（{selected.length} 张）</dt>
              <dd>{money(chosen)}</dd>
            </div>
            <div>
              <dt>渠道手续费</dt>
              <dd>{money(b.fee)}</dd>
            </div>
            <div>
              <dt>费用票据</dt>
              <dd>
                {bill?.id ?? (b.declared_tax ? "申报税额待核查" : "无需票据")}
              </dd>
            </div>
          </dl>
          {dialog === "submit" && waiting && (
            <Message warn text="本次按手工制单提交，待确认的建议将失效。" />
          )}
          {((dialog === "submit" && assisted) ||
            (dialog === "review" && linked)) && (
            <div className="cp-note">
              <b>{decisionText(task)}</b>
              {task.reason && <span>{task.reason}</span>}
              <small>调查号 {task.investigation_id}</small>
            </div>
          )}
          {dialog === "review" && (
            <p>复核通过后将按各回单日期记账，金额由服务端重算。</p>
          )}
          {dialog === "reverse" && (
            <p>将生成相反方向的分录，保留原始凭证。冲正后不可撤销。</p>
          )}
          {needsReason && (
            <label className="reason">
              处理原因
              <textarea
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                aria-invalid={reasonBlocked}
                placeholder="请用单行填写，最多 160 字，仅使用模拟数据"
              />
              {reason && reasonBlocked && (
                <small className="amber" role="alert">
                  {reasonIssue}
                </small>
              )}
            </label>
          )}
          {issue && <Message warn text={issue} />}
          <div className="buttons end">
            <button
              disabled={busy}
              onClick={() => {
                setDialog(undefined);
                clear();
              }}
            >
              取消
            </button>
            <button
              className={needsReason ? "danger" : "primary"}
              disabled={busy || reasonBlocked}
              onClick={confirm}
            >
              {dialog === "submit" ? "确认提交" : labels[dialog]}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
