"""Agent Settlement Lab API and built workbench. Run with python server.py."""
import datetime
import json
import logging
import os
import re
import secrets
import sqlite3
from contextlib import closing, contextmanager
from time import perf_counter
from typing import Annotated, Literal

import uvicorn
from fastapi import Body, Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

import agent
from lab import copilot, feedback, filings, ledger
from lab.copilot import evidence_version
from lab.period import build_periods
from runtime import ROOT, Runtime, Settings

log = logging.getLogger("uvicorn.error")
MAX_BODY = 512 * 1024


class Payload(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class Login(Payload):
    username: str = Field(max_length=32)
    password: str = Field(max_length=256)


class Upload(Payload):
    csv: str = Field(min_length=1, max_length=256_000)


DocId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$")]
EvidenceVersion = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
DraftRevision = Annotated[int, Field(ge=0, le=2**31-2)]


def non_null(value):
    # Legacy clients omit the guard. Never treat explicit null as a valid guard.
    if value is None:
        raise ValueError("版本信息不可为空")
    return value


class Observation(Payload):
    evidence_version: EvidenceVersion
    task_id: DocId | None
    task_version: int | None = Field(ge=1, le=3)

    @model_validator(mode="after")
    def check_pair(self):
        if (self.task_id is None) != (self.task_version is None):
            raise ValueError("任务编号与版本应同时提供")
        return self


class Evidence(Payload):
    revision: DraftRevision
    receipt_ids: list[DocId] = Field(min_length=1, max_length=100)
    invoice_id: DocId | None
    task_id: DocId | None = None
    observed: Annotated[Observation | None, AfterValidator(non_null)] = None


class Decision(Payload):
    revision: int = Field(ge=1, le=2**31-1)


Note = Annotated[str, Field(min_length=1, max_length=160), AfterValidator(ledger.clean_reason)]


class Reason(Decision):
    reason: Note


class Proposal(Payload):
    action: Literal["propose"]
    investigation_id: DocId
    # A pre-versioned request can only refer to the original draft.
    revision: DraftRevision = 0


class Accept(Payload):
    action: Literal["accept"]
    task_id: DocId
    version: int = Field(ge=1, le=2**31-1)


class Feedback(Payload):
    action: Literal["modify", "reject"]
    task_id: DocId
    version: int = Field(ge=1, le=2**31-1)
    category: Literal["receipt", "invoice", "amount", "other"]
    reason: Note


CopilotAction = Annotated[Proposal | Accept | Feedback, Body(discriminator="action")]


class FilingAction(Payload):
    action: Literal["draft", "submit", "reject", "approve"]
    version: int = Field(ge=0, le=2**31-1)
    invoice_id: DocId
    reason: Literal["evidence", "amount"] | None = None


class Investigation(Payload):
    as_of: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    question: str = Field(pattern=r"\S", min_length=1, max_length=400)
    evidence_version: EvidenceVersion | None = None


def check_evidence(batch, version):
    if version is not None and version != evidence_version(batch):
        raise HTTPException(409, "批次单据已变更，请刷新账套后重新调查。")


def unique_fields(pairs):
    values = dict(pairs)
    if len(values) != len(pairs):
        raise ValueError("duplicate field")
    return values


async def validate_http(request):
    host = request.headers.get("host", "")
    if not re.fullmatch(r"(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?", host):
        raise HTTPException(403, "只允许本地访问")
    if request.headers.get("origin") not in (None, f"{request.url.scheme}://{host}"):
        raise HTTPException(403, "拒绝跨站请求")
    if request.method != "POST":
        return
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise HTTPException(415, "请使用 JSON")
    length = request.headers.get("content-length", "")
    if not length.isdecimal() or len(length) > 8 or int(length) > MAX_BODY or "transfer-encoding" in request.headers:
        raise HTTPException(413, "缺少有效长度或超过 512 KiB 限制")
    try:
        body = await request.body()
        if len(body) != int(length):
            raise ValueError()
        parsed = json.loads(body.decode("utf-8"), object_pairs_hook=unique_fields)
        # Reject isolated surrogate code points that cannot be stored as UTF-8.
        json.dumps(parsed, ensure_ascii=False, allow_nan=False).encode()
    except (ValueError, RecursionError):
        raise HTTPException(400, "JSON 格式、编码或字段重复") from None


def init_database(settings):
    settings.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        settings.path.touch(mode=0o600, exist_ok=False)
    except FileExistsError:
        if settings.path.is_symlink() or not settings.path.is_file():
            raise ValueError("账套路径须为普通文件")
    with closing(ledger.connect(settings.path)) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE IF NOT EXISTS auth_scope (id INTEGER PRIMARY KEY, demo INTEGER NOT NULL)")
        db.execute("INSERT OR IGNORE INTO auth_scope VALUES(1,?)", (int(settings.demo),))
        if db.execute("SELECT demo FROM auth_scope WHERE id=1").fetchone()[0] != settings.demo:
            raise ValueError("演示账套和口令账套必须使用独立的数据库文件")
        ledger.seed(db)
        filings.init(db)
        db.execute("""CREATE TABLE IF NOT EXISTS investigations(
            id TEXT PRIMARY KEY, at_utc TEXT DEFAULT CURRENT_TIMESTAMP,
            batch TEXT NOT NULL, actor TEXT NOT NULL, as_of TEXT NOT NULL,
            mode TEXT NOT NULL, elapsed_ms REAL, tokens INTEGER, cost REAL,
            evidence TEXT NOT NULL, tools TEXT NOT NULL, traces TEXT NOT NULL)""")
        copilot.init(db)
        feedback.init(db)


def create_app(settings=None):
    settings = settings or Settings.load()
    if settings.demo and agent.mode() == "live":
        raise ValueError("开启真实模型前须启用独立口令")
    init_database(settings)
    state = Runtime(settings)
    app = FastAPI(title="出行结算实验室 · Agent Settlement Lab", version="0.5.1", docs_url=None, redoc_url=None)

    @contextmanager
    def connection(snapshot=False):
        with closing(ledger.connect(settings.path)) as db:
            if snapshot:
                db.execute("BEGIN")
            yield db

    @app.middleware("http")
    async def boundary(request: Request, call_next):
        started = perf_counter()
        rid = secrets.token_hex(8)
        request.state.rid = rid
        try:
            if settings.demo and (not request.client or
                                  request.client.host not in ("127.0.0.1", "::1", "testclient")):
                raise HTTPException(403, "免口令演示仅接受回环地址")
            await validate_http(request)
            response = await call_next(request)
        except HTTPException as err:
            response = JSONResponse({"detail": err.detail}, status_code=err.status_code)
        except Exception as err:
            # No request text, credential, query string, SQL or business data in logs.
            log.error(json.dumps(dict(event="request_failed", id=rid, kind=type(err).__name__)))
            response = JSONResponse({"detail": f"请求未完成，请刷新确认状态。追踪号 {rid}"}, status_code=500)
        response.headers.update({"X-Request-ID": rid, "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"})
        if request.url.path.startswith("/api/"):
            ms = (perf_counter() - started) * 1000
            state.observe(ms, response.status_code, rid)
            route = getattr(request.scope.get("route"), "path", "unmatched")
            log.info(json.dumps(dict(event="api", id=rid, route=route,
                                     status=response.status_code, ms=round(ms, 2))))
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return JSONResponse({"detail": "请求字段、长度或数据类型有误"}, status_code=422)

    @app.exception_handler(ledger.Rejected)
    async def rejected(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=409)

    @app.exception_handler(sqlite3.OperationalError)
    async def unavailable(request, exc):
        return JSONResponse({"detail": "账库暂不可用，请稍后刷新确认再重试"}, status_code=503)

    def user(request: Request):
        return state.identify(request)

    def require(role):
        def checked(actor=Depends(user)):
            if role != actor:
                raise HTTPException(403, "当前身份无权执行该操作")
            return actor
        return Depends(checked)

    def versioned(batch):
        batch["evidence_version"] = evidence_version(batch)
        return batch

    def snapshot():
        with connection() as db:
            return [versioned(batch) for batch in ledger.list_batches(db)]

    @app.get("/healthz")
    def health():
        with connection(True) as db:
            db.execute("SELECT 1 FROM auth_scope").fetchone()
        return {"status": "ok"}

    @app.get("/api/config")
    def config():
        return dict(demo=settings.demo, agent=agent.mode())

    @app.post("/api/login")
    def login(body: Login):
        return state.login(body.username, body.password)

    @app.post("/api/logout")
    def logout(request: Request):
        state.identify(request, logout=True)
        return {"ok": True}

    @app.get("/api/metrics")
    def metrics(actor=Depends(user)):
        return state.metrics()

    @app.get("/api/investigations")
    def investigations(actor=Depends(user)):
        with connection(True) as db:
            rows = db.execute("SELECT * FROM investigations ORDER BY rowid DESC LIMIT 50")
            return [{**dict(row), **{k: json.loads(row[k]) for k in ("evidence", "tools", "traces")}}
                    for row in rows]

    feedback.register(app, connection, user, require)

    @app.get("/api/copilot")
    def copilot_all(actor=Depends(user)):
        with connection(True) as db:
            return copilot.history(db)

    @app.get("/api/batches/{batch_id}/copilot")
    def copilot_history(batch_id: DocId, actor=Depends(user)):
        with connection(True) as db:
            return copilot.history(db, batch_id)

    @app.post("/api/batches/{batch_id}/copilot")
    def copilot_action(batch_id: DocId, body: CopilotAction, actor=require("preparer")):
        with connection() as db:
            return copilot.apply(db, batch_id, actor, **body.model_dump())

    @app.get("/api/batches")
    def batches(actor=Depends(user)):
        return snapshot()

    @app.get("/api/batches/{batch_id}/snapshot")
    def batch_snapshot(batch_id: DocId, actor=Depends(user)):
        with connection() as db:
            return versioned(ledger.get_batch(db, batch_id))

    @app.get("/api/periods")
    def periods(actor=Depends(user)):
        return {"periods": build_periods(snapshot())}

    @app.get("/api/template")
    def template(actor=Depends(user)):
        return PlainTextResponse((ROOT/"samples/import.csv").read_text("utf-8"), media_type="text/csv")

    @app.get("/api/topup")
    def topup(actor=Depends(user)):
        return PlainTextResponse((ROOT/"samples/topup.csv").read_text("utf-8"), media_type="text/csv")

    @app.post("/api/import")
    def upload(body: Upload, actor=require("preparer")):
        with connection() as db:
            ledger.import_csv(db, body.csv, actor)
        return snapshot()

    @app.post("/api/batches/{batch_id}/submit")
    def submit(batch_id: DocId, body: Evidence, actor=require("preparer")):
        with connection() as db:
            ledger.submit(db, batch_id, body.receipt_ids, body.invoice_id, actor, body.revision,
                          task_id=body.task_id,
                          observed=body.observed.model_dump() if body.observed is not None else None)
        return snapshot()

    @app.post("/api/batches/{batch_id}/review")
    def review(batch_id: DocId, body: Decision, actor=require("reviewer")):
        with connection() as db:
            ledger.review(db, batch_id, actor, revision=body.revision)
        return snapshot()

    @app.post("/api/batches/{batch_id}/reject")
    def reject(batch_id: DocId, body: Reason, actor=require("reviewer")):
        with connection() as db:
            ledger.reject(db, batch_id, actor, body.reason, revision=body.revision)
        return snapshot()

    @app.post("/api/batches/{batch_id}/reverse")
    def reverse(batch_id: DocId, body: Reason, actor=require("reviewer")):
        with connection() as db:
            ledger.reverse(db, batch_id, actor, body.reason, revision=body.revision)
        return snapshot()

    @app.get("/api/batches/{batch_id}/filing")
    def filing_history(batch_id: DocId, actor=Depends(user)):
        with connection(True) as db:
            return filings.history(db, batch_id)

    @app.post("/api/batches/{batch_id}/filing")
    def filing_action(batch_id: DocId, body: FilingAction, actor=Depends(user)):
        if actor != filings.ROLES[body.action]:
            raise HTTPException(403, "当前身份无权执行该申报操作")
        if (body.action == "reject" and body.reason is None) or (
                body.action != "reject" and "reason" in body.model_fields_set):
            raise HTTPException(422, "仅退回时须选择原因")
        with connection() as db:
            return filings.apply(db, batch_id, actor, **body.model_dump())

    @app.post("/api/batches/{batch_id}/ask")
    def ask(batch_id: DocId, body: Investigation, request: Request, actor=Depends(user)):
        try:
            datetime.date.fromisoformat(body.as_of)
        except ValueError:
            raise HTTPException(422, "截止日期无效") from None
        with connection() as db:
            batch = ledger.get_batch(db, batch_id)
        check_evidence(batch, body.evidence_version)
        if settings.demo and agent.mode() == "live":
            raise HTTPException(403, "免口令演示不能接入真实上游")
        if body.as_of < batch["date"]:
            raise HTTPException(422, "截止日不能早于本批次")
        if not state.agent_slots.acquire(blocking=False):
            raise HTTPException(429, "调查任务繁忙，可先手工核查")
        try:
            # Only this batch crosses the boundary. No database handle, account or token.
            result = agent.investigate(batch, body.as_of, body.question)
        finally:
            state.agent_slots.release()
        # Do not hold a database lock during model calls. Recheck atomically
        # with recording the investigation in case a supplement arrived meanwhile.
        with connection() as db, db:
            db.execute("BEGIN IMMEDIATE")
            if body.evidence_version is not None:
                check_evidence(ledger.get_batch(db, batch_id), body.evidence_version)
            db.execute("""INSERT INTO investigations(id,batch,actor,as_of,mode,elapsed_ms,
                tokens,cost,evidence,tools,traces) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (request.state.rid, batch_id, actor, body.as_of, result["mode"],
                 result["elapsed_ms"], result["tokens"], result["cost"],
                 *(json.dumps(result[k]) for k in ("evidence", "tools", "traces"))))
            copilot.record_source(db, request.state.rid, batch)
        state.agent_result(result["mode"], request.state.rid)
        return {**result, "investigation_id": request.state.rid}

    dist = ROOT/"web/dist"
    if dist.is_dir():
        app.mount("/", StaticFiles(directory=dist, html=True), name="workbench")
    return app


if __name__ == "__main__":
    address = os.getenv("RL_BIND", "127.0.0.1")
    config = Settings.load()
    if address != "127.0.0.1" and config.demo:
        raise SystemExit("本地免口令演示仅允许绑定 127.0.0.1")
    uvicorn.run(create_app(config), host=address, port=int(os.getenv("RL_PORT", "8765")),
                access_log=False, proxy_headers=False)
