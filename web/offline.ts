/** Standalone demo plays generated evidence and voucher snapshots. No gateway, fetch or database. */
import {
  simulateFiling,
  type FilingVersion,
  type FilingChange,
} from "./filing.ts";
import { OfflineTasks } from "./offlineTasks.ts";
import type { TaskAction } from "./copilot.ts";
import raw from "./snapshots.json" with { type: "json" };
import { sensitiveInput, reasonError } from "./disclosure.ts";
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
const tasks = new OfflineTasks();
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
    new RegExp(
      pattern,
      name === "exclude" || name === "void_status" ? "gu" : "u",
    ),
  ]),
) as Record<keyof typeof raw.route_patterns, RegExp>;
const scopePatterns = Object.fromEntries(
  Object.entries(raw.scope_patterns).map(([name, pattern]) => [
    name,
    new RegExp(pattern, "gu"),
  ]),
) as Record<keyof typeof raw.scope_patterns, RegExp>;

function matchesScope(text: string, batch: Batch, cutoff: string) {
  const normalized = text.replace(scopePatterns.hyphen, "-");
  const [year, month, day] = cutoff.split("-").map(Number);
  for (const pattern of [scopePatterns.date, scopePatterns.compact_date]) {
    for (const [, y, m, d] of normalized.matchAll(pattern)) {
      if (
        Number(y || year) !== year ||
        Number(m) !== month ||
        Number(d) !== day
      )
        return false;
    }
  }
  const refs = normalized.matchAll(scopePatterns.reference);
  const allowed = new Set([batch.id, batch.merchant]);
  for (const r of batch.receipts) {
    if (
      r.booked_on <= cutoff &&
      r.eligible &&
      r.merchant === batch.merchant &&
      r.channel === batch.channel
    )
      allowed.add(r.id);
  }
  for (const r of batch.invoices) {
    if (r.issued_on <= cutoff) allowed.add(r.id);
  }
  for (const [, id] of refs) if (!allowed.has(id)) return false;
  return true;
}

function query(text: string, batch: Batch, cutoff: string) {
  if (sensitiveInput(text)) return "deny";
  const normalized = text.normalize("NFKC").replace(/\p{Cf}/gu, "");
  const q = normalized
    .replace(/\s+/gu, "")
    .replace(patterns.context, "")
    .replace(patterns.void_status, "发票");
  if (patterns.deny.test(q)) return "deny";
  if (!matchesScope(normalized, batch, cutoff)) return "scope";
  if (patterns.relative.test(q)) return "relative";
  const excluded = (q.match(patterns.exclude) ?? []).join(" ");
  if (patterns.fee.test(excluded)) return "clarify";
  const scope = q
    .replace(patterns.exclude, "")
    .replace(/^[,。.;?!、]+|[,。.;?!、]+$/gu, "");
  if (patterns.unresolved_exclusion.test(scope)) return "clarify";
  const report = patterns.report.test(scope);
  const invoice =
    !patterns.invoice.test(excluded) &&
    (report || patterns.invoice.test(scope));
  const balance =
    !patterns.balance.test(excluded) &&
    (report ||
      patterns.balance.test(scope) ||
      scope
        .split(patterns.split)
        .some(
          (part) => patterns.gap.test(part) && !patterns.invoice.test(part),
        ));
  if (balance) return invoice ? "report" : "balance";
  if (invoice) return "invoice";
  return patterns.fee.test(scope) ? "fee" : "clarify";
}
type Payload = {
  task_id?: string;
  evidence_version?: string;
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
  if (path === "/api/copilot") return tasks.history();
  if (path === "/api/feedback-snapshot")
    return { ...tasks.feedback(actor, p.task_id), ...tasks.history() };
  if (path === "/api/feedback") return tasks.feedback(actor, p.task_id);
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
  if (op === "snapshot") return b;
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
  if (op === "copilot") {
    if (
      "action" in p &&
      tasks.change(b, actor, p as unknown as TaskAction, at_utc)
    )
      operations++;
    return {
      ...tasks.history(b),
      audit: b.audit,
      evidence_version: b.evidence_version,
      revision: b.revision,
      status: b.status,
    };
  }
  if (op === "ask") {
    if (
      p.evidence_version !== undefined &&
      p.evidence_version !== b.evidence_version
    )
      throw new Error("批次单据已变更，请刷新账套后重新调查。");
    const answer =
      samples.answers[[id, p.as_of, query(p.question, b, p.as_of)].join("/")];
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
    const investigation_id = runs[0].id;
    tasks.remember(b, actor, p.as_of, investigation_id, answer);
    return { ...answer, investigation_id };
  }
  let note = "离线演练";
  if (op === "reject" || op === "reverse") {
    const error = reasonError(p.reason);
    if (error) throw new Error(error);
    note = p.reason.trim();
  }
  if (
    actor === "reviewer" &&
    p.revision === b.revision &&
    ((op === "review" && b.status === "posted") ||
      (op === "reverse" && b.status === "reversed"))
  ) {
    b.audit.push({
      actor,
      at_utc,
      outcome: "duplicate",
      reason: op === "review" ? "重复复核" : "重复冲正",
    });
    operations++;
    return book;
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
        tasks.bind(b, p);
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
    tasks.bind(b, p);
    if (p.task_id) note = "关联建议 " + p.task_id;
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
    b.status === "submitted"
  ) {
    b.status = "draft";
    b.selected_receipts = [];
    b.selected_invoice = null;
  } else if (
    actor === "reviewer" &&
    p.revision === b.revision &&
    op === "reverse" &&
    b.status === "posted"
  ) {
    b.status = "reversed";
    b.vouchers = samples.journals[id];
  } else throw new Error("请检查状态、角色或操作原因");
  operations++;
  b.audit.push({
    actor,
    at_utc,
    outcome: b.status,
    reason: note,
  });
  return book;
}
export async function request<T>(
  path: string,
  payload: object = {},
): Promise<T> {
  return structuredClone(simulate(path, payload as Payload)) as T;
}
