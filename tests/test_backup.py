import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
from contextlib import closing
from lab import ledger
from server import init_database, Settings
from scripts.backup import copy


class Recovery(unittest.TestCase):
    def test_recover_and_replay(self):
        with TemporaryDirectory() as temp:
            source = Path(temp)/"primary.sqlite3"
            target = Path(temp)/"copy.sqlite3"
            init_database(Settings(source))
            with closing(ledger.connect(source)) as db:
                ledger.submit(db, ledger.BATCH, ["BK-0531-01","BK-0601-02"], "FP-531-B", "preparer", 0)
                ledger.review(db, ledger.BATCH, "reviewer", 1)
                self.assertEqual(copy(source, target), 2)
                self.assertRaises(FileExistsError, copy, source, target)
            init_database(Settings(target))
            with closing(ledger.connect(target)) as db:
                self.assertEqual(ledger.review(db, ledger.BATCH, "reviewer", 1), "duplicate")
                self.assertEqual(len(ledger.get_batch(db, ledger.BATCH)["vouchers"]), 2)
