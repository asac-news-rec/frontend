"""Opt-in synthetic pooled intake benchmark; creates its own disposable database."""
import json
import os
import statistics
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from logging_service.postgres import PostgresStore
from logging_service.postgres_pool import PooledPostgresStore
from logging_service.schema import iso


def main():
    url = os.environ["TEST_POSTGRES_URL"]
    name = "logging_benchmark_" + uuid4().hex
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    config = conninfo_to_dict(url)
    config["dbname"] = name
    target = make_conninfo(**config)
    try:
        with closing(PostgresStore(target, initialize=True)):
            pass
        with closing(PooledPostgresStore(target, pool_size=8)) as store:
            stamp = iso(int(time.time() * 1000))

            def send(batch):
                rows = [dict(request_id="synthetic", impression_id=f"{batch}-{i}",
                    reader_id=f"synthetic-{batch}", article_id="synthetic", position=i + 1,
                    served_at=stamp) for i in range(20)]
                started = time.perf_counter()
                result = store.intake_served({"records": rows})
                assert all(r["status"] == "accepted" for r in result["results"])
                return (time.perf_counter() - started) * 1000

            send(-1)  # Warm connections and capacity sample.
            started = time.perf_counter()
            with ThreadPoolExecutor(max_workers=8) as workers:
                latencies = list(workers.map(send, range(200)))
            elapsed = time.perf_counter() - started
            assert store.readiness()["served"] == 4020
            print(json.dumps(dict(requests=200, rows=4000, concurrency=8,
                elapsed_seconds=round(elapsed, 3), rows_per_second=round(4000 / elapsed),
                p50_ms=round(statistics.median(latencies), 2),
                p95_ms=round(sorted(latencies)[189], 2))))
    finally:
        with psycopg.connect(url, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


if __name__ == "__main__":
    main()
