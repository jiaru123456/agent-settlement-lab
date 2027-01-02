import type { Answer, Batch, Role } from "./types.ts";
import { privacyWarning, sensitiveInput } from "./disclosure.ts";
import { daysFor } from "./reconciliation.ts";

// Keep only structured summaries in this tab. Never feed prior answers, amounts,
// or raw questions back to /ask. A follow-up always fetches fresh evidence.
export const prompts = {
  balance: "这笔差额怎么来的？",
  fee: "手续费怎么算？",
  invoice: "发票税额和申报一致吗？",
  report: "生成对账报告",
};
export const proposePrompt = "生成处理方案";
export const nextPrompt = "第二天到账了吗？";
type Topic = keyof typeof prompts;
export type Turn = {
  batch: string;
  role: Role;
  version?: string;
  day: string;
  topic: Topic;
  summary: string;
  evidence: string[];
};

export type Query = { day: string; question: string; propose: boolean };

export function summarize(
  batch: Batch,
  role: Role,
  day: string,
  answer: Answer,
): Turn | undefined {
  const tools = new Set(answer.tools);
  if (!tools.size && !answer.evidence.length) return;
  const balance = tools.has("list_receipts");
  const invoice = tools.has("check_invoice");
  const receipts = batch.receipts.filter(
    (r) =>
      r.eligible &&
      r.merchant === batch.merchant &&
      r.channel === batch.channel &&
      r.booked_on <= day,
  );
  const invoices = batch.invoices.filter((i) => i.issued_on <= day);
  const expected = new Set([
    batch.id,
    ...(balance ? receipts.map((r) => r.id) : []),
    ...(invoice ? invoices.map((i) => i.id) : []),
  ]);
  if (
    !tools.has("get_bill") ||
    answer.tools.length !== 1 + Number(balance) + Number(invoice) ||
    expected.size !== answer.evidence.length ||
    !answer.evidence.every((id) => expected.delete(id))
  )
    throw new Error("调查引用与当前单据不符，请刷新账套后重新调查。");

  const amount = (fen: number) =>
    (Math.abs(fen) / 100).toLocaleString("zh-CN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }) + " 元";
  const gap = batch.expected - receipts.reduce((n, r) => n + r.amount, 0);
  const facts = [];
  if (balance)
    facts.push(
      gap === 0 ? "已收齐" : (gap > 0 ? "未清 " : "多收 ") + amount(gap),
    );
  if (invoice) facts.push("核查票据 " + invoices.length + " 张");
  if (!balance && !invoice) facts.push("手续费 " + amount(batch.fee));
  return {
    batch: batch.id,
    role,
    version: batch.evidence_version,
    day,
    topic: balance
      ? invoice
        ? "report"
        : "balance"
      : invoice
        ? "invoice"
        : "fee",
    summary: facts.join(" · "),
    evidence: [...answer.evidence],
  };
}

export function nextDate(day: string) {
  const date = new Date(day + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

// Rewrite only complete, recognised turns. Never cut out an apparent request
// from text that also names a different batch/date/document or asks for a write.
export function resolveTurn(
  text: string,
  batch: Batch,
  role: Role,
  day: string,
  previous?: Turn,
): Query | { issue: string } {
  const raw = text.trim();
  if (sensitiveInput(raw)) return { issue: privacyWarning };
  const q = raw
    .normalize("NFKC")
    .replace(/\s+/gu, "")
    .replace(/[。!?]+$/u, "");
  if (
    /^(?:请)?(?:帮我|给我|为我)?生成(?:一份|一个)?(?:处理方案|处理建议|对账方案)$/u.test(
      q,
    )
  ) {
    if (role !== "preparer" || batch.status !== "draft")
      return { issue: "仅制单人可在待制单阶段生成方案。" };
    return {
      day: daysFor(batch).at(-1)!,
      question: prompts.report,
      propose: true,
    };
  }
  const receiptNext =
    /^(?:那)?(?:这笔钱|这笔款|这笔款项)?(?:第二天|次日|第二日|翌日|隔天|隔日|下一天|下一日)(?:这笔钱|这笔款)?(?:有)?(?:到账|到款|收齐)(?:了)?(?:吗|没|没有)?$/u.test(
      q,
    );
  const topicNext =
    /^(?:那)?(?:第二天|次日|第二日|翌日|隔天|隔日|下一天|下一日)(?:呢|怎么样|的情况呢)?$/u.test(
      q,
    );
  const repeat =
    /^(?:那)?(?:依据是什么|根据哪些单据|再查一次|重新核对一下|有何依据|再核对一次)$/u.test(
      q,
    );
  if (receiptNext || topicNext || repeat) {
    if (
      !previous ||
      previous.batch !== batch.id ||
      previous.role !== role ||
      previous.day !== day ||
      previous.version !== batch.evidence_version ||
      (receiptNext &&
        previous.topic !== "balance" &&
        previous.topic !== "report")
    )
      return {
        issue:
          "请先在当前批次核对" +
          (receiptNext ? "到账差额" : "具体问题") +
          "，再继续追问。",
      };
    const target = repeat ? day : nextDate(day);
    if (!daysFor(batch).includes(target))
      return { issue: target + " 没有可查的单据截面，请手动选择日期。" };
    return {
      day: target,
      question: prompts[receiptNext ? "balance" : previous.topic],
      propose: false,
    };
  }
  // Unrecognised relative dates must keep the complete original text so the
  // shared router can reject writes before asking for an explicit cutoff.
  return { day, question: raw, propose: false };
}

export function appendTurn(history: Turn[], turn: Turn) {
  const previous = history.filter(
    (t) =>
      t.batch === turn.batch &&
      t.role === turn.role &&
      t.version === turn.version &&
      t.day <= turn.day,
  );
  return [...previous.slice(-3), turn];
}
