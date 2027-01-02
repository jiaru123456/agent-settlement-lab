import type { Category, History, Task } from "./copilot.ts";
import type { Sample } from "./evaluation.ts";

export type FeedbackSet = {
  cases: { task_id: string; category: Category; confirmed_at: string }[];
};
export type FeedbackSnapshot = History & FeedbackSet;

// Reviewers explicitly map a flagged category to an independently labelled,
// synthetic example. Free text and identifiers from the decision never become prompts.
export const regressions: Record<Category, Sample> = {
  receipt: {
    title: "跨月收齐与同额异商户",
    topic: "report",
    batch: "RL-0531",
    cutoff: "2026-06-01",
    question: "生成对账报告，核对到账回单和票税。",
    facts: [
      "已匹配 2 笔到账，共 127,360.00 元",
      "未清 0.00 元",
      "有效票税额 36.23 元",
    ],
    references: ["BK-0531-01", "BK-0601-02", "FP-531-A", "FP-531-B"],
    note: "排除其他商户的同额回单 BK-0601-01，核对跨月收齐的两笔回款。",
  },
  invoice: {
    title: "多笔拆收与等额更正票",
    topic: "report",
    batch: "RL-0602",
    cutoff: "2026-06-03",
    question: "请生成本批次的综合对账报告。",
    facts: [
      "已匹配 3 笔到账，共 47,808.00 元",
      "FP-602-A 已由 FP-602-B 更正",
      "有效票税额 10.87 元",
    ],
    references: [
      "BK-0602-01",
      "BK-0602-02",
      "BK-0603-01",
      "FP-602-A",
      "FP-602-B",
    ],
    note: "保留原票与更正票的证据关系，仅用更正票核算税额。",
  },
  amount: {
    title: "手续费和净到账拆分",
    topic: "fee",
    batch: "RL-0531",
    cutoff: "2026-05-31",
    question: "核对这批的手续费和计费规则。",
    facts: [
      "订单净额 128,000.00 元",
      "手续费 640.00 元",
      "应到账 127,360.00 元",
    ],
    references: [],
    note: "仅核对账单，避免将未到账金额误作手续费。",
  },
  other: {
    title: "零费率完整对账",
    topic: "report",
    batch: "RL-0603",
    cutoff: "2026-06-03",
    question: "生成完整的对账报告。",
    facts: [
      "手续费 0.00 元",
      "已匹配 1 笔到账，共 27,500.00 元",
      "本例无需手续费发票",
    ],
    references: ["BK-0603-02"],
    note: "零费率仍需匹配回单，无需强行关联发票。",
  },
};

export function summarize(tasks: Task[]) {
  const counts = { accept: 0, modify: 0, reject: 0 };
  let waiting = 0,
    submitted = 0;
  const flags: Task[] = [];
  for (const task of tasks) {
    if (task.status === "waiting") waiting++;
    if (task.status === "submitted") submitted++;
    if (task.decision) {
      counts[task.decision]++;
      if (task.decision !== "accept" && task.category) flags.push(task);
    }
  }
  return {
    counts,
    waiting,
    submitted,
    flags,
    total: counts.accept + counts.modify + counts.reject,
  };
}

export function regressionSet(data: FeedbackSet) {
  return [...new Set(data.cases.map((c) => c.category))].map(
    (c) => regressions[c],
  );
}
