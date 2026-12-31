"""Source tests are dependency-free. PG tests require a disposable target explicitly opted into."""

from contextlib import closing
from dataclasses import replace
import os
from pathlib import Path
import secrets
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from lab import ledger
from scripts import project_book as projection

DSN = os.getenv("RL_TEST_PG_DSN")


class ProjectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "book.db"
        with closing(ledger.connect(self.path)) as db:
            ledger.seed(db)

    def top_up(self):
        with closing(ledger.connect(self.path)) as db:
            ledger.import_csv(db, (ledger.SAMPLES / "topup.csv").read_text(encoding="utf-8"), "preparer")

    def test_one_sqlite_snapshot_with_parallel_update(self):
        original = ledger.list_batches

        def racing_read(db):
            self.top_up()
            return original(db)

        with patch.object(ledger, "list_batches", racing_read):
            old = projection.read_snapshot(self.path)
        new = projection.read_snapshot(self.path)
        self.assertEqual((old.seq, new.seq), (4, 5))
        self.assertEqual(old.origin, new.origin)
        self.assertEqual((old.rows[-1][7], new.rows[-1][7]), (500000, 0))
        self.assertEqual(new, projection.read_snapshot(self.path))

    def test_no_free_text_or_identifying_evidence_in_rows(self):
        with closing(ledger.connect(self.path)) as db:
            ledger.submit(db, "RL-0603", ["BK-0603-02"], None, "preparer", 0)
            ledger.reject(db, "RL-0603", "reviewer", "sample comment", 1)
        result = projection.read_snapshot(self.path)
        for disallowed in ("sample comment", "reviewer", "M-017", "BK-0603", "FP-531"):
            self.assertNotIn(disallowed, repr(result))
        self.assertEqual(result.seq, 6)
        self.assertEqual(result.rows[-1][-2:], (2264, 2050))
        with self.assertRaises(ValueError):
            projection.project("", "demo", result)

    def test_missing_source_does_not_create_a_database(self):
        path = self.path.with_name("absent.db")
        with self.assertRaises(sqlite3.OperationalError):
            projection.read_snapshot(path)
        self.assertFalse(path.exists())

    @unittest.skipUnless(DSN, "set RL_TEST_PG_DSN to opt into a disposable PostgreSQL database")
    def test_pg_retry_stale_failure_and_summary(self):
        import psycopg

        book = "test_" + secrets.token_hex(12)
        original = projection.read_snapshot(self.path)
        self.assertEqual(projection.project(DSN, book, original), "applied")
        try:
            self.assertEqual(projection.project(DSN, book, original), "unchanged")
            self.top_up()
            current = projection.read_snapshot(self.path)
            self.assertEqual(projection.project(DSN, book, current), "applied")
            self.assertEqual(projection.project(DSN, book, original), "stale")
            with self.assertRaises(ValueError):
                projection.project(DSN, book, replace(current, origin="other"))
            with self.assertRaises(ValueError):
                projection.project(DSN, book, replace(original, seq=current.seq))
            bad = replace(current, seq=current.seq + 1, rows=current.rows * 2)
            with self.assertRaises(psycopg.errors.UniqueViolation):
                projection.project(DSN, book, bad)
            with psycopg.connect(DSN) as conn:
                def query(columns):
                    return conn.execute(columns + " WHERE book_id=%s", (book,)).fetchone()
                self.assertEqual(query("SELECT last_seq FROM public.rl_books"), (current.seq,))
                self.assertEqual(query("SELECT sum(batch_count),sum(pending) FROM public.rl_reconciliation"),
                                 (4, 0))
                self.assertEqual(query("SELECT sum(tax_diff),sum(discrepancies) FROM public.rl_tax_summary"),
                                 (214, 1))
        finally:
            with psycopg.connect(DSN) as conn:
                conn.execute("DELETE FROM public.rl_books WHERE book_id=%s", (book,))


if __name__ == "__main__":
    unittest.main()
