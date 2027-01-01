"""Exercise filing state transitions through authenticated HTTP with a real SQLite book."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import os
import secrets
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from lab import ledger
from server import create_app, Settings

URL = "/api/batches/RL-0604/filing"
INVOICE = "FP-604-A"


class FilingTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, RL_AGENT="rules"))
        self.settings = Settings(Path(root)/"book.sqlite3",
                                 {role: secrets.token_urlsafe(24) for role in ("preparer", "reviewer")})
        self.open()

    def open(self):
        self.client = self.enterContext(TestClient(create_app(self.settings), base_url="http://127.0.0.1:8765"))
        self.p, self.r = [
            {"Authorization": "Bearer " + self.client.post("/api/login", json={
                "username": role, "password": self.settings.passwords[role]}).json()["token"]}
            for role in ("preparer", "reviewer")
        ]

    def read(self, url=URL):
        response = self.client.get(url, headers=self.r)
        self.assertEqual(response.status_code, 200, response.text[:256])
        return response.json()

    def act(self, action, version, invoice=INVOICE, *, code=200, headers=None, url=URL, **extra):
        if headers is None:
            headers = self.p if action in ("draft", "submit") else self.r
        response = self.client.post(url, headers=headers, json={
            "action": action, "version": version, "invoice_id": invoice, **extra})
        self.assertEqual(response.status_code, code, response.text[:256])
        return response.json().get("history")

    def replace(self, total=40000, tax=2264):
        header = (ledger.SAMPLES/"seed.csv").read_text(encoding="utf-8").splitlines()[0]
        data = f"{header}\ninvoice,RL-0604,FP-604-B,2026-06-05,,,,,,,{total},{tax},active,FP-604-A\n"
        result = self.client.post("/api/import", headers=self.p, json={"csv": data})
        self.assertEqual(result.status_code, 200, result.text[:256])

    def test_boundary(self):
        self.assertEqual(self.client.get(URL).status_code, 401)
        self.act("draft", 0, headers={}, code=401)
        for action in ("draft", "submit"):
            self.act(action, 0, headers=self.r, code=403)
        for action in ("reject", "approve"):
            self.act(action, 1, headers=self.p, code=403)
        for value in (False, -1, 1.0, "0", 2**63):
            self.act("draft", value, code=422)
        for extra in ({"reason": "amount"}, {"reason": None}, {"revised": 10}, {"receipt": "X"},
                      {"actor": "reviewer"}):
            self.act("draft", 0, code=422, **extra)
        self.act("reject", 1, code=422)
        self.act("reject", 1, code=422, reason="自由文本")
        self.act("draft", 0, "FP-531-B", code=409)
        self.act("draft", 0, "FP-531-B", url=URL.replace("0604", "0531"), code=409)
        self.act("draft", 0, url=URL.replace("0604", "0603"), code=409)
        self.act("draft", 0, url=URL.replace("0604", "0000"), code=409)
        self.act("submit", 0, code=409)
        self.act("draft", 1, code=409)
        self.assertEqual(self.read(), {"history": []})

    def test_return_correct_and_restart_without_book_changes(self):
        before = self.read("/api/batches"), self.read("/api/periods")
        first, = self.act("draft", 0)
        self.assertEqual(first, {
            "version": 1, "invoice_id": INVOICE, "original": 2050, "revised": 2264, "status": "draft",
            "created_at": first["created_at"], "reviewed_at": None, "submitted_at": None,
            "reason": None, "receipt": None})
        self.act("draft", 1, code=409)
        self.act("approve", 1, code=409)
        self.act("submit", 1, "FP-531-B", code=409)
        submitted = self.act("submit", 1)
        self.assertEqual(submitted, self.act("submit", 1))
        self.act("draft", 0, code=409)
        returned = self.act("reject", 1, reason="evidence")
        self.assertEqual(returned, self.act("reject", 1, reason="evidence"))
        self.assertEqual(returned[0]["status"], "returned")
        self.assertIsNone(returned[0]["receipt"])
        self.act("reject", 1, reason="amount", code=409)
        self.act("approve", 1, code=409)
        self.act("submit", 1, code=409)
        second = self.act("draft", 1)
        self.assertEqual(second, self.act("draft", 1))
        self.act("submit", 2)
        self.act("approve", 1, code=409)
        approved = self.act("approve", 2)
        self.assertEqual(approved[:1], returned)
        self.assertEqual(approved[1]["status"], "approved")
        self.assertEqual(approved[1]["receipt"], "SIM-RL-0604-V2")
        for key in ("created_at", "submitted_at", "reviewed_at"):
            self.assertTrue(approved[1][key].endswith("Z"))
        self.open()
        self.assertEqual(self.read(), {"history": approved})
        self.assertEqual(approved, self.act("approve", 2))
        self.act("reject", 2, reason="evidence", code=409)
        self.act("draft", 2, code=409)
        self.assertEqual(before, (self.read("/api/batches"), self.read("/api/periods")))

    def test_replacement_blocks_stale_approval_even_when_amount_matches(self):
        self.act("draft", 0)
        old = self.act("submit", 1)
        self.replace()
        self.act("approve", 1, code=409)
        self.act("approve", 1, "FP-604-B", code=409)
        self.act("reject", 1, reason="amount", code=409)
        self.act("draft", 0, "FP-604-B", code=409)
        self.act("draft", 1, "FP-604-B")
        self.act("submit", 2, "FP-604-B")
        new = self.act("approve", 2, "FP-604-B")
        self.assertEqual(new[:1], old)
        self.assertEqual(new[1]["invoice_id"], "FP-604-B")

    def test_replacement_blocks_stale_submission_and_ineligible_invoice(self):
        draft = self.act("draft", 0)
        self.replace(total=40001)
        self.act("submit", 1, code=409)
        self.act("draft", 1, "FP-604-B", code=409)
        self.assertEqual(self.read()["history"], draft)

    def test_approved_receipt_is_preserved_when_replaced(self):
        self.act("draft", 0)
        self.act("submit", 1)
        old = self.act("approve", 1)
        self.replace(tax=1800)
        new = self.act("draft", 1, "FP-604-B")
        self.assertEqual(new[:1], old)
        self.assertEqual(new[1]["revised"], 1800)
        self.assertEqual(new[1]["original"], 2050)
        self.act("approve", 1, code=409)

    def test_concurrent_actions_are_idempotent(self):
        for action, version in (("draft", 0), ("submit", 1), ("approve", 1)):
            with ThreadPoolExecutor(4) as pool:
                responses = list(pool.map(lambda _: self.act(action, version), range(4)))
            self.assertEqual(responses, [responses[0]] * 4)
        with closing(ledger.connect(self.settings.path)) as db:
            for table in ("filing_drafts", "filing_submissions", "filing_decisions"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 1)

    def test_competing_decisions(self):
        self.act("draft", 0)
        self.act("submit", 1)

        def decide(body):
            return self.client.post(URL, headers=self.r,
                                    json={"version": 1, "invoice_id": INVOICE, **body}).status_code

        with ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(decide, [{"action": "approve"}, {"action": "reject", "reason": "amount"}]))
        self.assertCountEqual(outcomes, [200, 409])
        row, = self.read()["history"]
        self.assertEqual(row["status"], "approved" if outcomes[0] == 200 else "returned")
