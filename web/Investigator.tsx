import { useState } from "react";
import {
  Send,
  Sparkles,
  ArrowUpRight,
  Download,
  ScanSearch,
  Route,
} from "lucide-react";
import type { Config, Batch, Answer } from "./types";
import { request } from "./api";
import {
  investigationTopic,
  sensitiveInput,
  privacyWarning,
} from "./disclosure";
import { detail, Message, modes, pathFor, download, shortDay } from "./shared";

const questions = [
  "这笔差额怎么来的？",
  "手续费怎么算？",
  "发票税额和申报一致吗？",
  "生成对账报告",
];
const toolNames: Record<string, string> = {
  get_bill: "查询账单",
  list_receipts: "核验回单",
  check_invoice: "核对票据",
};
export function Investigator({
  batch,
  day,
  mode,
  find,
}: {
  batch: Batch;
  day: string;
  mode: Config["agent"];
  find: (id: string) => void;
}) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer>();
  const [asked, setAsked] = useState("");
  const [loading, setLoading] = useState(false);
  const [issue, setIssue] = useState("");
  async function ask(q: string) {
    const question = q.trim();
    if (loading || !question) return;
    if (sensitiveInput(question)) {
      setAnswer(undefined);
      setAsked("");
      setIssue(privacyWarning);
      return;
    }
    setLoading(true);
    setIssue("");
    setAnswer(undefined);
    setAsked(mode === "live" ? "" : question);
    try {
      const result = await request<Answer>(pathFor(batch, "ask"), {
        as_of: day,
        question,
        evidence_version: batch.evidence_version,
      });
      const visible = new Set([
        batch.id,
        ...batch.receipts
          .filter((r) => r.eligible && r.booked_on <= day)
          .map((r) => r.id),
        ...batch.invoices.filter((i) => i.issued_on <= day).map((i) => i.id),
      ]);
      if (result.evidence.some((id) => !visible.has(id)))
        throw new Error("调查引用与当前单据不符，请刷新账套后重新调查。");
      setAnswer(result);
      setQuestion("");
    } catch (e) {
      setIssue(detail(e));
    } finally {
      setLoading(false);
    }
  }
  function report(a: Answer) {
    const text = [
      "出行结算实验室 · 结算调查记录",
      batch.id +
        " / " +
        day +
        " / " +
        modes[mode === "offline" ? mode : a.mode],
      "调查主题 · " + investigationTopic(a.tools),
      a.answer,
      a.warning,
      "单据 " + a.evidence.join("、"),
      "工具 " + a.tools.join(" → "),
      "追踪号 " + a.traces.join("、"),
      "仅供人工复核，不作为入账依据。",
    ]
      .filter(Boolean)
      .join("\n\n");
    download(batch.id + "-调查记录-" + day + ".txt", text, "text/plain");
  }
  return (
    <section className="card agent">
      <div className="row">
        <h2>
          <span className="spark">
            <Sparkles size={17} />
          </span>
          差异调查助手
        </h2>
        <span className="mode">
          {modes[mode === "offline" ? mode : (answer?.mode ?? mode)]}
        </span>
      </div>
      {loading && (
        <Message text={"正在核对 " + shortDay(day) + " 及以前的证据…"} busy />
      )}
      {issue && <Message text={issue} warn />}
      {answer && (
        <div className="response" aria-live="polite">
          {asked && <b>{asked}</b>}
          <p>{answer.answer}</p>
          {answer.warning && <Message text={answer.warning} warn />}
          <div className="evidence-chips">
            {answer.evidence.map((id) => (
              <button key={id} title="查看单据" onClick={() => find(id)}>
                {id}
                <ArrowUpRight size={12} />
              </button>
            ))}
          </div>
          <details>
            <summary>
              <Route size={14} /> 调用明细 ·{" "}
              {mode === "offline"
                ? "离线回放"
                : Math.round(answer.elapsed_ms) + " ms"}
            </summary>
            <p>
              {answer.tools.map((t) => toolNames[t] || t).join(" → ") ||
                "未调用工具"}
            </p>
            {mode === "offline" ? (
              <p>未调用模型，未采集耗时及用量。</p>
            ) : (
              <p>
                已报告 Token {answer.tokens}　费用{" "}
                {answer.cost === null ? "未知" : "$" + answer.cost.toFixed(6)}
              </p>
            )}
            {answer.traces.length > 0 && (
              <p>
                网关追踪号
                <br />
                {answer.traces.join("\n")}
              </p>
            )}
          </details>
          <button className="link" onClick={() => report(answer)}>
            <Download size={14} />
            保存本次调查
          </button>
        </div>
      )}
      {!answer && !loading && (
        <p className="scope">按 {day} 可见单据取证，仅提供只读建议。</p>
      )}
      <div className={"questions " + (answer ? "compact" : "")}>
        {questions.map((q) => (
          <button key={q} disabled={loading} onClick={() => ask(q)}>
            {q}
            <ArrowUpRight size={14} />
          </button>
        ))}
      </div>
      {mode === "live" && (
        <small className="notice">
          问题原文留在本机。网关接收预设主题、工具说明和状态。请只使用模拟数据。
        </small>
      )}
      <form
        className="ask"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(question);
        }}
      >
        <ScanSearch size={17} />
        <input
          value={question}
          disabled={loading}
          onChange={(e) => setQuestion(e.target.value)}
          aria-label="询问本批次"
          maxLength={400}
          autoComplete="off"
          placeholder="询问本批次，仅使用模拟数据…"
        />
        <button
          aria-label="发送问题"
          type="submit"
          disabled={loading || !question.trim()}
        >
          <Send size={15} />
        </button>
      </form>
    </section>
  );
}
