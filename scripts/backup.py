"""SQLite Online Backup API. Write only to a new file and check it before use."""
import argparse
from contextlib import closing
from pathlib import Path
import sqlite3


def copy(source: Path, target: Path):
    if not source.is_file():
        raise FileNotFoundError("源文件不存在")
    with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        if not db.execute("SELECT 1 FROM auth_scope WHERE id=1").fetchone():
            raise ValueError("源文件并非本项目账库")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.touch(mode=0o600, exist_ok=False)
        with closing(sqlite3.connect(target)) as backup:
            db.backup(backup)
            if backup.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or \
                    backup.execute("PRAGMA foreign_key_check").fetchone():
                raise ValueError("备份校验失败，不可使用")
            for row in backup.execute("""SELECT v.id, sum(e.debit), sum(e.credit)
                    FROM vouchers v LEFT JOIN entries e ON v.id=e.voucher GROUP BY v.id"""):
                if not row[1] or row[1] != row[2]:
                    raise ValueError("存在借贷不平的凭证，不可使用该备份")
            return backup.execute("SELECT count(*) FROM vouchers").fetchone()[0]


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("source", type=Path)
    p.add_argument("target", type=Path)
    args = p.parse_args()
    print(f"备份校验完成，凭证 {copy(args.source, args.target)} 张")
