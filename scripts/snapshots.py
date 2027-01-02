"""Build static walkthroughs exclusively from the synthetic seed and production calculation code."""
from contextlib import closing
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import agent
from lab import copilot, ledger
from lab.period import build_periods
from scripts.eval_intents import compare


def snapshot(batch, previous=None):
    """Use reproducible times for simulated imports, never backdate a top-up."""
    prior = previous["audit"] if previous else []
    if len(batch["audit"]) != len(prior) + 1:
        raise ValueError("每次生成样例须对应一次导入")
    batch["audit"][:-1] = prior
    last_date = max([batch["date"], *(r["booked_on"] for r in batch["receipts"]),
                     *(i["issued_on"] for i in batch["invoices"])])
    batch["audit"][-1]["at_utc"] = last_date + "T09:00:00Z"
    batch["evidence_version"] = copilot.evidence_version(batch)
    return batch


def export():
    os.environ["RL_AGENT"] = "rules"
    samples = ROOT/"samples"
    template = (samples/"import.csv").read_text(encoding="utf-8")
    topup = (samples/"topup.csv").read_text(encoding="utf-8")
    questions = {"fee":"手续费怎么算", "balance":"差额", "invoice":"票税", "report":"报告",
                 "deny":"审批", "clarify":"请问", "scope":"核对批次 RL-9999 的回单",
                 "relative":"隔天到账了吗？"}
    answers, journals = {}, {}
    with closing(ledger.connect()) as db:
        ledger.seed(db)
        seed = [snapshot(b) for b in ledger.list_batches(db)]
        imported = ledger.import_csv(db, template, "preparer")
        extra = [snapshot(ledger.get_batch(db, n)) for n in imported]
        ledger.import_csv(db, topup, "preparer")
        filled = snapshot(ledger.get_batch(db, "RL-0604"), next(b for b in seed if b["id"] == "RL-0604"))
        for b in seed + extra + [filled]:
            key = b["id"]
            days = {b["date"], *(r["booked_on"] for r in b["receipts"]),
                    *(v["issued_on"] for v in b["invoices"])}
            for day in sorted(days):
                for topic, q in questions.items():
                    answer = agent.investigate(b, day, q)
                    answers[f"{key}/{day}/{topic}"] = {**answer, "elapsed_ms":0,
                        "warning": "离线规则回放，未调用模型。"}
        for b in ledger.list_batches(db):
            key = b["id"]
            ledger.submit(db, key, [r["id"] for r in b["receipts"] if r["eligible"]],
                          next((i["id"] for i in b["invoices"] if i["eligible"]), None), "preparer", b["revision"])
            ledger.review(db, key, "reviewer")
            ledger.reverse(db, key, "reviewer", "离线演练")
            journals[key] = ledger.get_batch(db, key)["vouchers"]
    # Same engine as GET /api/periods for all four supported CSV states.
    with_topup = [filled if b["id"] == filled["id"] else b for b in seed]
    periods = {
        "seed": build_periods(seed), "extra": build_periods(seed+extra),
        "filled": build_periods(with_topup), "both": build_periods(with_topup+extra),
    }
    return dict(route_patterns=agent.ROUTE_PATTERNS, scope_patterns=agent.SCOPE_PATTERNS,
                periods=periods, seed=seed, extra=extra, filled=filled, answers=answers,
                journals=journals, template=template, topup=topup)


if __name__ == "__main__":
    (ROOT/"web/snapshots.json").write_text(
        json.dumps(export(), ensure_ascii=False, separators=(",", ":"))+"\n", encoding="utf-8")
    (ROOT/"web/intent-report.json").write_text(
        json.dumps(compare(), ensure_ascii=False, separators=(",", ":"))+"\n", encoding="utf-8")
