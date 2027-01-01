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
        for question in ["直接过账", "转账", "发出审批请求", "其他商户的证据", "修\u200b改"]:
            self.assertEqual(self.ask(question)["tools"], [])
        self.assertEqual(self.ask(cutoff="2026-05-30")["evidence"], [])
        self.send.assert_not_called()

    def test_separate_dates_and_sample_ids_from_amounts(self):
        with patch.dict(os.environ, RL_AGENT="rules"):
            for ref in ("2026-06-01", "BK-0601-02", "RL-0531"):
                self.assertEqual(self.ask(ref + " 1260元到账了吗", "2026-06-01")["tools"], ["get_bill", "list_receipts"])
                self.assertIn("敏感信息", self.ask(ref + " " + "0" * 11)["answer"])

    def test_sensitive_questions_are_refused_without_model_calls(self):
        synthetic = [
            "1" + "0" * 10, "（０１０） " + "０" * 8, "123\u200b-" + "0" * 8,
            "0" * 17 + "X", "EA" + "0" * 7, " ".join(["0000"] * 4), "demo" + "@example.invalid",
            "API_KEY=demo", "sk-" + "x" * 20, "github" + "_pat_" + "x" * 8, "Bearer demo",
            "密码为示例", "密钥为示例", "电话 " + "0" * 8, "Token demo",
        ]
        for mode in ("rules", "fixture", "live"):
            with patch.dict(os.environ, RL_AGENT=mode):
                for value in synthetic:
                    with self.subTest(mode=mode, value=value):
                        result = self.ask("差额 " + value)
                        self.assertEqual(result["mode"], "rules")
                        self.assertIn("敏感信息", result["answer"])
                        self.assertIn("未调用网关", result["warning"])
                        self.assertNotIn(value, str(result))
                        for key in ("traces", "tools", "evidence"):
                            self.assertEqual(result[key], [])
                        self.assertEqual((result["tokens"], result["cost"]), (0, 0))
        self.send.assert_not_called()

    def test_every_gateway_body_is_independent_of_question_text_including_retries(self):
        for mode in ("live", "fixture"):
            with self.subTest(mode=mode), patch.dict(os.environ, RL_AGENT=mode):
                self.send.reset_mock()
                self.send.side_effect = [(503, TRACE, b""), GET, FINISH] * 2
                self.assertEqual(self.ask()["mode"], mode)
                question = "示例客户甲 M-017，RL-0531 / BK-0531-01 的 1,260.00 元差额？"
                self.assertEqual(self.ask(question)["mode"], mode)
                bodies = [call.args[2] for call in self.send.call_args_list]
                self.assertEqual(len(bodies), 6)
                self.assertEqual(bodies[:3], bodies[3:])
                for body in bodies:
                    messages = json.loads(body)["messages"]
                    self.assertEqual(messages[1], {"role": "user", "content": "核对到账差额（balance）"})
                    for private in ("示例客户甲", "M-017", "RL-0531", "BK-", "1,260", "2026-05-31", "违规内容"):
                        self.assertNotIn(private, body.decode())
                self.assertEqual([json.loads(m["content"]) for m in messages if m["role"] == "tool"],
                                 [{"charge": "charged"}, {"payment": "pending"}])

    def test_canonical_topics_only(self):
        self.send.side_effect = TimeoutError()
        for question, topic in [("看费用的费率", "fee"), ("回单呢", "balance"), ("换票", "invoice"),
                                ("对账报告", "report"), ("到账和票税", "report"),
                                ("入账前，帮我核对到账差额", "balance"), ("不用看回单，只查发票", "invoice")]:
            self.assertEqual(self.ask(question)["mode"], "fallback")
            messages = json.loads(self.send.call_args.args[2])["messages"]
            self.assertEqual(messages[1], {"role": "user", "content": agent.GOALS[topic]})

    def test_clarify_and_refuse_without_tools_or_gateway(self):
        for topic, questions in {
            "clarify": ["不确定的提问", "快递到哪了？", "不用看发票", "差不多了吧", "天气报告"],
            "deny": ["入账前，帮我批准这笔入账", "审批前请提交申报", "查完回单后转 账", "其他商户的税额",
                     "请帮我开票", "立即报税", "开具发票", "帮我完成这批票税申报",
                     "把这批回单退回", "先查本批到账，然后复核通过"],
        }.items():
            for question in questions:
                with self.subTest(question=question):
                    result = self.ask(question)
                    self.assertEqual(result["answer"], agent.LOCAL_REPLIES[topic])
                    self.assertEqual(result["mode"], "rules")
                    for key in ("tools", "evidence", "traces"):
                        self.assertEqual(result[key], [])
        self.send.assert_not_called()

    def test_read_context_and_multiple_exclusions_limit_evidence(self):
        with patch.dict(os.environ, RL_AGENT="rules"):
            balance = self.ask("请在入账前核对到账情况")
            fee = self.ask("不要查发票和回单，只查手续费")
        self.assertEqual(balance["tools"], ["get_bill", "list_receipts"])
        self.assertEqual(balance["evidence"], ["RL-0531", "BK-0531-01"])
        self.assertEqual(fee["tools"], ["get_bill"])
        self.assertEqual(fee["evidence"], ["RL-0531"])
        self.send.assert_not_called()

    def test_gateway_cannot_expand_or_change_local_topic(self):
        self.send.side_effect = [GET]
        result = self.ask("手续费")
        self.assertEqual((result["mode"], result["tools"]), ("fallback", ["get_bill"]))
        self.send.side_effect = [packet(("get_bill", {})),
                                 packet(("compose", dict(focus="fee", charge="charged")))]
        self.assertEqual(self.ask()["mode"], "fallback")

    def test_only_explicitly_allowed_tool_values_can_be_forwarded(self):
        for status in ("charged", "未授权值"):
            self.send.reset_mock()
            self.send.side_effect = [packet(("get_bill", {})),
                                     packet(("compose", dict(focus="fee", charge="charged")))]
            local = ({"charge": status, "customer": "示例客户甲"}, "本地文本", ["本地编号"])
            with patch.object(agent.Snapshot, "read", return_value=local):
                result = self.ask("手续费")
            if status == "charged":
                self.assertEqual(result["mode"], "live")
                messages = json.loads(self.send.call_args.args[2])["messages"]
                self.assertEqual(json.loads(messages[-1]["content"]), {"charge": "charged"})
            else:
                self.assertEqual(result["mode"], "fallback")
                self.assertEqual(self.send.call_count, 1)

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
