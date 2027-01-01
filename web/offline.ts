/** Standalone demo plays generated evidence and voucher snapshots. No gateway, fetch or database. */
import {
  simulateFiling,
  type FilingVersion,
  type FilingChange,
} from "./filing.ts";
import raw from "./snapshots.json" with { type: "json" };
import { sensitiveInput } from "./disclosure.ts";
import type {
  Answer,
  Batch,
  Investigation,
  Metrics,
  Role,
  Voucher,
} from "./types";

const samples = raw as unknown as {
  periods: Record<string, import("./period").Period[]>;
  seed: Batch[];
  extra: Batch[];
  filled: Batch;
  template: string;
  topup: string;
  answers: Record<string, Answer>;
  journals: Record<string, Voucher[]>;
};
const book = structuredClone(samples.seed);
const filings = new Map<string, FilingVersion[]>();
const runs: Investigation[] = [];
// Count completed business actions only, not page loads, polling, or logins.
let operations = 0;
let replays = 0;
// The book, its role and its counters share one lifetime.
let actor: Role = "preparer";
const clean = (text: string) =>
  text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim();
// The same vocabulary as agent.route, generated with the evidence snapshots.
const patterns = Object.fromEntries(
  Object.entries(raw.route_patterns).map(([name, pattern]) => [
    name,
    new RegExp(pattern, name === "exclude" ? "gu" : "u"),
  ]),
) as Record<keyof typeof raw.route_patterns, RegExp>;
function query(text: string) {
  if (sensitiveInput(text)) return "deny";
  const q = text
    .normalize("NFKC")
    .replace(/[\p{Cf}\s]/gu, "")
    .replace(patterns.context, "");
  if (patterns.deny.test(q)) return "deny";
  const scope = q.replace(patterns.exclude, "");
  if (patterns.report.test(scope)) return "report";
  const invoice = patterns.invoice.test(scope);
  const balance =
    patterns.balance.test(scope) ||
    scope
      .split(patterns.split)
      .some((part) => patterns.gap.test(part) && !patterns.invoice.test(part));
  if (balance) return invoice ? "report" : "balance";
  if (invoice) return "invoice";
  return patterns.fee.test(scope) ? "fee" : "clarify";
}
type Payload = {
  username: Role;
  csv: string;
  as_of: string;
  question: string;
  receipt_ids: string[];
  invoice_id: string | null;
  revision: number;
  reason: string;
};
function simulate(path: string, p: Payload): unknown {
  if (path === "/api/config") return { demo: true, agent: "offline" };
  if (path === "/api/login") {
    actor = p.username;
    return { role: actor, token: "offline" };
  }
  if (path === "/api/logout") return { ok: true };
  if (path === "/api/batches") return book;
  if (path === "/api/periods") {
    const filled = book.some((b) => b.id === samples.filled.id && !b.pending);
    const extra = book.length > samples.seed.length;
    const key = filled ? (extra ? "both" : "filled") : extra ? "extra" : "seed";
    return { periods: samples.periods[key] };
  }
  if (path === "/api/investigations") return runs;
  if (path === "/api/metrics")
    return {
      requests: null,
      operations,
      errors: null,
      p95_ms: null,
      agent_runs: replays,
      alerts: null,
    } satisfies Metrics;
  if (path === "/api/template") return samples.template;
  if (path === "/api/topup") return samples.topup;
  if (path === "/api/import" && actor === "preparer") {
    if (clean(p.csv) === clean(samples.template)) {
      for (const b of samples.extra)
        if (!book.some((x) => x.id === b.id)) book.push(structuredClone(b));
    } else if (clean(p.csv) === clean(samples.topup)) {
      const i = book.findIndex((b) => b.id === samples.filled.id);
      if (book[i]?.pending) book[i] = structuredClone(samples.filled);
    } else
      throw new Error("离线版仅支持本页两份样例，请启动本机服务导入自定义数据");
    operations++;
    return book;
  }
  const [, , , id, op] = path.split("/");
  const b = book.find((item) => item.id === id);
  if (!b) throw new Error("批次不存在");
  if (op === "filing") {
    const prev = filings.get(id) ?? [];
    if (!("action" in p)) return { history: prev };
    const history = simulateFiling(
      b,
      prev,
      actor,
      p as unknown as FilingChange,
    );
    if (history !== prev) {
      filings.set(id, history);
      operations++;
    }
    return { history };
  }
  const at_utc = new Date().toISOString();
  if (op === "ask") {
    const answer = samples.answers[[id, p.as_of, query(p.question)].join("/")];
    if (!answer) throw new Error("请使用样例日期");
    operations++;
    replays++;
    runs.unshift({
      mode: "offline",
      elapsed_ms: null,
      tokens: null,
      cost: null,
      traces: [],
      tools: answer.tools,
      evidence: answer.evidence,
      id: "offline-" + replays,
      at_utc,
      batch: id,
      actor,
      as_of: p.as_of,
    });
    if (runs.length > 50) runs.pop();
    return answer;
  }
  if (op === "submit" && actor === "preparer") {
    const draft = b.status === "draft";
    if (p.revision !== (draft ? b.revision : b.revision - 1)) {
      throw new Error("草稿版本已过期，请刷新核对");
    }
    if (!draft) {
      if (
        (b.status === "submitted" || b.status === "posted") &&
        p.invoice_id === b.selected_invoice &&
        p.receipt_ids.length === b.selected_receipts.length &&
        b.selected_receipts.every((id) => p.receipt_ids.includes(id))
      ) {
        b.audit.push({
          actor,
          at_utc,
          outcome: "duplicate",
          reason: "重复提交",
        });
        operations++;
        return book;
      }
      throw new Error("当前批次不可更换证据");
    }
    const receipts = b.receipts.filter((r) => r.eligible).map((r) => r.id);
    const invoice = b.invoices.find((i) => i.eligible)?.id ?? null;
    if (
      b.pending ||
      receipts.length !== p.receipt_ids.length ||
      !receipts.every((r) => p.receipt_ids.includes(r)) ||
      invoice !== p.invoice_id
    )
      throw new Error("请先完整核对回单和发票");
    b.status = "submitted";
    b.revision++;
    b.selected_receipts = receipts;
    b.selected_invoice = invoice;
  } else if (
    actor === "reviewer" &&
    p.revision === b.revision &&
    op === "review" &&
    b.status === "submitted"
  ) {
    b.status = "posted";
    b.reviewer = actor;
    b.vouchers = samples.journals[id].filter((v) => !v.reversal);
  } else if (
    actor === "reviewer" &&
    p.revision === b.revision &&
    op === "reject" &&
    b.status === "submitted" &&
    p.reason.trim()
  ) {
    b.status = "draft";
    b.selected_receipts = [];
    b.selected_invoice = null;
  } else if (
    actor === "reviewer" &&
    p.revision === b.revision &&
    op === "reverse" &&
    b.status === "posted" &&
    p.reason.trim()
  ) {
    b.status = "reversed";
    b.vouchers = samples.journals[id];
  } else throw new Error("请检查状态、角色或操作原因");
  operations++;
  b.audit.push({
    actor,
    at_utc,
    outcome: b.status,
    reason: p.reason || "离线演练",
  });
  return book;
}
export async function request<T>(
  path: string,
  payload: object = {},
): Promise<T> {
  return structuredClone(simulate(path, payload as Payload)) as T;
}
