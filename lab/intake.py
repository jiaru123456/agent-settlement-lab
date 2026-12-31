"""Strict, bounded CSV parser. All money is in integer fen. No floating point coercion."""

import csv
import datetime as dt
import io
import re

COLUMNS = ("type,batch,id,date,merchant,channel,paid,refunded,fee_bps,"
           "declared_tax,amount,tax,status,replaces").split(",")
FIELDS = {
    "batch": {"merchant", "channel", "paid", "refunded", "fee_bps", "declared_tax"},
    "receipt": {"id", "merchant", "channel", "amount"},
    "invoice": {"id", "amount", "tax", "status", "replaces"},
}
NUMBERS = {"paid", "refunded", "fee_bps", "declared_tax", "amount", "tax"}
IDENTIFIER = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,31}")
INTEGER = re.compile(r"0|[1-9][0-9]{0,11}")


class Rejected(ValueError):
    """Domain validation failure safe to surface to the user."""


def _row(fields):
    if len(fields) != len(COLUMNS):
        raise Rejected("列数不匹配")
    row = dict(zip(COLUMNS, fields))
    kind = row.pop("type")
    if kind not in FIELDS:
        raise Rejected("记录类型应为 batch、receipt 或 invoice")
    valid = FIELDS[kind] | {"batch", "date"}
    for key, value in list(row.items()):
        if key not in valid:
            if value:
                raise Rejected(f"{kind} 不应包含 {key}")
            del row[key]
        elif key == "date":
            try:
                day = dt.date.fromisoformat(value)
            except ValueError:
                raise Rejected("日期应为 YYYY-MM-DD") from None
            if day.isoformat() != value or not 2000 <= day.year < 2100:
                raise Rejected("日期应为 2000 至 2099 年内的 YYYY-MM-DD")
        elif key in NUMBERS:
            if not INTEGER.fullmatch(value):
                raise Rejected(f"{key} 需为 1 至 12 位非负整数，金额单位为分")
            row[key] = int(value)
        elif key == "replaces" and not value:
            row[key] = None
        elif not IDENTIFIER.fullmatch(value):
            raise Rejected(f"{key} 应以字母开头，只能含字母、数字、下划线或短横线，限 32 位")
    if kind == "batch":
        if row["paid"] <= row["refunded"] or row["fee_bps"] >= 10000:
            raise Rejected("批次净额须为正，费率须小于 10000 基点")
        # Snapshot the rate with its effective date. A new batch can choose a new rule,
        # but a later import cannot reprice a historic batch.
        row["rule_version"] = f'{row["channel"]}-{row["date"].replace("-", "")}-{row["fee_bps"]}bp'
        row["id"] = row.pop("batch")
    elif kind == "receipt":
        if not row["amount"]:
            raise Rejected("回单金额必须为正")
        row["booked_on"] = row.pop("date")
    else:
        if row["status"] not in ("active", "replaced", "void") or row["tax"] > row["amount"]:
            raise Rejected("发票状态错误或税额超过票面合计")
        row["issued_on"] = row.pop("date")
        row["total"] = row.pop("amount")
    return kind, row


def parse(text):
    if not isinstance(text, str) or not 0 < len(text) <= 256_000 or "\x00" in text:
        raise Rejected("CSV 为空、过长或包含无效字符")
    reader = csv.reader(io.StringIO(text.removeprefix("\ufeff"), newline=""), strict=True)
    groups, seen = {}, set()
    try:
        if next(reader, None) != COLUMNS:
            raise Rejected("CSV 表头不符合模板")
        for number, fields in enumerate(reader, 2):
            if number > 101:
                raise Rejected("单次最多导入 100 行数据")
            kind, row = _row(fields)
            if row["id"] in seen:
                raise Rejected("批次号或单据号不得在文件内重复")
            seen.add(row["id"])
            batch = row["id"] if kind == "batch" else row["batch"]
            groups.setdefault(batch, []).append((kind, row))
    except (csv.Error, Rejected) as exc:
        raise Rejected(f"CSV 第 {reader.line_num} 行错误，{exc}") from None
    if not 1 <= len(groups) <= 10:
        raise Rejected("每次应导入 1 至 10 个批次")
    return groups
