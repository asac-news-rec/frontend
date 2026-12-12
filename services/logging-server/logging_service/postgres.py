"""PostgreSQL persistence using the same normalized records and ACK contract.

The shared Store owns domain rules. This adapter translates its small SQL subset,
while PostgreSQL transaction locks serialize duplicate/capacity/deletion decisions
across API processes. No time-partitioned database tables are created.
"""
import threading
import logging
import time
from contextlib import contextmanager
from pathlib import Path

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from .schema import iso
from .store import Store, partition

INTAKE_LOCK = 2700101
EXPORT_LOCK = 2700102
PREPARE_LOCK = 2700104
PRUNE_BATCH_SIZE = 500
# Preserve identities for late events and retries after removing the original JSON.
ARCHIVED_PAYLOAD = ""
logger = logging.getLogger(__name__)


class Row(dict):
    def __getitem__(self, key):
        return list(self.values())[key] if isinstance(key, int) else super().__getitem__(key)


class Cursor:
    def __init__(self, cursor):
        self.cursor = cursor

    def fetchone(self):
        row = self.cursor.fetchone()
        return Row(row) if row is not None else None

    def fetchall(self):
        return [Row(row) for row in self.cursor.fetchall()]

    def __iter__(self):
        return iter(self.fetchall())


class Database:
    def __init__(self, connection):
        self.connection = connection

    @staticmethod
    def translate(query):
        query = query.replace("?", "%s")
        if "INSERT OR IGNORE INTO" in query:
            query = query.replace("INSERT OR IGNORE INTO", "INSERT INTO") + " ON CONFLICT DO NOTHING"
        return query

    def execute(self, query, values=None):
        return Cursor(self.connection.execute(self.translate(query), values))

    def executemany(self, query, values):
        with self.connection.cursor() as cursor:
            cursor.executemany(self.translate(query), values)

    def close(self):
        self.connection.close()


class PostgresStore(Store):
    def __init__(self, url, now=None, *, initialize=False):
        self.url = url
        self.now = now or (lambda: int(time.time() * 1000))
        self.lock = threading.RLock()
        self._export_connection = None
        self.connection = psycopg.connect(url, autocommit=True, row_factory=dict_row, connect_timeout=5)
        self.db = Database(self.connection)
        try:
            self.connection.execute("SET search_path TO behavior_logging")
            if initialize:
                self._initialize_schema()
            if not self._schema_exists():
                raise RuntimeError("POSTGRES_SCHEMA_NOT_INITIALIZED")
            self._check_schema_version()
        except BaseException:
            self.connection.close()
            raise

    def _schema_exists(self):
        result = self.connection.execute(
            "SELECT to_regclass('behavior_logging.schema_version') AS table_name"
        ).fetchone()
        return result["table_name"] is not None

    def _check_schema_version(self, *, migrating=False):
        versions = self.connection.execute("SELECT version FROM schema_version").fetchall()
        if [row["version"] for row in versions] not in ([[1], [2]] if migrating else [[2]]):
            raise RuntimeError("UNSUPPORTED_POSTGRES_SCHEMA_VERSION")

    def _initialize_schema(self):
        with self.connection.transaction():
            self.connection.execute("SELECT pg_advisory_xact_lock(%s)", (INTAKE_LOCK,))
            self.connection.execute("CREATE SCHEMA IF NOT EXISTS behavior_logging")
            if self._schema_exists():
                self._check_schema_version(migrating=True)
            self.connection.execute((Path(__file__).parent / "postgres.sql").read_text(encoding="utf-8"))

    @contextmanager
    def transaction(self, *, timings=None, shared=False):
        started = time.perf_counter()
        with self.lock:
            if self.connection.closed or self.connection.broken:
                if self._export_connection is not None:
                    raise RuntimeError("EXPORT_LEASE_LOST")
                self.connection = psycopg.connect(self.url, autocommit=True, row_factory=dict_row, connect_timeout=5)
                self.connection.execute("SET search_path TO behavior_logging")
                self.db = Database(self.connection)
            with self.connection.transaction():
                try:
                    self.connection.execute("SELECT pg_advisory_xact_lock_shared(%s)" if shared else
                                            "SELECT pg_advisory_xact_lock(%s)", (INTAKE_LOCK,))
                finally:
                    if timings is not None:
                        timings["wait_ms"] = (time.perf_counter() - started) * 1000
                acquired = time.perf_counter()
                try:
                    yield
                finally:
                    elapsed = time.perf_counter() - started
                    if elapsed >= 0.5:
                        logger.warning("logging_transaction_slow wait_ms=%d work_ms=%d",
                                       (acquired - started) * 1000,
                                       (time.perf_counter() - acquired) * 1000)

    def counts(self):
        return postgres_counts(self.db)

    def prepare_exports(self, interval=None, interval_path=None):
        # Drain receipts once before selecting a closed Airflow interval.
        with self.transaction():
            pass
        started = time.perf_counter()
        timings, count, jobs, failed = {"wait_ms": 0}, 0, 0, True
        try:
            with self.transaction(timings=timings, shared=True):
                self.connection.execute("SELECT pg_advisory_xact_lock(%s)", (PREPARE_LOCK,))
                for stream, table, key, stamp in (
                    ("served", "served_records", "impression_id", "served_at"),
                    ("actions", "action_records", "event_id", "event_time"),
                ):
                    owner = "r.reader_id" if stream == "served" else "s.reader_id"
                    join = "" if stream == "served" else "JOIN served_records s USING(impression_id)"
                    window = "AND r.received_at >= %s AND r.received_at < %s" if interval else ""
                    # A server-side cursor streams a single interval SELECT. Its
                    # network fetch size is unrelated to file or transaction size.
                    with self.connection.cursor(name="export_candidates") as cursor:
                        cursor.execute(f"""
                            SELECT r.*, {owner} AS reader_id, r.{key} AS record_id,
                                   r.{stamp} AS time
                            FROM {table} r {join}
                            WHERE NOT EXISTS (SELECT 1 FROM export_members m
                                WHERE m.stream=%s AND m.record_id=r.{key})
                            AND NOT EXISTS (SELECT 1 FROM revoked_users u
                                WHERE u.reader_id={owner}) {window}
                            ORDER BY {owner}, r.{stamp}, r.{key}
                            """, (stream, *(interval or ())))
                        group, records = None, []
                        for row in cursor:
                            current = (stream, row["reader_id"], interval_path or partition(row["time"]))
                            if records and (current != group or len(records) == 1000):
                                jobs += self._insert_export_groups({group: records}, interval_path)
                                records = []
                            group = current
                            records.append(row)
                            count += 1
                        if records:
                            jobs += self._insert_export_groups({group: records}, interval_path)
            failed = False
        finally:
            total = (time.perf_counter() - started) * 1000
            log = logger.warning if failed or total >= 500 else logger.info
            log("logging_export_prepare_interval rows=%d jobs=%d total_ms=%d wait_ms=%d work_ms=%d failed=%s",
                count, jobs, total, timings["wait_ms"], max(0, total - timings["wait_ms"]), failed)

    def prune_exported_records(self):
        cutoff = iso(self.now() - 24 * 60 * 60 * 1000)
        with self.export_lock(wait=True):
            counts = {}
            # Keep the exclusive gate for FK/capacity safety, but release it after
            # each bounded DELETE rather than holding it for the entire backlog.
            streams = (
                ("actions", "action_records", "event_id", "event_time", ""),
                ("served", "served_records", "impression_id", "served_at",
                 "AND NOT EXISTS (SELECT 1 FROM action_records a WHERE a.impression_id=r.impression_id)"),
            )
            for stream, table, key, occurred_at, dependency in streams:
                counts[stream] = 0
                while True:
                    with self.transaction():
                        result = self.connection.execute(f"""
                            WITH candidates AS MATERIALIZED (
                                SELECT r.{key} FROM {table} r
                                WHERE r.received_at < %s AND r.{occurred_at} < %s
                                AND EXISTS (
                                    SELECT 1 FROM export_members m JOIN export_jobs j USING (job_id)
                                    WHERE m.stream=%s AND m.record_id=r.{key}
                                    AND j.status='uploaded' AND j.storage_receipt->>'generation' IS NOT NULL
                                ) {dependency}
                                ORDER BY r.received_at, r.{key} LIMIT %s
                            ), removed AS (
                                DELETE FROM {table} r USING candidates c WHERE r.{key}=c.{key}
                                RETURNING r.{key}
                            )
                            DELETE FROM export_members m USING removed r
                            WHERE m.stream=%s AND m.record_id=r.{key}
                            """, (cutoff, cutoff, stream, PRUNE_BATCH_SIZE, stream))
                        removed = result.rowcount
                    counts[stream] += removed
                    if removed < PRUNE_BATCH_SIZE:
                        break
                while True:
                    with self.transaction():
                        archived = self.connection.execute(f"""
                            WITH candidates AS MATERIALIZED (
                                SELECT r.{key} FROM {table} r
                                JOIN export_members m ON m.stream=%s AND m.record_id=r.{key}
                                JOIN export_jobs j USING (job_id)
                                WHERE r.canonical_json <> %s AND j.status='uploaded'
                                AND j.storage_receipt->>'generation' IS NOT NULL
                                ORDER BY r.received_at, r.{key} LIMIT %s
                            )
                            UPDATE {table} r SET canonical_json=%s
                            FROM candidates c WHERE r.{key}=c.{key}
                            """, (stream, ARCHIVED_PAYLOAD, PRUNE_BATCH_SIZE, ARCHIVED_PAYLOAD)).rowcount
                    if archived < PRUNE_BATCH_SIZE:
                        break
            # Uploaded jobs retain names and receipts for reader deletion. Clearing
            # the copy of their payload cannot affect retries of unuploaded jobs.
            self.connection.execute("""
                UPDATE export_jobs j SET content=''
                WHERE j.status='uploaded' AND j.content<>''
                AND j.storage_receipt->>'generation' IS NOT NULL
                """)
            return counts

    def jobs(self, force=False, interval_path=None):
        return [dict(row) for row in self.connection.execute(
            "SELECT j.* FROM export_jobs j WHERE status!='uploaded' AND NOT EXISTS "
            "(SELECT 1 FROM revoked_users r WHERE r.reader_id=j.reader_id) AND (%s OR next_attempt_at<=%s) "
            "AND (%s::text IS NULL OR partition_path=%s) ORDER BY created_at,job_id",
            (force, self.now(), interval_path, interval_path))]

    def mark(self, job, error=None, receipt=None):
        self.check_export_lease(job)
        if error is None:
            self.connection.execute("UPDATE export_jobs SET status='uploaded',last_error=NULL,attempts=attempts+1,storage_receipt=%s WHERE job_id=%s",
                                    (Jsonb(receipt), job["job_id"]))
        else:
            super().mark(job, error)

    @contextmanager
    def export_lock(self, wait=False):
        # A session lock spans GCS calls but does not hold the intake transaction lock.
        with self.lock:
            if wait:
                self.connection.execute("SELECT pg_advisory_lock(%s)", (EXPORT_LOCK,))
                acquired = True
            else:
                acquired = self.connection.execute("SELECT pg_try_advisory_lock(%s) AS acquired", (EXPORT_LOCK,)).fetchone()["acquired"]
            try:
                if acquired:
                    self._export_connection = self.connection
                yield acquired
            finally:
                self._export_connection = None
                if acquired:
                    if not self.connection.closed and not self.connection.broken:
                        self.connection.execute("SELECT pg_advisory_unlock(%s)", (EXPORT_LOCK,))

    def check_export_lease(self, job):
        if self._export_connection is not self.connection or self.connection.closed or self.connection.broken:
            raise RuntimeError("EXPORT_LEASE_LOST")
        active = self.connection.execute("SELECT 1 FROM export_jobs j WHERE job_id=%s AND NOT EXISTS "
            "(SELECT 1 FROM revoked_users r WHERE r.reader_id=j.reader_id)", (job["job_id"],)).fetchone()
        if not active:
            raise RuntimeError("EXPORT_REVOKED")

    def deletion_targets(self):
        return [r["object_name"] for r in self.connection.execute("SELECT object_name FROM deletion_targets ORDER BY object_name")]

    def revoke(self, reader):
        with self.transaction():
            jobs = super().revoke(reader)
            for job in jobs:
                for name in (job["object_name"], f"manifests/{job['job_id']}.json"):
                    self.connection.execute("INSERT INTO deletion_targets VALUES(%s,%s) ON CONFLICT DO NOTHING", (reader, name))
            return jobs


def postgres_counts(db):
    # Exact read-only snapshot for readiness/legacy intake. Pooled admission samples
    # this once per second instead of updating a single counter on every row write.
    row = db.execute("SELECT (SELECT count(*) FROM served_records WHERE canonical_json<>?) AS served, "
                     "(SELECT count(*) FROM action_records WHERE canonical_json<>?) AS actions",
                     (ARCHIVED_PAYLOAD, ARCHIVED_PAYLOAD)).fetchone()
    return {"served": row["served"], "actions": row["actions"]}
