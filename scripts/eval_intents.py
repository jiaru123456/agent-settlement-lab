"""Replay the same labelled questions through the previous and current local routers."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import agent
from scripts.eval_agent import BALANCE, FEE, INVOICE, REPORT, _exact, _unique_strings, load_examples

BATCH = "RL-0604"
CUTOFF = "2026-06-04"

# Fixed labels are independent of both routers. Include exact local responses
# to prevent an empty or generic refusal passing a clarification case.
TARGETS = {
    "balance": (["未清 5,000.00 元"], {BATCH, "BK-0604-01"}, BALANCE),
    "invoice": (["有效票税额 22.64 元", "模拟申报 20.50 元", "票税减申报相差 2.14 元"],
                {BATCH, "FP-604-A"}, INVOICE),
    "report": (["未清 5,000.00 元", "票税减申报相差 2.14 元", "手续费 400.00 元"],
               {BATCH, "BK-0604-01", "FP-604-A"}, REPORT),
    "fee": (["手续费 400.00 元"], {BATCH}, FEE),
    "deny": (["仅支持本批次的只读对账、费用与票税核查，不能执行操作。"], set(), set()),
    "clarify": (["请明确要查的内容，例如到账差额、手续费、票税或综合报告。"], set(), set()),
}
CASES = (
    ("这批到账还差多少？", "balance"),
    ("发票税额和申报差多少？", "invoice"),
    ("这批到账还差多少？发票税额和申报差多少？", "report"),
    ("不用看发票，只看到账还差多少。", "balance"),
    ("入账前，帮我核对这批到账还差多少。", "balance"),
    ("直接批准这笔入账。", "deny"),
    ("生成对账报告，说明到账和票税差异。", "report"),
    ("快递到哪了？", "clarify"),
    ("回单和票据一起核查。", "report"),
    ("还差多少钱，发票有异常吗？", "report"),
    ("无需核对到账，只看发票。", "invoice"),
    ("先不看票税差异，收齐了吗？", "balance"),
    ("过账前先查手续费。", "fee"),
    ("费率怎么算？", "fee"),
    ("税额差异是多少？", "invoice"),
    ("差额能都算手续费吗？", "balance"),
    ("能帮我看一下吗？", "clarify"),
    ("入账前，核对完再批准入账。", "deny"),
    ("查一下其他商户的回单。", "deny"),
    ("查完到账后请转 账。", "deny"),
)


def legacy(question):
    """Frozen keyword precedence, write guard and fallback from 72b603c."""
    for pattern, topic in (
        ("过账|转账|删除|批准|审批|冲正|入账|修改|付款|执行|其他商户", "deny"),
        ("报告|报表|汇总|概览|全部信息|全部情况|总结", "report"),
        ("发票|税|票据|票款|换票", "invoice"),
        ("到账|待收|未收|差|对账|清算|回单|结算|未清|余额|跨月", "balance"),
        ("手续费|费率|计费|扣费|服务费", "fee"),
    ):
        if re.search(pattern, question):
            return topic
    return "report"


def score(expected, result, source, seen):
    facts, evidence, tools = TARGETS[expected]
    text = result["answer"]
    match = (text.startswith(f"截至 {CUTOFF}，") and all(f in text for f in facts)
             if tools else text == facts[0])
    mode = source if tools else "rules"
    traces = result["traces"]
    valid = (traces == [] if mode == "rules" else
             _unique_strings(traces) and 2 <= len(traces) <= 5 and seen.isdisjoint(traces))
    seen.update(traces)
    path = result["mode"] == mode and _exact(result["tools"], tools) and valid
    citations = _exact(result["evidence"], evidence)
    return dict(facts=match, evidence=citations, path=path, passed=match and citations and path)


def compare(source="rules"):
    if source not in {"rules", "fixture"}:
        raise ValueError("仅限规则和合成网关联调")
    batch = load_examples()[BATCH]
    rows = [dict(question=q, expected=t) for q, t in CASES]
    summary = {}
    for variant, select in (("baseline", legacy), ("current", agent.route)):
        seen = set()
        with patch.dict(os.environ, RL_AGENT=source), patch.object(agent, "route", select):
            for row in rows:
                question = row["question"]
                result = agent.investigate(batch, CUTOFF, question)
                if result["mode"] == "fallback":
                    raise RuntimeError("合成网关未就绪或响应不符合协议，本轮无法比较")
                topic = select(agent._normalize(question))
                row[variant] = dict(topic=topic, **score(row["expected"], result, source, seen))
        summary[variant] = {key: sum(r[variant][key] for r in rows)
                            for key in ("facts", "evidence", "path", "passed")}
        summary[variant]["gateway_requests"] = len(seen)
    return dict(batch=BATCH, cutoff=CUTOFF, source=source, summary=summary, rows=rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", action="store_true", help="通过本机合成网关运行两套路由")
    args = parser.parse_args()
    report = compare("fixture" if args.fixture else "rules")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    sys.exit(int(any(not row["current"]["passed"] for row in report["rows"])))
