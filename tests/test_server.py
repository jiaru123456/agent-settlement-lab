"""Integration tests against a temporary on-disk book. No shared demo credentials or models."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import secrets
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from server import create_app, Settings

BASE = "http://127.0.0.1:8765"
BATCH = "/api/batches/RL-0531/"
SELECTION = {"receipt_ids": ["BK-0531-01", "BK-0601-02"], "invoice_id": "FP-531-B", "revision": 0}


class WebTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)/"book.sqlite3"
        self.users = {role: secrets.token_urlsafe(24) for role in ("preparer", "reviewer")}
        self.enterContext(patch.dict(os.environ, RL_AGENT="rules"))
        self.open()

    def open(self):
        self.client = self.enterContext(TestClient(create_app(Settings(self.path, self.users)), base_url=BASE))
        self.p = self.login("preparer")
        self.r = self.login("reviewer")

    def login(self, role):
        res = self.client.post("/api/login", json={"username": role, "password": self.users[role]})
        self.assertEqual(res.status_code, 200)
        return {"Authorization": "Bearer " + res.json()["token"]}

    def send(self, action, headers, body, code=200):
        result = self.client.post(BATCH + action, headers=headers, json=body)
        self.assertEqual(result.status_code, code, result.text[:256])
        return result.json()

    def test_authorization_and_contract(self):
        self.assertFalse(self.client.get("/api/config").json()["demo"])
        self.assertEqual(self.client.get("/api/batches").status_code, 401)
        self.assertEqual(self.client.get("/api/metrics").status_code, 401)
        self.assertEqual(self.client.get("/api/template").status_code, 401)
        self.assertEqual(self.client.post("/api/login", json={"username":"reviewer","password":""}).status_code, 401)
        self.send("submit", self.r, SELECTION, 403)
        self.send("submit", self.p, {**SELECTION,"reviewer":"reviewer"}, 422)
        self.send("submit", self.p, {**SELECTION,"amount":1}, 422)
        self.send("submit", self.p, {**SELECTION,"invoice_id":"FP-531-A"}, 409)
        self.send("submit", self.p, SELECTION)
        self.send("review", self.p, {"revision":1}, 403)
        self.send("review", self.r, {}, 422)
        self.client.post("/api/logout", headers=self.r, json={})
        self.send("review", self.r, {"revision":1}, 401)
        self.assertRaises(ValueError, create_app, Settings(self.path))

    def test_post_concurrently_restart_and_reverse(self):
        self.send("submit", self.p, SELECTION)
        with ThreadPoolExecutor(4) as pool:
            results = list(pool.map(lambda _: self.send("review", self.r, {"revision":1}), range(4)))
        for result in results:
            self.assertEqual(len(result[0]["vouchers"]), 2)
        old_token = self.p
        self.open()
        self.assertEqual(self.client.get("/api/batches", headers=old_token).status_code, 401)
        data = self.client.get("/api/batches", headers=self.p).json()[0]
        self.assertEqual(data["status"], "posted")
        self.assertEqual(sum(a["outcome"]=="posted" for a in data["audit"]), 1)
        self.assertEqual(sum(a["outcome"]=="duplicate" for a in data["audit"]), 3)
        for _ in range(2):
            result = self.send("reverse", self.r, {"revision":1,"reason":"更正回单"})[0]
            self.assertEqual(len(result["vouchers"]), 4)
            self.assertEqual(result["status"], "reversed")

    def test_reasons_validate_before_audit(self):
        self.send("submit", self.p, SELECTION)
        for action in ("reject", "reverse"):
            if action == "reverse":
                self.send("review", self.r, {"revision": 1})
            before = self.client.get("/api/batches", headers=self.r).json()[0]
            for note in ("", "   ", "两行\n说明", "示例\r", "复\u200b查",
                         "长"*161, "demo@example.invalid", "ａｐｉ　ｋｅｙ"):
                reply = self.send(action, self.r, {"revision": 1, "reason": note}, 422)
                self.assertEqual(reply, {"detail": "请求字段、长度或数据类型有误"})
            self.assertEqual(self.client.get("/api/batches", headers=self.r).json()[0], before)
        result = self.send("reverse", self.r, {"revision": 1, "reason": " 验"*80})[0]
        self.assertEqual(result["audit"][-1]["reason"], (" 验"*80).strip())

    def test_stale_review(self):
        self.send("submit", self.p, SELECTION)
        self.send("reject", self.r, {"revision":1,"reason":"复查金额"})
        self.send("submit", self.p, {**SELECTION, "revision": 1})
        self.send("review", self.r, {"revision":1}, 409)
        self.assertEqual(self.send("review", self.r, {"revision":2})[0]["status"], "posted")

    def test_submit_requires_draft_revision_and_rejects_stale_replay(self):
        self.send("submit", self.p, {k: v for k, v in SELECTION.items() if k != "revision"}, 422)
        for value in (False, -1, "0"):
            self.send("submit", self.p, {**SELECTION, "revision": value}, 422)
        self.send("submit", self.p, SELECTION)
        retry = self.send("submit", self.p, SELECTION)[0]
        self.assertEqual((retry["revision"], retry["audit"][-1]["outcome"]), (1, "duplicate"))
        returned = self.send("reject", self.r, {"revision": 1, "reason": "请复查再提交"})[0]
        self.send("submit", self.p, SELECTION, 409)
        draft = self.client.get("/api/batches", headers=self.p).json()[0]
        self.assertEqual((draft["status"], draft["revision"]), ("draft", 1))
        new = self.send("submit", self.p, {**SELECTION, "revision": returned["revision"]})[0]
        self.assertEqual((new["status"], new["revision"]), ("submitted", 2))

    def test_templates_and_idempotent_import(self):
        for route in ("template","topup"):
            csv = self.client.get("/api/"+route, headers=self.p).text
            self.assertEqual(self.client.post("/api/import", json={"csv":csv}, headers=self.r).status_code, 403)
            results = [self.client.post("/api/import", json={"csv":csv}, headers=self.p).json() for _ in range(2)]
            self.assertEqual(results[0], results[1])
            self.assertEqual(len(results[0]), 6)
        item = next(x for x in results[0] if x["id"]=="RL-0604")
        self.assertEqual(item["pending"], 0)
        self.assertEqual(item["tax_diff"], 214)

    def test_cutoff_and_trace(self):
        question = {"question":"截止当天还有多少未清？","as_of":"2026-05-31"}
        self.send("ask", self.p, {**question,"as_of":"2026-02-30"}, 422)
        self.send("ask", self.p, {**question,"as_of":"2026-05-30"}, 422)
        res = self.client.post(BATCH+"ask", headers=self.p, json=question)
        self.assertIn("1,260.00", res.json()["answer"])
        self.assertNotIn("BK-0601-02", res.json()["evidence"])
        log = self.client.get("/api/investigations", headers=self.r)
        self.assertEqual(log.json()[0]["id"], res.headers["x-request-id"])
        self.assertNotIn("未清", log.text)
        self.assertEqual(self.client.get("/api/metrics", headers=self.r).json()["agent_runs"], 1)
        self.assertEqual(self.client.get("/api/batches", headers=self.r).json()[0]["vouchers"], [])

    def test_gateway_failure(self):
        with patch.dict(os.environ, RL_AGENT="fixture"), patch("agent._send", side_effect=TimeoutError):
            result = self.send("ask", self.p, {"question":"月末差额","as_of":"2026-05-31"})
        self.assertEqual(result["mode"], "fallback")
        self.assertTrue(self.client.get("/api/metrics", headers=self.r).json()["alerts"])

    def test_origin_body_and_privacy(self):
        for name in ("origin","host"):
            res = self.client.get("/api/batches", headers={**self.p,name:"bad.invalid"})
            self.assertEqual(res.status_code, 403)
            self.assertNotIn("Access-Control-Allow-Origin", res.headers)
        self.assertEqual(self.client.post("/api/login",content="{}").status_code,415)
        for raw in ('{"username":"x","username":"y"}','[]]',r'{"password":"\udfff"}'):
            res = self.client.post("/api/login",content=raw,headers={"Content-Type":"application/json"})
            self.assertEqual(res.status_code, 400)
        res = self.client.post("/api/login", json={"password": "z"*530000})
        self.assertEqual(res.status_code, 413)
        res = self.client.post("/api/login", json={"password":self.users["reviewer"]})
        self.assertNotIn(self.users["reviewer"], res.text)

    def test_demo_separate_and_restricted(self):
        demo = Settings(self.path.with_name("demo.sqlite3"))
        with TestClient(create_app(demo), base_url=BASE) as c:
            self.assertTrue(c.get("/api/config").json()["demo"])
            self.assertEqual(c.post("/api/login", json={"username":"admin","password":""}).status_code, 401)
            self.assertEqual(c.post("/api/login", json={"username":"preparer","password":""}).status_code, 200)
        with self.assertRaises(ValueError):
            Settings(self.path, {"preparer": "incomplete"})

    def test_live_must_be_authenticated_and_configuration_fails_closed(self):
        demo = Settings(self.path.with_name("demo.sqlite3"))
        with patch.dict(os.environ, RL_AUTH="requiredd"):
            with self.assertRaises(ValueError):
                Settings.load()
        with patch.dict(os.environ, RL_AGENT="live"):
            with self.assertRaises(ValueError):
                create_app(demo)
        self.assertFalse(demo.path.exists())

    def test_private_files_and_demo_scope(self):
        demo = Settings(self.path.parent/"private"/"demo.sqlite3")
        with TestClient(create_app(demo), base_url=BASE, client=("192.0.2.5", 3000)) as c:
            self.assertEqual(c.get("/api/config").status_code, 403)
        if os.name == "posix":
            self.assertEqual(demo.path.stat().st_mode & 0o077, 0)
            self.assertEqual(demo.path.parent.stat().st_mode & 0o077, 0)
