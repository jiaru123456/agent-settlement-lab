"""Only synthetic evidence and a temporary local book are used here."""
from contextlib import closing
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import agent
from lab import ledger
from server import Settings, create_app


ASK = "/api/batches/RL-0604/ask"
PROMPT = {"as_of": "2026-06-04", "question": "还有多少未清？"}
TOPUP = (ledger.SAMPLES / "topup.csv").read_text(encoding="utf-8").replace(
    "2026-06-05", "2026-06-04").replace("BK-0605-01", "BK-0604-02")
REPLACE = TOPUP.splitlines()[0] + (
    "\ninvoice,RL-0604,FP-604-B,2026-06-04,,,,,,,40000,2264,active,FP-604-A\n")


class InvestigationVersionTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, RL_AGENT="rules"))
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "demo.sqlite3"
        self.web = self.enterContext(TestClient(
            create_app(Settings(self.path)), base_url="http://127.0.0.1:8765"))
        login = self.web.post("/api/login", json={"username": "preparer", "password": ""})
        self.web.headers["Authorization"] = "Bearer " + login.json()["token"]

    def batches(self, upload=None):
        res = (self.web.get("/api/batches") if upload is None
               else self.web.post("/api/import", json={"csv": upload}))
        self.assertEqual(res.status_code, 200, res.text[:100])
        return {b["id"]: b for b in res.json()}

    def assert_stale(self, response):
        self.assertEqual(response.status_code, 409)
        self.assertIn("刷新账套", response.json()["detail"])
        self.assertNotIn("answer", response.json())
        self.assertEqual(self.web.get("/api/investigations").json(), [])

    def test_same_day_supplement_without_submission_revision(self):
        before = self.batches()
        after = self.batches(TOPUP)
        old, new = before["RL-0604"], after["RL-0604"]
        self.assertEqual(old["revision"], new["revision"])
        self.assertEqual((old["pending"], new["pending"]), (500000, 0))
        self.assertNotEqual(old["evidence_version"], new["evidence_version"])
        self.assertEqual(before["RL-0531"]["evidence_version"], after["RL-0531"]["evidence_version"])
        self.assertEqual(new["evidence_version"], self.batches(TOPUP)["RL-0604"]["evidence_version"])
        with patch("agent.investigate") as run:
            self.assert_stale(self.web.post(ASK, json={**PROMPT, "evidence_version": old["evidence_version"]}))
            run.assert_not_called()
        with patch("agent.investigate", wraps=agent.investigate) as run:
            answer = self.web.post(ASK, json={**PROMPT, "evidence_version": new["evidence_version"]})
            self.assertNotIn("evidence_version", run.call_args.args[0])
        self.assertIn("BK-0604-02", answer.json()["evidence"])
        self.assertIn("未清 0.00", answer.json()["answer"])

    def test_invoice_replacement_without_amount_change(self):
        old = self.batches()["RL-0604"]
        new = self.batches(REPLACE)["RL-0604"]
        self.assertEqual(old["invoice_tax"], new["invoice_tax"])
        self.assertEqual(old["revision"], new["revision"])
        body = {**PROMPT, "question": "发票税额和申报一致吗？"}
        self.assert_stale(self.web.post(ASK, json={**body, "evidence_version": old["evidence_version"]}))
        answer = self.web.post(ASK, json={**body, "evidence_version": new["evidence_version"]})
        self.assertIn("FP-604-B", answer.json()["evidence"])

    def test_supplement_during_investigation_invalidates_result_before_audit(self):
        version = self.batches()["RL-0604"]["evidence_version"]
        investigate = agent.investigate

        def concurrent_import(*args):
            with closing(ledger.connect(self.path)) as db:
                ledger.import_csv(db, TOPUP, "preparer")
            return investigate(*args)

        with patch("agent.investigate", side_effect=concurrent_import):
            self.assert_stale(self.web.post(ASK, json={**PROMPT, "evidence_version": version}))
        self.assertEqual(self.batches()["RL-0604"]["pending"], 0)

    def test_optional_version_for_standalone_callers(self):
        invalid = self.web.post(ASK, json={**PROMPT, "evidence_version": "not-a-version"})
        self.assertEqual(invalid.status_code, 422)
        self.assertEqual(self.web.post(ASK, json=PROMPT).status_code, 200)
