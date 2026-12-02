import os
import json
import multiprocessing
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from logging_service.app import Settings, create_app
from logging_service.exporter import Exporter, LocalSink
from logging_service.postgres import INTAKE_LOCK, PostgresStore
from logging_service.postgres_pool import PooledPostgresStore, _IntakeSession, READER_NAMESPACE, lock_key
from logging_service.schema import InputError, iso

pytestmark = pytest.mark.skipif(not os.environ.get("TEST_POSTGRES_URL"), reason="Opt-in real PostgreSQL tests")


@pytest.fixture
def database():
    url = os.environ["TEST_POSTGRES_URL"]
    name = "logging_pool_test_" + uuid4().hex
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    config = conninfo_to_dict(url)
    config["dbname"] = name
    target = make_conninfo(**config)
    try:
        with closing(PostgresStore(target, initialize=True)):
            pass
        yield target
    finally:
        # Only this fixture's uniquely created disposable database is removed.
        with psycopg.connect(url, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


def record(reader="reader", impression="imp", **changes):
    return dict(request_id="request", impression_id=impression, reader_id=reader,
                article_id="article", position=1, served_at=iso(int(time.time() * 1000)), **changes)


def event(impression="imp"):
    return dict(event_id=str(uuid4()), event_type="article_open", impression_id=impression,
                event_time=iso(int(time.time() * 1000)), page_type="list")


@pytest.mark.parametrize("backend", ["sqlite", "postgres"])
def test_member_constraint_failure_rolls_back_jobs_and_retry(database, monkeypatch, backend):
    import sqlite3
    from logging_service.store import Store
    with closing(Store(":memory:") if backend == "sqlite" else PostgresStore(database)) as store:
        store.intake_served({"records": [record()]})
        original = store.db

        class FailingMembers:
            def __getattr__(self, name):
                return getattr(original, name)

            def executemany(self, query, values):
                if "INSERT INTO export_members" in query:
                    values = [*values, values[0]]  # Real duplicate-key error after job insertion.
                return original.executemany(query, values)

        monkeypatch.setattr(store, "db", FailingMembers())
        with pytest.raises((sqlite3.IntegrityError, psycopg.errors.UniqueViolation)):
            store.prepare_exports()
        assert store.db.execute("SELECT count(*) FROM export_jobs").fetchone()[0] == 0
        assert store.db.execute("SELECT count(*) FROM export_members").fetchone()[0] == 0
        monkeypatch.setattr(store, "db", original)
        store.prepare_exports()
        assert len(store.jobs(True)) == 1
        assert store.db.execute("SELECT count(*) FROM export_members").fetchone()[0] == 1


@pytest.mark.parametrize("backend", ["sqlite", "postgres"])
def test_independent_export_preparers_do_not_duplicate_members(database, tmp_path, backend):
    from logging_service.store import Store
    factory = (lambda: Store(tmp_path / "concurrent.sqlite")) if backend == "sqlite" else lambda: PostgresStore(database)
    with closing(factory()) as first, closing(factory()) as second, ThreadPoolExecutor(max_workers=2) as workers:
        first.intake_served({"records": [record(impression=f"imp-{i}") for i in range(5)]})
        barrier = threading.Barrier(2)

        def prepare(store):
            barrier.wait(timeout=3)
            store.prepare_exports()

        pending = [workers.submit(prepare, store) for store in (first, second)]
        for future in pending:
            future.result(timeout=5)
        assert sum(j["row_count"] for j in first.jobs(True)) == 5
        assert first.db.execute("SELECT count(*) FROM export_members").fetchone()[0] == 5


def test_different_readers_progress_while_one_transaction_is_paused(database, monkeypatch):
    reached, release = threading.Event(), threading.Event()
    original = _IntakeSession.persist

    def pause(session, *args, **kwargs):
        if "slow-reader" in session.readers:
            reached.set()
            assert release.wait(5)
        return original(session, *args, **kwargs)

    monkeypatch.setattr(_IntakeSession, "persist", pause)
    with closing(PooledPostgresStore(database)) as store, ThreadPoolExecutor(max_workers=2) as workers:
        slow = workers.submit(store.intake_served, {"records": [record("slow-reader", "slow")]})
        try:
            assert reached.wait(3)
            fast = workers.submit(store.intake_served, {"records": [record("fast-reader", "fast")]})
            assert fast.result(timeout=2)["results"][0]["status"] == "accepted"
            assert not slow.done()
        finally:
            release.set()
        assert slow.result(timeout=3)["results"][0]["status"] == "accepted"


def test_concurrent_duplicate_conflict_and_cross_reader_global_ids(database):
    with closing(PooledPostgresStore(database)) as store, ThreadPoolExecutor(max_workers=8) as workers:
        row = record()
        results = list(workers.map(lambda _: store.intake_served({"records": [row]})["results"][0]["status"], range(24)))
        assert results.count("accepted") == 1 and results.count("duplicate") == 23
        click = event()
        results = list(workers.map(lambda _: store.intake_actions({"events": [click]}, "reader", True)["results"][0]["status"], range(24)))
        assert results.count("accepted") == 1 and results.count("duplicate") == 23
        assert store.intake_actions({"events": [{**click, "event_type": "like"}]}, "reader", True)["results"][0]["code"] == "EVENT_ID_CONFLICT"
        # Both requests refer to one globally unique impression, with different reader locks.
        collisions = [{**row, "reader_id": f"r-{i}", "impression_id": "shared-id"} for i in range(8)]
        results = list(workers.map(lambda r: store.intake_served({"records": [r]})["results"][0], collisions))
        assert sum(r["status"] == "accepted" for r in results) == 1
        assert sum(r.get("code") == "IMPRESSION_ID_CONFLICT" for r in results) == 7
        assert store.readiness()["served"] == 2
        assert store.readiness()["actions"] == 1


def test_sampled_capacity_allows_burst_then_blocks_until_refresh(database, monkeypatch):
    monkeypatch.setattr("logging_service.postgres_pool.CAPACITY_SAMPLE_SECONDS", 60)
    with closing(PooledPostgresStore(database)) as store, ThreadPoolExecutor(max_workers=8) as workers:
        # All requests use a recent empty snapshot; this is deliberately not a quota.
        with store.session() as session:
            assert store.capacity_sample.read(session.db) == 0
        results = list(workers.map(lambda i: store.intake_served(
            {"records": [record(f"reader-{i}", f"imp-{i}")]}, max_records=7), range(24)))
        assert all(result["results"][0]["status"] == "accepted" for result in results)
        assert store.readiness()["served"] == 24
        store.capacity_sample.expires_at = 0
        with pytest.raises(OverflowError):
            store.intake_served({"records": [record("new", "new")]}, max_records=7)
        with pytest.raises(InputError):
            store.intake_served({"records": [record("new", "valid"), record("new", "bad", score=True)]}, atomic=True)
        assert store.readiness()["served"] == 24


def test_multi_reader_batches_reverse_order_do_not_deadlock(database):
    with closing(PooledPostgresStore(database)) as store, ThreadPoolExecutor(max_workers=4) as workers:
        rows = [record(f"reader-{i}", f"imp-{i}") for i in range(10)]
        results = list(workers.map(lambda i: store.intake_served({"records": rows if i % 2 else list(reversed(rows))}, atomic=True), range(16)))
        assert sum(r["status"] == "accepted" for result in results for r in result["results"]) == 10
        assert store.readiness()["served"] == 10


def test_revocation_waits_for_intake_then_blocks_late_events(database, tmp_path, monkeypatch):
    reached, release = threading.Event(), threading.Event()
    original = _IntakeSession.persist

    def pause(session, *args, **kwargs):
        reached.set()
        assert release.wait(5)
        return original(session, *args, **kwargs)

    monkeypatch.setattr(_IntakeSession, "persist", pause)
    with closing(PooledPostgresStore(database)) as store, closing(PostgresStore(database)) as legacy, ThreadPoolExecutor(max_workers=2) as workers:
        incoming = workers.submit(store.intake_served, {"records": [record()]})
        try:
            assert reached.wait(3)
            deletion = workers.submit(Exporter(legacy, LocalSink(tmp_path)).delete, "reader")
            with pytest.raises(TimeoutError): deletion.result(timeout=.1)
        finally:
            release.set()
        assert incoming.result(timeout=3)["results"][0]["status"] == "accepted"
        deletion.result(timeout=3)
        assert legacy.counts() == {"served": 0, "actions": 0}
        assert store.intake_served({"records": [record()]})["results"][0]["code"] == "USER_REVOKED"
        with pytest.raises(InputError, match="USER_REVOKED"):
            store.intake_actions({"events": [event()]}, "reader", True)


def test_pool_exhaustion_and_lock_timeout_return_503_then_recover(database):
    config = Settings("pool-test-token-not-a-real-secret", database_url=database,
                      postgres_pool_enabled=True, postgres_pool_size=1, postgres_pool_timeout=.05)
    with TestClient(create_app(config), raise_server_exceptions=False) as client:
        client.headers["Authorization"] = "Bearer " + config.token
        body = {"records": [record()]}
        with client.app.state.store.pool.connection():
            assert client.post("/internal/served", json=body).status_code == 503
        with psycopg.connect(database, autocommit=True) as blocking:
            with blocking.transaction():
                blocking.execute("SELECT pg_advisory_xact_lock(%s)", (INTAKE_LOCK,))
                assert client.post("/internal/served", json=body).status_code == 503
        assert client.app.state.store.readiness()["served"] == 0
        assert client.post("/internal/served", json=body).json()["results"][0]["status"] == "accepted"
        assert client.post("/internal/served", json=body).json()["results"][0]["status"] == "duplicate"
        # A broken idle connection must never produce a successful ACK.
        with client.app.state.store.pool.connection() as connection:
            connection.close()
        assert client.post("/events", json={"events": [event()]}, headers={"x-news-reader": "reader", "x-collection-enabled": "true"}).json()["results"][0]["status"] == "accepted"


def test_full_pool_queue_returns_503_and_same_payload_retry_is_idempotent(database):
    config = Settings("pool-test-token-not-a-real-secret", database_url=database,
                      postgres_pool_enabled=True, postgres_pool_size=1, postgres_pool_timeout=5)
    with TestClient(create_app(config), raise_server_exceptions=False) as client:
        client.headers["Authorization"] = "Bearer " + config.token
        pool = client.app.state.store.pool
        body = {"records": [record()]}
        def borrow():
            with pool.connection():
                pass
        with ThreadPoolExecutor(max_workers=64) as workers:
            with pool.connection():
                pending = [workers.submit(borrow) for _ in range(64)]
                deadline = time.monotonic() + 3
                while pool.get_stats()["requests_waiting"] < 64 and time.monotonic() < deadline:
                    time.sleep(.01)
                assert pool.get_stats()["requests_waiting"] == 64
                response = client.post("/internal/served", json=body)
                assert response.status_code == 503
                assert response.json() == {"error": "STORAGE_UNAVAILABLE"}
            for future in pending:
                future.result(timeout=3)
        assert client.app.state.store.readiness()["served"] == 0
        assert client.post("/internal/served", json=body).json()["results"][0]["status"] == "accepted"
        assert client.post("/internal/served", json=body).json()["results"][0]["status"] == "duplicate"


def test_full_capacity_duplicate_invalid_and_atomic_rollback(database):
    with closing(PooledPostgresStore(database)) as store:
        row = record()
        store.intake_served({"records": [row]}, max_records=1)
        store.capacity_sample.expires_at = 0
        assert store.intake_served({"records": [row]}, atomic=True, max_records=1)["results"][0]["status"] == "duplicate"
        invalid = record("other", "bad", score=True)
        assert store.intake_served({"records": [invalid]}, max_records=1)["results"][0]["status"] == "rejected"
        with pytest.raises(InputError):
            store.intake_served({"records": [invalid]}, atomic=True, max_records=1)
        with pytest.raises(OverflowError):
            store.intake_served({"records": [record("other", "new")]}, atomic=True, max_records=1)
        assert store.readiness()["served"] == 1


def test_concurrent_delete_is_bounded_and_slot_recovers_after_failure(database, tmp_path, monkeypatch):
    reached, release = threading.Event(), threading.Event()
    monkeypatch.setattr("logging_service.gcs.GCSSink", lambda *args: LocalSink(tmp_path))
    original = Exporter.delete
    def failing_delete(self, reader):
        reached.set()
        assert release.wait(5)
        raise RuntimeError("synthetic deletion failure")
    config = Settings("pool-test-token-not-a-real-secret", database_url=database, postgres_pool_enabled=True)
    with TestClient(create_app(config), raise_server_exceptions=False) as client, ThreadPoolExecutor(max_workers=1) as workers:
        client.headers["Authorization"] = "Bearer " + config.token
        monkeypatch.setattr(Exporter, "delete", failing_delete)
        first = workers.submit(client.post, "/internal/delete-user", json={"reader_id": "reader"})
        try:
            assert reached.wait(3)
            # If another connection is attempted, this test fails instead of 503 DELETE_BUSY.
            with monkeypatch.context() as patch:
                def unexpected_connection(*args, **kwargs):
                    raise AssertionError("extra deletion connection")
                patch.setattr("logging_service.postgres.PostgresStore", unexpected_connection)
                busy = client.post("/internal/delete-user", json={"reader_id": "other"})
                assert busy.status_code == 503 and busy.json() == {"error": "DELETE_BUSY"}
                assert busy.headers["Retry-After"] == "1"
        finally:
            release.set()
        assert first.result(timeout=3).status_code == 503
        monkeypatch.setattr(Exporter, "delete", original)
        assert client.post("/internal/delete-user", json={"reader_id": "reader"}).json() == {"deleted": True}


def test_existing_export_format_and_new_arrivals_during_gcs_io(database, tmp_path):
    import json
    reached, release = threading.Event(), threading.Event()
    sink = LocalSink(tmp_path)
    original_put = sink.put

    def put(name, content):
        reached.set()
        assert release.wait(5)
        return original_put(name, content)

    sink.put = put
    with closing(PooledPostgresStore(database)) as store, closing(PostgresStore(database)) as legacy, ThreadPoolExecutor(max_workers=2) as workers:
        row = record()
        store.intake_served({"records": [row]})
        store.intake_actions({"events": [event()]}, "reader", True)
        exported = workers.submit(Exporter(legacy, sink).flush, True)
        try:
            assert reached.wait(3)
            assert store.intake_served({"records": [record("other", "late")]})["results"][0]["status"] == "accepted"
        finally:
            release.set()
        assert exported.result(timeout=3) == 2
        files = list(tmp_path.rglob("*.jsonl"))
        assert len(files) == 2
        served = next(json.loads(p.read_text()) for p in files if "served" in p.parts)
        assert {k: served[k] for k in row} == row
        assert "received_at" in served and "schema_version" not in served
        assert legacy.readiness()["pendingRecords"] == 1


def test_api_deletion_keeps_dedicated_export_connection_and_pool_usable(database, tmp_path, monkeypatch):
    sink = LocalSink(tmp_path)
    monkeypatch.setattr("logging_service.gcs.GCSSink", lambda *args: sink)
    config = Settings("pool-test-token-not-a-real-secret", database_url=database, postgres_pool_enabled=True)
    with TestClient(create_app(config)) as client:
        client.headers["Authorization"] = "Bearer " + config.token
        assert client.post("/internal/served", json={"records": [record()]}).status_code == 200
        with closing(PostgresStore(database)) as legacy:
            assert Exporter(legacy, sink).flush(True) == 1
        assert list(tmp_path.rglob("*.jsonl"))
        assert client.post("/internal/delete-user", json={"reader_id": "reader"}).json() == {"deleted": True}
        assert not list(tmp_path.rglob("*.jsonl"))
        assert client.post("/internal/served", json={"records": [record()]}).json()["results"][0]["code"] == "USER_REVOKED"
        assert client.post("/internal/served", json={"records": [record("another", "new")]}).json()["results"][0]["status"] == "accepted"


def test_reader_lock_is_shared_between_independent_pools(database, caplog):
    with closing(PooledPostgresStore(database)) as first, closing(PooledPostgresStore(database)) as second:
        with psycopg.connect(database, autocommit=True) as blocking:
            with blocking.transaction():
                blocking.execute("SELECT pg_advisory_xact_lock(%s,%s)", (READER_NAMESPACE, lock_key("blocked-reader")))
                assert first.intake_served({"records": [record("free-reader", "free")]})["results"][0]["status"] == "accepted"
                with pytest.raises(psycopg.errors.LockNotAvailable):
                    second.intake_served({"records": [record("blocked-reader", "blocked")]})
        assert second.intake_served({"records": [record("blocked-reader", "blocked")]})["results"][0]["status"] == "accepted"
        diagnostics = [r.getMessage() for r in caplog.records if "logging_pool_transaction" in r.getMessage()]
        assert diagnostics and "reader_wait_ms=" in diagnostics[0]
        assert all("blocked-reader" not in message for message in diagnostics)


def test_capacity_samples_are_per_pool_and_legacy_counts_remain_exact(database, monkeypatch):
    monkeypatch.setattr("logging_service.postgres_pool.CAPACITY_SAMPLE_SECONDS", 60)
    with closing(PooledPostgresStore(database)) as first, closing(PooledPostgresStore(database)) as second, closing(PostgresStore(database)) as legacy:
        for store in (first, second):
            with store.session() as session:
                assert store.capacity_sample.read(session.db) == 0
        legacy.intake_served({"records": [record(f"r-{i}", f"i-{i}") for i in range(5)]}, max_records=5)
        for i, store in enumerate((first, second)):
            store.intake_served({"records": [record(f"pool-{i}", f"pool-{i}")]}, max_records=5)
            store.capacity_sample.expires_at = 0
            with pytest.raises(OverflowError):
                store.intake_served({"records": [record(f"blocked-{i}", f"blocked-{i}")]}, max_records=5)
        assert legacy.counts() == {"served": 7, "actions": 0}
        with pytest.raises(OverflowError):
            legacy.intake_served({"records": [record("legacy", "blocked-legacy")]}, max_records=5)


def test_pooled_intake_commits_during_interval_preparation(database, monkeypatch):
    reached, release = threading.Event(), threading.Event()
    with closing(PostgresStore(database)) as worker, closing(PooledPostgresStore(database)) as intake:
        intake.intake_served({"records": [record()]})
        insert = worker._insert_export_groups
        def pause(*args):
            reached.set()
            assert release.wait(5)
            return insert(*args)
        monkeypatch.setattr(worker, "_insert_export_groups", pause)
        with ThreadPoolExecutor(max_workers=2) as threads:
            exporting = threads.submit(worker.prepare_exports)
            try:
                assert reached.wait(3)
                result = threads.submit(intake.intake_served, {"records": [record("other", "other")]})
                assert result.result(timeout=2)["results"][0]["status"] == "accepted"
                assert not exporting.done()
            finally:
                release.set()
            exporting.result(timeout=5)


def test_counts_track_rollback_delete_and_legacy_writer(database):
    with closing(PostgresStore(database)) as legacy, closing(PooledPostgresStore(database)) as pooled:
        legacy.intake_served({"records": [record()]})
        pooled.intake_actions({"events": [event()]}, "reader", True)
        assert legacy.counts() == {"served": 1, "actions": 1}
        with pytest.raises(RuntimeError):
            with legacy.transaction():
                legacy.db.execute("DELETE FROM action_records")
                raise RuntimeError("rollback")
        assert legacy.counts() == {"served": 1, "actions": 1}
        legacy.revoke("reader")
        legacy.finish_deletion("reader")
        assert legacy.counts() == {"served": 0, "actions": 0}


def test_prune_releases_gate_between_pages_and_counts(database, monkeypatch):
    from contextlib import contextmanager
    import logging_service.postgres as postgres
    monkeypatch.setattr(postgres, "PRUNE_BATCH_SIZE", 2)
    now = int(time.time() * 1000)
    old = now - 26 * 60 * 60 * 1000
    with closing(PostgresStore(database, now=lambda: old)) as worker, closing(PooledPostgresStore(database)) as intake:
        worker.intake_served({"records": [dict(record(impression=f"old-{i}"), served_at=iso(old)) for i in range(5)]})
        worker.prepare_exports()
        worker.db.execute("UPDATE export_jobs SET status='uploaded', storage_receipt='{}'::jsonb || jsonb_build_object('generation','test')")
        worker.now = lambda: now
        original = worker.transaction
        progress = []
        @contextmanager
        def transaction(**kwargs):
            with original(**kwargs):
                yield
            if not progress and worker.counts()["served"] == 3:
                progress.append(intake.intake_served({"records": [record("new", "new")]}))
        monkeypatch.setattr(worker, "transaction", transaction)
        assert worker.prune_exported_records() == {"served": 5, "actions": 0}
        assert progress[0]["results"][0]["status"] == "accepted"
        assert worker.counts() == {"served": 1, "actions": 0}
        assert all(j["content"] == "" for j in worker.db.execute("SELECT * FROM export_jobs"))


def test_interval_select_preserves_boundaries_format_and_retry(database):
    now = int(time.time() * 1000)
    with closing(PostgresStore(database, now=lambda: now)) as store:
        for offset, identity in [(-1, "before"), (0, "start"), (999, "inside"), (1000, "end")]:
            store.now = lambda offset=offset: now + offset
            store.intake_served({"records": [record(impression=identity)]})
            store.intake_actions({"events": [event(identity)]}, "reader", True)
        store.prepare_exports((iso(now), iso(now + 1000)), "window")
        jobs = store.jobs(True)
        assert sum(j["row_count"] for j in jobs) == 4
        assert all(j["object_name"].endswith(".jsonl.gz") for j in jobs)
        ids = {j["job_id"] for j in jobs}
        assert {r["impression_id"] for j in jobs for r in map(json.loads, j["content"].splitlines())} == {"start", "inside"}
        store.prepare_exports((iso(now), iso(now + 1000)), "window")
        assert {j["job_id"] for j in store.jobs(True)} == ids


def test_interval_failure_rolls_back_all_preparation_and_retry(database, monkeypatch):
    with closing(PostgresStore(database)) as store:
        store.intake_served({"records": [record("first", "first"), record("second", "second")]})
        insert, calls = store._insert_export_groups, []
        def fail(*args):
            result = insert(*args)
            calls.append(result)
            if len(calls) == 2:
                raise RuntimeError("interrupted")
            return result
        monkeypatch.setattr(store, "_insert_export_groups", fail)
        with pytest.raises(RuntimeError, match="interrupted"):
            store.prepare_exports()
        assert store.jobs(True) == []
        assert store.db.execute("SELECT count(*) FROM export_members").fetchone()[0] == 0
        monkeypatch.setattr(store, "_insert_export_groups", insert)
        store.prepare_exports()
        assert sum(j["row_count"] for j in store.jobs(True)) == 2


def test_interval_over_500_rows_is_not_split_at_old_page_boundary(database):
    now = int(time.time() * 1000)
    with closing(PostgresStore(database, now=lambda: now)) as store:
        for batch in range(6):
            store.intake_served({"records": [record(impression=f"row-{batch}-{i}") for i in range(100)]})
        store.prepare_exports((iso(now), iso(now + 1)), "window")
        jobs = store.jobs(True)
        assert len(jobs) == 1 and jobs[0]["row_count"] == 600
        store.prepare_exports((iso(now + 1), iso(now + 2)), "empty-window")
        assert len(store.jobs(True)) == 1


def test_inserted_transaction_does_not_block_unrelated_writer(database, monkeypatch):
    reached, release = threading.Event(), threading.Event()
    persist = _IntakeSession.persist

    def pause_after_insert(session, *args, **kwargs):
        result = persist(session, *args, **kwargs)
        if "slow" in session.readers:
            reached.set()
            assert release.wait(5)
        return result

    monkeypatch.setattr(_IntakeSession, "persist", pause_after_insert)
    with closing(PooledPostgresStore(database)) as store, ThreadPoolExecutor(max_workers=2) as workers:
        slow = workers.submit(store.intake_served, {"records": [record("slow", "slow")]})
        try:
            assert reached.wait(3)
            fast = workers.submit(store.intake_served, {"records": [record("fast", "fast")]})
            assert fast.result(timeout=2)["results"][0]["status"] == "accepted"
            assert not slow.done()  # A global counter trigger would block fast here.
        finally:
            release.set()
        assert slow.result(timeout=3)["results"][0]["status"] == "accepted"


def test_insert_first_preserves_batch_contract_and_atomic_conflict_rollback(database, monkeypatch):
    from test_batch_intake import exercise_batch
    monkeypatch.setattr("logging_service.postgres_pool.CAPACITY_SAMPLE_SECONDS", 0)
    with closing(PooledPostgresStore(database)) as store, closing(PostgresStore(database)) as inspect:
        with store.session(["reader"]) as session:
            exercise_batch(session)
        old = record("other", "existing")
        store.intake_served({"records": [old]})
        mismatch = {**old, "article_id": "different"}
        assert [r["status"] for r in store.intake_served({"records": [mismatch, old]})["results"]] == ["rejected", "duplicate"]
        with pytest.raises(InputError, match="IMPRESSION_ID_CONFLICT"):
            store.intake_served({"records": [record("other", "new"), mismatch]}, atomic=True)
        assert inspect.get("served_records", "impression_id", "new") is None


def test_new_rows_do_not_select_existing_ids_and_conflicts_read_after_insert(database, monkeypatch):
    from logging_service.postgres import Database
    queries = []
    execute = Database.execute

    def trace(db, query, values=None):
        queries.append(query)
        return execute(db, query, values)

    with closing(PooledPostgresStore(database)) as store:
        monkeypatch.setattr(Database, "execute", trace)
        row = record()
        store.intake_served({"records": [row]})
        assert not any(q.startswith("SELECT") and "impression_id IN" in q for q in queries)
        queries.clear()
        store.intake_served({"records": [row]})
        insert_at = next(i for i, q in enumerate(queries) if q.startswith("INSERT INTO served_records"))
        lookup_at = next(i for i, q in enumerate(queries) if q.startswith("SELECT impression_id,canonical_hash"))
        assert insert_at < lookup_at
        queries.clear()
        store.intake_actions({"events": [event()]}, "reader", True)
        assert not any(q.startswith("SELECT") and "event_id IN" in q for q in queries)


def test_global_event_pk_and_conflicting_payloads_keep_original_owner(database):
    with closing(PooledPostgresStore(database)) as store, ThreadPoolExecutor(max_workers=2) as workers:
        store.intake_served({"records": [record("first", "first"), record("second", "second")]})
        click = event("first")
        rival = {**click, "impression_id": "second"}
        results = list(workers.map(lambda pair: store.intake_actions(
            {"events": [pair[1]]}, pair[0], True)["results"][0], [("first", click), ("second", rival)]))
        assert sum(r["status"] == "accepted" for r in results) == 1
        assert sum(r.get("code") == "EVENT_ID_CONFLICT" for r in results) == 1
        rejected = next(r for r in results if r["status"] == "rejected")
        assert rejected == {"event_id": click["event_id"], "status": "rejected", "code": "EVENT_ID_CONFLICT"}
        winner = 0 if results[0]["status"] == "accepted" else 1
        reader, saved = [("first", click), ("second", rival)][winner]
        mismatched = {**saved, "event_type": "like"}
        result = store.intake_actions({"events": [mismatched, saved, saved]}, reader, True)["results"]
        assert [r["status"] for r in result] == ["rejected", "duplicate", "duplicate"]
        assert store.intake_actions({"events": [saved]}, reader, True, source="simulator")["results"][0]["code"] == "EVENT_ID_CONFLICT"
        assert store.readiness()["actions"] == 1


def test_sample_expiry_recovers_after_deletion_and_duplicate_at_capacity(database, monkeypatch):
    import logging_service.postgres_pool as pool_module
    now = [100.0]
    monkeypatch.setattr(pool_module.time, "monotonic", lambda: now[0])
    with closing(PooledPostgresStore(database)) as store, closing(PostgresStore(database)) as legacy:
        row = record()
        store.intake_served({"records": [row]}, max_records=1)
        now[0] += 2
        assert store.intake_served({"records": [row]}, max_records=1)["results"][0]["status"] == "duplicate"
        with pytest.raises(OverflowError):
            store.intake_served({"records": [record("next", "next")]}, max_records=1)
        legacy.revoke("reader")
        legacy.finish_deletion("reader")
        with pytest.raises(OverflowError):
            store.intake_served({"records": [record("next", "next")]}, max_records=1)
        now[0] += 2
        assert store.intake_served({"records": [record("next", "next")]}, max_records=1)["results"][0]["status"] == "accepted"


def test_v1_upgrade_preserves_logs_removes_counter_and_is_repeatable(database):
    with closing(PostgresStore(database)) as legacy:
        legacy.intake_served({"records": [record()]})
        legacy.db.execute("CREATE TABLE inbox_counts(singleton BOOLEAN PRIMARY KEY, served BIGINT, actions BIGINT)")
        legacy.db.execute("INSERT INTO inbox_counts VALUES(TRUE,1,0)")
        legacy.db.execute("""CREATE FUNCTION update_inbox_counts() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN UPDATE inbox_counts SET served=served+1; RETURN NULL; END; $$""")
        legacy.db.execute("CREATE TRIGGER served_inbox_count AFTER INSERT ON served_records FOR EACH ROW EXECUTE FUNCTION update_inbox_counts()")
        legacy.db.execute("CREATE TRIGGER actions_inbox_count AFTER INSERT ON action_records FOR EACH ROW EXECUTE FUNCTION update_inbox_counts()")
        legacy.db.execute("UPDATE schema_version SET version=1")
    with pytest.raises(RuntimeError, match="UNSUPPORTED_POSTGRES_SCHEMA_VERSION"):
        PostgresStore(database)
    for _ in range(2):
        with closing(PostgresStore(database, initialize=True)) as migrated:
            assert migrated.counts() == {"served": 1, "actions": 0}
            assert migrated.db.execute("SELECT to_regclass('inbox_counts')").fetchone()[0] is None
            assert migrated.db.execute("SELECT count(*) FROM pg_trigger WHERE tgname IN ('served_inbox_count','actions_inbox_count')").fetchone()[0] == 0
            assert migrated.db.execute("SELECT version FROM schema_version").fetchone()[0] == 2


def _sampled_process(database_url, process_index, messages, release):
    # Freeze one sample window so process startup/scheduler latency cannot change
    # the concurrency scenario. Production's window is one second, not 60.
    import logging_service.postgres_pool as pool_module
    pool_module.CAPACITY_SAMPLE_SECONDS = 60
    with closing(PooledPostgresStore(database_url, pool_size=1)) as store:
        with store.session() as session:
            assert store.capacity_sample.read(session.db) == 0
        messages.put("ready")
        assert release.wait(10)
        statuses = []
        for i in range(3):
            statuses.append(store.intake_served({"records": [record(
                f"process-{process_index}", f"process-{process_index}-{i}")]}, max_records=2)["results"][0]["status"])
        store.capacity_sample.expires_at = 0
        try:
            store.intake_served({"records": [record(f"process-{process_index}", f"blocked-{process_index}")]}, max_records=2)
        except OverflowError:
            messages.put(statuses + ["full"])
        else:
            raise AssertionError("fresh snapshot must reject")


def test_independent_processes_reuse_stale_samples_then_reject(database):
    context = multiprocessing.get_context("spawn")
    messages, release = context.Queue(), context.Event()
    processes = [context.Process(target=_sampled_process, args=(database, i, messages, release)) for i in range(2)]
    try:
        for process in processes:
            process.start()
        assert [messages.get(timeout=15) for _ in processes] == ["ready", "ready"]
        release.set()
        assert [messages.get(timeout=15) for _ in processes] == [["accepted"] * 3 + ["full"]] * 2
        for process in processes:
            process.join(timeout=10)
            assert process.exitcode == 0
        with closing(PostgresStore(database)) as store:
            assert store.counts() == {"served": 6, "actions": 0}
    finally:
        release.set()
        for process in processes:
            if process.is_alive():
                process.terminate()
                process.join(timeout=5)
        messages.close()
        messages.join_thread()


def test_pk_waiting_for_rollback_inserts_instead_of_reporting_duplicate(database):
    with closing(PooledPostgresStore(database)) as first, closing(PooledPostgresStore(database)) as second, ThreadPoolExecutor(max_workers=1) as workers:
        row = record("first", "shared")
        rival = {**row, "reader_id": "second"}
        with pytest.raises(RuntimeError, match="rollback first writer"):
            with first.session(["first"]) as session:
                with session.transaction():
                    session.intake_served({"records": [row]})
                    writer_pid = session.connection.info.backend_pid
                    pending = workers.submit(second.intake_served, {"records": [rival]})
                    # Verify a real PostgreSQL PK wait rather than a scheduler delay.
                    deadline = time.monotonic() + .8
                    while True:
                        blocked = session.connection.execute(
                            "SELECT count(*) AS n FROM pg_stat_activity WHERE %s = ANY(pg_blocking_pids(pid))",
                            (writer_pid,)).fetchone()["n"]
                        if blocked:
                            break
                        assert time.monotonic() < deadline
                        time.sleep(.01)
                    assert not pending.done()
                    raise RuntimeError("rollback first writer")
        assert pending.result(timeout=3)["results"] == [{"impression_id": "shared", "status": "accepted"}]
        with closing(PostgresStore(database)) as inspect:
            assert inspect.get("served_records", "impression_id", "shared")["reader_id"] == "second"


def test_cross_reader_served_conflict_does_not_echo_stored_payload(database):
    with closing(PooledPostgresStore(database)) as store:
        row = record("private-owner", "shared", score=.123, model_version="private-model")
        store.intake_served({"records": [row]})
        assert store.intake_served({"records": [{**row, "reader_id": "caller"}]}) == {
            "results": [{"impression_id": "shared", "status": "rejected", "code": "IMPRESSION_ID_CONFLICT"}]}


def test_capacity_refresh_timeout_returns_503_and_retry_commits_once(database):
    config = Settings("pool-test-token-not-a-real-secret", database_url=database, postgres_pool_enabled=True)
    with TestClient(create_app(config), raise_server_exceptions=False) as client:
        client.headers["Authorization"] = "Bearer " + config.token
        body = {"records": [record()]}
        with client.app.state.store.capacity_sample.lock:
            response = client.post("/internal/served", json=body)
            assert response.status_code == 503
            assert response.json() == {"error": "STORAGE_UNAVAILABLE"}
        assert client.app.state.store.readiness()["served"] == 0
        assert client.post("/internal/served", json=body).json()["results"][0]["status"] == "accepted"
        assert client.post("/internal/served", json=body).json()["results"][0]["status"] == "duplicate"
