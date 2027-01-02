import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  CalendarDays,
  ChartNoAxesCombined,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  ListFilter,
  Plus,
} from "lucide-react";
import { useCheckedExport } from "./useCheckedExport";
import { request } from "./api";
import {
  amount,
  csv,
  detail,
  download,
  Message,
  Modal,
  money,
  type View,
} from "./shared";
import type { Batch } from "./types";
import {
  analyze,
  attachEvidence,
  monthlyText,
  sumRows,
  type Period,
} from "./period";
import "./monthly.css";

type Props = {
  batches: Batch[];
  go: (v: View, b: Batch, at: string) => void;
  selectedMonth: string;
  changeMonth: (s: string) => void;
  canImport: boolean;
  topup: () => void;
};
type Report = ReturnType<typeof attachEvidence>[number];

export function Monthly({ batches, ...actions }: Props) {
  const [data, setData] = useState<Report[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let ignore = false;
    request<{ periods: Period[] }>("/api/periods")
      .then(({ periods }) => {
        if (!ignore) setData(attachEvidence(periods, batches));
      })
      .catch((e) => {
        if (!ignore) setError(detail(e));
      });
    return () => {
      ignore = true;
    };
  }, [batches]);
  if (error || !data)
    return (
      <Message busy={!error} text={error || "核对本期收款…"} warn={!!error} />
    );
  if (!data.length) return <div className="card empty">暂无结算数据</div>;
  return <ReportBody periods={data} batches={batches} {...actions} />;
}

function ReportBody({
  batches,
  periods,
  selectedMonth,
  changeMonth,
  go,
  topup,
  canImport,
}: Props & { periods: Report[] }) {
  const selected = periods.findIndex((p) => p.month === selectedMonth);
  const index = selected < 0 ? periods.length - 1 : selected;
  const [channel, setChannel] = useState("");
  const [filter, setFilter] = useState<"all" | "pending" | "carry">("all");
  const [brief, setBrief] = useState(false);
  const { month, rows } = periods[index];
  const file = useCheckedExport(
    batches,
    JSON.stringify([month, channel, filter, brief]),
  );
  const channels = [...new Set(rows.map((r) => r.batch.channel))].sort();
  const lines = rows.filter((r) => !channel || r.batch.channel === channel);
  const { total: t, pending, receiptCount, previous } = analyze(lines);
  const due = t.opening + t.expected;
  const scope = channel ? "渠道 " + channel : "全部渠道";
  const visible = lines.filter(
    (r) => filter === "all" || (filter === "pending" ? r.closing : r.opening),
  );
  const summary = monthlyText(month, scope, lines, amount);
  const available =
    canImport &&
    month === "2026-06" &&
    pending.some(
      (r) =>
        r.id === "RL-0604" &&
        r.closing === 500000 &&
        r.batch.pending === 500000 &&
        r.batch.status === "draft",
    );
  function select(i: number) {
    changeMonth(periods[i].month);
    setChannel("");
    setFilter("all");
  }
  function save() {
    csv(month + "-" + scope + "-收款核对.csv", [
      [
        "月份",
        "批次",
        "商户",
        "渠道",
        "期初未清(分)",
        "订单净额(分)",
        "手续费(分)",
        "本期应收(分)",
        "本期到账(分)",
        "期末未清(分)",
        "本期回单",
      ],
      ...visible.map((r) => [
        month,
        r.id,
        r.batch.merchant,
        r.batch.channel,
        r.opening,
        r.net,
        r.fee,
        r.expected,
        r.received,
        r.closing,
        r.receipt_ids.join("、"),
      ]),
    ]);
  }
  return (
    <div className="monthly column">
      <div className="row month-tools">
        <div className="buttons">
          <div className="month-picker">
            <button
              aria-label="上个月"
              disabled={!index}
              onClick={() => select(index - 1)}
            >
              <ChevronLeft size={16} />
            </button>
            <label className="choice">
              <CalendarDays size={16} />
              {month.replace("-", " 年 ")} 月
              <select
                aria-label="报表月份"
                value={index}
                onChange={(e) => select(Number(e.target.value))}
              >
                {periods.map((p, i) => (
                  <option value={i} key={p.month}>
                    {p.month}
                  </option>
                ))}
              </select>
            </label>
            <button
              aria-label="下个月"
              disabled={index === periods.length - 1}
              onClick={() => select(index + 1)}
            >
              <ChevronRight size={16} />
            </button>
          </div>
          <select
            aria-label="报表渠道"
            value={channel}
            onChange={(e) => {
              setChannel(e.target.value);
              setFilter("all");
            }}
          >
            <option value="">全部渠道</option>
            {channels.map((c) => (
              <option value={c} key={c}>
                渠道 {c}
              </option>
            ))}
          </select>
          <small>
            {lines.length} 个批次 · {receiptCount} 张匹配回单
          </small>
        </div>
        <button
          className="primary"
          onClick={() => setBrief(true)}
          disabled={!lines.length}
        >
          <FileText size={16} />
          生成月结简报
        </button>
      </div>
      <div className="month-grid">
        <section className="month-balance">
          <div className="row">
            <span>期末未清（元）</span>
            <span>
              回款进度 {due ? ((t.received / due) * 100).toFixed(2) + "%" : "—"}
            </span>
          </div>
          <strong data-testid="closing">{money(t.closing)}</strong>
          <div className="month-track">
            <i style={{ width: (due ? (t.received / due) * 100 : 0) + "%" }} />
          </div>
          <div className="month-equation">
            <div>
              期初未清<b>{money(t.opening)}</b>
            </div>
            <span>＋</span>
            <div>
              本期应收<b>{money(t.expected)}</b>
            </div>
            <span>−</span>
            <div>
              本期到账<b>{money(t.received)}</b>
            </div>
          </div>
        </section>
        <section className="card month-channels">
          <div className="row">
            <h2>
              <ChartNoAxesCombined size={18} />
              各渠道回款
            </h2>
            <small>到账 / 应收含期初</small>
          </div>
          {!channels.length && <div className="empty">当月无应收</div>}
          {channels.map((c) => {
            const group = sumRows(rows.filter((r) => r.batch.channel === c));
            const owed = group.opening + group.expected;
            return (
              <button
                key={c}
                aria-label={"筛选渠道 " + c}
                aria-pressed={channel === c}
                onClick={() => {
                  setChannel(channel === c ? "" : c);
                  setFilter("all");
                }}
              >
                <b>{c}</b>
                <span className="month-meter">
                  <i
                    style={{
                      width: (owed ? (group.received / owed) * 100 : 0) + "%",
                    }}
                  />
                </span>
                <span>
                  {amount(group.received)} <small>/ {amount(owed)}</small>
                </span>
              </button>
            );
          })}
        </section>
      </div>
      <section className="card">
        <div className="row heading month-list">
          <h2>
            批次明细 <small>{visible.length} 笔</small>
          </h2>
          <div className="buttons">
            <div className="month-tabs">
              {(
                [
                  ["all", "全部"],
                  ["carry", "上期结转"],
                  ["pending", "仅未清"],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={v}
                  aria-pressed={v === filter}
                  onClick={() => setFilter(v)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              className="link"
              onClick={() => file.run(save)}
              disabled={!visible.length || file.busy || file.stale}
            >
              <Download size={15} />
              导出月报
            </button>
          </div>
        </div>
        {!brief && file.error && <Message warn text={file.error} />}
        <div className="row month-hint">
          <div>
            <ListFilter size={15} />
            <span>
              本期到账含以前月份回款 <b>{money(previous)}</b>，
              {pending.length ? pending.length + " 笔未清。" : "无未清款项。"}{" "}
              点击批次查看截至当月的单据。
            </span>
          </div>
          {available && (
            <button onClick={topup}>
              <Plus size={14} />
              补收样例
            </button>
          )}
        </div>
        <div className="scroller">
          <table>
            <thead>
              <tr>
                {[
                  "批次 / 商户",
                  "渠道",
                  "期初未清",
                  "订单净额",
                  "手续费",
                  "本期应收",
                  "本期到账",
                  "期末未清",
                ].map((s) => (
                  <th key={s}>{s}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => (
                <tr key={r.id}>
                  <td>
                    <button
                      className="link"
                      onClick={() => go("reconcile", r.batch, r.day)}
                    >
                      {r.id}
                      <ArrowUpRight size={14} />
                    </button>
                    <small>{r.batch.merchant}</small>
                  </td>
                  <td>{r.batch.channel}</td>
                  <td>{amount(r.opening)}</td>
                  <td>{amount(r.net)}</td>
                  <td>{amount(r.fee)}</td>
                  <td>{amount(r.expected)}</td>
                  <td>
                    {amount(r.received)}
                    <small>{r.receipt_ids.length} 张回单</small>
                  </td>
                  <td>
                    <b className={r.closing ? "amber" : "green"}>
                      {r.closing ? money(r.closing) : "已结清"}
                    </b>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!visible.length && (
            <div className="empty">当前条件下没有匹配批次</div>
          )}
        </div>
        <p className="line-note">
          按订单日和合格回单日归集，含未入账批次。金额单位为元。导出跟随明细筛选，简报覆盖所选月份与渠道。
        </p>
      </section>
      {brief && (
        <Modal title="月结简报" close={() => setBrief(false)}>
          <small>按账套数据和固定模板汇总，待人工复核。</small>
          {file.error && <Message warn text={file.error} />}
          <p className="month-text">{summary}</p>
          <button
            className="primary full"
            disabled={file.busy || file.stale}
            onClick={() =>
              file.run(() =>
                download(
                  month + "-" + scope + "-月结简报.txt",
                  summary,
                  "text/plain",
                ),
              )
            }
          >
            <Download size={16} />
            下载简报
          </button>
        </Modal>
      )}
    </div>
  );
}
