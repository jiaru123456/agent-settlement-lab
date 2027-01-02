import { useState, useEffect, useRef } from "react";
import { useCheckedExport } from "./useCheckedExport";
import { CopilotAudit, useCopilot } from "./PlanPanel";
import { FilingPanel } from "./FilingPanel";
import { TaxReview } from "./taxReview";
import { daysFor } from "./reconciliation";
import { evidenceIssue } from "./tax";
import "./tax.css";
import {
  ArrowLeft,
  Download,
  ArrowUpRight,
  CheckCircle2,
  FileText,
  History,
} from "lucide-react";
import type { Batch, Config, Metrics, Investigation } from "./types";
import { request } from "./api";
import {
  detail,
  money,
  Message,
  roles,
  modes,
  State,
  csv,
  type View,
} from "./shared";

const actorNames: Record<string, string> = { ...roles, system: "系统" };
const events: Record<string, string> = {
  imported: "导入数据",
  submitted: "提交复核",
  posted: "复核入账",
  draft: "退回修改",
  reversed: "冲正",
  duplicate: "重复操作",
  proposed: "生成建议",
  accepted: "采纳建议",
  modified: "修改建议",
  declined: "拒绝建议",
  rejected: "规则拦截",
};
type Go = (v: View, b?: Batch, day?: string) => void;
const time = (stamp: string) => stamp.slice(0, 19).replace("T", " ");

export function Journal({
  batch: b,
  go,
  preview,
}: {
  batch: Batch;
  go: Go;
  preview: boolean;
}) {
  const tasks = useCopilot(b);
  const file = useCheckedExport(b);
  const blocked = tasks.loading || !!tasks.error || file.stale;
  function save(current: Batch) {
    csv(b.id + "-凭证.csv", [
      [
        "批次",
        "凭证号",
        "类型",
        "回单",
        "入账日期",
        "科目",
        "借方(分)",
        "贷方(分)",
      ],
      ...current.vouchers.flatMap((v) =>
        v.lines.map((l) => [
          b.id,
          v.id,
          v.reversal ? "冲正" : "入账",
          v.receipt_id,
          v.booked_on,
          l.account,
          l.debit,
          l.credit,
        ]),
      ),
    ]);
  }
  return (
    <div className="workspace">
      <section className="card journal">
        <div className="heading row">
          <h2>
            <FileText size={17} />
            记账凭证 · {blocked ? "待核对" : b.vouchers.length}
          </h2>
          <button
            className="link"
            onClick={() => file.run(save)}
            disabled={!b.vouchers.length || blocked || file.busy}
          >
            <Download size={15} />
            导出凭证
          </button>
        </div>
        {file.error && <Message warn text={file.error} />}
        {tasks.error && <Message warn text={tasks.error} />}
        {!blocked && !b.vouchers.length && (
          <div className="empty">本批次尚未入账，复核通过后生成凭证。</div>
        )}
        {!blocked &&
          b.vouchers.map((v) => {
            const debit = v.lines.reduce((sum, x) => sum + x.debit, 0),
              credit = v.lines.reduce((sum, x) => sum + x.credit, 0);
            return (
              <article key={v.id}>
                <div className="row">
                  <h3>
                    {v.reversal ? "冲正" : "入账"} · {v.id}
                  </h3>
                  <small>
                    {v.booked_on}　{v.receipt_id}
                  </small>
                </div>
                <div className="scroller">
                  <table>
                    <thead>
                      <tr>
                        <th>科目</th>
                        <th>借方</th>
                        <th>贷方</th>
                      </tr>
                    </thead>
                    <tbody>
                      {v.lines.map((l, i) => (
                        <tr key={i}>
                          <td>{l.account}</td>
                          <td>{l.debit ? money(l.debit) : "—"}</td>
                          <td>{l.credit ? money(l.credit) : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <th className={debit === credit ? "green" : "amber"}>
                          {debit === credit ? "借贷平衡" : "需核查"}
                        </th>
                        <th>{money(debit)}</th>
                        <th>{money(credit)}</th>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </article>
            );
          })}
        <div className="actions">
          <button onClick={() => go("reconcile")}>
            <ArrowLeft size={14} />
            返回批次
          </button>
        </div>
      </section>
      <section className="card audit">
        <div className="row">
          <h2>
            <History size={17} />
            审计轨迹
          </h2>
          <small>{preview ? "样例导入为模拟时间 · UTC" : "UTC"}</small>
        </div>
        <ol>
          {tasks.audit
            ?.slice()
            .reverse()
            .map((a, i) => (
              <li key={i}>
                <b>{events[a.outcome] || a.outcome}</b>
                <small>
                  {actorNames[a.actor] || a.actor}　{time(a.at_utc)}
                </small>
                {a.reason && <p>{a.reason}</p>}
              </li>
            ))}
        </ol>
        {tasks.loading && <p>正在读取审计轨迹…</p>}
        <CopilotAudit batch={b} tasks={tasks} />
      </section>
    </div>
  );
}

export function Tax({
  batches,
  go,
  selected,
  setSelected,
  role,
  demo,
  switchAccount,
  refresh,
  epoch,
}: {
  batches: Batch[];
  go: Go;
  selected: string;
  setSelected: (id: string) => void;
  role: import("./types").Role;
  demo: boolean;
  switchAccount: () => void;
  refresh: () => Promise<boolean>;
  epoch: number;
}) {
  const [diff, setDiff] = useState(false);
  const file = useCheckedExport(batches, String(diff));
  const openBatch = (batch: Batch) =>
    go("reconcile", batch, daysFor(batch).at(-1));
  const selector = useRef<HTMLSelectElement>(null);
  const rows = diff ? batches.filter((b) => b.tax_diff !== 0) : batches;
  const active =
    rows.find((b) => b.id === selected) ??
    rows.find((b) => b.tax_diff || evidenceIssue(b)) ??
    rows[0];
  const taxTotal = batches.reduce((total, b) => total + b.invoice_tax, 0);
  const declared = batches.reduce((total, b) => total + b.declared_tax, 0);
  function save() {
    csv("票税核对.csv", [
      [
        "批次",
        "商户",
        "当前票号",
        "费用(分)",
        "票面税额(分)",
        "申报样例(分)",
        "差异(分)",
      ],
      ...rows.map((b) => [
        b.id,
        b.merchant,
        b.invoices
          .filter((i) => i.status === "active")
          .map((i) => i.id)
          .join("、"),
        b.fee,
        b.invoice_tax,
        b.declared_tax,
        b.tax_diff,
      ]),
    ]);
  }
  return (
    <div className="column">
      <div className="kpis card">
        <div>
          结算批次<b>{batches.length}</b>
        </div>
        <div>
          当前票面税额<b>{money(taxTotal)}</b>
        </div>
        <div>
          模拟申报税额<b>{money(declared)}</b>
        </div>
        <div>
          待核批次
          <b className="amber">
            {batches.filter((b) => b.tax_diff !== 0 || evidenceIssue(b)).length}
          </b>
        </div>
      </div>
      {active && (
        <section className="card">
          <div className="heading row tax-toolbar">
            <h2>申报前核查</h2>
            <select
              aria-label="核查批次"
              ref={selector}
              value={active.id}
              onChange={(e) => setSelected(e.target.value)}
            >
              {rows.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.id} · {b.merchant}
                  {b.tax_diff
                    ? " · 有差异"
                    : evidenceIssue(b)
                      ? " · 待核票"
                      : ""}
                </option>
              ))}
            </select>
          </div>
          <TaxReview
            key={JSON.stringify([
              active.id,
              active.revision,
              active.invoices,
              active.declared_tax,
            ])}
            batch={active}
            open={() => openBatch(active)}
          />
        </section>
      )}
      {active && (
        <FilingPanel
          key={[active.id, role, epoch, active.revision].join("/")}
          batch={active}
          role={role}
          demo={demo}
          refresh={refresh}
          switchAccount={() => {
            setSelected(active.id);
            switchAccount();
          }}
        />
      )}
      <section className="card">
        <div className="heading row tax-toolbar">
          <h2>票税差异明细</h2>
          <div className="buttons">
            <label className="filter">
              <input
                type="checkbox"
                checked={diff}
                onChange={(e) => setDiff(e.target.checked)}
              />
              仅差异
            </label>
            <button
              className="link"
              onClick={() => file.run(save)}
              disabled={!rows.length || file.busy || file.stale}
            >
              <Download size={15} />
              导出明细
            </button>
          </div>
        </div>
        {file.error && <Message warn text={file.error} />}
        <div className="scroller">
          <table>
            <thead>
              <tr>
                <th>批次</th>
                <th>商户</th>
                <th>状态</th>
                <th>当前票号</th>
                <th>手续费</th>
                <th>票面税额</th>
                <th>申报样例</th>
                <th>差异</th>
                <th>底稿</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((b) => (
                <tr
                  key={b.id}
                  className={b.id === active?.id ? "tax-current" : ""}
                >
                  <td>
                    <button className="link" onClick={() => openBatch(b)}>
                      {b.id}
                      <ArrowUpRight size={14} />
                    </button>
                  </td>
                  <td>{b.merchant}</td>
                  <td>
                    <State status={b.status} />
                  </td>
                  <td>
                    {b.invoices
                      .filter((i) => i.status === "active")
                      .map((i) => i.id)
                      .join("、") ||
                      (b.fee || b.declared_tax ? "待核" : "免手续费")}
                  </td>
                  <td>{money(b.fee)}</td>
                  <td>{money(b.invoice_tax)}</td>
                  <td>{money(b.declared_tax)}</td>
                  <td className={b.tax_diff ? "amber" : "green"}>
                    {money(b.tax_diff)}
                  </td>
                  <td>
                    <button
                      className="link tax-open"
                      aria-label={"核查 " + b.id}
                      onClick={() => {
                        setSelected(b.id);
                        selector.current?.focus({ preventScroll: true });
                        selector.current?.scrollIntoView({ block: "center" });
                      }}
                    >
                      {evidenceIssue(b) ? "待核票" : "核查"}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!rows.length && <div className="empty">无差异记录</div>}
        <p className="line-note">
          顶部汇总全部批次，含未入账批次。待核批次含税额差异或票据异常。仅差异筛选和明细导出均按原始税额核对。
        </p>
      </section>
    </div>
  );
}

export function Operations({ config }: { config: Config }) {
  const [metrics, setMetrics] = useState<Metrics>();
  const [runs, setRuns] = useState<Investigation[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let ignore = false;
    Promise.all([
      request<Metrics>("/api/metrics"),
      request<Investigation[]>("/api/investigations"),
    ])
      .then(([metrics, runs]) => {
        if (!ignore) {
          setMetrics(metrics);
          setRuns(runs);
        }
      })
      .catch((e) => {
        if (!ignore) setError(detail(e));
      });
    return () => {
      ignore = true;
    };
  }, []);
  if (!metrics)
    return (
      <Message text={error || "读取运行指标…"} warn={!!error} busy={!error} />
    );
  const offline = config.agent === "offline";
  return (
    <div className="column">
      <div className="kpis card">
        <div>
          {metrics.requests === null ? (
            <>
              模拟操作次数<b>{metrics.operations}</b>
            </>
          ) : (
            <>
              API 请求<b>{metrics.requests}</b>
            </>
          )}
        </div>
        <div>
          服务错误
          <b className={metrics.errors ? "amber" : ""}>
            {metrics.errors ?? "未采集"}
          </b>
        </div>
        <div>
          P95 延迟
          <b>{metrics.p95_ms === null ? "未采集" : metrics.p95_ms + " ms"}</b>
        </div>
        <div>
          {offline ? "调查回放次数" : "调查次数"}
          <b>{metrics.agent_runs}</b>
        </div>
      </div>
      <section className="card">
        <div className="heading row">
          <h2>运行告警</h2>
          <small>
            {offline
              ? "仅统计本页模拟操作，刷新后重置"
              : "进程累计 · P95 统计最近 250 个请求"}
          </small>
        </div>
        {metrics.alerts === null ? (
          <p className="line-note">
            离线演示未连接服务，不采集告警、错误和延迟。模拟操作包括样例导入、账务操作和调查回放，含评测题目。
          </p>
        ) : metrics.alerts.length === 0 ? (
          <div className="line-note green">
            <CheckCircle2 size={15} /> 暂无告警
          </div>
        ) : (
          metrics.alerts.map((a, i) => (
            <p className="line-note amber" key={i}>
              {a}
            </p>
          ))
        )}
      </section>
      <section className="card">
        <div className="heading row">
          <h2>{offline ? "最近调查回放" : "最近调查记录"}</h2>
          <span className="mode">{modes[config.agent]}</span>
        </div>
        <div className="scroller">
          <table>
            <thead>
              <tr>
                <th>{offline ? "回放时间（UTC）" : "时间（UTC）"}</th>
                <th>批次 / 截止日</th>
                <th>方式</th>
                <th>耗时</th>
                <th>{offline ? "Token" : "已报告 Token"}</th>
                <th>美元</th>
                <th>{offline ? "回放记录" : "调用记录"}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td>{time(r.at_utc)}</td>
                  <td>
                    {r.batch} / {r.as_of}
                  </td>
                  <td>{r.mode === "offline" ? "离线回放" : modes[r.mode]}</td>
                  <td>
                    {r.elapsed_ms === null ? "未采集" : r.elapsed_ms + " ms"}
                  </td>
                  <td>
                    {r.mode === "offline" ? "未调用" : (r.tokens ?? "未知")}
                  </td>
                  <td>
                    {r.mode === "offline"
                      ? "不计费"
                      : r.cost === null
                        ? "未知"
                        : r.cost.toFixed(6)}
                  </td>
                  <td>
                    <details>
                      <summary>{offline ? "查看回放" : "查看追踪"}</summary>
                      <p>
                        {offline ? "回放编号" : "请求"} · {r.id}
                      </p>
                      <p>
                        {offline ? "样例工具" : "工具"} ·{" "}
                        {r.tools.join(" → ") || "无"}
                      </p>
                      <p>单据 · {r.evidence.join("、") || "无"}</p>
                      <p>
                        {offline
                          ? "未调用网关"
                          : "网关 · " + (r.traces.join("、") || "无")}
                      </p>
                    </details>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!runs.length && (
          <div className="empty">暂无调查记录。可在对账工作台向助手提问。</div>
        )}
      </section>
    </div>
  );
}
