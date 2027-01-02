"""Human-gated plans for the single local book. No model call or posting authority."""
from hashlib import sha256
import json
import secrets

from . import ledger
from .intake import Rejected


def evidence_version(batch):
    # A supplement can change the evidence without advancing the submission revision.
    fields = ("id", "date", "merchant", "channel", "paid", "refunded", "fee_bps",
              "rule_version", "net", "fee", "expected", "declared_tax", "receipts", "invoices")
    data = json.dumps({k: batch[k] for k in fields}, sort_keys=True, separators=(",", ":"))
    return sha256(data.encode()).hexdigest()


def init(db):
    # Keep the old investigations API unchanged. Older runs have no source snapshot,
    # so they remain readable but can never be converted to an actionable plan.
    db.executescript("""
    CREATE TABLE IF NOT EXISTS investigation_sources(
        investigation_id TEXT PRIMARY KEY REFERENCES investigations(id),
        revision INTEGER NOT NULL, evidence_version TEXT NOT NULL, draft INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS copilot_tasks(
        id TEXT PRIMARY KEY,
        investigation_id TEXT UNIQUE NOT NULL REFERENCES investigation_sources(investigation_id),
        batch TEXT NOT NULL REFERENCES batches(id), revision INTEGER NOT NULL,
        evidence_version TEXT NOT NULL, receipt_ids TEXT NOT NULL, invoice_id TEXT REFERENCES invoices(id),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        decision TEXT CHECK(decision IN ('accept','modify','reject')),
        category TEXT CHECK(category IN ('receipt','invoice','amount','other')),
        reason TEXT, decided_at TEXT, submitted_revision INTEGER,
        UNIQUE(batch, submitted_revision),
        FOREIGN KEY(batch, submitted_revision) REFERENCES submissions(batch, revision),
        CHECK ((decision IS NULL) = (decided_at IS NULL)),
        CHECK ((category IS NULL) = (reason IS NULL)),
        CHECK ((decision IS NULL OR decision = 'accept') = (reason IS NULL)),
        CHECK (submitted_revision IS NULL OR (submitted_revision = revision + 1 AND
            decision IS NOT NULL AND decision IN ('accept','modify')))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_copilot_checkpoint
        ON copilot_tasks(batch,revision,evidence_version)
        WHERE submitted_revision IS NULL AND (decision IS NULL OR decision != 'reject');
    """)


def record_source(db, request_id, batch):
    db.execute("INSERT INTO investigation_sources VALUES (?,?,?,?)",
               (request_id, batch["revision"], evidence_version(batch), batch["status"] == "draft"))


def _current(batch, row):
    return (batch["status"] == "draft" and batch["revision"] == row["revision"]
            and evidence_version(batch) == row["evidence_version"])


def _version(row):
    if row["submitted_revision"] is not None:
        return 3
    return 2 if row["decision"] else 1


def history(db, batch_id=None):
    if batch_id is not None and not db.execute(
            "SELECT 1 FROM batches WHERE id=?", (batch_id,)).fetchone():
        raise Rejected("批次不存在")
    query = """SELECT t.*, i.as_of, i.mode, i.traces, i.evidence FROM copilot_tasks t
               JOIN investigations i ON i.id=t.investigation_id"""
    if batch_id is not None:
        query += " WHERE t.batch=?"
    tasks = []
    batches = {}
    for row in db.execute(query + " ORDER BY t.rowid DESC", () if batch_id is None else (batch_id,)):
        task = dict(row)
        submitted = row["submitted_revision"] is not None
        # Versions track the persisted transitions only. An invalidated plan still
        # preserves who decided what and which original investigation it came from.
        if submitted:
            status = "submitted"
        elif row["decision"] == "reject":
            status = "rejected"
        else:
            key = row["batch"]
            if key not in batches:
                batches[key] = ledger.get_batch(db, key)
            status = "ready" if row["decision"] else "waiting"
            if not _current(batches[key], row):
                status = "stale"
        del task["evidence_version"]
        for key in ("receipt_ids", "traces", "evidence"):
            task[key] = json.loads(task[key])
        task.update(status=status, version=_version(row))
        tasks.append(task)
    result = {"history": tasks}
    if batch_id is not None:
        # Plans and their audit timeline must come from the same read snapshot.
        current = batches.get(batch_id) or ledger.get_batch(db, batch_id)
        result.update(audit=current["audit"], revision=current["revision"],
                      status=current["status"], evidence_version=evidence_version(current))
    return result


def _propose(db, batch, actor, investigation_id, revision=0):
    # The report may have run *after* a return, against unchanged documents.
    # Validate the draft the caller actually saw before creating a checkpoint.
    if type(revision) is not int or batch["revision"] != revision:
        raise Rejected("草稿版本已变更，请刷新账套后重新调查")
    source = db.execute("""
        SELECT s.*, i.as_of, i.tools, i.evidence FROM investigations i
        JOIN investigation_sources s ON s.investigation_id=i.id
        WHERE i.id=? AND i.batch=? AND i.actor=?""",
        (investigation_id, batch["id"], actor)).fetchone()
    if not source or not source["draft"] or not _current(batch, source):
        raise Rejected("调查与当前批次、草稿版本或单据不符，请重新调查")
    receipts = [r["id"] for r in batch["receipts"] if r["eligible"]]
    latest = max([batch["date"]] + [r["booked_on"] for r in batch["receipts"]]
                 + [i["issued_on"] for i in batch["invoices"]])
    # The report cites all invoice versions, but only the valid one can be submitted.
    evidence = [batch["id"], *receipts, *(i["id"] for i in batch["invoices"])]
    if (source["as_of"] != latest or json.loads(source["evidence"]) != evidence or
            sorted(json.loads(source["tools"])) != ["check_invoice", "get_bill", "list_receipts"]):
        raise Rejected("请在最新日期生成完整对账报告后再申请建议")
    invoice = next((i["id"] for i in batch["invoices"] if i["eligible"]), None) if batch["fee"] else None
    ledger._plan(db, batch, receipts, invoice)
    previous = db.execute("""SELECT investigation_id,decision FROM copilot_tasks
        WHERE batch=? AND revision=? AND evidence_version=?
        AND (investigation_id=? OR decision IS NULL OR decision!='reject')""",
        (batch["id"], batch["revision"], source["evidence_version"], investigation_id)).fetchone()
    if previous:
        if previous["investigation_id"] == investigation_id and not previous["decision"]:
            return
        raise Rejected("该调查已处理或当前有待处理建议，请刷新核对")
    task_id = secrets.token_hex(12)
    db.execute("""INSERT INTO copilot_tasks
        (id,investigation_id,batch,revision,evidence_version,receipt_ids,invoice_id)
        VALUES (?,?,?,?,?,?,?)""", (task_id, investigation_id, batch["id"], batch["revision"],
                                   source["evidence_version"], json.dumps(receipts), invoice))
    ledger._audit(db, batch["id"], actor, "proposed", f"任务 {task_id} · 调查 {investigation_id}")


def _lookup(db, batch, task_id):
    row = db.execute("SELECT * FROM copilot_tasks WHERE batch=? AND id=?",
                     (batch["id"], task_id)).fetchone()
    if not row:
        raise Rejected("建议与批次不符")
    return row


def _decide(db, batch, actor, action, task_id, version, category=None, reason=None):
    task = _lookup(db, batch, task_id)
    if not _current(batch, task) or type(version) is not int or version != 1:
        raise Rejected("建议已过期，请刷新后核对")
    if action in ("modify", "reject") and category in ("receipt", "invoice", "amount", "other"):
        reason = ledger.clean_reason(reason)
    elif action != "accept" or category is not None or reason is not None:
        raise Rejected("请检查决定、核查类别和原因")
    if task["decision"] is not None:
        if (task["decision"], task["category"], task["reason"]) == (action, category, reason):
            return
        raise Rejected("建议已有决定，请刷新后核对")
    if action != "reject":
        # Resume from the immutable proposal only. Edits add a review focus,
        # never new amounts, invoice IDs or tool calls from the client.
        ledger._plan(db, batch, json.loads(task["receipt_ids"]), task["invoice_id"])
    db.execute("""UPDATE copilot_tasks SET decision=?,category=?,reason=?,
                  decided_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?""",
               (action, category, reason, task_id))
    outcome = {"accept": "accepted", "modify": "modified", "reject": "declined"}[action]
    ledger._audit(db, batch["id"], actor, outcome, f"任务 {task_id}")


def apply(db, batch_id, actor, *, action, **payload):
    if actor != "preparer":
        raise Rejected("仅制单人可处理建议")
    with ledger._transaction(db):
        batch = ledger.get_batch(db, batch_id)
        if action == "propose":
            _propose(db, batch, actor, **payload)
        else:
            _decide(db, batch, actor, action, **payload)
        return history(db, batch_id)


def check_observed(db, batch, task_id, observed):
    """Check the displayed snapshot under submit's write lock, before any insert."""
    if observed is not None and observed["evidence_version"] != evidence_version(batch):
        raise Rejected("批次单据已变更，请刷新账套后核对")
    # Match history[0] even for a rejected, returned or stale task. Task decisions
    # do not themselves increment the batch revision or change document IDs.
    row = db.execute("""SELECT id, revision, evidence_version, decision, submitted_revision
        FROM copilot_tasks WHERE batch=? ORDER BY rowid DESC LIMIT 1""", (batch["id"],)).fetchone()
    if observed is None:
        # A legacy manual request cannot acknowledge a live suggestion. A
        # linked request still goes through bind_submission in this transaction.
        if (not task_id and row and row["decision"] != "reject" and _current(batch, row)):
            raise Rejected("存在未核对的处理建议，请刷新账套后再提交")
        return
    latest = (row["id"], _version(row)) if row else (None, None)
    if latest != (observed["task_id"], observed["task_version"]):
        raise Rejected("处理建议或人工决定已变更，请刷新账套后核对")
    # Manual submission is still possible while an acknowledged task is waiting.
    if (row and row["decision"] in ("accept", "modify") and _current(batch, row)
            and task_id != row["id"]):
        raise Rejected("请刷新账套并随草稿提交已确认的建议与核查说明")


def bind_submission(db, batch, task_id, receipt_ids, invoice_id, revision):
    """Bind once in ledger.submit's transaction. On retries and reviews only verify."""
    task = _lookup(db, batch, task_id)
    if (task["decision"] not in ("accept", "modify")
            or sorted(json.loads(task["receipt_ids"])) != sorted(receipt_ids)
            or task["invoice_id"] != invoice_id or task["revision"] != revision
            or task["evidence_version"] != evidence_version(batch)):
        raise Rejected("建议未确认、已过期或送审单据与建议不符")
    if batch["status"] != "draft":
        if task["submitted_revision"] != revision + 1:
            raise Rejected("该送审版本未关联此建议")
        return
    if task["submitted_revision"] is not None:
        raise Rejected("该建议已送审")
    db.execute("UPDATE copilot_tasks SET submitted_revision=? WHERE id=?", (revision + 1, task_id))
