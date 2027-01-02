import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  ClipboardCheck,
  Play,
  RefreshCw,
} from "lucide-react";
import { request } from "./api";
import { categoryNames, decisionNames, type Task } from "./copilot";
import { grade } from "./evaluation";
import {
  regressions,
  regressionSet,
  summarize,
  type FeedbackSnapshot,
} from "./feedback";
import { detail, Message, Modal, modes, pathFor, type View } from "./shared";
import type { Answer, Batch, Config, Role } from "./types";

type Props = {
  batches: Batch[];
  config: Config;
  role: Role;
  go: (view: View, b?: Batch, day?: string) => void;
};
type Result = { title: string; detail: string; passed: boolean };

export function FeedbackPanel({ batches, config, role, go }: Props) {
  const [data, setData] = useState<FeedbackSnapshot>();
  const [candidate, setCandidate] = useState<Task>();
  const [results, setResults] = useState<Result[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const offline = config.agent === "offline";
  const live = config.agent === "live";
  async function refresh(task?: Task) {
    if (busy || (task && role !== "reviewer")) return;
    const ticket = ++epoch.current;
    setBusy(true);
    setError("");
    setResults([]);
    if (!task) setData(undefined);
    try {
      // A different tab may have decided or confirmed other tasks. Always
      // replace counts, flags and cases together, even for an idempotent POST.
      const snapshot = await request<FeedbackSnapshot>(
        "/api/feedback-snapshot",
        task ? { task_id: task.id } : undefined,
      );
      if (ticket === epoch.current) setData(snapshot);
    } catch (e) {
      if (ticket === epoch.current) {
        setData(undefined);
        setError(detail(e));
      }
    } finally {
      if (ticket === epoch.current) {
        setCandidate(undefined);
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    void refresh();
    return () => {
      epoch.current++;
    };
  }, []);
  if (!data)
    return (
      <section className="card fb-block">
        {error ? (
          <>
            <Message warn text={error} />
            <button onClick={() => refresh()}>重试</button>
          </>
        ) : (
          <Message busy text="读取建议与人工决定…" />
        )}
      </section>
    );
  const { counts, total, waiting, submitted, flags } = summarize(data.history);
  const suite = regressionSet(data);
  const confirmed = new Set(data.cases.map((c) => c.task_id));
  const selected = candidate?.category && regressions[candidate.category];
  async function run() {
    if (busy || live || !suite.length) return;
    const ticket = ++epoch.current;
    setBusy(true);
    setResults([]);
    setError("");
    const next: Result[] = [];
    const seen = new Set<string>();
    for (const sample of suite) {
      if (ticket !== epoch.current) return;
      try {
        const b = batches.find((x) => x.id === sample.batch);
        if (!b) throw Error("找不到对应合成样例");
        const answer = await request<Answer>(pathFor(b, "ask"), {
          as_of: sample.cutoff,
          question: sample.question,
          evidence_version: b.evidence_version,
        });
        const score = grade(sample, config.agent, answer, seen);
        for (const id of answer.traces) seen.add(id);
        const misses = [
          !score.facts && "事实",
          !score.evidence && "引用",
          !score.route && "工具路径",
        ].filter(Boolean);
        next.push({
          title: sample.title,
          passed: score.passed,
          detail: score.passed
            ? "事实、引用、工具路径均通过"
            : misses.join("、") + "不符",
        });
      } catch (e) {
        next.push({ title: sample.title, passed: false, detail: detail(e) });
      }
      if (ticket !== epoch.current) return;
      setResults([...next]);
    }
    setBusy(false);
  }
  const demo = batches.find((b) => b.id === "RL-0531") ?? batches[0];
  return (
    <div className="column feedback-panel">
      <section className="card fb-block">
        <div className="row">
          <h2>
            <ClipboardCheck size={17} />
            人工决定 <span className="mode">{modes[config.agent]}</span>
          </h2>
          <button onClick={() => refresh()} disabled={busy}>
            <RefreshCw size={14} />
            刷新反馈
          </button>
        </div>
        <div className="fb-counts">
          <div>
            已决定<b>{total} 份</b>
          </div>
          {(["accept", "modify", "reject"] as const).map((key) => (
            <div key={key}>
              {decisionNames[key]}率
              <b>
                {total ? ((100 * counts[key]) / total).toFixed(1) + "%" : "—"}
                <small>{counts[key]} 份</small>
              </b>
              <div className="ev-meter">
                <i
                  style={{
                    width: (total ? (100 * counts[key]) / total : 0) + "%",
                  }}
                />
              </div>
            </div>
          ))}
        </div>
        <p>
          待确认 {waiting} 份 · 已关联送审 {submitted}{" "}
          份。比例按已决定的建议计算，每份只计一次。修改或拒绝可能出于业务需要，不能据此判定模型出错。
          {offline
            ? "演示记录仅保留在当前标签页，刷新页面即重置。"
            : "统计当前账套的所有建议。"}
        </p>
      </section>
      <section className="card fb-block">
        <h2>
          需复盘的建议 <span className="mode">{flags.length} 份</span>
        </h2>
        <p>
          制单人标注原因，复核人确认后按类别选用预设合成题。原始问题、说明和业务单号不会写入题目。
        </p>
        {!flags.length && (
          <div className="fb-empty">
            还没有修改或拒绝记录。可在对账工作台生成处理方案，修改核查重点后切换为复核人。
            {demo && (
              <button className="link" onClick={() => go("reconcile", demo)}>
                打开工作台
                <ArrowUpRight size={14} />
              </button>
            )}
          </div>
        )}
        <div className="fb-list">
          {flags.map((t) => (
            <div key={t.id} className="fb-line">
              <div>
                <b>
                  {decisionNames[t.decision!]} · {categoryNames[t.category!]}
                </b>
                <p>{t.reason}</p>
                <small>
                  {t.batch}　{t.as_of}　调查 {t.investigation_id}
                </small>
              </div>
              {confirmed.has(t.id) ? (
                <span className="green">
                  <Check size={14} /> 已确认
                </span>
              ) : role === "reviewer" ? (
                <button disabled={busy} onClick={() => setCandidate(t)}>
                  核对样例
                </button>
              ) : (
                <small>待复核人确认</small>
              )}
            </div>
          ))}
        </div>
      </section>
      <section className="card fb-block">
        <div className="row">
          <h2>
            反馈回归集 <span className="mode">{suite.length} 题</span>
          </h2>
          <button
            className="primary"
            disabled={busy || !suite.length || live}
            onClick={run}
          >
            <Play size={14} />
            运行反馈回归
          </button>
        </div>
        <p>
          {live
            ? "实时模型模式禁止批量调用。"
            : "按核查类别去重，同类反馈共用一题。独立于基础八题，不参与其评分。"}{" "}
        </p>
        {results.length > 0 && (
          <p role="status">
            反馈回归 {results.filter((r) => r.passed).length} / {suite.length}{" "}
            通过
          </p>
        )}
        {suite.map((item, i) => (
          <div key={item.title} className="fb-line">
            <div>
              <b>{item.title}</b>
              <p>
                {item.batch} · {item.cutoff}　{item.question}
              </p>
            </div>
            <span
              className={
                results[i] ? (results[i].passed ? "green" : "amber") : "muted"
              }
            >
              {results[i]?.detail ?? "待运行"}
            </span>
          </div>
        ))}
      </section>
      {candidate && selected && (
        <Modal
          busy={busy}
          title="确认合成回归样例"
          close={() => {
            if (!busy) setCandidate(undefined);
          }}
        >
          <h3>{selected.title}</h3>
          <p>
            {selected.batch} · {selected.cutoff}
          </p>
          <p>{selected.question}</p>
          <p>{selected.note}</p>
          <p>预期事实　{selected.facts.join("，")}</p>
          <p>预期引用　{[selected.batch, ...selected.references].join("、")}</p>
          <p>
            仅在此样例与反馈类别相符时确认。确认后保留本账套内的关联，不会训练模型。
          </p>
          <div className="buttons end">
            <button disabled={busy} onClick={() => setCandidate(undefined)}>
              取消
            </button>
            <button
              className="primary"
              disabled={busy}
              onClick={() => refresh(candidate)}
            >
              确认加入回归集
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
