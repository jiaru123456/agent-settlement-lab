"""Regression cases include the generated browser report and negative controls."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import agent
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
