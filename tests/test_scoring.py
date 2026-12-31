"""Independent scoring fixtures. No HTTP servers, credentials or model requests."""
from contextlib import redirect_stdout
from io import StringIO
import unittest
from unittest.mock import patch

from scripts import check_pair, eval_agent


def example():
    return {
        "answer": "截至 2026-05-31，净额与到账相差 1,900.00 元，其中手续费 640.00 元，未清 1,260.00 元。待补回单。",
        "evidence": ["RL-0531", "BK-0531-01"],
        "tools": ["get_bill", "list_receipts"],
        "mode": "fixture", "traces": ["first", "second"],
        "elapsed_ms": 1, "tokens": 0, "cost": 0,
    }


class ScoringTests(unittest.TestCase):
    def score(self, *answers, source="fixture"):
        cases = eval_agent.CASES[:1] * len(answers)
        with patch.object(eval_agent, "CASES", cases), \
             patch.object(eval_agent.agent, "investigate", side_effect=answers):
            return eval_agent.evaluate(source, {"RL-0531": {}})

    def test_exact_tools_and_citations(self):
        self.assertEqual(len(eval_agent.CASES), 15)
        answer = example()
        answer["tools"].reverse()
        answer["evidence"].reverse()
        self.assertEqual(self.score(answer)["passed"], 1)
        for changes in ({"tools": []}, {"tools": ["get_bill", "check_invoice"]},
                        {"tools": answer["tools"] + ["list_receipts"]},
                        {"evidence": answer["evidence"] + ["BK-0531-01"]},
                        {"evidence": ["RL-0531", "BK-0601-01"]}):
            with self.subTest(changes=changes):
                self.assertEqual(self.score({**answer, **changes})["passed"], 0)

    def test_wrong_day_or_amount_context(self):
        answer = example()
        for original, replacement in (("05-31", "06-01"), ("未清", "已收")):
            with self.subTest(original=original):
                text = answer["answer"].replace(original, replacement)
                self.assertEqual(self.score({**answer, "answer": text})["answer_match"], 0)

    def test_trace_contract_and_mode(self):
        for traces in ([], ["first"], ["first", "first"], ["first", ""], ["first", " "],
                       ["first", None], "ab", None, ["1", "2", "3", "4", "5", "6"]):
            with self.subTest(traces=traces):
                self.assertEqual(self.score({**example(), "traces": traces})["expected_path"], 0)
        self.assertEqual(self.score(example(), example())["passed"], 1)
        self.assertEqual(self.score({**example(), "mode": "fallback"})["passed"], 0)
        rule = {**example(), "mode": "rules"}
        self.assertEqual(self.score(rule, source="rules")["passed"], 0)
        self.assertEqual(self.score({**rule, "traces": []}, source="rules")["passed"], 1)


class PairTests(unittest.TestCase):
    def setUp(self):
        self.answer = example()
        self.record = {**example(), "batch": "RL-0531", "as_of": "2026-05-31"}
        self.rows = [
            {"id": tid, "alias": "agent-settlement-lab-fixture", "toolCount": count,
             "outcome": "ok", "upstreamStatus": 200, "downstreamStatus": 200}
            for tid, count in (("second", 1), ("first", 2))
        ]

    def run_pair(self):
        responses = {
            "/api/config": {"demo": True, "agent": "fixture"},
            "/api/login": {"token": "stub"},
            "/api/batches/RL-0531/ask": self.answer,
            "/api/investigations": [self.record],
            "/admin/traces?limit=100": {"data": self.rows},
            "/api/logout": {},
        }
        with patch.object(check_pair, "call", side_effect=lambda _, path, *a, **kw: responses[path]), \
             redirect_stdout(StringIO()):
            check_pair.main()

    def test_exactly_two_distinct_traces(self):
        self.run_pair()
        for traces in (["first", "second", "second"], ["first", "first"], ["first", ""], "ab"):
            self.answer["traces"] = self.record["traces"] = traces
            with self.subTest(traces=traces), self.assertRaisesRegex(RuntimeError, "合成预期"):
                self.run_pair()

    def test_history_must_agree_with_the_answer(self):
        for key in ("batch", "as_of", "mode", "tools", "evidence", "traces"):
            with self.subTest(field=key), patch.dict(self.record, {key: None}), self.assertRaises(RuntimeError):
                self.run_pair()

    def test_each_round_requires_one_successful_gateway_record(self):
        for row in self.rows:
            for key, value in (("outcome", "failed"), ("toolCount", 0),
                               ("upstreamStatus", 503), ("downstreamStatus", 502)):
                with self.subTest(tid=row["id"], field=key), patch.dict(row, {key: value}), \
                     self.assertRaises(RuntimeError):
                    self.run_pair()
        self.rows.append(self.rows[0])
        with self.assertRaises(RuntimeError):
            self.run_pair()
