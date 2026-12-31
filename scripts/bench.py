"""Repeatable ASGI benchmark and query-plan check against a disposable synthetic database."""
import json
import logging
import math
import tempfile
from pathlib import Path
from time import perf_counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import argparse
import sys

from fastapi.testclient import TestClient
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lab import ledger
from server import Settings, create_app


def benchmark(clients, count):
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp)/"bench.db"
        app = create_app(Settings(path))
        with TestClient(app, base_url="http://127.0.0.1") as client:
            token = client.post("/api/login", json={"username":"preparer","password":""}).json()["token"]
            auth = {"Authorization":"Bearer "+token}

            def read(_):
                t = perf_counter()
                response = client.get("/api/batches", headers=auth)
                response.raise_for_status()
                if len(response.json()) != 4:
                    raise AssertionError("incomplete book")
                return (perf_counter()-t)*1000

            for _ in range(5):
                read(None)
            with ThreadPoolExecutor(max_workers=clients) as pool:
                start = perf_counter()
                ms = sorted(pool.map(read, range(count)))
                elapsed = perf_counter()-start
            metrics = client.get("/api/metrics", headers=auth).json()
        with closing(ledger.connect(path)) as db:
            query = "SELECT * FROM receipts WHERE batch=? ORDER BY booked_on,id"
            plan = db.execute("EXPLAIN QUERY PLAN "+query, (ledger.BATCH,)).fetchone()[-1]
        return dict(target="GET /api/batches, local ASGI + SQLite, 4 batches",
                    clients=clients, requests=count, errors=metrics["errors"],
                    rps=round(count/elapsed,1), p50_ms=round(ms[math.ceil(.5*count)-1],2),
                    p95_ms=round(ms[math.ceil(.95*count)-1],2), max_ms=round(max(ms),2),
                    receipt_plan=plan)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clients", type=int, default=4)
    parser.add_argument("--count", type=int, default=120)
    args = parser.parse_args()
    if not (1 <= args.clients <= 16 and 1 <= args.count <= 10000):
        parser.error("1-16 clients, 1-10000 requests")
    logging.disable(logging.INFO)
    print(json.dumps(benchmark(args.clients, args.count), indent=2))
