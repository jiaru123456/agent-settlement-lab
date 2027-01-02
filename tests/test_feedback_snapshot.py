"""Confirmations and decision counts must come from the same local book snapshot."""
from contextlib import closing
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from lab import feedback, ledger
from server import Settings, create_app

SNAPSHOT = "/api/feedback-snapshot"
BATCH = "/api/batches/RL-0531/"


class FeedbackSnapshotTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, RL_AGENT="rules"))
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "demo.sqlite3"
        self.web = self.enterContext(TestClient(
            create_app(Settings(self.path)), base_url="http://127.0.0.1:8765"))
        self.preparer = self.login("preparer")
        self.reviewer = self.login("reviewer")

    def login(self, role):
        result = self.web.post("/api/login", json={"username": role, "password": ""})
        return {"Authorization": "Bearer " + result.json()["token"]}

    def post(self, path, body, actor=None, status=200):
        result = self.web.post(path, json=body, headers=actor or self.preparer)
        self.assertEqual(result.status_code, status, result.text[:120])
        return result.json()

    def reject(self, category):
        report = self.post(BATCH + "ask", {"as_of": "2026-06-01", "question": "生成对账报告"})
        proposal = self.post(BATCH + "copilot", {
            "action": "propose", "investigation_id": report["investigation_id"], "revision": 0})
        task = proposal["history"][0]
        self.post(BATCH + "copilot", {
            "action": "reject", "task_id": task["id"], "version": task["version"],
            "category": category, "reason": "核对合成样例"})
        return {"task_id": task["id"]}

    def read(self):
        result = self.web.get(SNAPSHOT, headers=self.reviewer)
        self.assertEqual(result.status_code, 200)
        return result.json()

    def test_old_tab_confirmation_replaces_both_counts_and_cases(self):
        first = self.reject("receipt")
        old = self.read()
        self.assertEqual((len(old["history"]), old["cases"]), (1, []))
        second = self.reject("invoice")
        self.post(SNAPSHOT, second, self.login("reviewer"))
        updated = self.post(SNAPSHOT, first, self.reviewer)
        self.assertEqual(updated, self.read())
        self.assertEqual(updated, self.post(SNAPSHOT, first, self.reviewer))
        self.assertEqual(len(updated["history"]), 2)
        self.assertEqual(len(updated["cases"]), 2)
        self.assertEqual({row["id"]: row["category"] for row in updated["history"]},
                         {row["task_id"]: row["category"] for row in updated["cases"]})
        self.assertEqual({row["category"] for row in updated["cases"]}, {"receipt", "invoice"})
        self.assertEqual(self.web.get("/api/feedback", headers=self.reviewer).json(),
                         {"cases": updated["cases"]})

    def test_read_does_not_mix_an_interleaved_confirmation(self):
        task = self.reject("receipt")
        before = self.read()
        cases = feedback.cases

        def confirm_between_queries(reader):
            with closing(ledger.connect(self.path)) as writer:
                writer.execute("""INSERT INTO feedback_cases(task_id,category)
                                  SELECT id,category FROM copilot_tasks WHERE id=?""", (task["task_id"],))
            return cases(reader)

        with patch.object(feedback, "cases", confirm_between_queries):
            self.assertEqual(self.read(), before)
        self.assertEqual(len(self.read()["cases"]), 1)

    def test_snapshot_preserves_role_and_payload_checks(self):
        self.assertEqual(self.web.get(SNAPSHOT).status_code, 401)
        task = self.reject("receipt")
        self.post(SNAPSHOT, task, self.preparer, 403)
        self.post(SNAPSHOT, {**task, "category": "invoice"}, self.reviewer, 422)
        self.post(SNAPSHOT, {"task_id": "unknown"}, self.reviewer, 409)
        self.assertEqual(self.read()["cases"], [])
