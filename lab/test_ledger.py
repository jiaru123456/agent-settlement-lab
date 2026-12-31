import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

from . import ledger
from .demo import run_demo

BATCH = ledger.BATCH
GOOD = ["BK-0531-01", "BK-0601-02"]
INVOICE = "FP-531-B"
MAKE = "preparer"
CHECK = "reviewer"
IMPORT = (ledger.SAMPLES / "import.csv").read_text(encoding="utf-8")
TOPUP = (ledger.SAMPLES / "topup.csv").read_text(encoding="utf-8")
HEADER = IMPORT.splitlines()[0] + "\n"


class LedgerTests(unittest.TestCase):
    def setUp(self):
        self.db = ledger.connect()
        self.addCleanup(self.db.close)
        ledger.seed(self.db)

    def state(self, batch=BATCH):
        return ledger.get_batch(self.db, batch)

    def submit(self, ids=GOOD, invoice=INVOICE, batch=BATCH):
        return ledger.submit(self.db, batch, ids, invoice, MAKE)

    def review(self, batch=BATCH, revision=1):
        return ledger.review(self.db, batch, CHECK, revision)

    def assert_empty(self):
        for table in ("approvals", "vouchers", "entries"):
            self.assertEqual(self.db.execute("SELECT count(*) FROM " + table).fetchone()[0], 0)

    def test_fee_rounding(self):
        self.assertEqual(ledger.fee_cents(12800000, 50), 64000)
        self.assertEqual(ledger.fee_cents(99, 50), 0)
        self.assertEqual(ledger.fee_cents(100, 50), 1)
        with self.assertRaises(ledger.Rejected):
            ledger.fee_cents(100.0, 50)

    def test_same_amount_wrong_merchant(self):
        with self.assertRaisesRegex(ledger.Rejected, "商户"):
            self.submit([GOOD[0], "BK-0601-01"])
        self.assert_empty()
        self.assertEqual(self.state()["audit"][-1]["outcome"], "rejected")

    def test_invoice_mismatch_and_void(self):
        for change in ("total=64100", "status='void'"):
            self.db.execute(f"UPDATE invoices SET {change} WHERE id=?", (INVOICE,))
            with self.assertRaisesRegex(ledger.Rejected, "手续费"):
                self.submit()
            self.assert_empty()

    def test_same_amount_replaced_invoice_must_fail(self):
        batch = "RL-0602"
        b = self.state(batch)
        ids = [row["id"] for row in b["receipts"]]
        old, new = b["invoices"]
        self.assertEqual(old["total"], new["total"])
        self.assertEqual(new["replaces"], old["id"])
        with self.assertRaisesRegex(ledger.Rejected, "替代"):
            self.submit(ids, old["id"], batch)
        self.assert_empty()
        self.submit(ids, new["id"], batch)
        self.assertEqual(self.review(batch), "posted")

    def test_same_month_n_receipts_book_by_source_event(self):
        batch = "RL-0602"
        ids = [r["id"] for r in self.state(batch)["receipts"]]
        self.submit(ids[::-1], "FP-602-B", batch)
        self.review(batch)
        vouchers = self.state(batch)["vouchers"]
        self.assertEqual([v["receipt_id"] for v in vouchers], ids)
        self.assertEqual({v["booked_on"][:7] for v in vouchers}, {"2026-06"})
        self.assertEqual(sum(line["debit"] for v in vouchers for line in v["lines"]
                             if line["account"] == ledger.FEE), 19200)
        self.assertEqual([len(v["lines"]) for v in vouchers], [3, 2, 2])
        self.assertEqual(self.review(batch), "duplicate")

    def test_zero_rate_no_invoice_or_zero_entry(self):
        self.submit(["BK-0603-02"], None, "RL-0603")
        self.review("RL-0603")
        lines = self.state("RL-0603")["vouchers"][0]["lines"]
        self.assertEqual([v["account"] for v in lines], [ledger.BANK, ledger.CLEARING])

    def test_rounds_to_zero_with_optional_zero_invoice(self):
        text = (HEADER + "batch,RL-T,,2026-08-01,M-A,A,99,0,50,0,,,,\n"
                "receipt,RL-T,BK-T,2026-08-01,M-A,A,,,,,99,,,\n"
                "invoice,RL-T,FP-T,2026-08-01,,,,,,,0,0,active,\n")
        ledger.import_csv(self.db, text, MAKE)
        self.submit(["BK-T"], "FP-T", "RL-T")
        self.review("RL-T")
        self.assertEqual(len(self.state("RL-T")["vouchers"][0]["lines"]), 2)

    def test_partial_then_topup_and_tax_difference(self):
        batch = "RL-0604"
        b = self.state(batch)
        self.assertEqual((b["pending"], b["tax_diff"]), (500000, 214))
        with self.assertRaisesRegex(ledger.Rejected, "部分到账"):
            self.submit(["BK-0604-01"], "FP-604-A", batch)
        self.assert_empty()
        self.assertEqual(ledger.import_csv(self.db, TOPUP, MAKE), [batch])
        self.submit(["BK-0604-01", "BK-0605-01"], "FP-604-A", batch)
        self.review(batch)
        self.assertIn("税额差异", self.state(batch)["audit"][-1]["reason"])
        self.assertEqual(self.state(batch)["pending"], 0)
        self.assertEqual(ledger.import_csv(self.db, TOPUP, MAKE), [])

    def test_wrong_batch_channel_and_duplicate_id(self):
        for wrong in (GOOD[0], "BK-0602-01"):
            with self.assertRaises(ledger.Rejected):
                self.submit([GOOD[0], wrong])
        self.db.execute("UPDATE receipts SET channel='B' WHERE id=?", (GOOD[1],))
        with self.assertRaisesRegex(ledger.Rejected, "渠道"):
            self.submit()
        self.assert_empty()

    def test_backdate_prior_to_batch(self):
        self.db.execute("UPDATE receipts SET booked_on='2026-05-30' WHERE id=?", (GOOD[0],))
        with self.assertRaisesRegex(ledger.Rejected, "日期"):
            self.submit()
        self.assert_empty()

    def test_one_cent_short(self):
        self.db.execute("UPDATE receipts SET amount=amount-1 WHERE id=?", (GOOD[0],))
        with self.assertRaisesRegex(ledger.Rejected, "净额"):
            self.submit()
        self.assert_empty()

    def test_independent_reviewer(self):
        with self.assertRaises(ledger.Rejected):
            self.review()
        with self.assertRaises(ledger.Rejected):
            ledger.submit(self.db, BATCH, GOOD, INVOICE, CHECK)
        self.submit()
        for actor in (MAKE, "unassigned"):
            with self.assertRaisesRegex(ledger.Rejected, "复核"):
                ledger.review(self.db, BATCH, actor)
        self.assert_empty()

    def test_return_and_stale_review(self):
        self.submit()
        self.assertEqual(ledger.reject(self.db, BATCH, CHECK, "改后重提", 1), "draft")
        self.assertEqual(self.state()["selected_receipts"], [])
        self.submit()
        with self.assertRaisesRegex(ledger.Rejected, "过期"):
            self.review()
        self.assert_empty()
        self.assertEqual(self.review(revision=2), "posted")

    def test_revalidation_detects_same_total_but_changed_evidence(self):
        self.submit()
        self.db.execute("UPDATE receipts SET booked_on='2026-06-02' WHERE id=?", (GOOD[1],))
        with self.assertRaisesRegex(ledger.Rejected, "凭据"):
            self.review()
        self.assert_empty()

    def test_lock_either_period_after_submission(self):
        self.submit()
        for month in ("2026-05", "2026-06"):
            self.db.execute("UPDATE periods SET locked=(month=?)", (month,))
            with self.assertRaisesRegex(ledger.Rejected, "账期"):
                self.review()
            self.assert_empty()

    def test_month_end_balance(self):
        result = run_demo()
        self.assertEqual([x["outcome"] for x in result["checks"]],
                         ["rejected", "rejected", "submitted", "posted", "duplicate"])
        self.assertEqual(len(result["audit"]), 6)
        may, june = result["vouchers"]
        self.assertEqual([may["booked_on"], june["booked_on"]], ["2026-05-31", "2026-06-01"])
        balance = result["net"]
        for voucher, total, remain in ((may, 12674000, 126000), (june, 126000, 0)):
            self.assertEqual(sum(line["debit"] for line in voucher["lines"]), total)
            self.assertEqual(sum(line["credit"] for line in voucher["lines"]), total)
            balance -= sum(line["credit"] for line in voucher["lines"] if line["account"] == ledger.CLEARING)
            self.assertEqual(balance, remain)

    def test_changed_input_is_not_retry(self):
        self.submit()
        self.assertEqual(self.submit(GOOD[::-1]), "duplicate")
        self.review()
        self.db.execute("UPDATE periods SET locked=1")
        self.assertEqual(self.review(), "duplicate")
        with self.assertRaisesRegex(ledger.Rejected, "更换证据"):
            self.submit(GOOD, "FP-531-A")
        self.assertEqual(len(self.state()["vouchers"]), 2)

    def test_second_voucher_failure_rolls_back_everything(self):
        self.submit()
        self.db.executescript("""
            CREATE TRIGGER fail_june BEFORE INSERT ON vouchers WHEN NEW.month='2026-06'
            BEGIN SELECT RAISE(ABORT,'模拟第二张凭证写入失败'); END;
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.review()
        self.assert_empty()
        self.assertEqual(self.state()["status"], "submitted")
        self.assertEqual(len(self.state()["audit"]), 2)
        self.db.execute("DROP TRIGGER fail_june")
        self.assertEqual(self.review(), "posted")

    def test_reversal_is_balanced_idempotent_and_atomic(self):
        self.submit()
        self.review()
        self.db.execute("UPDATE periods SET locked=1 WHERE month='2026-06'")
        args = self.db, BATCH, CHECK, "结算调整", 1
        with self.assertRaisesRegex(ledger.Rejected, "账期"):
            ledger.reverse(*args)
        self.assertEqual(len(self.state()["vouchers"]), 2)
        self.db.execute("UPDATE periods SET locked=0")
        self.assertEqual(ledger.reverse(*args), "reversed")
        self.assertEqual(ledger.reverse(*args), "duplicate")
        vs = self.state()["vouchers"]
        self.assertEqual(len(vs), 4)
        for orig, correction in zip(vs[:2], vs[2:]):
            self.assertTrue(correction["reversal"])
            self.assertEqual(orig["receipt_id"], correction["receipt_id"])
            for a, b in zip(orig["lines"], correction["lines"]):
                self.assertEqual((a["account"], a["debit"], a["credit"]),
                                 (b["account"], b["credit"], b["debit"]))

    def test_incremental_same_amount_correction_and_replay(self):
        ledger.import_csv(self.db, IMPORT, MAKE)
        amend = HEADER + "invoice,RL-0801,FP-801-B,2026-08-02,,,,,,,5000,283,active,FP-801-A\n"
        before = self.state("RL-0801")
        with self.assertRaises(ledger.Rejected):
            ledger.import_csv(self.db, amend.replace("08-02", "07-31"), MAKE)
        self.assertEqual(before, self.state("RL-0801"))
        self.assertEqual(ledger.import_csv(self.db, amend, MAKE), ["RL-0801"])
        self.assertEqual(ledger.import_csv(self.db, amend, MAKE), [])
        self.assertEqual(ledger.import_csv(self.db, IMPORT, MAKE), [])
        b = self.state("RL-0801")
        self.assertEqual([x["status"] for x in b["invoices"]], ["replaced", "active"])
        ids = [r["id"] for r in b["receipts"]]
        with self.assertRaises(ledger.Rejected):
            self.submit(ids, "FP-801-A", "RL-0801")
        self.submit(ids, "FP-801-B", "RL-0801")
        with self.assertRaises(ledger.Rejected):
            ledger.import_csv(self.db, amend.replace("FP-801-B","NEW").replace("FP-801-A","FP-801-B"), MAKE)
        self.assertEqual(self.review("RL-0801"), "posted")

    def test_import_replay_and_overwrite_block(self):
        self.assertEqual(ledger.import_csv(self.db, "\ufeff" + IMPORT, MAKE), ["RL-0801", "RL-0802"])
        before = ledger.list_batches(self.db)
        self.assertEqual(ledger.import_csv(self.db, IMPORT, MAKE), [])
        with self.assertRaises(ledger.Rejected):
            ledger.import_csv(self.db, IMPORT.replace("1000000", "1000001"), MAKE)
        self.assertEqual(ledger.list_batches(self.db), before)

    def test_invalid_second_import_batch_rolls_back_first(self):
        with self.assertRaisesRegex(ledger.Rejected, "超过"):
            ledger.import_csv(self.db, IMPORT.replace("1250000", "1250001"), MAKE)
        self.assertEqual(len(ledger.list_batches(self.db)), 4)
        self.assertFalse(self.db.execute("SELECT 1 FROM periods WHERE month='2026-08'").fetchone())

    def test_import_rejects_invalid_input(self):
        for text in ("", HEADER, "wrong header", HEADER + "," * 13, IMPORT * 2,
                     IMPORT.replace("1000000", "1.1"), IMPORT.replace("1000000", "-1"),
                     IMPORT.replace("1000000", "1e6"), IMPORT.replace("RL-0801", "=SUM(A1)"),
                     IMPORT.replace("08-01", "02-31"), IMPORT.replace("active,", "replaced,"),
                     IMPORT.replace("active,", "active,FP-801-A"),
                     IMPORT.replace("BK-0802-01", "BK-0531-01")):
            with self.subTest(csv=text[:30]), self.assertRaises(ledger.Rejected):
                ledger.import_csv(self.db, text, MAKE)
            self.assertEqual(len(ledger.list_batches(self.db)), 4)
        with self.assertRaises(ledger.Rejected):
            ledger.import_csv(self.db, IMPORT, CHECK)

    def test_audit_log_append_only(self):
        for command in ("DELETE FROM audit", "UPDATE audit SET actor='other'"):
            with self.assertRaises(sqlite3.IntegrityError):
                self.db.execute(command)

    def test_concurrent_submissions_and_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "test.db"
            with closing(ledger.connect(path)) as db:
                ledger.seed(db)
                ledger.submit(db, BATCH, GOOD, INVOICE, MAKE)
            start = threading.Barrier(4, timeout=5)

            def approve(_):
                with closing(ledger.connect(path)) as db:
                    start.wait()
                    return ledger.review(db, BATCH, CHECK, 1)

            with ThreadPoolExecutor(max_workers=4) as callers:
                outcomes = list(callers.map(approve, range(4)))
            self.assertCountEqual(outcomes, ["posted"] + ["duplicate"] * 3)
            with closing(ledger.connect(path)) as db:
                ledger.seed(db)
                result = ledger.get_batch(db, BATCH)
                self.assertEqual(len(result["vouchers"]), 2)
                self.assertEqual(len(result["audit"]), 6)
                self.assertEqual(ledger.review(db, BATCH, CHECK, 1), "duplicate")


if __name__ == "__main__":
    unittest.main()
