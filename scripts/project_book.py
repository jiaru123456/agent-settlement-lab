"""Publish a consistent, allowlisted SQLite snapshot to the optional PostgreSQL read model."""

from contextlib import closing
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys

from lab import ledger

DDL = """
CREATE TABLE IF NOT EXISTS public.rl_books (
    book_id text PRIMARY KEY, origin text NOT NULL, last_seq bigint NOT NULL,
    digest text NOT NULL, refreshed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.rl_batches (
    book_id text REFERENCES public.rl_books(book_id) ON DELETE CASCADE,
    batch_id text NOT NULL, batch_date date NOT NULL, status text NOT NULL,
    net bigint NOT NULL, fee bigint NOT NULL, expected bigint NOT NULL,
    received bigint NOT NULL, pending bigint NOT NULL,
    invoice_tax bigint NOT NULL, declared_tax bigint NOT NULL,
    PRIMARY KEY(book_id,batch_id),
    CHECK(net-fee=expected AND expected-received=pending)
);
CREATE OR REPLACE VIEW public.rl_reconciliation AS
    SELECT book_id,batch_date,status,count(*) AS batch_count,
           sum(net) AS net,sum(fee) AS fee,sum(expected) AS expected,
           sum(received) AS received,sum(pending) AS pending
    FROM public.rl_batches GROUP BY book_id,batch_date,status;
CREATE OR REPLACE VIEW public.rl_tax_summary AS
    SELECT book_id,batch_date,status,count(*) AS batch_count,
           sum(invoice_tax) AS invoice_tax,sum(declared_tax) AS declared_tax,
           sum(invoice_tax-declared_tax) AS tax_diff,
           count(*) FILTER (WHERE invoice_tax<>declared_tax) AS discrepancies
    FROM public.rl_batches GROUP BY book_id,batch_date,status;
"""
FIELDS = ("id", "date", "status", "net", "fee", "expected", "received", "pending",
          "invoice_tax", "declared_tax")


@dataclass(frozen=True)
class Snapshot:
    origin: str
    seq: int
    rows: tuple

    @property
    def digest(self):
        return hashlib.sha256(json.dumps(self.rows).encode()).hexdigest()


def read_snapshot(path):
    """No seeding, credential lookup, network traffic or writes to the source tables."""
    uri = Path(path).resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        first = db.execute("SELECT batch,at_utc FROM audit ORDER BY seq LIMIT 1").fetchone()
        seq = db.execute("SELECT MAX(seq) FROM audit").fetchone()[0]
        if not first or not seq:
            raise ValueError("Missing ledger history")
        origin = hashlib.sha256(json.dumps(tuple(first)).encode()).hexdigest()
        batches = ledger.list_batches(db)
        rows = tuple(tuple(b[k] for k in FIELDS) for b in batches)
        if not rows:
            raise ValueError("Missing batches")
        return Snapshot(origin, seq, rows)


def project(dsn, book, snapshot):
    """A new transaction owns both the checkpoint and all rows. A stale worker cannot overwrite it."""
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,39}", book) or not dsn.strip():
        raise ValueError("Missing or invalid configuration")
    import psycopg

    with psycopg.connect(dsn, connect_timeout=5) as conn, conn.cursor() as cur:
        cur.execute("SET LOCAL search_path = pg_catalog")
        cur.execute("SET LOCAL lock_timeout = '5s'")
        cur.execute("SET LOCAL statement_timeout = '15s'")
        # Serialise schema bootstrap for simultaneous first runs on an empty database.
        cur.execute("SELECT pg_advisory_xact_lock(519706842)")
        cur.execute(DDL)
        cur.execute("SELECT origin,last_seq,digest FROM public.rl_books WHERE book_id=%s FOR UPDATE",
                    (book,))
        prior = cur.fetchone()
        if prior:
            if prior[0] != snapshot.origin:
                raise ValueError("Use a distinct book ID for each source")
            if prior[1] > snapshot.seq:
                return "stale"
            if prior[1] == snapshot.seq:
                if prior[2] != snapshot.digest:
                    raise ValueError("Conflicting snapshot at same checkpoint")
                return "unchanged"
        cur.execute("""
            INSERT INTO public.rl_books(book_id,origin,last_seq,digest) VALUES(%s,%s,%s,%s)
            ON CONFLICT (book_id) DO UPDATE SET last_seq=EXCLUDED.last_seq,
                digest=EXCLUDED.digest,refreshed_at=now()
            """, (book, snapshot.origin, snapshot.seq, snapshot.digest))
        cur.execute("DELETE FROM public.rl_batches WHERE book_id=%s", (book,))
        cur.executemany("""
            INSERT INTO public.rl_batches(book_id,batch_id,batch_date,status,net,fee,
                 expected,received,pending,invoice_tax,declared_tax)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
            """, [(book, *r) for r in snapshot.rows])
        return "applied"


def main():
    try:
        from runtime import Settings
        dsn, book = os.environ["RL_PG_DSN"], os.environ["RL_BOOK_ID"]
        snap = read_snapshot(os.getenv('RL_DB') or Settings.load().path)
        result = project(dsn, book, snap)
        print(f"{result} · source seq {snap.seq} · {len(snap.rows)} source batches")
        return 0
    except Exception as exc:
        # libpq errors can contain connection details. Never print the message or traceback.
        print(f"同步失败 ({type(exc).__name__})。请核对账套、可选依赖和数据库权限。", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
