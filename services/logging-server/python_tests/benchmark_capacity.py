"""Measure COUNT/cache fan-in on synthetic large tables in a disposable local DB.

Run with TEST_POSTGRES_URL and PYTHONPATH=. python python_tests/benchmark_capacity.py.
This measures warm local reads, not Cloud SQL latency or production storage needs.
"""
import json
import os
import statistics
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row

from logging_service.postgres import Database, PostgresStore, postgres_counts
from logging_service.postgres_pool import CapacitySample


def measure(target, rows):
    with closing(PostgresStore(target)) as store:
        # Synthetic INSERT SELECT avoids timing Python ingestion. The payload and
        # indexes consume space; the synthetic hashes are never used for intake.
        store.connection.execute("""INSERT INTO served_records
            SELECT 'imp-'||i, 'synthetic-request', 'reader-'||i, 'synthetic-article', 1,
                   '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z',
                   json_build_object('impression_id','imp-'||i,'reader_id','reader-'||i,
                     'article_id','synthetic-article','position',1,
                     'served_at','2026-12-02T00:00:00.000Z')::text, repeat('0',64)
            FROM generate_series(1,%s) AS i ON CONFLICT DO NOTHING""", (rows // 2,))
        store.connection.execute("""INSERT INTO action_records
            SELECT md5(i::text)::uuid::text, 'imp-'||i, 'article_open', 'list',
                   '2026-12-02T00:00:00.000Z', NULL, NULL, '2026-12-02T00:00:00.000Z',
                   json_build_object('event_id',md5(i::text)::uuid::text,
                     'impression_id','imp-'||i,'event_type','article_open',
                     'event_time','2026-12-02T00:00:00.000Z','page_type','list')::text,
                   repeat('0',64), 'browser', 1, 'stationary-visible-v1'
            FROM generate_series(1,%s) AS i ON CONFLICT DO NOTHING""", (rows // 2,))
        store.connection.execute("ANALYZE served_records")
        store.connection.execute("ANALYZE action_records")
        timings = []
        for _ in range(20):
            started = time.perf_counter()
            assert sum(postgres_counts(store.db).values()) == rows
            timings.append((time.perf_counter() - started) * 1000)
        size = store.connection.execute("""SELECT
            pg_total_relation_size('served_records') + pg_total_relation_size('action_records') AS bytes
            """).fetchone()["bytes"]
    sample, barrier = CapacitySample(), threading.Barrier(8)
    def read(_):
        with psycopg.connect(target, autocommit=True, row_factory=dict_row) as conn:
            conn.execute("SET search_path TO behavior_logging")
            barrier.wait(timeout=10)
            started = time.perf_counter()
            assert sample.read(Database(conn)) == rows
            return (time.perf_counter() - started) * 1000
    with ThreadPoolExecutor(max_workers=8) as workers:
        wait = list(workers.map(read, range(8)))
    print(json.dumps(dict(rows=rows, count_runs=20,
        count_p50_ms=round(statistics.median(timings), 2), count_p95_ms=round(sorted(timings)[18], 2),
        cache_fan_in_max_ms=round(max(wait), 2), table_and_index_bytes=size,
        bytes_per_row=round(size / rows, 1))), flush=True)


def main():
    url = os.environ["TEST_POSTGRES_URL"]
    name = "logging_capacity_benchmark_" + uuid4().hex
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    config = conninfo_to_dict(url)
    config["dbname"] = name
    target = make_conninfo(**config)
    try:
        with closing(PostgresStore(target, initialize=True)):
            pass
        for rows in (100000, 1000000):
            measure(target, rows)
    finally:
        with psycopg.connect(url, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


if __name__ == "__main__":
    main()
