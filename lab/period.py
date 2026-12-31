"""Accrual of expected receipts and actual collections by calendar month, in fen."""
from collections import defaultdict
from datetime import date

from .intake import Rejected

_FIELDS = ("opening", "net", "fee", "expected", "received", "closing")
_MAX_SAFE = 2**53 - 1  # The JSON consumer also performs arithmetic in JavaScript.


def _fen(value):
    if type(value) is not int or not 0 <= value <= _MAX_SAFE:
        raise Rejected("月报金额须为非负整数分，且不超过安全整数范围")
    return value


def _month(day):
    try:
        parsed = date.fromisoformat(day)
    except (TypeError, ValueError):
        raise Rejected("月报单据日期无效") from None
    if day != parsed.isoformat() or not 2000 <= parsed.year < 2100:
        raise Rejected("月报单据日期超出账套范围")
    return parsed.year * 12 + parsed.month - 1


def build_periods(batches):
    """Project a single ledger.list_batches snapshot. Never use the latest pending balance."""
    orders = defaultdict(dict)
    receipts = defaultdict(lambda: defaultdict(list))
    seen = set()
    for batch in batches:
        key = batch["id"]
        if key in seen:
            raise Rejected("月报包含重复批次")
        seen.add(key)
        orders[_month(batch["date"])][key] = batch
        for receipt in batch["receipts"]:
            if not receipt["eligible"]:
                continue
            month = _month(receipt["booked_on"])
            if receipt["id"] in seen or receipt["booked_on"] < batch["date"]:
                raise Rejected("月报回单重复或早于订单")
            seen.add(receipt["id"])
            receipts[month][key].append(receipt)
    if not orders:
        return []

    reports = []
    balances = {}
    for month in range(min(orders), max(orders.keys() | receipts.keys()) + 1):
        due, paid = orders[month], receipts[month]
        rows = []
        for key in sorted(due.keys() | paid.keys() | balances.keys()):
            opening = balances.pop(key, 0)
            net = fee = expected = 0
            if key in due:
                order = due[key]
                net, fee, expected = (_fen(order[f]) for f in ("net", "fee", "expected"))
                if not expected or net - fee != expected:
                    raise Rejected("月报订单净额、手续费与应收不符")
            docs = sorted(paid.get(key, ()), key=lambda r: (r["booked_on"], r["id"]))
            received = _fen(sum(_fen(r["amount"]) for r in docs))
            closing = opening + expected - received
            if closing < 0:
                raise Rejected("月报批次累计到账超过应收")
            if closing:
                balances[key] = closing
            rows.append(dict(id=key, opening=opening, net=net, fee=fee, expected=expected,
                             received=received, closing=closing, receipt_ids=[r["id"] for r in docs]))
        totals = {f: _fen(sum(row[f] for row in rows)) for f in _FIELDS}
        _fen(totals["opening"] + totals["expected"])
        year, index = divmod(month, 12)
        reports.append(dict(month=f"{year:04d}-{index + 1:02d}", rows=rows, **totals))
    return reports
