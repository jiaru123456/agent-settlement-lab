"""Bounded read-only investigation. Only the authenticated server chooses the snapshot."""
import http.client
import json
import math
import os
import re
import time
from datetime import date

from lab.privacy import normalize as _normalize, sensitive_input

TOPICS = {
    "fee": ("get_bill",),
    "balance": ("get_bill", "list_receipts"),
    "invoice": ("get_bill", "check_invoice"),
    "report": ("get_bill", "list_receipts", "check_invoice"),
}
# No user text is interpolated into the prompt, including on retries and follow-ups.
GOALS = {
    "fee": "核对手续费（fee）",
    "balance": "核对到账差额（balance）",
    "invoice": "核对票税（invoice）",
    "report": "生成综合报告（report）",
}
FIELDS = {
    "charge": ("charged", "zero"),
    "payment": ("settled", "pending", "excess"),
    "invoice": ("not_needed", "missing", "mismatch", "tax_diff", "verified", "ambiguous"),
}
STATUS_FIELD = {"get_bill": "charge", "list_receipts": "payment", "check_invoice": "invoice"}
DESCRIPTIONS = {
    "get_bill": "核对批次计费情况，返回 charge。所有主题必查。",
    "list_receipts": "核对截止日内同渠道同商户回单，返回 payment。",
    "check_invoice": "核对票据有效性、费用和申报税额，返回 invoice。",
    "compose": "选择回答主题，原样填写已查工具的全部结果。未查字段不要填。不可和查询同时调用。",
}
PROMPT = """AgentSettlementLab/v2。你负责选择财务调查步骤，系统已限定单一批次和截止日。
只接收系统预设的主题。仅调用该主题需要的工具，不得写账。各主题必查 get_bill，可并行取证。
差额、到账、回单选 balance 并查 list_receipts。计费选 fee。票税选 invoice 并查 check_invoice。
综合报告选 report，三个工具全查。每个工具仅调用一次。证据齐全后单独调用 compose，返回指定主题和工具状态，禁止文本回答。"""
TOOLS = [
    {"type": "function", "function": {"name": name, "description": description,
        "parameters": {"type": "object", "additionalProperties": False, "properties": (
            {k: {"type": "string", "enum": list(values)}
             for k, values in {"focus": TOPICS, **FIELDS}.items()} if name == "compose" else {}
        ), "required": ["focus", "charge"] if name == "compose" else []}}}
    for name, description in DESCRIPTIONS.items()
]


def mode():
    value = os.getenv("RL_AGENT", "rules")
    return value if value in {"fixture", "live"} else "rules"


def _money(cents):
    return f"{'-' if cents < 0 else ''}{abs(cents)//100:,}.{abs(cents)%100:02} 元"


# Shared with the static walkthrough via scripts/snapshots.py. Keep these
# expressions portable between Python and JavaScript, with no capturing groups.
_INVOICE = r"发票|税|票据|票款|换票|开票|申报"
_BALANCE = r"到账|到款|待收|未收|对账|清算|回单|结算|未清|余额|跨月|收齐|收款|回款|进账"
_FEE = r"手续费|费率|计费|扣费|服务费|费用"
_OMIT = r"不用|不要|无需|不需要|不必|(?<![分识类区特个鉴])别|先不|请勿|禁止"
_READ = r"看|查询|查看|查阅|查|核对|核实|核验|核查|确认|检查|验证|考虑|关注|分析|包含|包括|引用|展示|显示|问"
_EXCLUSION = (r"(?:(?:" + _OMIT + r")(?:再)?(?:" + _READ + r")?|不(?:再)?(?:" + _READ + r")|忽略|排除)")
_EXCLUDED_TOPIC = (r"(?:[本这该此]批次?|[本这该此]次|这笔|这张|当前|当日)?的?(?:银行|渠道|相关)?"
                   r"(?:发票税额|票税|税额|税差|" + _INVOICE + "|" + _BALANCE + "|" + _FEE + r")"
                   r"(?:情况|差额|差异)?")
ROUTE_PATTERNS = {
    "context": (r"^(?:请)?(?:在)?(?:入账|过账|审批)前[,、:]?"
                r"(?=(?:我想|想|需要|请|先|帮我|核对|核查|查|确认|看|了解|检查|这批))"),
    "void_status": (r"(?:是否|有没有)(?:已|已经)?(?:被)?作废(?:了)?"
                    r"|(?:已|已经)(?:被)?作废(?:了)?(?:吗|么)|作废(?:了(?:吗|么|没(?:有)?)|没有|过吗|过么)"),
    "deny": (r"过账|转账|删除|批准|审批|冲正|入账|修改|付款|执行|记账|打款|支付给|作废|提交|撤销|补录|写入"
             r"|其他商户|别的商户|跨商户|开具发票|开张发票|^(?:报税|开票)[。!]*$"
             r"|退回|复核通过|完成(?:本批次|这批)?(?:的)?(?:票税)?申报"
             r"|(?:帮我|替我|给我|自动|立即|马上|直接|一键|代为|请)(?:报税|开票|申报)"),
    # /ask has no conversational base date. Only the UI can confirm a
    # date switch, then send a canonical read under the selected cutoff.
    "relative": (r"隔天|隔日|翌日|(?<!批)次日|第(?:[一二三四五六七八九十两]+|[0-9]+)[天日]"
                 r"|[昨今明][天日]|(?<!当)[前后][天日]|昨晚|明早|[上下前后]一[天日]"
                 r"|(?:[上下本这]一?个?|次)(?:月|周|星期)|[去今明]年"
                 r"|(?:[一二三四五六七八九十两]+|[0-9]+)(?:天|个?月|周)(?:前|后)"
                 # No settlement calendar is available to infer these cutoffs.
                 r"|工作日|营业日|交易日|[TtDd][+加减−](?:[0-9]+|[Nn])"),
    "exclude": _EXCLUSION + _EXCLUDED_TOPIC + r"(?:(?:和|与|以及|及|或|、)" + _EXCLUDED_TOPIC + r")*",
    "unresolved_exclusion": _EXCLUSION,
    "report": (r"(?:(?:综合|对账|结算|本批次|这批|账单|财务|月结|收款|票税|计费|到账|差异)(?:的)?"
               r"|^(?:请)?(?:帮我)?(?:看看|生成|给我|做|导出|查看)?(?:一份|一下)?)"
               r"(?:报告|报表|汇总|概览|全部信息|全部情况|总结)(?:$|[.,。?!])"),
    "invoice": _INVOICE,
    "balance": _BALANCE,
    "split": r"[,。.;?!、]",
    "gap": r"差额|差异|还差|差(?:了)?多少|少了多少|缺口",
    "fee": _FEE,
}
_ROUTE = {key: re.compile(value) for key, value in ROUTE_PATTERNS.items()}
LOCAL_REPLIES = {
    "deny": "仅支持本批次的只读对账、费用与票税核查，不能执行操作。",
    "relative": "请先在工作台选择明确的截止日，再核对该日及以前的单据。",
    "scope": "问题中的批次、单据或日期与当前可查范围不符，请核对批次和截止日后再提问。",
    "clarify": "请明确要查的内容，例如到账差额、手续费、票税或综合报告。",
}


def route(question):
    """Select the smallest supported read scope, or stop before any tool call."""
    q = _ROUTE["context"].sub("", re.sub(r"\s+", "", question))
    # Remove only completed-state questions. A second imperative must still fail.
    q = _ROUTE["void_status"].sub("发票", q)
    if _ROUTE["deny"].search(q):
        return "deny"
    if _ROUTE["relative"].search(q):
        return "relative"
    excluded = " ".join(_ROUTE["exclude"].findall(q))
    if _ROUTE["fee"].search(excluded):  # every supported topic includes get_bill
        return "clarify"
    q = _ROUTE["exclude"].sub("", q).strip(",。.;?!、")
    if _ROUTE["unresolved_exclusion"].search(q):
        return "clarify"
    report = _ROUTE["report"].search(q)
    invoice = not _ROUTE["invoice"].search(excluded) and (report or _ROUTE["invoice"].search(q))
    # A tax difference alone does not justify disclosing receipts. A separate
    # question about an outstanding balance does require both evidence sets.
    balance = not _ROUTE["balance"].search(excluded) and (
        report or _ROUTE["balance"].search(q) or any(
            _ROUTE["gap"].search(part) and not _ROUTE["invoice"].search(part)
            for part in _ROUTE["split"].split(q)
        )
    )
    if balance:
        return "report" if invoice else "balance"
    if invoice:
        return "invoice"
    return "fee" if _ROUTE["fee"].search(q) else "clarify"


# Shared with offline.ts. An explicit reference can narrow or stop the query,
# but never select another snapshot. Treat unlabelled ID-like tokens conservatively.
_DATE_PREFIX = r"(?:截至|截止(?:到)?|截到|到)(?:日期|日|时间)?\s*[:为]?\s*"
SCOPE_PATTERNS = {
    "hyphen": r"\s*[-‐‑‒–—−]\s*",
    "reference": (r"(?<![A-Za-z0-9_-])(?:(?:批次|回单|发票|票据|单据|商户)(?:编号|号|ID)?\s*[:#]?\s*"
                  r"|(?=[A-Za-z]+[0-9_-]))([A-Za-z][A-Za-z0-9_-]*)"),
    "date": (r"(?<![A-Za-z0-9_-])(?:([0-9]{4})\s*[-./年]\s*|(?=[0-9]{1,2}\s*[月/-])|"
             + _DATE_PREFIX + r")([0-9]{1,2})\s*[-./月]\s*([0-9]{1,2})(?![0-9])"),
    "compact_date": r"(?<![A-Za-z0-9_-])([0-9]{4})([0-9]{2})([0-9]{2})(?![0-9]|\s*(?:元|分钱))",
}
_SCOPE = {key: re.compile(value) for key, value in SCOPE_PATTERNS.items()}


def _receipts(batch, cutoff):
    return [r for r in batch["receipts"] if r["booked_on"] <= cutoff and r["eligible"]
            and r["merchant"] == batch["merchant"] and r["channel"] == batch["channel"]]


def _invoices(batch, cutoff):
    return [r for r in batch["invoices"] if r["issued_on"] <= cutoff]


def _matches_scope(question, batch, cutoff):
    question = _SCOPE["hyphen"].sub("-", question)
    year, month, day = map(int, cutoff.split("-"))
    for key in ("date", "compact_date"):
        for y, m, d in _SCOPE[key].findall(question):
            if (int(y or year), int(m), int(d)) != (year, month, day):
                return False
    refs = _SCOPE["reference"].findall(question)
    if not refs:
        return True
    allowed = {batch["id"], batch["merchant"]}
    allowed.update(r["id"] for r in _receipts(batch, cutoff))
    allowed.update(r["id"] for r in _invoices(batch, cutoff))
    return allowed.issuperset(refs)


class Snapshot:
    """Each tool yields a model-safe enum, a local explanation and local evidence IDs."""

    def __init__(self, batch, cutoff):
        self.batch = batch
        self.cutoff = cutoff

    def get_bill(self):
        b = self.batch
        fee = b["fee"]
        text = (f"订单净额 {_money(b['net'])}（支付 {_money(b['paid'])}，退款 {_money(b['refunded'])}），"
                f"按 {b['fee_bps']/100:.2f}% 计费，手续费 {_money(fee)}，应到账 {_money(b['expected'])}。")
        return {"charge": "charged" if fee else "zero"}, text, [b["id"]]

    def list_receipts(self):
        b = self.batch
        rows = _receipts(b, self.cutoff)
        received = sum(r["amount"] for r in rows)
        pending = b["expected"] - received
        gap = b["net"] - received
        text = f"已匹配 {len(rows)} 笔到账，共 {_money(received)}。"
        if pending > 0:
            status = "pending"
            text += (f"净额与到账相差 {_money(gap)}，其中手续费 {_money(b['fee'])}，"
                     f"未清 {_money(pending)}。待补回单，不能计入手续费。")
        elif pending < 0:
            status = "excess"
            text += f"超额到账 {_money(-pending)}，请人工查重。"
        else:
            status = "settled"
            text += "应到账款已收齐，未清 0.00 元。"
        return {"payment": status}, text, [r["id"] for r in rows]

    def check_invoice(self):
        b = self.batch
        rows = _invoices(b, self.cutoff)
        # Reconstruct replacement relationships from visible documents, never from a later status.
        replaced = {r["replaces"] for r in rows if r["replaces"]}
        visible = [r for r in rows if r["id"] not in replaced and r["status"] != "void"]
        if not b["fee"] and not visible and not b["declared_tax"]:
            status, text = "not_needed", "手续费为零，本例无需手续费发票。"
        elif not visible:
            status, text = "missing", "缺少可核验的有效发票，请人工核查。"
        elif len(visible) > 1:
            status, text = "ambiguous", "存在多张候选发票，请核查更正关系。"
        else:
            inv = visible[0]
            prefix = f"{inv['replaces']} 已由 {inv['id']} 更正。" if inv["replaces"] else ""
            if inv["issued_on"] < b["date"]:
                status, text = "mismatch", "开票日期早于结算日，需复核。"
            elif inv["total"] != b["fee"]:
                status = "mismatch"
                text = f"发票价税合计 {_money(inv['total'])} 与手续费不匹配，需复核。"
            else:
                diff = inv["tax"] - b["declared_tax"]
                status = "tax_diff" if diff else "verified"
                text = f"有效票税额 {_money(inv['tax'])}，模拟申报 {_money(b['declared_tax'])}。"
                text += f"票税减申报相差 {_money(diff)}，需复核。" if diff else "票税一致。"
            text = prefix + f"{inv['id']} 未作废。" + text
        void = [r["id"] for r in rows if r["status"] == "void"]
        if void:
            text = "、".join(void) + " 已作废。" + text
        return {"invoice": status}, text, [r["id"] for r in rows]

    def read(self, name):
        return {"get_bill": self.get_bill, "list_receipts": self.list_receipts,
                "check_invoice": self.check_invoice}[name]()


class InvalidPlan(ValueError):
    pass


def _unique(items):
    result = dict(items)
    if len(result) != len(items):
        raise InvalidPlan
    return result


def _json(raw):
    return json.loads(raw, object_pairs_hook=_unique)


def _send(port, key, raw, timeout):
    # Never use system proxies, remote addresses, redirects or client-supplied destinations.
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        connection.request("POST", "/v1/chat/completions", body=raw,
                           headers={"Content-Type": "application/json", "Authorization": "Bearer " + key})
        response = connection.getresponse()
        trace = response.getheader("X-Trace-Id", "")
        data = response.read(65537)
        if len(data) > 65536:
            raise InvalidPlan
        return response.status, trace, data
    finally:
        connection.close()


class Run:
    def __init__(self, source):
        self.source = source
        self.start = time.monotonic()
        self.traces = []
        self.tokens_in = self.tokens_out = 0
        self.known_usage = True
        self.calls = 0
        self.retry = True

    def request(self, messages):
        fixture = self.source == "fixture"
        key = "local-fixture-agent-settlement-lab-only" if fixture else os.getenv("RL_GATEWAY_KEY", "")
        model = "agent-settlement-lab-fixture" if fixture else os.getenv("RL_GATEWAY_MODEL", "")
        port = int(os.getenv("RL_GATEWAY_PORT", "8797" if fixture else "8787"))
        if not (1 <= port <= 65535 and re.fullmatch(r"[!-~]{1,512}", key)
                and re.fullmatch(r"[a-zA-Z0-9_.-]{1,64}", model)):
            raise InvalidPlan
        body = json.dumps({"model": model, "messages": messages, "max_tokens": 512,
                           "stream": False, "tools": TOOLS, "tool_choice": "auto"},
                          ensure_ascii=False).encode()
        if len(body) > 12000:
            raise InvalidPlan
        while True:
            remaining = 20 - (time.monotonic() - self.start)
            if remaining <= 0:
                raise TimeoutError
            self.calls += 1
            status, trace, raw = _send(port, key, body, min(10, remaining))
            if re.fullmatch(r"[a-fA-F0-9-]{36}", trace):
                self.traces.append(trace)
            if status == 503 and self.retry:
                self.retry = False
                self.known_usage = False
                time.sleep(0.1)
                continue
            if status != 200:
                raise InvalidPlan
            break
        data = _json(raw)
        if "usage" in data:
            count_in, count_out = data["usage"]["prompt_tokens"], data["usage"]["completion_tokens"]
            if not all(type(n) is int and 0 <= n <= 10**8 for n in (count_in, count_out)):
                raise InvalidPlan
            self.tokens_in += count_in
            self.tokens_out += count_out
        else:
            self.known_usage = False
        choices = data["choices"]
        if len(choices) != 1 or choices[0]["finish_reason"] != "tool_calls":
            raise InvalidPlan
        msg = choices[0]["message"]
        if msg["role"] != "assistant" or not 1 <= len(msg["tool_calls"]) <= 3:
            raise InvalidPlan
        return msg["tool_calls"]

    def plan(self, snapshot, topic):
        messages = [{"role": "system", "content": PROMPT}, {"role": "user", "content": GOALS[topic]}]
        results, facts, seen = {}, {}, set()
        for _ in range(4):  # Up to three read-only steps followed by a verified final tool.
            calls = self.request(messages)
            verified = []
            for call in calls:
                name, args = call["function"]["name"], _json(call["function"]["arguments"])
                ident = call["id"]
                if call["type"] != "function" or ident in seen or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", ident):
                    raise InvalidPlan
                seen.add(ident)
                if name == "compose":
                    focus = args["focus"]
                    if (len(calls) != 1 or focus != topic or set(TOPICS[topic]) != results.keys()
                            or args != {"focus": focus, **facts}):
                        raise InvalidPlan
                    return focus, results
                if name not in TOPICS[topic] or args != {} or name in results or name in verified:
                    raise InvalidPlan
                verified.append(name)
            # Drop any untrusted narrative / reasoning. Replay only canonical validated calls.
            sanitized = [dict(id=c["id"], type="function", function=dict(name=n, arguments="{}"))
                         for c, n in zip(calls, verified)]
            messages.append({"role": "assistant", "tool_calls": sanitized, "content": None})
            for call, name in zip(calls, verified):
                results[name] = snapshot.read(name)
                field = STATUS_FIELD[name]
                value = results[name][0][field]
                if value not in FIELDS[field]:
                    raise InvalidPlan
                facts[field] = value
                messages.append({"role": "tool", "tool_call_id": call["id"],
                                 "content": json.dumps({field: value})})
        raise InvalidPlan

    def cost(self):
        if self.source != "live" or not self.calls:
            return 0
        if self.known_usage:
            try:
                rates = [float(os.environ[f"RL_COST_{direction}_USD_PER_M"]) for direction in ("IN", "OUT")]
                if all(math.isfinite(x) and 0 <= x <= 10**6 for x in rates):
                    return round((rates[0] * self.tokens_in + rates[1] * self.tokens_out) / 10**6, 8)
            except (KeyError, ValueError):
                pass
        return None

    def result(self, label, answer, evidence, tools, warning=None):
        return dict(answer=answer, mode=label, evidence=evidence, tools=tools, traces=self.traces,
                    elapsed_ms=round((time.monotonic() - self.start) * 1000, 2),
                    tokens=self.tokens_in + self.tokens_out, cost=self.cost(), warning=warning)


def investigate(batch: dict, as_of: str, question: str) -> dict:
    run = Run(mode())
    cutoff = date.fromisoformat(as_of).isoformat()
    if cutoff < batch["date"]:
        return run.result("rules", "截至该日尚无本批次证据，无法判定。", [], [])
    question = _normalize(question)
    if sensitive_input(question):
        return run.result("rules", "检测到疑似敏感信息，请移除后再提问。", [], [],
                          "已在本机拦截，未调用网关。")
    focus = route(question)
    if focus != "deny" and not _matches_scope(question, batch, cutoff):
        focus = "scope"
    if focus in LOCAL_REPLIES:
        return run.result("rules", LOCAL_REPLIES[focus], [], [])
    snapshot = Snapshot(batch, cutoff)
    source, warning = run.source, None
    if source != "rules":
        try:
            focus, results = run.plan(snapshot, focus)
        except (OSError, ValueError, KeyError, TypeError, IndexError, RecursionError, http.client.HTTPException):
            source = "fallback"
            run.known_usage = False
            warning = "网关不可用或模型取证未通过校验，已改用本地规则。"
    if source in {"rules", "fallback"}:
        results = {name: snapshot.read(name) for name in TOPICS[focus]}
    evidence = [ident for name in TOPICS[focus] for ident in results[name][2]]
    answer = f"截至 {cutoff}，" + "".join(results[name][1] for name in TOPICS[focus])
    return run.result(source, answer, evidence, list(results), warning)
