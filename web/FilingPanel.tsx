import { useEffect, useRef, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import { request } from "./api";
import { useCheckedExport } from "./useCheckedExport";
import { csv, detail, money, pathFor, roles, Message } from "./shared";
import {
  filingSource,
  filingStatus,
  matchesSource,
  returnReasons,
  type FilingChange,
  type FilingVersion,
} from "./filing";
import type { Batch, Role } from "./types";

function receipt(batch: Batch, item: FilingVersion) {
  csv(batch.id + "-模拟申报回执.csv", [
    ["仅模拟复核，未向税务机关申报，原账未变"],
    [
      "模拟回执号",
      "批次",
      "版本",
      "票号",
      "原申报额(分)",
      "更正额(分)",
      "更正后(分)",
      "制单时间",
      "送审时间",
      "复核时间",
    ],
    [
      item.receipt,
      batch.id,
      item.version,
      item.invoice_id,
      item.original,
      item.revised - item.original,
      item.revised,
      item.created_at,
      item.submitted_at,
      item.reviewed_at,
    ],
  ]);
}

export function FilingPanel({
  batch,
  role,
  demo,
  switchAccount,
  refresh,
}: {
  batch: Batch;
  role: Role;
  demo: boolean;
  switchAccount: () => void;
  refresh: () => Promise<boolean>;
}) {
  const path = pathFor(batch, "filing");
  const [history, setHistory] = useState<FilingVersion[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [reason, setReason] = useState<keyof typeof returnReasons>("evidence");
  const seq = useRef(0);
  async function sync(change?: FilingChange) {
    const turn = ++seq.current;
    setBusy(true);
    setError("");
    try {
      const data = await request<{ history: FilingVersion[] }>(path, change);
      if (turn === seq.current) setHistory(data.history);
    } catch (e) {
      if (turn === seq.current) {
        setHistory([]);
        setError(detail(e));
      }
    } finally {
      if (turn === seq.current) setBusy(false);
    }
  }
  useEffect(() => {
    void sync();
    return () => {
      seq.current++;
    };
  }, [path]);
  async function reload() {
    // Refresh both the source invoice and the version. Success remounts this panel.
    setBusy(true);
    setError("");
    setHistory([]);
    if (!(await refresh())) {
      setError("账套读取失败");
      setBusy(false);
    }
  }
  const { invoice, issue } = filingSource(batch);
  const last = history.at(-1);
  const file = useCheckedExport(batch, last?.receipt ?? "");
  const stale = file.stale || (last && !matchesSource(batch, last));
  const needDraft = !last || stale || last.status === "returned";
  const reviewing = !stale && last?.status === "submitted";
  const next = reviewing ? "reviewer" : "preparer";
  function controls() {
    if (error)
      return (
        <span role="alert" className="amber">
          {error}。请刷新版本后核对。
        </span>
      );
    if (busy) return <span>正在同步版本…</span>;
    if (file.stale) return null;
    if (issue || !invoice) return <span>{issue}</span>;
    const ref = { version: last?.version ?? 0, invoice_id: invoice.id };
    if (!stale && last?.receipt)
      return (
        <button
          className="primary"
          disabled={file.busy}
          onClick={() => file.run((current) => receipt(current, last))}
        >
          <Download size={15} />
          下载模拟回执
        </button>
      );
    if (role !== next)
      return demo ? (
        <button onClick={switchAccount}>
          切换为{roles[next]}
          {reviewing ? "复核" : "制单"}
        </button>
      ) : (
        <span>等待{roles[next]}处理</span>
      );
    if (needDraft)
      return (
        <button
          className="primary"
          onClick={() => sync({ ...ref, action: "draft" })}
        >
          {last ? "新建更正版" : "生成申报草稿"}
        </button>
      );
    if (!reviewing)
      return (
        <button
          className="primary"
          onClick={() => sync({ ...ref, action: "submit" })}
        >
          提交申报复核
        </button>
      );
    return (
      <>
        <select
          aria-label="申报退回原因"
          value={reason}
          onChange={(e) => setReason(e.target.value as typeof reason)}
        >
          {Object.entries(returnReasons).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <button onClick={() => sync({ ...ref, action: "reject", reason })}>
          退回更正
        </button>
        <button
          className="primary"
          onClick={() => sync({ ...ref, action: "approve" })}
        >
          通过并生成模拟回执
        </button>
      </>
    );
  }
  return (
    <section className="card filing" aria-label="模拟申报与回执">
      <div className="heading row tax-toolbar">
        <h2>模拟申报与回执</h2>
        <button className="link" disabled={busy} onClick={reload}>
          <RefreshCw size={14} />
          刷新版本
        </button>
      </div>
      <div className="filing-body">
        <div className="filing-steps">
          <strong>
            {batch.id} · {invoice?.id ?? "无当前票"}
          </strong>
          <span
            role="status"
            className={!stale && last?.receipt ? "green" : "amber"}
          >
            {file.stale
              ? "请刷新版本"
              : stale
                ? "票据已变更，旧版仅供查阅"
                : last
                  ? "V" + last.version + " · " + filingStatus[last.status]
                  : busy
                    ? "读取中"
                    : error
                      ? "读取失败"
                      : issue
                        ? "未生成"
                        : "待制单"}
          </span>
        </div>
        <p>
          按当前有效票全额更正，独立于上方试算。仅供演练，不改原账，不向税务机关申报。
        </p>
        {!issue && (
          <div className="filing-amounts">
            <span>
              原申报额 <b>{money(batch.declared_tax)}</b>
            </span>
            <span>
              调整 <b>{money(batch.tax_diff)}</b>
            </span>
            <span>
              更正后 <b>{money(batch.invoice_tax)}</b>
            </span>
          </div>
        )}
        {!stale && last?.reason && (
          <strong className="amber">
            退回意见 · {returnReasons[last.reason]}
          </strong>
        )}
        {!stale && last?.receipt && (
          <strong className="green">模拟回执 · {last.receipt}</strong>
        )}
        {file.error && <Message warn text={file.error} />}
        <div className="buttons">{controls()}</div>
        {history.length > 0 && (
          <details>
            <summary>版本记录（{history.length}）</summary>
            {history.toReversed().map((item) => (
              <div className="filing-record" key={item.version}>
                <strong>
                  V{item.version} · {item === last && !stale ? "当前" : "历史"}{" "}
                  · {filingStatus[item.status]} · {item.invoice_id}
                </strong>
                <span>
                  {money(item.original)} → {money(item.revised)}{" "}
                  {item.reason ? returnReasons[item.reason] : item.receipt}
                </span>
                <small className="filing-times">
                  {Object.entries({
                    制单: item.created_at,
                    送审: item.submitted_at,
                    复核: item.reviewed_at,
                  }).map(
                    ([step, at]) =>
                      at && (
                        <time key={step} dateTime={at} title={at}>
                          {step} {at.slice(0, 19).replace("T", " ")} UTC
                        </time>
                      ),
                  )}
                </small>
              </div>
            ))}
          </details>
        )}
      </div>
    </section>
  );
}
