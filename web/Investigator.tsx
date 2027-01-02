import { useLayoutEffect, useRef, useState } from "react";
import {
  Send,
  Sparkles,
  ArrowUpRight,
  Download,
  ScanSearch,
  Route,
  CalendarClock,
  FilePlus2,
  Eraser,
} from "lucide-react";
import type { Config, Batch, Answer, Role } from "./types";
import { request } from "./api";
import { useCheckedExport } from "./useCheckedExport";
import { investigationTopic } from "./disclosure";
import {
  detail,
  Message,
  Modal,
  modes,
  pathFor,
  download,
  shortDay,
} from "./shared";
import {
  appendTurn,
  nextDate,
  nextPrompt,
  prompts,
  proposePrompt,
  resolveTurn,
  summarize,
  type Query,
  type Turn,
} from "./conversation";
import { daysFor } from "./reconciliation";
import "./conversation.css";

const questions = Object.values(prompts);
const toolNames: Record<string, string> = {
  get_bill: "查询账单",
  list_receipts: "核验回单",
  check_invoice: "核对票据",
};
type Props = {
  batch: Batch;
  role: Role;
  day: string;
  mode: Config["agent"];
  find: (id: string) => void;
  onDayChange: (day: string) => void;
  onPropose?: (investigationId: string) => Promise<void>;
};

export function Investigator(props: Props) {
  // Only an explicitly confirmed date transition may carry summaries forward.
  const { batch, role, mode } = props;
  const scope = [
    batch.id,
    batch.evidence_version,
    batch.revision,
    batch.status,
    role,
    mode,
  ].join("/");
  return <Dialogue key={scope} {...props} />;
}

function Dialogue({
  batch,
  role,
  day,
  mode,
  find,
  onDayChange,
  onPropose,
}: Props) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer>();
  const file = useCheckedExport(
    batch,
    day + "/" + (answer?.investigation_id ?? ""),
  );
  const [history, setHistory] = useState<Turn[]>([]);
  const [pending, setPending] = useState<Query>();
  const [loading, setLoading] = useState(false);
  const [issue, setIssue] = useState("");
  const serial = useRef(0);
  const cutoff = useRef(day);
  const last = history.at(-1);
  const previous = history.at(-2);
  const canPropose =
    role === "preparer" && batch.status === "draft" && !!onPropose;
  const canFollow =
    last &&
    (last.topic === "balance" || last.topic === "report") &&
    daysFor(batch).includes(nextDate(day));

  function clear() {
    serial.current++;
    setAnswer(undefined);
    setIssue("");
    setLoading(false);
    setQuestion("");
    setHistory([]);
    setPending(undefined);
  }
  useLayoutEffect(
    () => () => {
      serial.current++;
    },
    [],
  );
  useLayoutEffect(() => {
    if (cutoff.current !== day) {
      cutoff.current = day;
      clear();
    }
  }, [day]);

  function ask(text: string) {
    if (loading || pending || !text.trim()) return;
    const query = resolveTurn(text, batch, role, day, last);
    setQuestion("");
    setIssue("");
    if ("issue" in query) {
      setAnswer(undefined);
      setHistory([]);
      setIssue(query.issue);
      return;
    }
    if (query.propose && !canPropose) {
      setIssue("请先处理已有建议，或刷新账套后重试。");
      return;
    }
    if (query.day !== day) {
      setPending(query);
      return;
    }
    void execute(query);
  }

  async function execute(query: Query) {
    const ticket = ++serial.current;
    setPending(undefined);
    setLoading(true);
    setAnswer(undefined);
    if (query.day !== day) {
      cutoff.current = query.day;
      onDayChange(query.day);
    }
    try {
      const result = await request<Answer>(pathFor(batch, "ask"), {
        as_of: query.day,
        question: query.question,
        evidence_version: batch.evidence_version,
      });
      if (ticket !== serial.current) return;
      const current = summarize(batch, role, query.day, result);
      // A proposal is a second request. Until it validates the same evidence
      // and draft, do not expose an interim answer or a download button.
      if (query.propose) {
        if (
          !onPropose ||
          !result.investigation_id ||
          current?.topic !== "report"
        )
          throw new Error("没有取得完整的调查记录，无法生成方案。");
        await onPropose(result.investigation_id);
        if (ticket !== serial.current) return;
      }
      setAnswer(result);
      setHistory(current ? appendTurn(history, current) : []);
    } catch (e) {
      if (ticket === serial.current) {
        setHistory([]);
        setIssue(detail(e));
      }
    } finally {
      if (ticket === serial.current) setLoading(false);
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
      {(answer || issue) && !loading && (
        <div className="conversation-bar">
          <span>
            {day} · {investigationTopic(answer?.tools ?? [])}
          </span>
          <button className="link" onClick={clear}>
            <Eraser size={13} />
            清空对话
          </button>
        </div>
      )}
      {previous && !loading && (
        <details className="conversation-history">
          <summary>
            上轮 {previous.day} · {previous.summary}
          </summary>
          <ol>
            {history.slice(0, -1).map((turn, i) => (
              <li key={i}>
                {turn.day}　{turn.summary}
                <small>{turn.evidence.join("、")}</small>
              </li>
            ))}
          </ol>
          <small>仅保留本页最近 4 轮摘要，按当前截止日重新取证。</small>
        </details>
      )}
      {loading && (
        <Message text={"正在核对 " + shortDay(day) + " 及以前的证据…"} busy />
      )}
      {issue && <Message text={issue} warn />}
      {file.error && <Message text={file.error} warn />}
      {answer && !file.stale && (
        <div className="response" aria-live="polite">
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
          <button
            className="link"
            disabled={file.busy}
            onClick={() => file.run(() => report(answer))}
          >
            <Download size={14} />
            保存本次调查
          </button>
        </div>
      )}
      {!answer && !loading && (
        <p className="scope">按 {day} 可见单据取证，仅提供只读建议。</p>
      )}
      {(canFollow || canPropose) && (
        <div className="conversation-actions">
          {canFollow && (
            <button disabled={loading} onClick={() => ask(nextPrompt)}>
              <CalendarClock size={15} />
              {nextPrompt}
            </button>
          )}
          {canPropose && (
            <button disabled={loading} onClick={() => ask(proposePrompt)}>
              <FilePlus2 size={15} />
              {proposePrompt}
            </button>
          )}
        </div>
      )}
      {pending && (
        <Modal title="确认切换截止日" close={() => setPending(undefined)}>
          <div className="conversation-confirm">
            <strong>
              {batch.id}　{day} → {pending.day}
            </strong>
            <p>
              {pending.propose
                ? "将切换到最新日期，重新核对账单、回单和票据，生成待确认的建议。不会自动送审或入账。"
                : "将同步切换工作台日期，按新截止日重新调查。上轮摘要仅供对照。"}
            </p>
            <div className="buttons end">
              <button onClick={() => setPending(undefined)}>取消切换</button>
              <button className="primary" onClick={() => void execute(pending)}>
                确认切换并调查
              </button>
            </div>
          </div>
        </Modal>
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
