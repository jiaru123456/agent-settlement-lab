"""python -m lab.demo runs a local, disposable settlement with two actors."""

from contextlib import closing

from . import ledger


def run_demo():
    with closing(ledger.connect()) as db:
        ledger.seed(db)
        batch = ledger.BATCH
        checks = []
        for label, second, invoice in [
            ("同额异商户", "BK-0601-01", "FP-531-B"),
            ("失效发票", "BK-0601-02", "FP-531-A"),
            ("制单人送审", "BK-0601-02", "FP-531-B"),
        ]:
            try:
                outcome = ledger.submit(db, batch, ["BK-0531-01", second], invoice, "preparer", 0)
                reason = ""
            except ledger.Rejected as exc:
                outcome, reason = "rejected", str(exc)
            checks.append({"label": label, "outcome": outcome, "reason": reason})
        for label in ("复核人入账", "重复请求"):
            checks.append({"label": label, "outcome": ledger.review(db, batch, "reviewer", 1), "reason": ""})
        return {**ledger.get_batch(db, batch), "checks": checks}


def yuan(cents):
    return f"¥{cents // 100:,}.{cents % 100:02d}"


if __name__ == "__main__":
    result = run_demo()
    print(f"批次 {result['id']} · 合成数据 · 临时数据库")
    for item in result["checks"]:
        print(item["label"], item["outcome"], item["reason"])
    balance = result["net"]
    for voucher in result["vouchers"]:
        print(f"\n{voucher['booked_on']}　{voucher['receipt_id']}")
        for line in voucher["lines"]:
            side = "借" if line["debit"] else "贷"
            print(" ", side, line["account"], yuan(line["debit"] or line["credit"]))
            if line["account"] == ledger.CLEARING:
                balance += line["debit"] - line["credit"]
        print("  清算款余额", yuan(balance))
