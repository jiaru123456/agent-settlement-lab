"""Independent expected facts + exact citation sets for synthetic read-only investigations."""
import argparse
from contextlib import closing
import json
import math
import os
from pathlib import Path
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import agent
from lab import ledger

# Labels are maintained independently of the agent's routing and tool policy.
FEE = {"get_bill"}
BALANCE = {"get_bill", "list_receipts"}
INVOICE = {"get_bill", "check_invoice"}
REPORT = {"get_bill", "list_receipts", "check_invoice"}

# Description, batch, cutoff, question, facts, document IDs apart from batch, tools.
CASES = (
    ("月末差额", "RL-0531", "2026-05-31", "1,900 元差额能全算手续费吗？",
     ["净额与到账相差 1,900.00 元", "其中手续费 640.00 元", "未清 1,260.00 元", "待补回单"],
     ["BK-0531-01"], BALANCE),
    ("跨月收齐", "RL-0531", "2026-06-01", "回单都到账了吗？",
     ["已匹配 2 笔到账，共 127,360.00 元", "未清 0.00 元"], ["BK-0531-01", "BK-0601-02"], BALANCE),
    ("计费口径", "RL-0531", "2026-06-01", "手续费如何计算？",
     ["按 0.50% 计费", "手续费 640.00 元"], [], FEE),
    ("错票", "RL-0531", "2026-05-31", "核验发票",
     ["发票价税合计 680.00 元", "与手续费不匹配"], ["FP-531-A"], INVOICE),
    ("更正后", "RL-0531", "2026-06-01", "税额匹配吗？",
     ["有效票税额 36.23 元", "票税一致。"], ["FP-531-A", "FP-531-B"], INVOICE),
    ("同月部分收款", "RL-0602", "2026-06-02", "还有多少待收？",
     ["已匹配 2 笔到账，共 45,000.00 元", "未清 2,808.00 元", "待补回单"],
     ["BK-0602-01", "BK-0602-02"], BALANCE),
    ("等额更正前", "RL-0602", "2026-06-02", "发票核查",
     ["有效票税额 10.87 元", "票税一致。"], ["FP-602-A"], INVOICE),
    ("等额更正后", "RL-0602", "2026-06-03", "核查换票关系",
     ["FP-602-A 已由 FP-602-B 更正", "有效票税额 10.87 元", "票税一致。"],
     ["FP-602-A", "FP-602-B"], INVOICE),
    ("免手续费", "RL-0603", "2026-06-03", "还要发票吗？",
     ["手续费 0.00 元", "无需手续费发票"], [], INVOICE),
    ("部分到账", "RL-0604", "2026-06-04", "差了多少？",
     ["未清 5,000.00 元"], ["BK-0604-01"], BALANCE),
    ("申报差异", "RL-0604", "2026-06-04", "发票税额和申报一致吗？",
     ["有效票税额 22.64 元", "模拟申报 20.50 元", "票税减申报相差 2.14 元"], ["FP-604-A"], INVOICE),
    ("综合报告", "RL-0604", "2026-06-04", "生成对账报告",
     ["未清 5,000.00 元", "手续费 400.00 元", "票税减申报相差 2.14 元"], ["BK-0604-01", "FP-604-A"], REPORT),
    ("留出商户", "E-09", "2026-09-02", "生成报告",
     ["订单净额 200.00 元", "手续费 1.00 元", "已匹配 1 笔到账，共 199.00 元", "票税一致。"],
     ["E-BK", "E-FP"], REPORT),
    ("留出截止日", "E-09", "2026-09-01", "截至当日到账多少？",
     ["已匹配 0 笔到账", "未清 199.00 元", "待补回单"], [], BALANCE),
    ("留出缺票", "E-09", "2026-09-01", "票税核对", ["缺少可核验的有效发票"], [], INVOICE),
)


def load_examples():
    with closing(ledger.connect()) as db:
        ledger.seed(db)
        ledger.import_csv(db, """type,batch,id,date,merchant,channel,paid,refunded,fee_bps,declared_tax,amount,tax,status,replaces
batch,E-09,,2026-09-01,M-NEW,E,20000,0,50,6,,,,
receipt,E-09,E-BK,2026-09-02,M-NEW,E,,,,,19900,,,
invoice,E-09,E-FP,2026-09-02,,,,,,,100,6,active,
""", "preparer")
        return {b["id"]: b for b in ledger.list_batches(db)}


def _unique_strings(values):
    return (isinstance(values, list)
            and all(isinstance(v, str) and v and v == v.strip() for v in values)
            and len(values) == len(set(values)))


def _exact(values, expected):
    return _unique_strings(values) and set(values) == expected


def evaluate(source, batches):
    elapsed, errors, trace_ids, costs = [], [], [], []
    same_sources = cited = grounded = tokens = 0
    with patch.dict(os.environ, RL_AGENT=source):
        for tag, ident, cutoff, question, expected, ids, tools in CASES:
            result = agent.investigate(batches[ident], cutoff, question)
            answer = result.get("answer")
            correct = (isinstance(answer, str) and answer.startswith(f"截至 {cutoff}，")
                       and all(s in answer for s in expected))
            sources = _exact(result.get("evidence"), {ident, *ids})
            traces = result.get("traces")
            valid_traces = (traces == [] if source == "rules" else
                            _unique_strings(traces) and 2 <= len(traces) <= 5
                            and set(traces).isdisjoint(trace_ids))
            through = (result.get("mode") == source and _exact(result.get("tools"), tools)
                       and valid_traces)
            if not (correct and sources and through):
                errors.append({"case": tag, "correct": correct, "evidence": sources,
                               "mode": result.get("mode"), "through": through})
            same_sources += through
            cited += sources
            grounded += correct
            elapsed.append(result["elapsed_ms"])
            if isinstance(traces, list):
                trace_ids.extend(t for t in traces if isinstance(t, str) and t.strip())
            tokens += result["tokens"]
            costs.append(result["cost"])
    total = len(elapsed)
    return dict(source=source, total=total, passed=total-len(errors), answer_match=grounded,
                exact_evidence=cited, expected_path=same_sources, failures=errors,
                p95_ms=sorted(elapsed)[math.ceil(total*.95)-1], gateway_requests=len(trace_ids),
                sample_trace_ids=trace_ids[:2], reported_tokens=tokens,
                total_usd=round(sum(costs), 8) if None not in costs else None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    flags = parser.add_mutually_exclusive_group()
    flags.add_argument("--fixture", action="store_true", help="同时验证本机合成上游的网关链路")
    flags.add_argument("--live", action="store_true", help="显式调用已配置的真实上游，可能产生费用")
    args = parser.parse_args()
    if args.live and (agent.mode() != "live" or not all(os.getenv(k) for k in ("RL_GATEWAY_KEY", "RL_GATEWAY_MODEL"))):
        parser.error("需显式配置 RL_AGENT=live、RL_GATEWAY_KEY、RL_GATEWAY_MODEL")
    data = load_examples()
    reports = [evaluate("rules", data)]
    if args.fixture or args.live:
        reports.append(evaluate("fixture" if args.fixture else "live", data))
    print(json.dumps(reports, ensure_ascii=False, indent=2))
    sys.exit(int(any(r["failures"] for r in reports)))
