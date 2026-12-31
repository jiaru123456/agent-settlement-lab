"""Check two HTTP servers end-to-end using synthetic local configuration only."""
import http.client
import json
import os


def call(port, path, body=None, token=None):
    headers = {"Content-Type":"application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        raw = None if body is None else json.dumps(body)
        conn.request("GET" if raw is None else "POST", path, body=raw, headers=headers)
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"{path} returned {response.status}")
        return json.loads(response.read())
    finally:
        conn.close()


def main():
    port = int(os.environ.get("RL_PORT", "8765"))
    admin = int(os.environ.get("RL_GATEWAY_ADMIN_PORT", "8798"))
    if call(port, "/api/config") != {"demo": True, "agent":"fixture"}:
        raise RuntimeError("仅支持本机免口令演示和合成网关")
    token = call(port, "/api/login", {"username":"preparer", "password":""})["token"]
    try:
        question = {"as_of":"2026-05-31","question":"差额能全部算手续费吗？"}
        answer = call(port, "/api/batches/RL-0531/ask", question, token)
        traces = answer.get("traces")
        text = answer.get("answer")
        if (answer.get("mode") != "fixture"
                or not isinstance(traces, list) or len(traces) != 2
                or not all(isinstance(t, str) and t and t == t.strip() for t in traces)
                or traces[0] == traces[1]
                or not isinstance(text, str) or not text.startswith("截至 2026-05-31，")
                or "未清 1,260.00 元" not in text
                or answer.get("tools") != ["get_bill", "list_receipts"]
                or answer.get("evidence") != ["RL-0531", "BK-0531-01"]):
            raise RuntimeError("证据或网关调用数量与合成预期不符")
        history = call(port, "/api/investigations", token=token)
        expected = {"batch": "RL-0531", "as_of": question["as_of"], "mode": "fixture",
                    "traces": traces, "tools": answer["tools"], "evidence": answer["evidence"]}
        if not any(all(item.get(k) == v for k, v in expected.items()) for item in history):
            raise RuntimeError("工作台未记录调查摘要")
        response = call(admin, "/admin/traces?limit=100", token="local-fixture-inspection-only")
        for tid, count in zip(traces, [2, 1], strict=True):
            matches = [row for row in response["data"] if row.get("id") == tid]
            if len(matches) != 1:
                raise RuntimeError("网关追踪记录缺失或重复")
            row = matches[0]
            if (row.get("alias") != "agent-settlement-lab-fixture" or row.get("outcome") != "ok"
                    or type(row.get("toolCount")) is not int or row["toolCount"] != count
                    or row.get("downstreamStatus") != 200 or row.get("upstreamStatus") != 200):
                raise RuntimeError("网关调用摘要与工作台不符")
        print("通过 · 工作台与网关追踪号逐一匹配 · 首轮 2 次查询，次轮 1 次整理")
        print(answer["answer"])
    finally:
        call(port, "/api/logout", {}, token)


if __name__ == "__main__":
    main()
