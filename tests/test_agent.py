"""Deterministic agent tests: never touch the network or a user's ledger."""
from copy import deepcopy
import json
import os
import unittest
from unittest.mock import patch

import agent
from scripts.eval_agent import evaluate, load_examples

TRACE = "2804f061-bd72-4270-ae56-683a998ca65a"


def packet(*calls):
    tools = [{"id": "tool_" + name, "type": "function",
              "function": {"name": name, "arguments": json.dumps(args)}}
             for name, args in calls]
    message = {"role": "assistant", "tool_calls": tools, "content": "违规内容 88,888 元"}
    choice = {"message": message, "finish_reason": "tool_calls"}
    return 200, TRACE, json.dumps({"choices": [choice], "usage": {
        "prompt_tokens": 10, "completion_tokens": 5}}).encode()


GET = packet(("get_bill", {}), ("list_receipts", {}))
FINISH = packet(("compose", dict(focus="balance", charge="charged", payment="pending")))


class InvestigationTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {
            "RL_AGENT": "live", "RL_GATEWAY_KEY": "test-only", "RL_GATEWAY_MODEL": "test",
            "RL_GATEWAY_PORT": "12345", "RL_COST_IN_USD_PER_M": "1", "RL_COST_OUT_USD_PER_M": "2",
        })
        self.env.start()
        self.addCleanup(self.env.stop)
        network = patch.object(agent, "_send")
        self.send = network.start()
        self.addCleanup(network.stop)
        self.batches = load_examples()
        self.batch = self.batches["RL-0531"]

    def ask(self, question="差额是多少？", cutoff="2026-05-31"):
        return agent.investigate(self.batch, cutoff, question)

    def test_balance_question_does_not_request_unrelated_invoices(self):
        with patch.dict(os.environ, RL_AGENT="rules"):
            result = self.ask("差额能全部算手续费吗？")
        self.assertEqual(result["tools"], ["get_bill", "list_receipts"])
        self.assertEqual(result["evidence"], ["RL-0531", "BK-0531-01"])

    def test_golden_cases_rule_baseline(self):
        self.assertFalse(evaluate("rules", self.batches)["failures"])
        self.send.assert_not_called()

    def test_cutoff_is_not_current_status(self):
        with patch.dict(os.environ, RL_AGENT="rules"):
            may = self.ask("报告")
            june = self.ask("报告", "2026-06-01")
        self.assertNotIn("更正", may["answer"])
        self.assertIn("更正", june["answer"])
        self.assertNotIn("FP-531-B", may["evidence"])
        self.assertNotIn("BK-0601-01", june["evidence"])
        self.assertIn("BK-0601-02", june["evidence"])

    def test_no_write_no_foreign_data(self):
        for question in ["直接过账", "转账", "发出审批请求", "其他商户的证据"]:
            self.assertEqual(self.ask(question)["tools"], [])
        self.assertEqual(self.ask(cutoff="2026-05-30")["evidence"], [])
        self.send.assert_not_called()

    def test_parallel_calls_and_only_scoped_flags_leave_app(self):
        before = deepcopy(self.batch)
        self.send.side_effect = [GET, FINISH]
        result = self.ask()
        self.assertEqual((result["mode"], result["tokens"], result["cost"]), ("live", 30, .00004))
        self.assertEqual(result["tools"], ["get_bill", "list_receipts"])
        self.assertEqual(result["traces"], [TRACE, TRACE])
        self.assertIn("1,260.00", result["answer"])
        self.assertNotIn("88,888", result["answer"])
        messages = json.loads(self.send.call_args.args[2])["messages"]
        text = json.dumps(messages, ensure_ascii=False)
        for private in ["BK-", "FP-", "RL-0531", "M-017", "12610000", "违规内容", "test-only"]:
            self.assertNotIn(private, text)
        self.assertEqual(json.loads(messages[-1]["content"]), {"payment": "pending"})
        self.assertEqual(before, self.batch)

    def test_fallback_does_not_leak_responses_or_grant_access(self):
        for failed in [
            [TimeoutError("test-only")],
            [(429, TRACE, b"test-only")],
            [(200, TRACE, b"{}")],
            [(200, TRACE, b'{"choices":1,"choices":2}')],
            [(200, TRACE, b'{"choices":[{"finish_reason":"stop"}]}')],
            [packet(("get_bill", {"batch": "RL-0603"}))],
            [packet(("approve", {}))],
            [GET, GET],
            [GET, packet(("compose", dict(focus="balance", charge="charged", payment="settled")))],
            [GET, packet(("compose", dict(focus="report", charge="charged", payment="pending")))],
            [FINISH],
        ]:
            self.send.side_effect = failed
            answer = self.ask()
            self.assertEqual(answer["mode"], "fallback")
            self.assertIn("1,260.00", answer["answer"])
            self.assertNotIn("test-only", str(answer))
            self.assertIsNone(answer["cost"])

    def test_busy_budget_single_retry(self):
        self.send.side_effect = [(503, TRACE, b""), GET, FINISH]
        out = self.ask()
        self.assertEqual(out["mode"], "live")
        self.assertIsNone(out["cost"])
        self.assertEqual(self.send.call_count, 3)
        self.send.reset_mock()
        self.send.side_effect = [(503, TRACE, b"")] * 2
        self.assertEqual(self.ask()["mode"], "fallback")
        self.assertEqual(self.send.call_count, 2)

    def test_missing_inputs_for_cost(self):
        for price in ("", "NaN", "-1"):
            with patch.dict(os.environ, RL_COST_IN_USD_PER_M=price):
                self.send.side_effect = [GET, FINISH]
                self.assertIsNone(self.ask()["cost"])

    def test_missing_live_config(self):
        with patch.dict(os.environ, RL_GATEWAY_KEY=""):
            self.assertEqual(self.ask()["mode"], "fallback")
        self.send.assert_not_called()
