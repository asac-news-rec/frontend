"""Insert-first pooled intake; PKs arbitrate duplicates, sampled counts limit load.

Lock order: shared maintenance gate -> sorted readers -> sorted INSERT keys.
Reader and maintenance locks preserve revocation/export and legacy-writer safety.
"""
import hashlib
import logging
import threading
import time
from contextlib import closing, contextmanager, nullcontext

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .postgres import Database, INTAKE_LOCK, PostgresStore, postgres_counts
from .schema import InputError, action, canonical, envelope, identifier, iso, served
from .store import Store

logger = logging.getLogger(__name__)
READER_NAMESPACE = 2700201
CAPACITY_SAMPLE_SECONDS = 1.0
CAPACITY_SAMPLE_WAIT_SECONDS = 0.1


class CapacitySample:
    """Per-pool load guard, not a strict global quota. No DB counter writes."""
    def __init__(self):
        self.lock = threading.Lock()
        self.expires_at = 0.0
        self.total = 0

    def read(self, db):
        # Do not pin every pooled connection behind a slow COUNT. The API maps
        # this timeout to retryable STORAGE_UNAVAILABLE; never reuse expired data.
        if not self.lock.acquire(timeout=CAPACITY_SAMPLE_WAIT_SECONDS):
            raise TimeoutError("CAPACITY_SAMPLE_BUSY")
        try:
            if time.monotonic() >= self.expires_at:
                self.total = sum(postgres_counts(db).values())
                self.expires_at = time.monotonic() + CAPACITY_SAMPLE_SECONDS
            return self.total
        finally:
            self.lock.release()


def lock_key(value):
    # Stable across processes. A hash collision causes extra serialization only;
    # ownership checks always compare the original reader IDs in the database.
    return int.from_bytes(hashlib.sha256(value.encode()).digest()[:4], "big", signed=True)


class _IntakeSession(Store):
    def __init__(self, connection, readers, now, timings, capacity_sample):
        self.connection, self.db = connection, Database(connection)
        self.readers = readers
        self.now, self.timings = now, timings
        self.capacity_sample = capacity_sample

    def acquire(self, name, sql, values):
        started = time.perf_counter()
        try:
            self.connection.execute(sql, values)
        finally:
            self.timings[name] += (time.perf_counter() - started) * 1000

    @contextmanager
    def transaction(self):
        with self.connection.transaction():
            # The v2 serial API/deletion worker obtains this key exclusively.
            # Export preparation shares the gate and can run alongside intake.
            self.acquire("maintenance_wait_ms", "SELECT pg_advisory_xact_lock_shared(%s)", (INTAKE_LOCK,))
            for name, namespace, values in [("reader_wait_ms", READER_NAMESPACE, self.readers)]:
                if values:
                    # One round trip per lock domain, not one per article.
                    self.acquire(name, """WITH ordered AS MATERIALIZED (
                        SELECT unnest(%s::integer[]) AS lock_id ORDER BY lock_id
                    ) SELECT pg_advisory_xact_lock(%s, lock_id) FROM ordered""",
                        (sorted({lock_key(value) for value in values}), namespace))
            yield

    def persist(self, table, key, pending, results, maximum, *, atomic=False):
        # pending: (response index, normalized record, SQL values, identity signature).
        # Keep the first valid candidate per ID, then use database arbitration.
        if not pending:
            return {"results": results}
        first = {}
        for item in pending:
            first.setdefault(item[1][key], item)
        candidates = [first[identity] for identity in sorted(first)]
        total = self.capacity_sample.read(self.db)  # Snapshot BEFORE our INSERT.
        values = [item[2] for item in candidates]
        placeholders = ",".join("(" + ",".join(["?"] * len(row)) + ")" for row in values)
        inserted = {row[key] for row in self.db.execute(
            f"INSERT INTO {table} VALUES {placeholders} ON CONFLICT ({key}) DO NOTHING RETURNING {key}",
            [value for row in values for value in row]).fetchall()}
        # READ COMMITTED gives the next statement a fresh snapshot after any PK
        # conflict wait. Only skipped IDs need a lookup, including cross-reader IDs.
        skipped = set(first) - inserted
        signatures = {identity: first[identity][3] for identity in inserted}
        if skipped:
            columns = "canonical_hash" if key == "impression_id" else "canonical_hash,source,measurement_version"
            for row in self.db.execute(
                f"SELECT {key},{columns} FROM {table} WHERE {key} IN ({','.join(['?'] * len(skipped))})",
                list(skipped)).fetchall():
                signatures[row[key]] = tuple(row[column] for column in columns.split(","))
        accepted = set()
        for index, record, _, signature in pending:
            identity = record[key]
            if signatures.get(identity) != signature:
                code = "IMPRESSION_ID_CONFLICT" if key == "impression_id" else "EVENT_ID_CONFLICT"
                if atomic:
                    raise InputError(code)
                results[index] = self.rejected(record, key, code)
            else:
                status = "accepted" if identity in inserted and identity not in accepted else "duplicate"
                results[index] = {key: identity, "status": status}
                accepted.add(identity)
        if inserted and total + len(inserted) > maximum:
            # Roll back the whole request; duplicates alone still succeed at capacity.
            raise OverflowError("INBOX_CAPACITY")
        return {"results": results}

    def intake_served(self, body, atomic=False, max_records=100000):
        rows = envelope(body, "records")
        with self.transaction():
            revoked = self.get_many("revoked_users", "reader_id", self.readers)
            pending, results, at = [], [None] * len(rows), self.now()
            for index, value in enumerate(rows):
                try:
                    record = served(value, at)
                    if record["reader_id"] in revoked:
                        raise InputError("USER_REVOKED")
                    raw, hashed = canonical(record)
                    values = (record["impression_id"], record["request_id"], record["reader_id"],
                        record["article_id"], record["position"], record["served_at"], iso(at), raw, hashed)
                    pending.append((index, record, values, (hashed,)))
                except InputError as error:
                    if atomic:
                        raise
                    results[index] = self.rejected(value, "impression_id", str(error))
            return self.persist("served_records", "impression_id", pending, results, max_records, atomic=atomic)

    def intake_actions(self, body, reader, enabled, source="browser", max_records=100000):
        identifier(reader)
        if not enabled:
            raise InputError("COLLECTION_DISABLED")
        if source not in ("browser", "simulator"):
            raise InputError("INVALID_CONTEXT")
        rows = envelope(body, "events")
        with self.transaction():
            if self.get("revoked_users", "reader_id", reader):
                raise InputError("USER_REVOKED")
            owners = self.get_many("served_records", "impression_id", (
                r["impression_id"] for r in rows if isinstance(r, dict) and isinstance(r.get("impression_id"), str)))
            pending, results, at = [], [None] * len(rows), self.now()
            for index, value in enumerate(rows):
                try:
                    record = action(value, at)
                    owner = owners.get(record["impression_id"])
                    if not owner:
                        results[index] = self.rejected(record, "event_id", "IMPRESSION_NOT_READY", "retryable")
                        continue
                    if owner["reader_id"] != reader:
                        raise InputError("IMPRESSION_FORBIDDEN")
                    raw, hashed = canonical(record)
                    version = "stationary-visible-v1"
                    values = (record["event_id"], record["impression_id"], record["event_type"], record["page_type"],
                        record["event_time"], record.get("ended_at"), record.get("duration_ms"), iso(at),
                        raw, hashed, source, 1, version)
                    pending.append((index, record, values, (hashed, source, version)))
                except InputError as error:
                    results[index] = self.rejected(value, "event_id", str(error))
            return self.persist("action_records", "event_id", pending, results, max_records)

    def counts(self):
        return postgres_counts(self.db)

    def jobs(self, force=False):
        # PostgreSQL requires a boolean parameter for OR (SQLite uses int).
        return PostgresStore.jobs(self, force)


class PooledPostgresStore:
    def __init__(self, url, now=None, *, initialize=False, pool_size=4, pool_timeout=1.0):
        if type(pool_size) is not int or not 1 <= pool_size <= 32 or not 0 < pool_timeout <= 5:
            raise ValueError("INVALID_POSTGRES_POOL_LIMITS")
        # Startup schema/version checks retain the legacy exclusive lock.
        with closing(PostgresStore(url, initialize=initialize)):
            pass
        self.now = now or (lambda: int(time.time() * 1000))
        self.capacity_sample = CapacitySample()
        # Compatibility with the HTTP readiness wrapper only; never a process lock.
        self.lock = nullcontext()
        self.pool = ConnectionPool(url, min_size=pool_size, max_size=pool_size,
            timeout=pool_timeout, max_waiting=64, open=False,
            kwargs={"autocommit": True, "row_factory": dict_row, "connect_timeout": 5},
            configure=self.configure)
        try:
            self.pool.open(wait=True, timeout=10)
        except BaseException:
            self.pool.close()
            raise

    @staticmethod
    def configure(connection):
        connection.execute("SET search_path TO behavior_logging")
        connection.execute("SET default_transaction_isolation TO 'read committed'")
        connection.execute("SET lock_timeout TO '1000ms'")
        connection.execute("SET statement_timeout TO '5000ms'")

    @contextmanager
    def session(self, readers=()):
        started = time.perf_counter()
        timings = dict(pool_wait_ms=0, maintenance_wait_ms=0, reader_wait_ms=0)
        checked_out, failed = False, False
        try:
            with self.pool.connection() as connection:
                checked_out = True
                timings["pool_wait_ms"] = (time.perf_counter() - started) * 1000
                yield _IntakeSession(connection, readers, self.now, timings, self.capacity_sample)
        except BaseException:
            failed = True
            raise
        finally:
            total = (time.perf_counter() - started) * 1000
            if not checked_out:
                timings["pool_wait_ms"] = total
            if total >= 500 or failed:
                logger.warning("logging_pool_transaction total_ms=%d pool_wait_ms=%d maintenance_wait_ms=%d "
                    "reader_wait_ms=%d work_ms=%d failed=%s", total,
                    *timings.values(), max(0, total - sum(timings.values())), failed)

    def intake_served(self, body, atomic=False, max_records=100000):
        rows = envelope(body, "records")
        readers = {r["reader_id"] for r in rows if isinstance(r, dict) and isinstance(r.get("reader_id"), str)}
        with self.session(readers) as session:
            return session.intake_served(body, atomic, max_records)

    def intake_actions(self, body, reader, enabled, source="browser", max_records=100000):
        identifier(reader)
        envelope(body, "events")
        with self.session([reader]) as session:
            return session.intake_actions(body, reader, enabled, source, max_records)

    def readiness(self):
        with self.session() as session:
            return {**session.readiness(), "pool": self.pool.get_stats()}

    def close(self):
        self.pool.close()
