"""A reviewer can promote a feedback category to a synthetic regression fixture.

Keep the decision link in the local book only. No comments, real questions or
customer data are copied into the labelled prompts or sent for evaluation.
"""
from fastapi import Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import copilot


class Confirmation(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    task_id: str = Field(min_length=1, max_length=80)


def init(db):
    db.execute("""CREATE TABLE IF NOT EXISTS feedback_cases(
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES copilot_tasks(id),
        category TEXT NOT NULL CHECK(category IN ('receipt','invoice','amount','other')),
        confirmed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )""")


def cases(db):
    rows = db.execute("SELECT task_id,category,confirmed_at FROM feedback_cases ORDER BY rowid DESC")
    return {"cases": [dict(row) for row in rows]}


def snapshot(db):
    # The caller holds one read or write transaction through both queries.
    return {**copilot.history(db), **cases(db)}


def register(app, connection, user, require):
    @app.get("/api/feedback")
    def feedback(actor=Depends(user)):
        with connection(True) as db:
            return cases(db)

    @app.get("/api/feedback-snapshot")
    def feedback_snapshot(actor=Depends(user)):
        with connection(True) as db:
            return snapshot(db)

    def record(body, result):
        with connection() as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("""SELECT category FROM copilot_tasks
                WHERE id=? AND decision IN ('modify','reject')""", (body.task_id,)).fetchone()
            if not row or not row["category"]:
                raise HTTPException(409, "仅可确认修改或拒绝过的建议")
            db.execute("""INSERT INTO feedback_cases(task_id,category)
                          VALUES (?,?) ON CONFLICT(task_id) DO NOTHING""",
                       (body.task_id, row["category"]))
            return result(db)

    @app.post("/api/feedback")
    def confirm(body: Confirmation, actor=require("reviewer")):
        return record(body, cases)

    @app.post("/api/feedback-snapshot")
    def confirm_snapshot(body: Confirmation, actor=require("reviewer")):
        return record(body, snapshot)
