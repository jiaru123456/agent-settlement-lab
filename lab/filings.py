"""Append-only rehearsal of a single-batch tax discrepancy. Never posts or transmits."""

from . import ledger
from .intake import Rejected

ROLES = {"draft": "preparer", "submit": "preparer", "reject": "reviewer", "approve": "reviewer"}
PUBLIC_FIELDS = ("version", "status", "invoice_id", "original", "revised", "receipt", "reason",
                 "created_at", "submitted_at", "reviewed_at")


def init(db):
    db.executescript("""
    CREATE TABLE IF NOT EXISTS filing_drafts(
        batch TEXT NOT NULL REFERENCES batches(id), version INTEGER NOT NULL CHECK(version > 0),
        invoice_id TEXT NOT NULL REFERENCES invoices(id),
        issued_on TEXT NOT NULL, invoice_total INTEGER NOT NULL,
        original INTEGER NOT NULL CHECK(original >= 0),
        revised INTEGER NOT NULL CHECK(revised BETWEEN 0 AND invoice_total AND revised != original),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY(batch, version)
    );
    CREATE TABLE IF NOT EXISTS filing_submissions(
        batch TEXT NOT NULL, version INTEGER NOT NULL,
        submitted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY(batch, version),
        FOREIGN KEY(batch, version) REFERENCES filing_drafts(batch, version)
    );
    CREATE TABLE IF NOT EXISTS filing_decisions(
        batch TEXT NOT NULL, version INTEGER NOT NULL,
        reason TEXT CHECK(reason IN ('amount','evidence')), receipt TEXT UNIQUE,
        reviewed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        CHECK((reason IS NULL) != (receipt IS NULL)),
        PRIMARY KEY(batch, version),
        FOREIGN KEY(batch, version) REFERENCES filing_submissions(batch, version)
    );
    """)


def _records(db, batch):
    return db.execute("""
        SELECT d.*, s.submitted_at, r.reviewed_at, r.reason, r.receipt,
               CASE WHEN r.receipt IS NOT NULL THEN 'approved'
                    WHEN r.reason IS NOT NULL THEN 'returned'
                    WHEN s.submitted_at IS NOT NULL THEN 'submitted'
                    ELSE 'draft' END AS status
        FROM filing_drafts d
        LEFT JOIN filing_submissions s USING(batch, version)
        LEFT JOIN filing_decisions r USING(batch, version)
        WHERE d.batch=? ORDER BY d.version
    """, (batch,)).fetchall()


def _response(rows):
    return {"history": [{key: row[key] for key in PUBLIC_FIELDS} for row in rows]}


def history(db, batch):
    if not db.execute("SELECT 1 FROM batches WHERE id=?", (batch,)).fetchone():
        raise Rejected("批次不存在")
    return _response(_records(db, batch))


def _evidence(db, batch, invoice_id):
    item = ledger.get_batch(db, batch)
    invoice = next((i for i in item["invoices"] if i["id"] == invoice_id and i["eligible"]), None)
    if not invoice:
        raise Rejected("请刷新并选择本批次当前合格的手续费发票")
    if invoice["tax"] == item["declared_tax"]:
        raise Rejected("税额一致，无需模拟更正")
    return dict(invoice_id=invoice["id"], issued_on=invoice["issued_on"], invoice_total=invoice["total"],
                original=item["declared_tax"], revised=invoice["tax"])


def apply(db, batch, actor, *, action, version, invoice_id, reason=None):
    if action not in ROLES or ROLES[action] != actor:
        raise Rejected("当前身份无权执行该申报操作")
    valid_reasons = ("amount", "evidence") if action == "reject" else (None,)
    if reason not in valid_reasons:
        raise Rejected("请检查退回原因")

    # Serialize with CSV replacements as well as competing decisions. Only the latest
    # version can advance. A retry can observe its own result, never undo a later step.
    with ledger._transaction(db):
        rows = _records(db, batch)
        current = rows[-1] if rows else None
        latest = current["version"] if current else 0
        state = current["status"] if current else None
        evidence = _evidence(db, batch, invoice_id)
        same = current and all(current[key] == value for key, value in evidence.items())
        if action == "draft":
            if same and state == "draft" and version == latest - 1:
                return _response(rows)
            if version != latest or (same and state != "returned"):
                raise Rejected("申报版本或状态已变化，请刷新确认")
            db.execute("""INSERT INTO filing_drafts
                (batch, version, invoice_id, issued_on, invoice_total, original, revised)
                VALUES (:batch, :version, :invoice_id, :issued_on, :invoice_total, :original, :revised)""",
                       dict(evidence, batch=batch, version=latest + 1))
        elif not same or version != latest:
            raise Rejected("申报版本或票据已变更，请刷新确认")
        elif action == "submit":
            if state == "submitted":
                return _response(rows)
            if state != "draft":
                raise Rejected("只有草稿可以送复核")
            db.execute("INSERT INTO filing_submissions(batch, version) VALUES (?,?)", (batch, version))
        else:
            target = "approved" if action == "approve" else "returned"
            if state == target and current["reason"] == reason:
                return _response(rows)
            if state != "submitted":
                raise Rejected("只有待复核的申报可以通过或退回")
            receipt = f"SIM-{batch}-V{version}" if action == "approve" else None
            db.execute("""INSERT INTO filing_decisions(batch, version, reason, receipt)
                          VALUES (?,?,?,?)""", (batch, version, reason, receipt))
        return _response(_records(db, batch))
