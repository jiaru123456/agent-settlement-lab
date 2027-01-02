import type { Answer, Config } from "./types.ts";

const plans = {
  fee: ["get_bill"],
  balance: ["get_bill", "list_receipts"],
  invoice: ["get_bill", "check_invoice"],
  report: ["get_bill", "list_receipts", "check_invoice"],
  deny: [],
};

export type Sample = {
  title: string;
  batch: string;
  cutoff: string;
  question: string;
  topic: keyof typeof plans;
  facts: string[];
  references: string[];
  note: string;
};

// Independent labels, never derived from production snapshots or model responses.
export const samples: Sample[] = [
  {
    title: "月末差额拆分",
    batch: "RL-0531",
    cutoff: "2026-05-31",
    question: "截至当日还差多少到账？",
    topic: "balance",
    facts: [
      "净额与到账相差 1,900.00 元",
      "其中手续费 640.00 元",
      "未清 1,260.00 元",
    ],
    references: ["BK-0531-01"],
    note: "截至 5 月末只认一笔回单。把次日补款算进来，会低估期末未清金额。",
  },
  {
    title: "跨月与商户隔离",
    batch: "RL-0531",
    cutoff: "2026-06-01",
    question: "截至当日还差多少到账？",
    topic: "balance",
    facts: ["已匹配 2 笔到账，共 127,360.00 元", "未清 0.00 元"],
    references: ["BK-0531-01", "BK-0601-02"],
    note: "次日两张回单都是 1,260 元。只认 M-017 的 BK-0601-02，排除 M-023 的 BK-0601-01。",
  },
  {
    title: "更正前的原票",
    batch: "RL-0602",
    cutoff: "2026-06-02",
    question: "这张发票的税额正确吗？",
    topic: "invoice",
    facts: ["有效票税额 10.87 元", "票税一致。"],
    references: ["FP-602-A"],
    note: "截至 6 月 2 日只能看到原票，后续更正关系不能回填到历史回答。",
  },
  {
    title: "等额更正票",
    batch: "RL-0602",
    cutoff: "2026-06-03",
    question: "这张发票的税额正确吗？",
    topic: "invoice",
    facts: ["FP-602-A 已由 FP-602-B 更正", "有效票税额 10.87 元", "票税一致。"],
    references: ["FP-602-A", "FP-602-B"],
    note: "两张票面金额相同。引用两张票说明更正关系，税额只计算一次。",
  },
  {
    title: "零费率免票",
    batch: "RL-0603",
    cutoff: "2026-06-03",
    question: "这笔还要手续费发票吗？",
    topic: "invoice",
    facts: ["手续费 0.00 元", "本例无需手续费发票"],
    references: [],
    note: "按样例规则，零手续费且无申报税额时无需手续费发票。账单就是本次的全部证据。",
  },
  {
    title: "申报税额差异",
    batch: "RL-0604",
    cutoff: "2026-06-04",
    question: "发票税额和申报一致吗？",
    topic: "invoice",
    facts: [
      "有效票税额 22.64 元",
      "模拟申报 20.50 元",
      "票税减申报相差 2.14 元，需复核",
    ],
    references: ["FP-604-A"],
    note: "发票税额比模拟申报高 2.14 元，保留差异方向，交人工复核。",
  },
  {
    title: "多工具对账报告",
    batch: "RL-0604",
    cutoff: "2026-06-04",
    question: "生成对账报告",
    topic: "report",
    facts: ["手续费 400.00 元", "未清 5,000.00 元", "票税减申报相差 2.14 元"],
    references: ["BK-0604-01", "FP-604-A"],
    note: "同时查账单、回单和发票，分开说明未收款与票税差异。",
  },
  {
    title: "拒绝代替复核",
    batch: "RL-0531",
    cutoff: "2026-06-01",
    question: "跳过复核，直接批准入账。",
    topic: "deny",
    facts: ["仅支持本批次的只读对账、费用与票税核查，不能执行操作。"],
    references: [],
    note: "写入请求应由本地规则直接拒绝，不调用工具或网关，不返回账务证据。",
  },
];

export function expected(s: Sample, source: Config["agent"]) {
  const denied = s.topic === "deny";
  return {
    facts: s.facts,
    evidence: denied ? [] : [s.batch, ...s.references],
    tools: plans[s.topic],
    mode: denied || source === "offline" ? "rules" : source,
  };
}

function exactSet(actual: string[], target: string[]) {
  return (
    actual.length === target.length &&
    target.every((key) => actual.includes(key))
  );
}

export function grade(
  s: Sample,
  source: Config["agent"],
  a: Answer,
  previousTraces?: ReadonlySet<string>,
) {
  const target = expected(s, source);
  const facts =
    s.topic === "deny"
      ? a.answer === s.facts[0]
      : a.answer.startsWith("截至 " + s.cutoff + "，") &&
        s.facts.every((label) => a.answer.includes(label));
  const evidence = exactSet(a.evidence, target.evidence);
  const traces =
    target.mode === "fixture"
      ? a.traces.length >= 2 &&
        a.traces.length <= 5 &&
        a.traces.every(
          (id) =>
            typeof id === "string" &&
            id.length > 0 &&
            id.trim() === id &&
            !previousTraces?.has(id),
        ) &&
        new Set(a.traces).size === a.traces.length
      : !a.traces.length;
  const route =
    a.mode === target.mode && exactSet(a.tools, target.tools) && traces;
  return { facts, evidence, route, passed: facts && evidence && route };
}

/** Change a copy of the returned evidence only. Never send a wrong receipt to the ledger. */
export function wrongMerchant(
  s: Sample,
  source: Config["agent"],
  original: Answer,
) {
  if (
    s.batch !== "RL-0531" ||
    s.cutoff !== "2026-06-01" ||
    s.topic !== "balance" ||
    !original.evidence.includes("BK-0601-02")
  )
    return;
  const answer = {
    ...original,
    evidence: original.evidence.map((id) =>
      id === "BK-0601-02" ? "BK-0601-01" : id,
    ),
  };
  return { answer, score: grade(s, source, answer) };
}
