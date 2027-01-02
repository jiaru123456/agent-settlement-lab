import { useState } from "react";
import { sensitiveInput, privacyWarning } from "./disclosure";
import {
  ArrowUpRight,
  Download,
  FileSearch,
  Calculator,
  ReceiptText,
} from "lucide-react";
import type { Batch } from "./types";
import { useCheckedExport } from "./useCheckedExport";
import { money, csv } from "./shared";
import {
  evidenceIssue,
  fullDifference,
  taxTrial,
  invoiceStatus,
  worksheet,
} from "./tax";

export function TaxReview({
  batch: b,
  open,
}: {
  batch: Batch;
  open: () => void;
}) {
  const [value, setValue] = useState("0.00");
  const [note, setNote] = useState("");
  const file = useCheckedExport(b, JSON.stringify([value, note]));
  const issue = evidenceIssue(b);
  const blocked = sensitiveInput(note);
  const editable = !issue && b.tax_diff !== 0;
  const trial = taxTrial(b, value);
  const direction = b.tax_diff < 0 ? "调减" : "调增";
  return (
    <div className="tax-review">
      <section className="tax-evidence">
        <div className="row">
          <h3>
            <FileSearch size={16} /> 票据依据
          </h3>
          <button className="link" onClick={open}>
            回看对账
            <ArrowUpRight size={14} />
          </button>
        </div>
        <div className="tax-figures">
          <div>
            票面税额<strong>{money(b.invoice_tax)}</strong>
          </div>
          <span>−</span>
          <div>
            模拟申报<strong>{money(b.declared_tax)}</strong>
          </div>
          <span>=</span>
          <div>
            原差异
            <strong className={b.tax_diff ? "amber" : "green"}>
              {money(b.tax_diff)}
            </strong>
          </div>
        </div>
        <ul>
          {b.invoices.map((i) => (
            <li key={i.id}>
              <span className="doc-icon">
                <ReceiptText size={17} />
              </span>
              <div>
                <strong>{i.id}</strong>
                <small>
                  {i.issued_on}
                  {i.replaces && " · 更正 " + i.replaces}
                </small>
              </div>
              <div>
                <strong>税额 {money(i.tax)}</strong>
                <small>价税合计 {money(i.total)}</small>
              </div>
              <span
                className={
                  "flag " +
                  (i.status !== "active"
                    ? "tax-history"
                    : i.eligible
                      ? ""
                      : "warning")
                }
              >
                {invoiceStatus(i)}
              </span>
            </li>
          ))}
        </ul>
        <p className={issue ? "amber" : "muted"}>
          {issue
            ? issue + "，请先核查票据，本次只能导出原值。"
            : !b.fee
              ? "本批次免手续费，无需手续费发票。"
              : "当前票价税合计与手续费 " +
                money(b.fee) +
                " 一致。已替换或作废的票据不重复计税。"}
        </p>
      </section>
      <section className="tax-adjust">
        <div className="row">
          <h3>
            <Calculator size={16} /> 模拟调整
          </h3>
          {editable && (
            <button
              className="link"
              onClick={() => setValue(fullDifference(b))}
            >
              带入差额
            </button>
          )}
        </div>
        {editable && (
          <label className="tax-input">
            <span>申报额{direction}（元）</span>
            <input
              aria-label="调整金额（元）"
              inputMode="decimal"
              maxLength={13}
              aria-invalid={!trial}
              value={value}
              onFocus={(event) => event.target.select()}
              onChange={(event) => setValue(event.target.value)}
            />
          </label>
        )}
        {!trial && (
          <small role="alert" className="amber">
            请填写 0 至 {fullDifference(b)} 元的金额，最多两位小数。
          </small>
        )}
        <div className="tax-preview" aria-live="polite">
          <div>
            试算申报额<strong>{trial ? money(trial.revised) : "—"}</strong>
          </div>
          <div>
            剩余差异
            <strong className={trial?.remaining !== 0 ? "amber" : "green"}>
              {trial ? money(trial.remaining) : "—"}
            </strong>
          </div>
        </div>
        <label>
          核查说明
          <input
            maxLength={120}
            placeholder="必填，请记录核对依据或待查原因"
            autoComplete="off"
            aria-invalid={blocked}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        {blocked && (
          <small className="amber" role="alert">
            {privacyWarning}
          </small>
        )}
        {file.error && (
          <small className="amber" role="alert">
            {file.error}
          </small>
        )}
        <div className="row tax-export">
          <small>
            底稿包含说明，请勿填写真实资料。
            <br />
            不改账、不报税。
          </small>
          <button
            className="primary"
            disabled={
              blocked || !trial || !note.trim() || file.busy || file.stale
            }
            onClick={() =>
              !blocked &&
              trial &&
              note.trim() &&
              file.run((current) =>
                csv(
                  current.id + "-票税待复核底稿.csv",
                  worksheet(current, trial, note),
                ),
              )
            }
          >
            <Download size={15} />
            导出待复核底稿
          </button>
        </div>
      </section>
    </div>
  );
}
