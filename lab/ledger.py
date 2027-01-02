"""Single-book settlement engine. Transactions own SQLite's write lock from validation to audit."""

from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3

from .intake import Rejected, parse
from .privacy import sensitive_input

BATCH = "RL-0531"
BANK = "银行存款"
FEE = "渠道手续费"
CLEARING = "其他货币资金·渠道清算款"
SAMPLES = Path(__file__).resolve().parents[1] / "samples"


def connect(path=":memory:"):
    db = sqlite3.connect(path, timeout=5, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


@contextmanager
def _transaction(db, write=True):
    if not write and db.in_transaction:
        # A reporting reader may already hold a snapshot spanning multiple queries.
        yield
        return
    db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


def seed(db):
    """Create an empty schema on first use, then bootstrap synthetic batches exactly once."""
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript("""
    CREATE TABLE IF NOT EXISTS periods(
        month TEXT PRIMARY KEY, locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS batches(
        id TEXT PRIMARY KEY, date TEXT NOT NULL, channel TEXT NOT NULL, merchant TEXT NOT NULL,
        paid INTEGER NOT NULL, refunded INTEGER NOT NULL CHECK(refunded>=0 AND refunded<paid),
        fee_bps INTEGER NOT NULL CHECK(fee_bps BETWEEN 0 AND 9999),
        rule_version TEXT NOT NULL, declared_tax INTEGER NOT NULL CHECK(declared_tax>=0),
        preparer TEXT NOT NULL DEFAULT 'preparer', reviewer TEXT,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','posted','reversed')),
        revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS receipts(
        id TEXT PRIMARY KEY, batch TEXT NOT NULL REFERENCES batches(id),
        channel TEXT NOT NULL, merchant TEXT NOT NULL, booked_on TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK(amount>0)
    );
    CREATE INDEX IF NOT EXISTS ix_receipts ON receipts(batch,booked_on,id);
    CREATE TABLE IF NOT EXISTS invoices(
        id TEXT PRIMARY KEY, batch TEXT NOT NULL REFERENCES batches(id),
        issued_on TEXT NOT NULL, total INTEGER NOT NULL, tax INTEGER NOT NULL CHECK(tax BETWEEN 0 AND total),
        status TEXT NOT NULL CHECK(status IN ('active','replaced','void')),
        replaces TEXT UNIQUE REFERENCES invoices(id) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE INDEX IF NOT EXISTS ix_invoices ON invoices(batch,issued_on,id);
    CREATE UNIQUE INDEX IF NOT EXISTS one_active ON invoices(batch) WHERE status='active';
    CREATE TABLE IF NOT EXISTS submissions(
        batch TEXT REFERENCES batches(id), revision INTEGER NOT NULL,
        snapshot TEXT NOT NULL, PRIMARY KEY(batch,revision)
    );
    CREATE TABLE IF NOT EXISTS approvals(
        batch TEXT PRIMARY KEY, revision INTEGER NOT NULL, reviewer TEXT NOT NULL,
        FOREIGN KEY(batch,revision) REFERENCES submissions(batch,revision)
    );
    CREATE TABLE IF NOT EXISTS vouchers(
        id TEXT PRIMARY KEY, batch TEXT NOT NULL REFERENCES approvals(batch),
        month TEXT NOT NULL REFERENCES periods(month),
        booked_on TEXT NOT NULL CHECK(substr(booked_on,1,7)=month),
        receipt_id TEXT NOT NULL REFERENCES receipts(id),
        reversal INTEGER NOT NULL CHECK(reversal IN (0,1)), UNIQUE(receipt_id,reversal)
    );
    CREATE INDEX IF NOT EXISTS ix_vouchers ON vouchers(batch,reversal,booked_on,receipt_id);
    CREATE TABLE IF NOT EXISTS entries(
        voucher TEXT NOT NULL REFERENCES vouchers(id), account TEXT NOT NULL,
        debit INTEGER NOT NULL, credit INTEGER NOT NULL,
        CHECK((debit>0 AND credit=0) OR (credit>0 AND debit=0)),
        PRIMARY KEY(voucher,account)
    );
    CREATE TABLE IF NOT EXISTS audit(
        seq INTEGER PRIMARY KEY, at_utc TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        batch TEXT NOT NULL REFERENCES batches(id),
        actor TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_audit ON audit(batch,seq);
    CREATE TRIGGER IF NOT EXISTS audit_keep BEFORE DELETE ON audit
        BEGIN SELECT RAISE(ABORT,'审计日志不可删除'); END;
    CREATE TRIGGER IF NOT EXISTS audit_fixed BEFORE UPDATE ON audit
        BEGIN SELECT RAISE(ABORT,'审计日志不可修改'); END;
    """)
    with _transaction(db):
        if not db.execute("SELECT 1 FROM batches LIMIT 1").fetchone():
            _load(db, parse((SAMPLES / "seed.csv").read_text(encoding="utf-8")), "system")


def fee_cents(net, bps):
    """Round once per batch, half up to integer fen."""
    if type(net) is not int or type(bps) is not int or net < 0 or not 0 <= bps <= 10000:
        raise Rejected("净额或费率无效")
    return (net * bps + 5000) // 10000


def _audit(db, batch, actor, outcome, reason=""):
    db.execute("INSERT INTO audit(batch,actor,outcome,reason) VALUES (?,?,?,?)",
               (batch, actor, outcome, reason))


def _validate_chain(invoices):
    """Each replaced invoice must have exactly one dated successor in this batch, without cycles."""
    by_id = {v["id"]: v for v in invoices}
    targets = set()
    for v in invoices:
        key = v["replaces"]
        if not key:
            continue
        old = by_id.get(key)
        if not old or old["status"] != "replaced" or old["issued_on"] > v["issued_on"]:
            raise Rejected("被更正发票必须属于同一批次，状态和日期需与新票一致")
        targets.add(key)
        seen = {v["id"]}
        while key:
            if key in seen or key not in by_id:
                raise Rejected("发票更正链循环或缺少原票")
            seen.add(key)
            key = by_id[key]["replaces"]
    if targets != {v["id"] for v in invoices if v["status"] == "replaced"}:
        raise Rejected("已替代发票缺少后续单据")
    return targets


def _load(db, groups, actor):
    changed = []
    for batch, docs in groups.items():
        existing = db.execute("SELECT * FROM batches WHERE id=?", (batch,)).fetchone()
        if not existing and not any(kind == "batch" for kind, _ in docs):
            raise Rejected("新批次缺少批次行")
        inserted = []
        if existing and existing["status"] == "draft":
            # A single supplement may contain B replacing A and C replacing B,
            # in either order. Retire existing predecessors before inserting
            # the final active invoice. _batch validates the entire chain below
            # while the import transaction can still roll everything back.
            db.executemany("""UPDATE invoices SET status='replaced'
                              WHERE batch=? AND id=? AND status='active'""",
                           ((batch, row["replaces"]) for kind, row in docs
                            if kind == "invoice" and row["replaces"]))
        # Column names and table names come only from the parser's closed schema.
        for kind, row in sorted(docs, key=lambda item: item[0] != "batch"):
            table = {"batch": "batches", "invoice": "invoices", "receipt": "receipts"}[kind]
            previous = db.execute(f"SELECT * FROM {table} WHERE id=?", (row["id"],)).fetchone()
            if previous:
                changed_fields = {k for k, v in row.items() if previous[k] != v}
                # A historical file may still call an invoice active. Never reactivate it.
                historic = (kind == "invoice" and changed_fields == {"status"}
                            and previous["status"] == "replaced" and row["status"] == "active")
                if changed_fields and not historic:
                    raise Rejected("已存在的批次或单据不可覆盖")
                continue
            if db.execute("""SELECT 1 FROM batches WHERE id=? UNION ALL
                             SELECT 1 FROM invoices WHERE id=? UNION ALL
                             SELECT 1 FROM receipts WHERE id=?""", (row["id"],) * 3).fetchone():
                raise Rejected("编号已被其他单据使用")
            if existing and existing["status"] != "draft":
                raise Rejected("只能为草稿补充证据")
            if kind == "receipt":
                db.execute("INSERT OR IGNORE INTO periods(month) VALUES (?)", (row["booked_on"][:7],))
            columns = ",".join(row)
            params = ",".join("?" for _ in row)
            db.execute(f"INSERT INTO {table}({columns}) VALUES ({params})", tuple(row.values()))
            inserted.append(row["id"])
        if not inserted:
            continue
        item = _batch(db, batch)
        if len(item["receipts"]) > 32 or len(item["invoices"]) > 8:
            raise Rejected("每批最多 32 张回单、8 张发票")
        if item["expected"] <= 0:
            raise Rejected("扣费后应收须为正")
        if item["pending"] < 0:
            raise Rejected("匹配回单金额超过应收，请先核实重复回单")
        _audit(db, batch, actor, "imported", "导入 " + "、".join(inserted))
        changed.append(batch)
    if db.execute("SELECT COUNT(*) FROM batches").fetchone()[0] > 60:
        raise Rejected("演示账套最多支持 60 个批次")
    return changed


def import_csv(db, text, actor):
    """Atomic multi-batch import. An exact replay produces no writes or new audit events."""
    if actor != "preparer":
        raise Rejected("仅制单人可导入")
    groups = parse(text)
    try:
        with _transaction(db):
            return _load(db, groups, actor)
    except sqlite3.IntegrityError:
        raise Rejected("发票引用无效或同一批次有多张有效票") from None


def _batch(db, batch):
    raw = db.execute("SELECT * FROM batches WHERE id=?", (batch,)).fetchone()
    if not raw:
        raise Rejected("批次不存在")
    b = dict(raw)
    b["net"] = b["paid"] - b["refunded"]
    b["fee"] = fee_cents(b["net"], b["fee_bps"])
    b["expected"] = b["net"] - b["fee"]
    b["receipts"] = []
    for row in db.execute("""SELECT id,booked_on,amount,merchant,channel FROM receipts
                             WHERE batch=? ORDER BY booked_on,id""", (batch,)):
        reason = ""
        if row["merchant"] != b["merchant"] or row["channel"] != b["channel"]:
            reason = "回单的商户或渠道不匹配"
        elif row["booked_on"] < b["date"]:
            reason = "回单日期早于结算日"
        b["receipts"].append(dict(row, eligible=not reason, reason=reason))
    b["received"] = sum(r["amount"] for r in b["receipts"] if r["eligible"])
    b["pending"] = b["expected"] - b["received"]
    b["invoices"] = [dict(row) for row in db.execute("""
        SELECT id,issued_on,total,tax,status,replaces FROM invoices
        WHERE batch=? ORDER BY issued_on,id""", (batch,))]
    replaced = _validate_chain(b["invoices"])
    b["invoice_tax"] = 0
    for inv in b["invoices"]:
        reason = ""
        if inv["status"] != "active" or inv["id"] in replaced:
            reason = "手续费发票已被替代" if inv["status"] == "replaced" else "手续费发票已作废"
        else:
            b["invoice_tax"] = inv["tax"]
            if inv["total"] != b["fee"]:
                reason = "手续费票据价税合计与手续费不一致"
            elif inv["issued_on"] < b["date"]:
                reason = "开票日期早于结算日"
        inv.update(eligible=not reason, reason=reason)
    b["tax_diff"] = b["invoice_tax"] - b["declared_tax"]

    b["selected_receipts"], b["selected_invoice"] = [], None
    if b["status"] != "draft":
        snapshot = _snapshot(db, b)
        b["selected_receipts"] = [v["id"] for v in snapshot["receipts"]]
        if snapshot["invoice"]:
            b["selected_invoice"] = snapshot["invoice"]["id"]
    b["vouchers"] = []
    for v in db.execute("""SELECT id,booked_on,receipt_id,reversal FROM vouchers
                           WHERE batch=? ORDER BY reversal,booked_on,receipt_id""", (batch,)):
        lines = [dict(row) for row in db.execute(
            "SELECT account,debit,credit FROM entries WHERE voucher=? ORDER BY rowid", (v["id"],))]
        b["vouchers"].append(dict(v, reversal=bool(v["reversal"]), lines=lines))
    # Limit API payload, never truncate the actual audit log.
    b["audit"] = [dict(row) for row in db.execute("""
        SELECT at_utc,actor,outcome,reason FROM audit WHERE batch=? ORDER BY seq DESC LIMIT 100
    """, (batch,))][::-1]
    return b


def _snapshot(db, b):
    return json.loads(db.execute(
        "SELECT snapshot FROM submissions WHERE batch=? AND revision=?",
        (b["id"], b["revision"])).fetchone()[0])


def get_batch(db, batch_id):
    with _transaction(db, write=False):
        return _batch(db, batch_id)


def list_batches(db):
    with _transaction(db, write=False):
        return [_batch(db, row[0]) for row in db.execute("SELECT id FROM batches ORDER BY rowid")]


def _open_period(db, day):
    row = db.execute("SELECT locked FROM periods WHERE month=?", (day[:7],)).fetchone()
    if not row or row["locked"]:
        raise Rejected("账期未开放，需人工处理")


def _plan(db, b, receipt_ids, invoice_id):
    """Validate the entire selection and return a deterministic, duplicate-free snapshot."""
    if (not isinstance(receipt_ids, list) or not 1 <= len(receipt_ids) <= 32
            or not all(isinstance(key, str) for key in receipt_ids)
            or len(set(receipt_ids)) != len(receipt_ids)):
        raise Rejected("请选择不重复的回单")
    chosen = [r for r in b["receipts"] if r["id"] in receipt_ids]
    if len(chosen) != len(receipt_ids):
        raise Rejected("回单不存在或所属批次不符")
    for r in chosen:
        if not r["eligible"]:
            raise Rejected(r["reason"])
        _open_period(db, r["booked_on"])
    if sum(r["amount"] for r in chosen) != b["expected"]:
        raise Rejected("到账与手续费之和不等于订单净额，部分到账先挂待查")
    invoice = None
    if invoice_id is not None:
        invoice = next((v for v in b["invoices"] if v["id"] == invoice_id), None)
        if not invoice:
            raise Rejected("发票不存在或所属批次不符")
        if not invoice["eligible"]:
            raise Rejected(invoice["reason"])
    elif b["fee"] or any(v["status"] == "active" and v["total"] for v in b["invoices"]):
        raise Rejected("需核对本批手续费发票")
    snapshot = {k: b[k] for k in ("id", "date", "merchant", "channel", "paid", "refunded",
                                   "fee_bps", "fee", "rule_version", "declared_tax")}
    return dict(snapshot, receipts=chosen, invoice=invoice)


def _voucher(db, batch, receipt_id, day, lines, reversal=False):
    _open_period(db, day)
    key = ("R-" if reversal else "V-") + receipt_id
    db.execute("INSERT INTO vouchers VALUES (?,?,?,?,?,?)",
               (key, batch, day[:7], day, receipt_id, int(reversal)))
    db.executemany("INSERT INTO entries VALUES (?,?,?,?)", [(key, *line) for line in lines])
    totals = db.execute("SELECT SUM(debit), SUM(credit) FROM entries WHERE voucher=?", (key,)).fetchone()
    if not totals[0] or totals[0] != totals[1]:
        raise RuntimeError("凭证借贷不平，撤销整批写入")


def _change(db, batch, actor, role, action, revision=None):
    try:
        with _transaction(db):
            if actor != role:
                raise Rejected("仅制单人可提交" if role == "preparer" else "仅独立复核人可操作")
            b = _batch(db, batch)
            if role == "reviewer" and actor == b["preparer"]:
                raise Rejected("禁止制单人自行复核")
            if revision is not None and (type(revision) is not int or revision != b["revision"]):
                raise Rejected("送审版本已过期，请刷新核对")
            outcome, reason = action(b)
            _audit(db, batch, actor, outcome, reason)
            return outcome
    except Rejected as exc:
        # Business refusals survive rollback. Storage errors never leave partial writes.
        if actor in ("preparer", "reviewer") and db.execute(
                "SELECT 1 FROM batches WHERE id=?", (batch,)).fetchone():
            _audit(db, batch, actor, "rejected", str(exc))
        raise


def _bind_task(db, b, task_id, receipt_ids, invoice_id, revision):
    if task_id is not None:
        from .copilot import bind_submission
        bind_submission(db, b, task_id, receipt_ids, invoice_id, revision)


def submit(db, batch_id, receipt_ids, invoice_id, actor, revision, *, task_id=None, observed=None):
    def prepare(b):
        # An accepted submission increments the draft revision. Only retries
        # of that exact submission can use its former revision until rejection.
        expected = b["revision"] if b["status"] == "draft" else b["revision"] - 1
        if type(revision) is not int or revision != expected:
            raise Rejected("草稿版本已过期，请刷新核对")
        if b["status"] != "draft":
            # A linked task has advanced to v3. Exact retries must match the
            # pre-submit observation, not the task version after submission.
            original = _snapshot(db, b)
            if (b["status"] != "reversed" and isinstance(receipt_ids, list)
                    and all(isinstance(x, str) for x in receipt_ids)
                    and sorted(receipt_ids) == sorted(b["selected_receipts"])
                    and invoice_id == b["selected_invoice"]
                    and task_id == original.get("task_id")
                    and (observed is None or observed == original.get("observed"))):
                _bind_task(db, b, task_id, receipt_ids, invoice_id, revision)
                return "duplicate", "重复提交"
            raise Rejected("当前批次不可更换证据")
        # Standalone ledger books have no suggestion tables. For upgraded
        # books an older client must not silently displace a newer decision.
        if observed is not None or db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='copilot_tasks'").fetchone():
            from .copilot import check_observed
            check_observed(db, b, task_id, observed)
        item = _plan(db, b, receipt_ids, invoice_id)
        if observed is not None:
            item["observed"] = observed
        if task_id is not None:
            item["task_id"] = task_id
        db.execute("INSERT INTO submissions VALUES (?,?,?)",
                   (batch_id, b["revision"] + 1, json.dumps(item, ensure_ascii=False)))
        _bind_task(db, b, task_id, receipt_ids, invoice_id, revision)
        db.execute("""UPDATE batches SET status='submitted',revision=revision+1,preparer=?
                      WHERE id=?""", (actor, batch_id))
        note = "、".join(receipt_ids + ([invoice_id] if invoice_id else []))
        return "submitted", note + (f" · 任务 {task_id}" if task_id else "")
    return _change(db, batch_id, actor, "preparer", prepare)


def review(db, batch_id, actor, revision=None):
    def approve(b):
        if b["status"] == "posted":
            return "duplicate", "重复复核"
        if b["status"] != "submitted":
            raise Rejected("请先由制单人提交待复核批次")
        item = _plan(db, b, b["selected_receipts"], b["selected_invoice"])
        original = _snapshot(db, b)
        task_id = original.pop("task_id", None)
        original.pop("observed", None)
        if item != original:
            raise Rejected("凭据或规则发生变化，请退回重新制单")
        _bind_task(db, b, task_id, b["selected_receipts"], b["selected_invoice"], b["revision"] - 1)
        db.execute("INSERT INTO approvals VALUES (?,?,?)", (batch_id, b["revision"], actor))
        for i, receipt in enumerate(item["receipts"]):
            amount = receipt["amount"]
            fee = b["fee"] if i == 0 else 0
            lines = [(BANK, amount, 0)]
            if fee:
                lines.append((FEE, fee, 0))
            lines.append((CLEARING, 0, amount + fee))
            _voucher(db, batch_id, receipt["id"], receipt["booked_on"], lines)
        db.execute("UPDATE batches SET status='posted',reviewer=? WHERE id=?", (actor, batch_id))
        return "posted", "清算款已结清" + ("，税额差异待核查" if b["tax_diff"] else "")
    return _change(db, batch_id, actor, "reviewer", approve, revision)


def clean_reason(text):
    if (not isinstance(text, str) or not text.strip() or len(text) > 160
            or not text.isprintable()):
        raise Rejected("处理原因须为 1 至 160 个可见字符，请勿换行")
    if sensitive_input(text):
        raise Rejected("处理原因含疑似敏感信息，请只使用合成数据")
    return text.strip()


def reject(db, batch_id, actor, reason, revision=None):
    def send_back(b):
        if b["status"] != "submitted":
            raise Rejected("仅待复核批次可退回")
        note = clean_reason(reason)
        db.execute("UPDATE batches SET status='draft' WHERE id=?", (batch_id,))
        return "draft", note
    return _change(db, batch_id, actor, "reviewer", send_back, revision)


def reverse(db, batch_id, actor, reason, revision=None):
    """Append compensating vouchers in the original periods only if all remain open."""
    def compensate(b):
        note = clean_reason(reason)
        if b["status"] == "reversed":
            return "duplicate", "重复冲正"
        if b["status"] != "posted":
            raise Rejected("仅已入账批次可冲正")
        for v in b["vouchers"]:
            lines = [(x["account"], x["credit"], x["debit"]) for x in v["lines"]]
            _voucher(db, batch_id, v["receipt_id"], v["booked_on"], lines, reversal=True)
        db.execute("UPDATE batches SET status='reversed' WHERE id=?", (batch_id,))
        return "reversed", note
    return _change(db, batch_id, actor, "reviewer", compensate, revision)
