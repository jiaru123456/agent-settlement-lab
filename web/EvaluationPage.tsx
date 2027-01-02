import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  CircleAlert,
  Download,
  FlaskConical,
  Play,
  X,
} from "lucide-react";
import { request } from "./api";
import { expected, grade, samples, wrongMerchant } from "./evaluation";
import intents from "./intent-report.json";
import { csv, detail, Message, modes, pathFor, type View } from "./shared";
import { FeedbackPanel } from "./FeedbackPanel";
import type { Answer, Batch, Config, Role } from "./types";
import "./evaluation.css";

type Score = ReturnType<typeof grade>;
type Outcome =
  | { answer: Answer; score: Score; error?: never }
  | { error: string; answer?: never; score?: never };

const dimensions = [
  ["facts", "关键事实"],
  ["evidence", "引用单据"],
  ["route", "模式与工具"],
] as const;

const list = (items: string[]) => items.join(" · ") || "无";
const label = (passed?: boolean) =>
  passed === undefined ? "—" : passed ? "通过" : "未通过";

function Mark({ pass }: { pass?: boolean }) {
  if (pass === undefined) return <span className="muted">—</span>;
  const Icon = pass ? Check : X;
  return (
    <span
      className={pass ? "green" : "amber"}
      aria-label={label(pass)}
      role="img"
    >
      <Icon size={16} strokeWidth={2.5} aria-hidden="true" />
    </span>
  );
}

const topicNames: Record<string, string> = {
  balance: "到账",
  invoice: "票税",
  fee: "计费",
  report: "综合",
  deny: "拒绝",
  clarify: "澄清",
};

function IntentComparison() {
  const { rows, summary, batch, cutoff } = intents;
  return (
    <details className="card ev-intents">
      <summary>
        问法对比 · 合成样例快照　旧规则 {summary.baseline.passed}/{rows.length}{" "}
        → 当前规则 {summary.current.passed}/{rows.length} 通过
      </summary>
      <p>
        同一批次 {batch}，截至 {cutoff}
        。表内显示每次选择的主题，勾号表示事实、单据和执行路径均符合标注。
        拒绝和澄清都应在本地完成，不调用取证工具或模型，不返回单据。
      </p>
      <p>
        由 scripts/eval_intents.py
        生成，独立于上方八题。未调用模型，不代表真实用户问题的准确率。
      </p>
      <div className="scroller">
        <table aria-label="相同合成问法下两版规则的调查结果">
          <thead>
            <tr>
              <th>问题</th>
              <th>预期</th>
              <th>旧规则</th>
              <th>当前规则</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ question, expected, baseline, current }) => (
              <tr key={question}>
                <td>{question}</td>
                <td>{topicNames[expected]}</td>
                <td>
                  <Mark pass={baseline.passed} /> {topicNames[baseline.topic]}
                </td>
                <td>
                  <Mark pass={current.passed} /> {topicNames[current.topic]}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function Evaluation({
  role,
  batches,
  config,
  go,
}: {
  role: Role;
  batches: Batch[];
  config: Config;
  go: (v: View, b?: Batch, cutoff?: string) => void;
}) {
  const [feedback, setFeedback] = useState(false);
  const [selected, setSelected] = useState(0);
  const [results, setResults] = useState<Outcome[]>([]);
  const [exercise, setExercise] = useState(false);
  const [running, setRunning] = useState(false);
  const current = useRef(0);
  useEffect(
    () => () => {
      current.current++;
    },
    [],
  );
  const source = config.agent;
  const live = source === "live";
  const offline = source === "offline";
  const total = samples.length;
  const exampleIndex = samples.findIndex((s) =>
    s.references.includes("BK-0601-02"),
  );
  const original = results[exampleIndex]?.answer;
  const altered =
    original && wrongMerchant(samples[exampleIndex], source, original);
  const displayed: Outcome[] =
    exercise && altered
      ? results.map((r, i) => (i === exampleIndex ? altered : r))
      : results;
  const passed = displayed.filter((r) => r.score?.passed).length;
  const sample = samples[selected];
  const batch = batches.find((b) => b.id === sample.batch);
  const target = expected(sample, source);
  const outcome: Outcome | undefined = displayed[selected];
  const a = outcome?.answer;
  const score = outcome?.score;
  const note = {
    offline: "对本地规则快照逐题打分，不调用模型。",
    fixture: "经本机网关调用模拟上游，核验追踪号。降级回答不通过。",
    rules: "逐题调用本机只读调查接口，不调用模型。",
    live: "实时模型可能产生费用，已关闭批量运行。可切换至本机规则或模拟上游。",
  }[source];

  async function run() {
    if (running || live) return;
    const ticket = ++current.current;
    setExercise(false);
    setRunning(true);
    setResults([]);
    const next: Outcome[] = [];
    const seen = new Set<string>();
    for (const s of samples) {
      if (current.current !== ticket) return;
      const b = batches.find((b) => b.id === s.batch);
      try {
        if (!b) throw new Error("当前账套缺少此合成批次");
        const answer = await request<Answer>(pathFor(b, "ask"), {
          question: s.question,
          as_of: s.cutoff,
          evidence_version: b.evidence_version,
        });
        const score = grade(s, source, answer, seen);
        for (const id of answer.traces) seen.add(id);
        next.push({ answer, score });
      } catch (e) {
        next.push({ error: detail(e) });
      }
      if (current.current !== ticket) return;
      setResults([...next]);
    }
    const failed = next.findIndex((r) => !r.score?.passed);
    if (failed >= 0) setSelected(failed);
    setRunning(false);
  }

  function save() {
    csv("结算调查评测.csv", [
      [
        "场景",
        "批次",
        "截止日",
        "问题",
        "环境",
        "关键事实",
        "引用单据",
        "执行路径",
        "预期片段",
        "预期引用",
        "预期工具",
        "预期模式",
        "回答或错误",
        "实际引用",
        "实际工具",
        "实际模式",
        "网关追踪号",
        "服务耗时(ms)",
        "结果",
      ],
      ...results.map(({ answer, score, error }, i) => {
        const s = samples[i];
        const exp = expected(s, source);
        return [
          s.title,
          s.batch,
          s.cutoff,
          s.question,
          modes[source],
          ...dimensions.map(([key]) => label(score?.[key])),
          list(exp.facts),
          list(exp.evidence),
          list(exp.tools),
          modes[exp.mode],
          answer?.answer ?? error ?? "",
          answer ? list(answer.evidence) : null,
          answer ? list(answer.tools) : null,
          answer ? modes[answer.mode] : null,
          answer ? list(answer.traces) : null,
          offline ? null : (answer?.elapsed_ms ?? null),
          score ? label(score.passed) : "请求失败",
        ];
      }),
    ]);
  }

  return (
    <div className="evaluation column">
      <div className="fb-toggle" role="group" aria-label="评测视图">
        <button aria-pressed={!feedback} onClick={() => setFeedback(false)}>
          调查评测
        </button>
        <button
          aria-pressed={feedback}
          onClick={() => setFeedback(true)}
          disabled={running}
        >
          人工反馈
        </button>
      </div>
      {feedback ? (
        <FeedbackPanel batches={batches} config={config} role={role} go={go} />
      ) : (
        <>
          <section className="card">
            <div className="heading row">
              <div>
                <h2>
                  <FlaskConical size={17} />
                  只读调查回归集 <span className="mode">{modes[source]}</span>
                </h2>
                <p>{note}</p>
              </div>
              <div className="buttons">
                <button
                  onClick={save}
                  disabled={running || exercise || results.length !== total}
                >
                  <Download size={15} />
                  导出结果
                </button>
                <button
                  className="primary"
                  disabled={running || live}
                  onClick={run}
                >
                  <Play size={14} />
                  {running ? "运行中" : "运行全部"}
                </button>
              </div>
            </div>
            <div className="kpis">
              <div>
                整题通过
                <b
                  role="status"
                  className={
                    results.length && !running
                      ? passed === total
                        ? "green"
                        : "amber"
                      : ""
                  }
                >
                  {running
                    ? `正在运行 ${results.length} / ${total}`
                    : results.length
                      ? `${passed} / ${total} 通过`
                      : `${total} 题待测`}
                </b>
              </div>
              {dimensions.map(([key, title]) => {
                const count = displayed.filter((r) => r.score?.[key]).length;
                return (
                  <div key={key}>
                    {title}
                    <b>{results.length ? `${count} / ${total}` : "—"}</b>
                    <div className="ev-meter">
                      <i style={{ width: (count / total) * 100 + "%" }} />
                    </div>
                  </div>
                );
              })}
            </div>
            {altered &&
              !running &&
              results.length === total &&
              results[exampleIndex].score?.passed && (
                <div
                  className={"ev-exercise row" + (exercise ? " altered" : "")}
                >
                  <span role="status">
                    {exercise
                      ? "演练中 · 在回答副本中用其他商户的 BK-0601-01 替换 BK-0601-02。金额相同，证据错误。原记录未变。"
                      : "两张回单金额相同，商户不同。换错回单，评测能发现吗？"}
                  </span>
                  <button
                    onClick={() => {
                      setSelected(exampleIndex);
                      setExercise(!exercise);
                    }}
                  >
                    {exercise ? "还原评测结果" : "模拟引用错单"}
                  </button>
                </div>
              )}
          </section>
          <div className="ev-compare">
            <section className="card">
              <div className="ev-cases ev-labels">
                <span>场景与截止日</span>
                <span>事实</span>
                <span>单据</span>
                <span>路径</span>
              </div>
              {samples.map((s, i) => {
                const result = displayed[i];
                return (
                  <button
                    key={s.title}
                    type="button"
                    aria-pressed={selected === i}
                    className="ev-cases"
                    onClick={() => setSelected(i)}
                  >
                    <span>
                      {s.title}
                      <small>
                        {s.batch}　{s.cutoff}
                      </small>
                    </span>
                    {result?.error ? (
                      <span className="amber ev-error">请求失败</span>
                    ) : (
                      dimensions.map(([key]) => (
                        <Mark key={key} pass={result?.score?.[key]} />
                      ))
                    )}
                  </button>
                );
              })}
            </section>
            <section className="card ev-detail">
              <div className="row">
                <h2>{sample.title}</h2>
                <button
                  className="link"
                  disabled={!batch}
                  onClick={() => go("reconcile", batch, sample.cutoff)}
                >
                  查看原批次
                  <ArrowUpRight size={14} />
                </button>
              </div>
              <p>
                {sample.batch}　截至 {sample.cutoff}
              </p>
              <div className="ev-question">
                <strong>{sample.question}</strong>
                <p>{sample.note}</p>
              </div>
              {outcome?.error && <Message text={outcome.error} warn />}
              <div className="ev-match">
                <h3>标注依据</h3>
                <h3>
                  {exercise && selected === exampleIndex
                    ? "错单演练结果"
                    : "实际结果"}
                </h3>
                {dimensions.map(([key, title]) => {
                  const want =
                    key === "facts"
                      ? list(target.facts)
                      : key === "evidence"
                        ? list(target.evidence)
                        : modes[target.mode] + " · " + list(target.tools);
                  const actual = !a
                    ? "待运行"
                    : key === "facts"
                      ? a.answer
                      : key === "evidence"
                        ? list(a.evidence)
                        : modes[a.mode] + " · " + list(a.tools);
                  return (
                    <div className="ev-pair" key={key}>
                      <div>
                        <strong>{title}</strong>
                        <p>{want}</p>
                      </div>
                      <div>
                        <strong>
                          <Mark pass={score?.[key]} />
                          {outcome?.error
                            ? "请求失败"
                            : score
                              ? label(score[key])
                              : "未评测"}
                        </strong>
                        <p>{outcome?.error ? "—" : actual}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
              {a && (
                <>
                  <div className="ev-caption">
                    {offline
                      ? "离线回放，无服务计时"
                      : `服务耗时 ${a.elapsed_ms} ms`}
                    {" · "}网关追踪 {a.traces.length} 条
                    {a.traces.length > 0 && (
                      <details>
                        <summary>查看追踪号</summary>
                        {a.traces.map((id, i) => (
                          <p key={i}>{id}</p>
                        ))}
                      </details>
                    )}
                  </div>
                  {a.warning && !offline && (
                    <p className="amber">
                      <CircleAlert size={13} /> {a.warning}
                    </p>
                  )}
                </>
              )}
            </section>
          </div>
          <p className="muted">
            三项均通过才算整题通过。事实检查截止日与标注片段，单据要求引用集合完全匹配，路径检查模式、工具和网关追踪。结果仅覆盖这组样例，不能代表通用模型准确率。
          </p>
          <IntentComparison />
        </>
      )}
    </div>
  );
}
