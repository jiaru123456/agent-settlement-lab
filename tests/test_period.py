"""Month-end collections use the evidence date, even after posting and reversal."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from lab import ledger
from lab.period import build_periods
from server import Settings, create_app


class PeriodTests(unittest.TestCase):
    def setUp(self):
        self.db = ledger.connect()
        self.addCleanup(self.db.close)
        ledger.seed(self.db)
        self.seed = ledger.list_batches(self.db)

    def test_seed_rolls_forward_and_excludes_unrelated_merchant(self):
        may, june = build_periods(self.seed[::-1])
        self.assertEqual((may["month"], june["month"]), ("2026-05", "2026-06"))
        self.assertEqual(may["rows"], [
            dict(id="RL-0531", opening=0, net=12800000, fee=64000, expected=12736000,
                 received=12610000, closing=126000, receipt_ids=["BK-0531-01"])])
        self.assertEqual(june["rows"][0], dict(
            id="RL-0531", opening=126000, net=0, fee=0, expected=0,
            received=126000, closing=0, receipt_ids=["BK-0601-02"]))
        self.assertEqual(june["rows"][1]["receipt_ids"], ["BK-0602-01", "BK-0602-02", "BK-0603-01"])
        self.assertEqual(june["opening"], may["closing"])
        self.assertEqual((june["net"], june["fee"], june["expected"], june["received"], june["closing"]),
                         (15550000, 59200, 15490800, 15116800, 500000))

    def test_no_future_evidence_or_ineligible_extension(self):
        batch = self.seed[0]
        may, june = build_periods([batch])
        batch["receipts"][1]["booked_on"] = "2099-12-31"  # ineligible merchant
        self.assertEqual(build_periods([batch]), [may, june])
        batch["receipts"] = batch["receipts"][:1]
        self.assertEqual(build_periods([batch]), [may])

    def test_gaps_cross_year_and_no_data(self):
        self.assertEqual(build_periods([]), [])
        batch = self.seed[0]
        batch["date"] = "2025-12-31"
        batch["receipts"][0]["booked_on"] = "2025-12-31"
        batch["receipts"][2]["booked_on"] = "2026-02-01"
        report = build_periods([batch, self.seed[2]])
        self.assertEqual([p["month"] for p in report],
                         ["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"])
        self.assertEqual(report[1]["rows"], [dict(id=batch["id"], opening=126000, net=0, fee=0,
                         expected=0, received=0, closing=126000, receipt_ids=[])])
        self.assertEqual(report[2]["closing"], 0)
        self.assertEqual(report[3]["rows"], [])
        for i, period in enumerate(report):
            self.assertEqual(period["opening"], report[i - 1]["closing"] if i else 0)
            self.assertEqual(period["closing"], period["opening"] + period["expected"] - period["received"])

    def test_posting_and_reversal_do_not_move_cash(self):
        original = build_periods(self.seed)
        ledger.submit(self.db, "RL-0531", ["BK-0531-01", "BK-0601-02"], "FP-531-B", "preparer", 0)
        ledger.review(self.db, "RL-0531", "reviewer")
        self.assertEqual(build_periods(ledger.list_batches(self.db)), original)
        ledger.reverse(self.db, "RL-0531", "reviewer", "核查")
        self.assertEqual(build_periods(ledger.list_batches(self.db)), original)

    def test_inconsistent_amounts_or_unsafe_totals_fail_closed(self):
        batch = dict(self.seed[2], receipts=[])
        for bad in (True, -1, 1.5, 2**53):
            with self.subTest(amount=bad), self.assertRaises(ledger.Rejected):
                build_periods([dict(batch, net=bad, expected=bad)])
        limit = 2**53 - 1
        high = dict(batch, net=limit, expected=limit)
        self.assertEqual(build_periods([high])[0]["closing"], limit)
        with self.assertRaises(ledger.Rejected):
            build_periods([high, dict(batch, id="OTHER")])
        with self.assertRaises(ledger.Rejected):
            build_periods([dict(batch, fee=1)])
        with self.assertRaises(ledger.Rejected):
            build_periods([dict(self.seed[2], net=1, expected=1)])
        with self.assertRaises(ledger.Rejected):
            build_periods([batch, batch])
        with self.assertRaises(ledger.Rejected):
            build_periods([dict(batch, date="2026-13-31")])
        doc = self.seed[2]["receipts"][0]
        for receipts in ([doc, doc], [dict(doc, booked_on=None)], [dict(doc, booked_on="2026-06-01")]):
            with self.subTest(docs=receipts), self.assertRaises(ledger.Rejected):
                build_periods([dict(batch, receipts=receipts)])


class PeriodApiTests(unittest.TestCase):
    def test_authenticated_read_refresh_and_book_isolation(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, RL_AGENT="rules"))

        def client(name):
            app = create_app(Settings(Path(folder) / name))
            return self.enterContext(TestClient(app, base_url="http://127.0.0.1:8765"))

        def login(c, role):
            res = c.post("/api/login", json={"username": role, "password": ""})
            return {"Authorization": "Bearer " + res.json()["token"]}

        first, other = client("a.sqlite3"), client("b.sqlite3")
        writer = login(first, "preparer")
        reader = login(first, "reviewer")
        path = "/api/periods"
        self.assertEqual(first.get(path).status_code, 401)
        self.assertEqual(other.get(path, headers=reader).status_code, 401)
        before = first.get("/api/batches", headers=writer).json()
        response = first.get(path, headers=reader)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json(), {"periods": build_periods(before)})
        self.assertEqual(first.get("/api/batches", headers=writer).json(), before)
        csv = first.get("/api/topup", headers=writer).text
        self.assertEqual(first.post("/api/import", headers=writer, json={"csv": csv}).status_code, 200)
        refreshed = first.get(path, headers=reader).json()["periods"]
        self.assertEqual(refreshed[0], response.json()["periods"][0])
        self.assertEqual(refreshed[1]["closing"], 0)
        self.assertEqual(other.get(path, headers=login(other, "preparer")).json(), response.json())
        first.post("/api/logout", headers=reader, json={})
        self.assertEqual(first.get(path, headers=reader).status_code, 401)
