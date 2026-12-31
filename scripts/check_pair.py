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
        traces = answer["traces"]
        if (answer["mode"] != "fixture" or len(set(traces)) != 2
                or "1,260.00" not in answer["answer"]
                or answer["evidence"] != ["RL-0531", "BK-0531-01"]):
            raise RuntimeError("证据或网关调用数量与合成预期不符")
        history = call(port, "/api/investigations", token=token)
        if not any(item["traces"] == traces for item in history):
            raise RuntimeError("工作台未记录调查摘要")
        response = call(admin, "/admin/traces?limit=100", token="local-fixture-inspection-only")
        by_id = {row["id"]:row for row in response["data"]}
        for tid, count in zip(traces, [2, 1]):
            row = by_id.get(tid, {})
            if (row.get("alias") != "agent-settlement-lab-fixture" or row.get("toolCount") != count
                    or row.get("downstreamStatus") != 200 or row.get("upstreamStatus") != 200):
                raise RuntimeError("网关调用摘要与工作台不符")
        print("通过 · 工作台与网关追踪号逐一匹配 · 首轮 2 次查询，次轮 1 次整理")
        print(answer["answer"])
    finally:
        call(port, "/api/logout", {}, token)


if __name__ == "__main__":
    main()
