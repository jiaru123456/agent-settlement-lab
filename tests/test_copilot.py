"""Synthetic, temporary-book checks for checkpoints, handoff and feedback."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import os
from pathlib import Path
import secrets
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from lab import ledger
from server import Settings, create_app


BOOK = "/api/batches/RL-0531/"
TASK = BOOK + "copilot"
OTHER = "/api/batches/RL-0603/"
SELECTION = {"receipt_ids": ["BK-0531-01", "BK-0601-02"], "invoice_id": "FP-531-B", "revision": 0}
NOTE = {"category": "receipt", "reason": "另核对同额回单归属"}


class CopilotTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, RL_AGENT="rules"))
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "book.db"
        self.settings = Settings(path, {role: secrets.token_urlsafe(20) for role in ("preparer", "reviewer")})
        self.open()

    def open(self):
        self.web = self.enterContext(TestClient(create_app(self.settings), base_url="http://127.0.0.1:8765"))
        self.p, self.r = [self.login(role) for role in ("preparer", "reviewer")]

    def login(self, role):
        data = {"username": role, "password": self.settings.passwords[role]}
        return {"Authorization": "Bearer " + self.web.post("/api/login", json=data).json()["token"]}

    def post(self, path, body, actor=None, code=200):
        result = self.web.post(path, json=body, headers=actor or self.p)
        self.assertEqual(result.status_code, code, result.text[:240])
        return result.json()

    def get(self, path):
        result = self.web.get(path, headers=self.r)
        self.assertEqual(result.status_code, 200)
        return result.json()

    def report(self, path=BOOK, day="2026-06-01", actor=None, question="生成对账报告"):
        answer = self.post(path + "ask", {"question": question, "as_of": day}, actor)
        return {"action": "propose", "investigation_id": answer["investigation_id"]}

    def start(self):
        revision = self.book()["revision"]
        return self.post(TASK, {**self.report(), "revision": revision})["history"][0]

    def decide(self, task, action="accept", **extras):
        body = {"task_id": task["id"], "version": task["version"], "action": action, **extras}
        return self.post(TASK, body)["history"][0]

    def book(self):
        return self.get("/api/batches")[0]

    def observed(self):
        data = self.get(TASK)
        task = data["history"][0] if data["history"] else {}
        return {"evidence_version": data["evidence_version"],
                "task_id": task.get("id"), "task_version": task.get("version")}

    def test_single_batch_snapshot_tracks_posting_and_reversal_without_revision_change(self):
        path = BOOK + "snapshot"
        self.assertEqual(self.web.get(path).status_code, 401)
        self.assertEqual(self.get(path), self.book())
        self.post(BOOK + "submit", {**SELECTION, "observed": self.observed()})
        self.post(BOOK + "review", {"revision": 1}, self.r)
        posted = self.get(path)
        self.assertEqual((posted["status"], len(posted["vouchers"])), ("posted", 2))
        self.post(BOOK + "reverse", {"revision": 1, "reason": "复查原始凭证"}, self.r)
        reversed_batch = self.get(path)
        self.assertEqual(reversed_batch, self.book())
        self.assertEqual(posted["revision"], reversed_batch["revision"])
        self.assertEqual(posted["evidence_version"], reversed_batch["evidence_version"])
        self.assertEqual(reversed_batch["status"], "reversed")
        self.assertEqual([v["reversal"] for v in reversed_batch["vouchers"]], [False, False, True, True])

    def test_old_window_cannot_propose_from_new_report_after_return(self):
        original = self.book()
        self.post(BOOK + "submit", SELECTION)
        self.post(BOOK + "reject", {"revision": 1, "reason": "核对更正票"}, self.r)
        self.assertEqual(original["evidence_version"], self.book()["evidence_version"])
        report = self.report()
        self.post(TASK, report, code=409)  # A legacy view cannot claim a returned revision.
        result = self.post(TASK, {**report, "revision": original["revision"]}, code=409)
        self.assertIn("刷新账套", result["detail"])
        self.assertEqual(self.get(TASK)["history"], [])
        self.assertNotIn("proposed", [a["outcome"] for a in self.book()["audit"]])
        self.assertEqual(self.post(TASK, {**report, "revision": 1})["history"][0]["revision"], 1)

    def test_manual_submit_must_notice_new_suggestion_and_changed_review_focus(self):
        empty = self.observed()
        first = self.start()
        waiting = self.observed()
        self.post(BOOK + "submit", {**SELECTION, "observed": empty}, code=409)
        self.decide(first, "reject", **NOTE)
        current = self.start()
        self.assertEqual(self.observed()["task_version"], waiting["task_version"])
        self.post(BOOK + "submit", {**SELECTION, "observed": waiting}, code=409)
        second = self.observed()
        ready = self.decide(current, "modify", **NOTE)
        fresh = self.observed()
        self.post(BOOK + "submit", SELECTION, code=409)  # Legacy manual form.
        for old in (empty, second, fresh):
            result = self.post(BOOK + "submit", {**SELECTION, "observed": old}, code=409)
            self.assertIn("刷新账套", result["detail"])
        self.assertEqual(self.book()["status"], "draft")
        self.assertEqual(self.get(TASK)["history"][0], ready)
        linked = {**SELECTION, "observed": fresh, "task_id": ready["id"]}
        self.post(BOOK + "submit", linked)
        self.post(BOOK + "submit", {**linked, "observed": second}, code=409)
        self.assertEqual(self.post(BOOK + "submit", linked)[0]["audit"][-1]["outcome"], "duplicate")
        self.post(BOOK + "review", {"revision": 1}, self.r)
        self.post(BOOK + "submit", linked)
        self.assertEqual(len(self.book()["vouchers"]), 2)
        self.assertEqual(self.get(TASK)["history"][0]["reason"], NOTE["reason"])

    def test_seen_waiting_or_returned_task_allows_manual_submission(self):
        self.start()
        manual = {**SELECTION, "observed": self.observed()}
        self.post(BOOK + "submit", manual)
        self.assertEqual(self.get(TASK)["history"][0]["status"], "stale")
        self.post(BOOK + "reject", {"revision": 1, "reason": "请复核"}, self.r)
        task = self.decide(self.start())
        linked = {**SELECTION, "revision": 1, "observed": self.observed(), "task_id": task["id"]}
        self.post(BOOK + "submit", linked)
        self.post(BOOK + "reject", {"revision": 2, "reason": "请重新制单"}, self.r)
        previous = self.observed()
        self.assertEqual(previous["task_version"], 3)
        self.post(BOOK + "submit", {**SELECTION, "revision": 2, "observed": previous})
        self.assertEqual(self.book()["revision"], 3)

    def test_submit_rechecks_document_version_even_if_selection_is_unchanged(self):
        self.decide(self.start())
        old = self.observed()
        header = (ledger.SAMPLES / "seed.csv").read_text().splitlines()[0]
        csv = header + "\nreceipt,RL-0531,BK-0601-03,2026-06-01,M-023,A,,,,,126000,,,\n"
        self.post("/api/import", {"csv": csv})
        self.post(BOOK + "submit", {**SELECTION, "observed": old}, code=409)
        self.assertEqual(self.book()["status"], "draft")
        self.post(BOOK + "submit", {**SELECTION, "observed": self.observed()})
        self.assertEqual(self.book()["status"], "submitted")

    def test_new_guards_are_strict_when_provided(self):
        report = self.report()
        for revision in (None, False, -1, 0.5, "0"):
            self.post(TASK, {**report, "revision": revision}, code=422)
        empty = self.observed()
        for bad in (None, {}, {"evidence_version": empty["evidence_version"]},
                    {**empty, "task_version": False}, {**empty, "task_version": 1},
                    {**empty, "task_id": "only-id"}, {**empty, "evidence_version": "invalid"}):
            self.post(BOOK + "submit", {**SELECTION, "observed": bad}, code=422)
        self.assertEqual(self.book()["status"], "draft")

    def test_pause_restart_modify_link_and_independent_review(self):
        waiting = self.start()
        self.assertEqual((waiting["status"], waiting["version"]), ("waiting", 1))
        self.assertEqual(waiting["receipt_ids"], SELECTION["receipt_ids"])
        self.assertEqual(waiting["invoice_id"], SELECTION["invoice_id"])
        self.assertNotIn("BK-0601-01", waiting["evidence"])
        self.assertEqual(self.book()["status"], "draft")
        self.web.close()
        self.open()
        self.assertEqual(self.get(TASK)["history"], [waiting])
        ready = self.decide(waiting, "modify", **NOTE)
        self.assertEqual((ready["status"], ready["version"], ready["reason"]), ("ready", 2, NOTE["reason"]))
        self.assertEqual(ready, self.decide(waiting, "modify", **NOTE))
        self.assertEqual(self.book()["vouchers"], [])
        self.assertEqual(self.book()["status"], "draft")
        submission = {**SELECTION, "task_id": ready["id"]}
        self.post(BOOK + "submit", submission, self.r, 403)
        self.post(BOOK + "submit", submission)
        self.post(BOOK + "submit", SELECTION, code=409)
        self.assertEqual(self.post(BOOK + "submit", submission)[0]["audit"][-1]["outcome"], "duplicate")
        submitted = self.get(TASK)["history"][0]
        self.assertEqual((submitted["status"], submitted["version"], submitted["submitted_revision"]),
                         ("submitted", 3, 1))
        self.assertEqual(submitted["investigation_id"], waiting["investigation_id"])
        self.post(BOOK + "review", {"revision": 1}, self.p, 403)
        self.assertEqual(self.book()["vouchers"], [])
        self.post(BOOK + "review", {"revision": 1}, self.r)
        self.assertEqual(len(self.book()["vouchers"]), 2)
        audit = [a["outcome"] for a in self.book()["audit"]]
        for event in ("proposed", "modified", "submitted", "posted"):
            self.assertEqual(audit.count(event), 1)
        self.assertEqual(self.get("/api/copilot")["history"], [submitted])

    def test_only_current_complete_report_by_preparer_can_propose(self):
        for path in (TASK, "/api/copilot", "/api/feedback"):
            self.assertEqual(self.web.get(path).status_code, 401)
        for report in (self.report(day="2026-05-31"), self.report(day="2026-06-02"),
                       self.report(actor=self.r), self.report(question="直接入账"),
                       self.report(question="手续费怎么算？"), self.report(OTHER, "2026-06-03")):
            self.post(TASK, report, code=409)
        pending = "/api/batches/RL-0604/"
        self.post(pending + "copilot", self.report(pending, "2026-06-04"), code=409)
        report = self.report()
        self.post(TASK, report, self.r, 403)
        self.post(TASK, {**report, "receipt_ids": []}, code=422)
        self.assertEqual(self.get("/api/copilot"), {"history": []})
        self.post(TASK, report)
        self.post(TASK, self.report(), code=409)
        self.assertEqual(len(self.get(TASK)["history"]), 1)

    def test_contract_rejects_bad_actions_private_notes_and_tampering(self):
        task = self.start()
        action = {"action": "modify", "task_id": task["id"], "version": 1}
        self.post(TASK, {**action, **NOTE}, self.r, 403)
        self.post(OTHER + "copilot", {**action, **NOTE}, code=409)
        self.post(TASK, {**action, **NOTE, "version": 2}, code=409)
        for extra in ({}, {"version": False, **NOTE}, {"amount": 0, **NOTE}, {"action": "accept", **NOTE},
                      {"category": "extra", "reason": "不匹配"}, {"action": "approve"},
                      {"reason": "demo@example.invalid", "category": "other"},
                      {"reason": "第一行\n第二行", "category": "receipt"}):
            response = self.post(TASK, {**action, **extra}, code=422)
            self.assertNotIn("demo@", str(response))
        self.assertEqual(self.get(TASK)["history"], [task])
        self.assertNotIn("demo@", str(self.book()["audit"]))
        self.post(BOOK + "submit", {**SELECTION, "task_id": task["id"]}, code=409)
        with closing(ledger.connect(self.settings.path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM submissions").fetchone()[0], 0)
        self.assertEqual(self.book()["status"], "draft")

    def test_feedback_requires_reviewer_and_contains_no_free_text(self):
        rejected = self.start()
        self.decide(rejected, "reject", **NOTE)
        self.assertEqual(self.decide(rejected, "reject", **NOTE)["status"], "rejected")
        self.post(TASK, {"action": "propose", "investigation_id": rejected["investigation_id"]}, code=409)
        self.post(BOOK + "submit", {**SELECTION, "task_id": rejected["id"]}, code=409)
        data = {"task_id": rejected["id"]}
        self.post("/api/feedback", data, self.p, 403)
        self.post("/api/feedback", {**data, **NOTE}, self.r, 422)
        cases = self.post("/api/feedback", data, self.r)
        self.assertEqual(cases, self.post("/api/feedback", data, self.r))
        self.assertEqual(len(cases["cases"]), 1)
        self.assertEqual(set(cases["cases"][0]), {"task_id", "category", "confirmed_at"})
        self.assertEqual(cases["cases"][0]["category"], "receipt")
        self.assertNotIn(NOTE["reason"], str(cases))
        new = self.start()
        self.post("/api/feedback", {"task_id": new["id"]}, self.r, 409)
        self.decide(new)
        self.post("/api/feedback", {"task_id": new["id"]}, self.r, 409)
        self.assertEqual(self.get("/api/feedback"), cases)
        self.assertEqual([t["status"] for t in self.get(TASK)["history"]], ["ready", "rejected"])

    def test_concurrent_resumption_cannot_overwrite_decision(self):
        request = self.report()
        with ThreadPoolExecutor(4) as pool:
            tasks = list(pool.map(lambda _: self.post(TASK, request)["history"][0], range(4)))
        self.assertEqual(len({t["id"] for t in tasks}), 1)
        body = {"action": "accept", "task_id": tasks[0]["id"], "version": 1}
        conflict = {**body, "action": "reject", **NOTE}
        with ThreadPoolExecutor(4) as pool:
            responses = list(pool.map(lambda data: self.web.post(TASK, json=data, headers=self.p).status_code,
                                      (body, conflict, body, conflict)))
        self.assertIn(responses, ([200, 409, 200, 409], [409, 200, 409, 200]))
        self.assertEqual(len(self.get(TASK)["history"]), 1)
        self.assertEqual(len(self.book()["audit"]), 3)
        self.assertEqual(self.book()["status"], "draft")

    def test_other_merchant_receipt_stales_task_even_with_unchanged_selection(self):
        task = self.start()
        before = self.get(TASK)
        self.assertEqual(before["audit"][-1]["outcome"], "proposed")
        header = (ledger.SAMPLES / "seed.csv").read_text().splitlines()[0]
        csv = header + "\nreceipt,RL-0531,BK-0601-03,2026-06-01,M-023,A,,,,,126000,,,\n"
        self.post("/api/import", {"csv": csv})
        after = self.get(TASK)
        self.assertEqual(before["revision"], after["revision"])
        self.assertNotEqual(before["evidence_version"], after["evidence_version"])
        self.assertEqual(after["history"][0]["status"], "stale")
        self.post(TASK, {"action": "accept", "task_id": task["id"], "version": task["version"]}, code=409)
        self.assertEqual(self.start()["receipt_ids"], task["receipt_ids"])

    def test_same_day_replacement_invalidates_report_and_ready_plan(self):
        old = self.report()
        ready = self.decide(self.start())
        header = (ledger.SAMPLES / "seed.csv").read_text().splitlines()[0]
        csv = header + "\ninvoice,RL-0531,FP-531-C,2026-06-01,,,,,,,64000,3623,active,FP-531-B\n"
        self.post("/api/import", {"csv": csv})
        self.assertEqual(self.get(TASK)["history"][0]["status"], "stale")
        self.post(TASK, old, code=409)
        selection = {**SELECTION, "invoice_id": "FP-531-C"}
        self.post(BOOK + "submit", {**selection, "task_id": ready["id"]}, code=409)
        self.assertEqual(self.book()["status"], "draft")
        self.assertEqual(self.start()["invoice_id"], "FP-531-C")

    def test_manual_submission_is_not_retroactively_linked(self):
        waiting = self.start()
        self.post(BOOK + "submit", SELECTION, code=409)
        self.post(BOOK + "submit", {**SELECTION, "observed": self.observed()})
        self.post(BOOK + "submit", {**SELECTION, "task_id": waiting["id"]}, code=409)
        self.assertEqual(self.get(TASK)["history"][0]["status"], "stale")
        submitted_report = self.report()
        self.post(BOOK + "reject", {"revision": 1, "reason": "核实归属"}, self.r)
        self.post(TASK, submitted_report, code=409)
        self.post(BOOK + "submit", {**SELECTION, "revision": 1, "task_id": waiting["id"]}, code=409)
        fresh = self.start()
        self.assertEqual(fresh["revision"], 1)
        self.decide(fresh)
        linked = {**SELECTION, "revision": 1, "task_id": fresh["id"]}
        self.post(BOOK + "submit", linked)
        self.post(BOOK + "reject", {"revision": 2, "reason": "复核更正票"}, self.r)
        previous = self.get(TASK)["history"][0]
        self.assertEqual((previous["status"], previous["submitted_revision"]), ("submitted", 2))
        self.post(BOOK + "submit", {**linked, "revision": 2}, code=409)
        self.assertEqual(self.book()["status"], "draft")

    def test_zero_fee_report_and_legacy_records(self):
        task = self.post(OTHER + "copilot", self.report(OTHER, "2026-06-03"))["history"][0]
        self.assertIsNone(task["invoice_id"])
        with closing(ledger.connect(self.settings.path)) as db:
            db.execute("""INSERT INTO investigations(id,batch,actor,as_of,mode,evidence,tools,traces)
                VALUES('old','RL-0531','preparer','2026-06-01','rules','[]','[]','[]')""")
        self.post(TASK, {"action": "propose", "investigation_id": "old"}, code=409)
        record = self.get("/api/investigations")[0]
        self.assertEqual(record["id"], "old")
        self.assertNotIn("evidence_version", record)
        self.assertNotIn("生成对账报告", str(self.get("/api/copilot")))
