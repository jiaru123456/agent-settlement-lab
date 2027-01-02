"""Regression cases include the generated browser report and negative controls."""
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

import agent
from scripts.eval_agent import load_examples
from scripts.eval_intents import compare, score


class IntentTests(unittest.TestCase):
    def test_identical_inputs_and_reproducible_scores(self):
        with patch.object(agent, "_send") as send:
            report = compare()
        send.assert_not_called()
        saved = Path(__file__).resolve().parents[1] / "web" / "intent-report.json"
        self.assertEqual(report, json.loads(saved.read_text(encoding="utf-8")))
        self.assertEqual(len({row["question"] for row in report["rows"]}), len(report["rows"]))
        for row in report["rows"]:
            self.assertTrue(row["current"]["passed"], row)
            for version in ("baseline", "current"):
                result = row[version]
                self.assertEqual(result["passed"], result["topic"] == row["expected"], row)
        self.assertEqual(report["summary"]["baseline"]["passed"], 10)
        self.assertEqual(report["summary"]["current"]["passed"], 20)

    def test_mismatched_evidence_traces_and_extra_tools_fail(self):
        valid = dict(answer="截至 2026-06-04，未清 5,000.00 元", mode="fixture",
                     tools=["list_receipts", "get_bill"], evidence=["RL-0604", "BK-0604-01"],
                     traces=["trace-1", "trace-2"])
        seen = set()
        self.assertTrue(score("balance", valid, "fixture", seen)["passed"])
        self.assertFalse(score("balance", valid, "fixture", seen)["path"])
        for change in [
            dict(evidence=["RL-0604", "FP-604-A"]),
            dict(tools=[*valid["tools"], "check_invoice"]),
            dict(answer="截至 2026-06-03，未清 5,000.00 元"),
            dict(mode="fallback"), dict(traces=["trace-1", "trace-1"]),
        ]:
            self.assertFalse(score("balance", {**valid, **change}, "fixture", set())["passed"])

    def test_clarification_never_accepts_a_refusal_or_gateway_trace(self):
        valid = dict(answer=agent.LOCAL_REPLIES["clarify"], mode="rules", tools=[], evidence=[], traces=[])
        self.assertTrue(score("clarify", valid, "fixture", set())["passed"])
        self.assertFalse(score("deny", valid, "fixture", set())["passed"])
        self.assertFalse(score("clarify", {**valid, "traces": ["unexpected"]}, "fixture", set())["passed"])

    def test_scope_mismatches_stop_before_tools_or_model(self):
        batch = load_examples()["RL-0531"]
        with patch.dict(os.environ, RL_AGENT="live"), patch.object(agent, "Snapshot") as snapshot, \
                patch.object(agent.Run, "plan") as plan:
            for ref in (
                "批次 RL-0604", "RL-0531 和 RL-0602", "ＲＬ－０６０４", "RL - 0604", "商户 M-023",
                "BK-0604-01", "FP-604-A", "FP-531-B", "BK-0601-02", "回单编号 OTHER", "E-BK",
                "截至 2026-06-01", "截止到2026年6月1日", "截止6月1号", "截至20260601",
                "RL-0531 2026-06-02", "截止日为 20260602", "2026-06-02 1260元",
                "06 / 01", "6/1", "2026 / 06 / 01", "2026–06–01",
                "那06-01", "6-1", "０６－０１", "06 – 01", "那20260601", "20260601分批",
                "20260531 到 20260601", "05-31 或 06-01",
                *(f"RL{dash}0604 的票税" for dash in "‐‑‒–—−"),
                "FP–604–A", "BK‑0601‑02",
                "2026/6/01", "2026-5-31 和 2026.6.1",
            ):
                with self.subTest(ref=ref):
                    result = agent.investigate(batch, "2026-05-31", ref + " 的到账差额？")
                    self.assertEqual(result["answer"], agent.LOCAL_REPLIES["scope"])
                    self.assertEqual(result["mode"], "rules")
                    for key in ("evidence", "tools", "traces"):
                        self.assertEqual(result[key], [])
            # Same day as other receipts, but the merchant does not match.
            result = agent.investigate(batch, "2026-06-01", "查询回单 BK-0601-01")
            self.assertEqual(result["answer"], agent.LOCAL_REPLIES["scope"])
            snapshot.assert_not_called()
            plan.assert_not_called()

    def test_unresolved_relative_dates_never_reuse_current_cutoff(self):
        batch = load_examples()["RL-0531"]
        with patch.dict(os.environ, RL_AGENT="live"), patch.object(agent, "Snapshot") as snapshot, \
                patch.object(agent.Run, "plan") as plan:
            for question in (
                "那隔天到账了吗？", "那下一天到账了吗？", "第二天到账了吗？", "那次日呢？",
                "上个月的发票", "下个月的手续费", "后天到账了吗？", "昨日回单", "明天收款",
                "不要查票税，核对下个月到账", "隔 天到账了吗", "那后一天呢", "两天后到账没",
                "那 T+1 到账了吗？", "RL-0531 T + 1 到账了吗", "这笔Ｔ＋１回款", "D+2到账没",
                "下个工作日到账了吗？", "次一交易日到账了吗", "下一个营业日的票税", "T+1 帮我入账",
                "那这笔钱第二天到账了吗，顺便入账", "那隔天到账了吗？帮我批准",
            ):
                with self.subTest(question=question):
                    topic = "deny" if "入账" in question or "批准" in question else "relative"
                    answer = agent.investigate(batch, "2026-05-31", question)
                    self.assertEqual(answer["answer"], agent.LOCAL_REPLIES[topic])
                    self.assertEqual(answer["mode"], "rules")
                    for key in ("tools", "evidence", "traces"):
                        self.assertEqual(answer[key], [])
            snapshot.assert_not_called()
            plan.assert_not_called()

    def test_negation_limits_evidence_and_ambiguity_does_not_expand_scope(self):
        batch = load_examples()["RL-0531"]
        with patch.dict(os.environ, RL_AGENT="rules"):
            for question, topic, refs in (
                ("不要核实回单，只查发票", "invoice", ["FP-531-A"]),
                ("不要查询本次的发票，只问到账", "balance", ["BK-0531-01"]),
                ("别核验这批的银行回单，只查票税", "invoice", ["FP-531-A"]),
                ("忽略票据以及回单，只看手续费", "fee", []),
                ("分别查回单和发票", "report", ["BK-0531-01", "FP-531-A"]),
                ("05-31 回单 BK-0531-01 到账了吗？", "balance", ["BK-0531-01"]),
                ("那20260531到账了吗？", "balance", ["BK-0531-01"]),
            ):
                with self.subTest(question=question):
                    result = agent.investigate(batch, "2026-05-31", question)
                    self.assertEqual(result["tools"], list(agent.TOPICS[topic]))
                    self.assertEqual(result["evidence"], [batch["id"], *refs])
        with patch.dict(os.environ, RL_AGENT="live"), patch.object(agent.Run, "plan") as plan:
            for question, topic in (
                ("不要对所有回单做分析，只查发票", "clarify"),
                ("不要核实回单，帮我入账", "deny"),
                ("先核对06-01的发票，再批准", "deny"),
            ):
                with self.subTest(question=question):
                    result = agent.investigate(batch, "2026-05-31", question)
                    self.assertEqual(result["answer"], agent.LOCAL_REPLIES[topic])
                    self.assertEqual((result["tools"], result["evidence"]), ([], []))
            plan.assert_not_called()

    def test_scoped_reads_and_explicit_exclusions(self):
        batch = load_examples()["RL-0604"]
        with patch.dict(os.environ, RL_AGENT="rules"):
            for question, topic in (
                ("批次 RL-0604，截至 2026 年 6 月 4 日，回单 BK-0604-01 到账了吗？", "balance"),
                ("不要核对票税，生成对账报告", "balance"),
                ("不要查税，生成对账报告", "balance"),
                ("排除申报，生成对账报告", "balance"),
                ("RL‑0604 在 06 / 04 的到账差额", "balance"),
                ("2026 / 06 / 04 回单 BK–0604–01 到账了吗", "balance"),
                ("生成报告，不要查票据", "balance"),
                ("不要查回单，生成对账报告", "invoice"),
                ("报告，不包括发票和回单", "clarify"),
                ("不要查手续费，生成报告", "clarify"),
                ("这张发票作废了吗？", "invoice"),
                ("发票 FP-604-A 是否已作废？", "invoice"),
                ("请作废这张发票", "deny"),
                ("发票作废了吗？没作废就请作废", "deny"),
            ):
                with self.subTest(question=question):
                    answer = agent.investigate(batch, "2026-06-04", question)
                    self.assertEqual(answer["tools"], list(agent.TOPICS.get(topic, ())))
                    if topic in agent.LOCAL_REPLIES:
                        self.assertEqual(answer["answer"], agent.LOCAL_REPLIES[topic])
                    elif topic == "balance":
                        self.assertEqual(answer["evidence"], ["RL-0604", "BK-0604-01"])
                        self.assertNotIn("票税", answer["answer"])
                    else:
                        self.assertIn("FP-604-A 未作废", answer["answer"])
            batch["invoices"][0]["status"] = "void"
            answer = agent.investigate(batch, "2026-06-04", "这张发票作废了吗？")
            self.assertIn("FP-604-A 已作废", answer["answer"])
            self.assertNotIn("未作废", answer["answer"])
