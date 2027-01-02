import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  LayoutDashboard,
  ChartNoAxesCombined,
  FlaskConical,
  BookOpenText,
  Files,
  Activity,
  ChevronDown,
  Upload,
  RefreshCw,
  Download,
  ArrowLeftRight,
  CircleHelp,
  ArrowRight,
  X,
  LogOut,
} from "lucide-react";
import { request } from "./api";
import type { Batch, Config, Role, Session } from "./types";
import {
  Mark,
  State,
  Message,
  Modal,
  detail,
  download,
  roles,
  states,
  pathFor,
  type View,
  type Mutation,
  type Notify,
} from "./shared";
import { Workbench } from "./Workbench";
import { Journal, Tax, Operations } from "./Reports";
import "./style.css";
import { Monthly } from "./Monthly";
import { Evaluation } from "./EvaluationPage";

const sections = [
  ["reconcile", "对账工作台", LayoutDashboard],
  ["period", "月结报表", ChartNoAxesCombined],
  ["journal", "凭证与审计", BookOpenText],
  ["tax", "票税核对", Files],
  ["evaluation", "Agent 评测", FlaskConical],
  ["ops", "运行监控", Activity],
] as const;
// Allow sharing a page without putting batch IDs or financial data in URLs.
const route = (): View =>
  sections.find(([v]) => location.hash === "#" + v)?.[0] ?? "reconcile";
const offlineBuild = import.meta.env.MODE === "offline";
const storage = () =>
  offlineBuild ? null : sessionStorage.getItem("rl_token");
const clearSession = () => {
  if (offlineBuild) return;
  sessionStorage.removeItem("rl_token");
  sessionStorage.removeItem("rl_role");
};
function Login({
  submit,
  error,
  busy,
}: {
  submit: (r: Role, p: string) => void;
  error: string;
  busy: boolean;
}) {
  function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    submit(values.get("username") as Role, String(values.get("password")));
  }
  return (
    <div className="welcome">
      <form className="card login" onSubmit={send}>
        <Mark />
        <h1>登录出行结算账套</h1>
        <label>
          账号
          <select name="username" autoComplete="username">
            <option value="preparer">制单人 · preparer</option>
            <option value="reviewer">复核人 · reviewer</option>
          </select>
        </label>
        <label>
          密码
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            required
          />
        </label>
        {error && <Message warn text={error} />}
        <button type="submit" className="primary" disabled={busy}>
          登录
          <ArrowRight size={16} />
        </button>
      </form>
    </div>
  );
}

function ImportSheet({
  submit,
  close,
  busy,
  problem,
}: {
  submit: (x: Mutation) => void;
  close: () => void;
  busy: boolean;
  problem: string;
}) {
  const [file, setFile] = useState<File>();
  const [issue, setIssue] = useState("");
  const [reading, setReading] = useState(false);
  async function upload() {
    if (!file) return;
    setReading(true);
    setIssue("");
    try {
      if (file.size > 256_000) throw new Error("文件不能超过 256 KB");
      let data;
      try {
        data = new TextDecoder("utf-8", { fatal: true }).decode(
          await file.arrayBuffer(),
        );
      } catch {
        throw new Error("请检查文件是否为 UTF-8 编码");
      }
      if (!data.trim()) throw new Error("文件内容为空");
      submit({ action: "import", csv: data });
    } catch (e) {
      setIssue(detail(e));
    } finally {
      setReading(false);
    }
  }
  async function template(topup = false) {
    try {
      download(
        topup ? "topup.csv" : "import.csv",
        await request<string>(topup ? "/api/topup" : "/api/template"),
      );
    } catch (e) {
      setIssue(detail(e));
    }
  }
  return (
    <Modal title="导入结算数据" close={close} busy={busy || reading}>
      <p>
        请使用 UTF-8
        CSV。订单、回单和发票放在同一文件中，金额单位为分，费率单位为基点。仅使用合成数据。
      </p>
      <div className="buttons">
        <button className="link" onClick={() => template()}>
          <Download size={15} />
          双批次样例
        </button>
        <button className="link" onClick={() => template(true)}>
          <Download size={15} />
          补收回单样例
        </button>
      </div>
      <label className="upload-box">
        选择 CSV 文件
        <input
          type="file"
          accept=".csv,text/csv"
          onChange={(e) => {
            setFile(e.target.files?.[0]);
            setIssue("");
          }}
        />
      </label>
      {(issue || problem) && <Message text={issue || problem} warn />}
      <div className="buttons end">
        <button onClick={close} disabled={reading || busy}>
          取消
        </button>
        <button
          className="primary"
          disabled={!file || reading || busy}
          onClick={upload}
        >
          校验并导入
        </button>
      </div>
    </Modal>
  );
}

function App() {
  const [config, setConfig] = useState<Config>();
  const [role, setRole] = useState<Role>();
  const [batches, setBatches] = useState<Batch[]>([]);
  const [id, setId] = useState("");
  const [view, setView] = useState<View>(route);
  const [asOf, setAsOf] = useState<string>();
  const [month, setMonth] = useState("");
  const [taxTarget, setTaxTarget] = useState("");
  useEffect(() => {
    const navigate = () => {
      setAsOf(undefined);
      setView(route());
      setTaxTarget("");
      setNotice(undefined);
      setPanel(undefined);
      setIssue("");
      window.scrollTo(0, 0);
    };
    window.addEventListener("popstate", navigate);
    return () => window.removeEventListener("popstate", navigate);
  }, []);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; warn: boolean }>();
  const [error, setError] = useState("");
  const [panel, setPanel] = useState<
    "help" | "import" | "topup" | "copyright"
  >();
  const [issue, setIssue] = useState("");
  const [epoch, setEpoch] = useState(0);
  const timer = useRef(0);
  const active = batches.find((b) => b.id === id) ?? batches[0];
  const preview =
    config?.agent === "offline" || import.meta.env.MODE === "offline";
  const notify: Notify = (text, warn = false) => {
    window.clearTimeout(timer.current);
    setNotice({ text, warn });
    timer.current = window.setTimeout(
      () => setNotice(undefined),
      warn ? 7000 : 3500,
    );
  };
  const reset = () => {
    clearSession();
    setBatches([]);
    setRole(undefined);
    setPanel(undefined);
    setNotice(undefined);
  };
  async function login(next: Role, password: string) {
    setBusy(true);
    setError("");
    try {
      if (storage()) await request("/api/logout", {});
      reset();
      const result = await request<Session>("/api/login", {
        username: next,
        password,
      });
      if (!offlineBuild) {
        sessionStorage.setItem("rl_token", result.token);
        sessionStorage.setItem("rl_role", result.role);
      }
      setBatches(await request<Batch[]>("/api/batches"));
      setRole(result.role);
    } catch (e) {
      reset();
      setError(detail(e));
    } finally {
      setBusy(false);
    }
  }
  async function init() {
    setBusy(true);
    setError("");
    try {
      const config = await request<Config>("/api/config");
      setConfig(config);
      const restored = offlineBuild ? null : sessionStorage.getItem("rl_role");
      if (storage() && (restored === "preparer" || restored === "reviewer")) {
        try {
          const result = await request<Batch[]>("/api/batches");
          setBatches(result);
          setRole(restored);
          return;
        } catch (e) {
          if (storage()) throw e;
        }
      }
      if (config.demo) await login("preparer", "");
    } catch (e) {
      setError(detail(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    const expire = () => {
      reset();
      setError("会话已失效，请重新登录");
    };
    window.addEventListener("rl:expired", expire);
    void init();
    return () => {
      window.clearTimeout(timer.current);
      window.removeEventListener("rl:expired", expire);
    };
  }, []);
  async function logout() {
    setBusy(true);
    try {
      await request("/api/logout", {});
      reset();
    } catch (e) {
      notify(detail(e), true);
    } finally {
      setBusy(false);
    }
  }
  async function refresh() {
    setBusy(true);
    try {
      setBatches(await request<Batch[]>("/api/batches"));
      setEpoch((n) => n + 1);
      notify("已刷新账套");
      return true;
    } catch (e) {
      notify(detail(e), true);
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function mutate(mutation: Mutation, stay = false) {
    setIssue("");
    setBusy(true);
    try {
      const { action, ...body } = mutation;
      const result = await request<Batch[]>(
        action === "import" ? "/api/import" : pathFor(active, action),
        body,
      );
      setBatches(result);
      setAsOf(undefined);
      if (action === "import" && !stay) {
        setMonth("");
        const imported =
          result.find((b) => !batches.some((old) => old.id === b.id)) ??
          result.find(
            (b) =>
              b.receipts.length !==
              batches.find((old) => old.id === b.id)?.receipts.length,
          );
        if (imported) setId(imported.id);
        go("reconcile");
      }
      if (action === "review" || action === "reverse") go("journal");
      setPanel(undefined);
      setEpoch((n) => n + 1);
      notify(
        {
          submit: "已提交，请由复核人确认入账",
          review: "已入账，凭证和审计记录已更新",
          reverse: "冲正完成，原凭证已保留",
          reject: "已退回制单人修改",
          import: "导入完成，已刷新结算批次",
        }[action],
      );
    } catch (e) {
      setIssue(detail(e));
    } finally {
      setBusy(false);
    }
  }

  async function applyExample() {
    setBusy(true);
    try {
      const csv = await request<string>("/api/topup");
      await mutate({ action: "import", csv }, true);
    } catch (e) {
      setIssue(detail(e));
      setBusy(false);
    }
  }
  if (!config || !role) {
    if (config && !config.demo && !role)
      return <Login submit={login} error={error} busy={busy} />;
    return (
      <div className="welcome">
        <div className="card login">
          <Mark />
          <Message
            busy={!error}
            warn={!!error}
            text={error || "正在打开结算账套…"}
          />
          {error && <button onClick={init}>重新连接</button>}
        </div>
      </div>
    );
  }
  const other = role === "preparer" ? "reviewer" : "preparer";
  const switchAccount = () => (config.demo ? login(other, "") : logout());
  function go(view: View, batch?: Batch, at?: string) {
    if (view !== route()) history.pushState(null, "", "#" + view);
    setNotice(undefined);
    setAsOf(at);
    if (batch) setId(batch.id);
    setTaxTarget(view === "tax" ? (batch?.id ?? "") : "");
    setView(view);
    setIssue("");
    window.scrollTo(0, 0);
  }
  return (
    <>
      <header>
        <div className="shell top">
          <Mark />
          <nav>
            {sections.map(([key, label, Icon]) => (
              <button
                className={view === key ? "active" : ""}
                disabled={busy}
                key={key}
                aria-current={view === key ? "page" : undefined}
                onClick={() => go(key)}
              >
                <Icon size={16} />
                {label}
              </button>
            ))}
          </nav>
          <div className="account">
            <span className="env">
              <i />
              {preview ? "离线演示" : config.demo ? "本机演示" : "本机账套"}
            </span>
            <button
              className="icon"
              title="使用帮助"
              aria-label="使用帮助"
              onClick={() => setPanel("help")}
            >
              <CircleHelp size={18} />
            </button>
            <button
              className="switch"
              disabled={busy}
              onClick={switchAccount}
              title={config.demo ? "切换为" + roles[other] : "退出登录"}
            >
              <span className="avatar">{roles[role][0]}</span>
              {roles[role]}
              {config.demo ? (
                <ArrowLeftRight size={14} />
              ) : (
                <LogOut size={14} />
              )}
            </button>
          </div>
        </div>
      </header>
      <main className="shell">
        <div className="pagebar">
          <div className="page-title">
            <h1>
              {
                {
                  reconcile: "渠道结算",
                  period: "月结报表",
                  evaluation: "Agent 评测",
                  journal: "凭证与审计",
                  tax: "票税核对",
                  ops: "运行监控",
                }[view]
              }
            </h1>
            {(view === "reconcile" || view === "journal") && active && (
              <>
                <label className="choice">
                  <span>{active.id}</span>
                  <ChevronDown size={15} />
                  <select
                    value={active.id}
                    disabled={busy}
                    aria-label="切换结算批次"
                    onChange={(e) => {
                      setAsOf(undefined);
                      setId(e.target.value);
                      setIssue("");
                    }}
                  >
                    {batches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.id} · {b.merchant} · {states[b.status]}
                        {b.pending ? " · 待到账" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <State status={active.status} />
                <span className="meta">
                  {active.date}　渠道 {active.channel}　{active.merchant}
                </span>
              </>
            )}
          </div>
          <div className="buttons">
            <button
              onClick={refresh}
              disabled={busy}
              title="刷新账套"
              aria-label="刷新账套"
            >
              <RefreshCw size={15} className={busy ? "spin" : ""} />
            </button>
            {role === "preparer" && view !== "ops" && view !== "evaluation" && (
              <button
                aria-label="导入 CSV"
                title="导入 CSV"
                disabled={busy}
                onClick={() => {
                  setIssue("");
                  setPanel("import");
                }}
              >
                <Upload size={15} />
                导入 CSV
              </button>
            )}
          </div>
        </div>
        {active && (view === "reconcile" || view === "journal") && (
          <>
            {view === "reconcile" ? (
              <Workbench
                initialDay={asOf}
                key={[
                  active.id,
                  active.revision,
                  active.status,
                  asOf,
                  epoch,
                ].join("/")}
                batch={active}
                role={role}
                config={config}
                busy={busy}
                submit={mutate}
                issue={panel ? "" : issue}
                clear={() => setIssue("")}
                go={go}
                switchAccount={switchAccount}
              />
            ) : (
              <Journal
                key={active.id}
                batch={active}
                go={go}
                preview={preview}
              />
            )}
          </>
        )}
        {active && view === "period" && (
          <Monthly
            selectedMonth={month}
            changeMonth={setMonth}
            key={epoch}
            batches={batches}
            go={go}
            canImport={role === "preparer" && config.demo && !busy}
            topup={() => {
              setIssue("");
              setPanel("topup");
            }}
          />
        )}
        {view === "evaluation" && (
          <Evaluation
            role={role}
            key={epoch + "/" + role}
            batches={batches}
            config={config}
            go={go}
          />
        )}
        {view === "tax" && (
          <Tax
            epoch={epoch}
            refresh={refresh}
            selected={taxTarget}
            setSelected={setTaxTarget}
            role={role}
            demo={config.demo}
            switchAccount={switchAccount}
            batches={batches}
            go={go}
          />
        )}
        {view === "ops" && <Operations key={epoch} config={config} />}
        {!active && view !== "ops" && (
          <div className="card empty">暂无批次，请由制单人导入 CSV</div>
        )}
      </main>
      <footer className="shell">
        <span>Agent Settlement Lab · 模拟数据</span>
        <button className="link" onClick={() => setPanel("copyright")}>
          版权与使用声明
        </button>
        <span>
          {preview
            ? "离线样例 · 刷新重置账套与角色"
            : "仅限合成数据 · 金额单位为人民币元"}
        </span>
      </footer>
      {panel === "copyright" && (
        <Modal title="版权与使用声明" close={() => setPanel(undefined)}>
          <p>
            © 2026 jiaru123456。个人技术作品，使用 AI
            辅助编写和检查部分代码、测试及文档。
          </p>
          <p>
            模拟数据，非正式财务凭证。所有试算和调查仅供演示，不办理支付或报税。请勿输入真实资料。
          </p>
          <p>
            {preview
              ? "当前为离线回放。应用不会把输入提交给业务服务或模型，网页托管方可能记录访问。"
              : "本机版会保存账套、处理原因和调查摘要。启用网关后，问题原文留在本机，工具状态会随预设主题发送。"}
          </p>
          <p>
            原创部分未另授开源许可。第三方组件适用各自许可，详见仓库中的
            COPYRIGHT.md 与 THIRD-PARTY-NOTICES.txt。
          </p>
        </Modal>
      )}
      {panel === "import" && (
        <ImportSheet
          close={() => {
            setPanel(undefined);
            setIssue("");
          }}
          submit={mutate}
          busy={busy}
          problem={issue}
        />
      )}
      {panel === "topup" && (
        <Modal
          title="确认导入补收回单"
          close={() => setPanel(undefined)}
          busy={busy}
        >
          <p>
            将样例回单 BK-0605-01 导入 RL-0604。回单日期为 2026-06-05，金额为
            5,000.00 元。仅补录到账，不提交复核或调整票税。
          </p>
          <Message
            text={
              preview
                ? "演示数据保留至刷新页面。"
                : "该操作将写入本机演示账套。"
            }
          />
          {issue && <Message text={issue} warn />}
          <div className="buttons end">
            <button disabled={busy} onClick={() => setPanel(undefined)}>
              取消
            </button>
            <button disabled={busy} className="primary" onClick={applyExample}>
              确认补收
            </button>
          </div>
        </Modal>
      )}
      {panel === "help" && (
        <Modal title="结算工作流" close={() => setPanel(undefined)}>
          <ol className="guide">
            <li>
              选 RL-0531 的 05 /
              31，点“这笔差额怎么来的？”，再追问“第二天到账了吗？”。确认后才能切换到
              06 / 01 取证。
            </li>
            <li>
              点“生成处理方案”，核对两张回单和更正票。可采纳、修改核查重点或拒绝。生成草稿后仍需制单人点击“提交复核”。
            </li>
            <li>
              {config.demo
                ? "点击右上角账号切换为复核人。"
                : "复核人需使用自己的账号登录。"}
              确认后可入账或退回，已入账批次可记录原因并冲正。
            </li>
            <li>
              在凭证与审计中查看借贷明细。票税核对仅比较合成数据，不执行申报。
            </li>
            <li>
              打开月结报表，按渠道查看跨月回款。用制单人导入补收样例，对比两个月的未清金额。
            </li>
            <li>
              在“Agent
              评测”中运行八道样题。切到“人工反馈”，由复核人核对修改或拒绝记录，确认合成样例后运行反馈回归。
            </li>
          </ol>
          <button className="primary full" onClick={() => setPanel(undefined)}>
            知道了
          </button>
        </Modal>
      )}
      {notice && (
        <div className="toast">
          <Message {...notice} />
          <button
            className="icon"
            aria-label="关闭提示"
            onClick={() => setNotice(undefined)}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
