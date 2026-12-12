import json
import os
import gzip
import re
import time
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from logging_service.app import Settings, create_app
from logging_service.exporter import Exporter
from logging_service.gcs import GCSSink
from logging_service.interval_export import export_interval
from logging_service.postgres import PostgresStore
from logging_service.postgres_pool import PooledPostgresStore
from logging_service.schema import iso

pytestmark = pytest.mark.skipif(not os.environ.get("TEST_POSTGRES_URL") or not os.environ.get("STORAGE_EMULATOR_HOST"), reason="Opt-in PostgreSQL + GCS emulator integration")
TOKEN = "postgres-integration-test-token-only"


@pytest.fixture
def empty_database():
    # Never truncate a supplied database. Create and remove only a unique test DB.
    url = os.environ["TEST_POSTGRES_URL"]
    name = "logging_test_" + uuid4().hex
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    config = conninfo_to_dict(url)
    config["dbname"] = name
    try:
        yield make_conninfo(**config)
    finally:
        with psycopg.connect(url, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))


@pytest.fixture
def database(empty_database):
    with closing(PostgresStore(empty_database, initialize=True)):
        pass
    return empty_database


@pytest.fixture
def sink():
    sink = GCSSink("integration-raw-logs", "local-integration", uuid4().hex)
    if not sink.bucket.exists():
        sink.client.create_bucket(sink.bucket)
    return sink


def records(now=None):
    stamp = iso(now if now is not None else int(time.time() * 1000))
    row = dict(request_id="req", impression_id="imp", reader_id="reader", article_id="a", position=1, served_at=stamp)
    event = dict(event_id=str(uuid4()), event_type="article_open", event_time=stamp, impression_id="imp", page_type="list")
    return row, event


@pytest.mark.parametrize("pooled", [False, True])
def test_postgres_commit_ack_and_worker_receipt(database, sink, pooled):
    config = Settings(TOKEN, database_url=database, gcs_bucket=sink.bucket.name, gcs_project="local-integration", gcs_prefix=sink.prefix,
                      postgres_pool_enabled=pooled)
    row, event = records()
    backend_time = datetime.now(timezone.utc).replace(microsecond=654367)
    row["served_at"] = backend_time.isoformat()
    metadata = dict(score=0.42, model_version="ctr-v3", features_as_of="2026-01-01T00:00:00.123456Z")
    row.update(metadata)
    with TestClient(create_app(config)) as client:
        client.headers["Authorization"] = f"Bearer {TOKEN}"
        assert client.post("/internal/served", json={"records": [row]}).json()["results"][0]["status"] == "accepted"
        headers = {"x-news-reader": "reader", "x-collection-enabled": "true"}
        assert client.post("/events", json={"events": [event]}, headers=headers).json()["results"][0]["status"] == "accepted"
        assert client.post("/events", json={"events": [event]}, headers=headers).json()["results"][0]["status"] == "duplicate"
        assert client.get("/ready").json()["exporter"]["mode"] == "airflow"
    store = PostgresStore(database)
    assert store.counts() == {"served": 1, "actions": 1}
    assert Exporter(store, sink).flush(True) == 2
    jobs = store.db.execute("SELECT * FROM export_jobs").fetchall()
    assert all(j["status"] == "uploaded" and j["storage_receipt"]["generation"] for j in jobs)
    served_job = next(job for job in jobs if job["stream"] == "served")
    exported = json.loads(sink.bucket.blob(f"{sink.prefix}/{served_job['object_name']}").download_as_text())
    assert {key: exported[key] for key in metadata} == metadata
    assert exported["served_at"] == backend_time.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    assert store.db.execute("SELECT count(*) FROM pg_partitioned_table WHERE partrelid IN (SELECT oid FROM pg_class WHERE relnamespace='behavior_logging'::regnamespace)").fetchone()[0] == 0
    store.close()


def test_upload_ack_loss_reuses_same_name_generation(database, sink):
    row, event = records()
    store = PostgresStore(database)
    store.intake_served({"records": [row]})
    store.intake_actions({"events": [event]}, "reader", True)

    def fail_after_upload(job):
        raise OSError("process lost response after successful object write")

    assert Exporter(store, sink, fail_after_upload).flush(True) == 0
    jobs = store.jobs(True)
    generations = {}
    for job in jobs:
        blob = sink.blob(job["object_name"])
        blob.reload()
        generations[job["job_id"]] = str(blob.generation)
    store.close()
    store = PostgresStore(database)
    assert Exporter(store, sink).flush(True) == 2
    assert len(list(sink.client.list_blobs(sink.bucket, prefix=sink.prefix))) == 4
    for job in store.db.execute("SELECT * FROM export_jobs").fetchall():
        assert job["storage_receipt"]["generation"] == generations[job["job_id"]]
        assert sink.blob(job["object_name"]).download_as_bytes() == job["content"].encode()
    store.close()


def test_conflict_never_overwrites_and_failed_upload_stays_pending(database, sink):
    store = PostgresStore(database)
    row, _ = records()
    store.intake_served({"records": [row]})
    store.prepare_exports()
    job = store.jobs(True)[0]
    sink.put(job["object_name"], "different content")
    assert Exporter(store, sink).flush(True) == 0
    assert store.jobs(True)[0]["status"] == "prepared"
    assert sink.blob(job["object_name"]).download_as_bytes() == b"different content"
    store.close()


def test_retention_preserves_failed_exports_and_gcs_deletion_metadata(database, sink):
    now = int(time.time() * 1000)
    store = PostgresStore(database, now=lambda: now)
    row, event = records(now)
    store.intake_served({"records": [row]})
    store.intake_actions({"events": [event]}, "reader", True)
    store.prepare_exports()
    action_job = next(job for job in store.jobs(True) if job["stream"] == "actions")
    sink.put(action_job["object_name"], "different content")
    exporter = Exporter(store, sink)
    assert exporter.flush(True) == 1
    now += 24 * 60 * 60 * 1000 + 1
    assert store.prune_exported_records() == {"actions": 0, "served": 0}
    assert store.counts() == {"actions": 1, "served": 0}
    assert store.jobs(True)[0]["job_id"] == action_job["job_id"]

    sink.remove(action_job["object_name"])
    assert exporter.flush(True) == 1
    assert store.prune_exported_records() == {"actions": 1, "served": 1}
    assert store.prune_exported_records() == {"actions": 0, "served": 0}
    assert store.counts() == {"actions": 0, "served": 0}
    assert store.db.execute("SELECT count(*) FROM export_jobs WHERE content=''").fetchone()[0] == 2
    assert len(list(sink.client.list_blobs(sink.bucket, prefix=sink.prefix))) == 4
    exporter.delete("reader")
    assert not list(sink.client.list_blobs(sink.bucket, prefix=sink.prefix))
    store.close()


@pytest.mark.parametrize("pooled", [False, True])
def test_uploaded_payload_cleanup_preserves_late_actions_and_retries(database, sink, pooled):
    with closing(PostgresStore(database)) as worker, closing(
        (PooledPostgresStore if pooled else PostgresStore)(database)
    ) as api:
        row, event = records()
        assert api.intake_served({"records": [row]})["results"][0]["status"] == "accepted"
        assert api.intake_actions({"events": [event]}, "reader", True)["results"][0]["status"] == "accepted"
        assert worker.prune_exported_records() == {"actions": 0, "served": 0}
        assert worker.counts() == {"actions": 1, "served": 1}

        exporter = Exporter(worker, sink)
        assert exporter.flush(True) == 2
        assert worker.prune_exported_records() == {"actions": 0, "served": 0}
        assert worker.counts() == {"actions": 0, "served": 0}
        assert worker.get("served_records", "impression_id", "imp")["canonical_json"] == ""
        assert worker.get("action_records", "event_id", event["event_id"])["canonical_json"] == ""
        assert exporter.flush(True) == 0
        assert len(list(sink.client.list_blobs(sink.bucket, prefix=sink.prefix))) == 4

        assert api.intake_served({"records": [row]})["results"][0]["status"] == "duplicate"
        assert api.intake_actions({"events": [event]}, "reader", True)["results"][0]["status"] == "duplicate"
        changed = {**event, "event_type": "like"}
        assert api.intake_actions({"events": [changed]}, "reader", True)["results"][0]["code"] == "EVENT_ID_CONFLICT"
        late = {**changed, "event_id": str(uuid4())}
        assert api.intake_actions({"events": [late]}, "reader", True, max_records=1)["results"][0]["status"] == "accepted"
        assert exporter.flush(True) == 1
        exporter.delete("reader")
        assert not list(sink.client.list_blobs(sink.bucket, prefix=sink.prefix))
        assert worker.get("served_records", "impression_id", "imp") is None


def test_multiple_api_connections_and_worker_lock(database, sink):
    store = PostgresStore(database)
    row, event = records()
    store.intake_served({"records": [row]})

    def receive(_):
        other = PostgresStore(database)
        try:
            return other.intake_actions({"events": [event]}, "reader", True)["results"][0]["status"]
        finally:
            other.close()

    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(receive, range(12)))
    assert results.count("accepted") == 1
    assert results.count("duplicate") == 11
    other = PostgresStore(database)
    with store.export_lock() as acquired:
        assert acquired
        assert Exporter(other, sink).flush(True) == 0
        # Intake uses a different transaction lock, so it is not blocked by GCS work.
        assert other.intake_actions({"events": [{**event, "event_id": str(uuid4())}]}, "reader", True)["results"][0]["status"] == "accepted"
    assert Exporter(other, sink).flush(True) == 2
    other.close()
    store.close()


def test_five_minute_event_time_and_late_arrival(database, sink):
    # Fixed clock ensures tests do not depend on today's calendar date.
    now = 1793664600000  # 2026-11-03T00:10:00Z
    store = PostgresStore(database, now=lambda: now)
    row, event = records(now - 301000)
    store.intake_served({"records": [row]})
    store.intake_actions({"events": [event]}, "reader", True)
    assert Exporter(store, sink).flush(True) == 2
    late = {**event, "event_id": str(uuid4())}
    store.intake_actions({"events": [late]}, "reader", True)
    assert Exporter(store, sink).flush(True) == 1
    jobs = store.db.execute("SELECT * FROM export_jobs WHERE stream='actions'").fetchall()
    assert len(jobs) == 2 and jobs[0]["partition_path"] == jobs[1]["partition_path"]
    assert jobs[0]["object_name"] != jobs[1]["object_name"]
    assert "minute=00" in jobs[0]["object_name"]
    store.close()


def test_airflow_interval_export_retry_and_delete(database, sink, monkeypatch):
    start = int(time.time() * 1000)
    clock = start
    store = PostgresStore(database, now=lambda: clock)
    row, event = records()
    store.intake_served({"records": [row]})
    store.intake_actions({"events": [event]}, "reader", True)
    clock = start + 1000
    store.intake_served({"records": [{**row, "impression_id": "next-interval"}]})
    monkeypatch.setenv("LOGGING_DATABASE_URL", database)
    monkeypatch.setenv("GCS_BUCKET", sink.bucket.name)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "local-integration")
    monkeypatch.setenv("GCS_PREFIX", sink.prefix)
    bounds = tuple(datetime.fromtimestamp(ms / 1000, timezone.utc) for ms in (start, clock))
    assert export_interval(*bounds) == 2
    files = [blob for blob in sink.client.list_blobs(sink.bucket, prefix=sink.prefix) if blob.name.endswith(".jsonl.gz")]
    assert len(files) == 2
    assert {json.loads(gzip.decompress(blob.download_as_bytes()))["impression_id"] for blob in files} == {"imp"}
    assert export_interval(*bounds) == 0
    assert store.readiness()["pendingRecords"] == 1
    assert not store.jobs(True)
    Exporter(store, sink).delete("reader")
    assert store.counts() == {"served": 0, "actions": 0}
    assert not list(sink.client.list_blobs(sink.bucket, prefix=sink.prefix))
    store.close()


def test_airflow_database_role_can_export_retry_and_prune(empty_database, sink, monkeypatch):
    database = empty_database
    role = "logging_airflow_" + uuid4().hex
    password = uuid4().hex
    config = conninfo_to_dict(database)
    airflow_url = make_conninfo(database, user=role, password=password)
    grants = (Path(__file__).parents[1] / "sql" / "airflow-grants.sql").read_text(encoding="utf-8")
    with psycopg.connect(database, autocommit=True) as owner:
        owner.execute(sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(
            sql.Identifier(role), sql.Literal(password)))
        try:
            with pytest.raises(RuntimeError, match="POSTGRES_SCHEMA_NOT_INITIALIZED"):
                PostgresStore(airflow_url)
            with closing(PostgresStore(database, initialize=True)):
                pass
            with pytest.raises(psycopg.errors.InsufficientPrivilege, match="behavior_logging"):
                PostgresStore(airflow_url)

            variables = {"logging_database": config["dbname"], "airflow_role": role}
            owner.execute(re.sub(r':"([a-z_]+)"',
                                 lambda match: sql.Identifier(variables[match[1]]).as_string(),
                                 grants))
            start = int(time.time() * 1000) - 25 * 60 * 60 * 1000
            row, event = records(start)
            with closing(PostgresStore(database, now=lambda: start)) as api:
                assert api.intake_served({"records": [row]})["results"][0]["status"] == "accepted"
                assert api.intake_actions({"events": [event]}, "reader", True)["results"][0]["status"] == "accepted"
                api.intake_served({"records": [{**row, "impression_id": "not-exported"}]})
                api.db.execute("UPDATE served_records SET received_at=? WHERE impression_id=?",
                               (iso(start + 1000), "not-exported"))

            monkeypatch.setenv("LOGGING_DATABASE_URL", airflow_url)
            monkeypatch.setenv("GCS_BUCKET", sink.bucket.name)
            monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "local-integration")
            monkeypatch.setenv("GCS_PREFIX", sink.prefix)
            bounds = tuple(datetime.fromtimestamp(ms / 1000, timezone.utc)
                           for ms in (start, start + 1000))
            def fail_put(*args):
                raise OSError("simulated upload failure")

            with monkeypatch.context() as failure:
                failure.setattr(GCSSink, "put", fail_put)
                with pytest.raises(OSError, match="simulated upload failure"):
                    export_interval(*bounds)
            with closing(PostgresStore(airflow_url)) as airflow:
                assert any(job["last_error"] for job in airflow.jobs(force=True))
            assert export_interval(*bounds) == 2
            before = {b.name: b.generation for b in sink.client.list_blobs(sink.bucket, prefix=sink.prefix)}
            assert len(before) == 4
            assert export_interval(*bounds) == 0
            assert before == {b.name: b.generation for b in sink.client.list_blobs(sink.bucket, prefix=sink.prefix)}

            with closing(PostgresStore(airflow_url)) as airflow:
                permissions = airflow.connection.execute("""
                    SELECT has_database_privilege(current_database(), 'CREATE') AS database_create,
                           has_schema_privilege('behavior_logging', 'CREATE') AS schema_create
                """).fetchone()
                assert permissions == {"database_create": False, "schema_create": False}
                assert airflow.prune_exported_records() == {"served": 1, "actions": 1}
                assert airflow.counts() == {"served": 1, "actions": 0}
        finally:
            owner.execute(sql.SQL("DROP OWNED BY {}").format(sql.Identifier(role)))
            owner.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))


def test_manifest_ack_loss_and_db_reconnection(database, sink, monkeypatch):
    store = PostgresStore(database)
    row, event = records()
    store.intake_served({"records": [row]})
    # Simulate a closed backend connection. The next intake opens a new connection.
    store.connection.close()
    assert store.intake_actions({"events": [event]}, "reader", True)["results"][0]["status"] == "accepted"
    real_mark = store.mark

    def fail_state_commit(job, error=None, receipt=None):
        if error is None:
            raise OSError("lost database response after manifest upload")
        return real_mark(job, error)

    monkeypatch.setattr(store, "mark", fail_state_commit)
    assert Exporter(store, sink).flush(True) == 0
    before = {blob.name: str(blob.generation) for blob in sink.client.list_blobs(sink.bucket, prefix=sink.prefix)}
    assert len(before) == 4
    monkeypatch.setattr(store, "mark", real_mark)
    assert Exporter(store, sink).flush(True) == 2
    after = {blob.name: str(blob.generation) for blob in sink.client.list_blobs(sink.bucket, prefix=sink.prefix)}
    assert before == after
    store.close()


@pytest.mark.parametrize("pooled", [False, True])
def test_postgres_file_batch_atomicity(database, sink, pooled):
    config = Settings(TOKEN, database_url=database, postgres_pool_enabled=pooled)
    row, _ = records()
    with TestClient(create_app(config)) as client:
        client.headers["Authorization"] = f"Bearer {TOKEN}"
        assert client.post("/internal/served", json={"records": [row]}).status_code == 200
        rows = [{**row, "impression_id": "new-imp"}, {**row, "position": 2}]
        response = client.post("/internal/served-file", files={"file": ("feed.jsonl", "\n".join(json.dumps(r) for r in rows), "application/x-ndjson")}, data={"request_id": "req", "expected_item_count": "2"})
        assert response.status_code == 400
        assert client.get("/ready").json()["served"] == 1


def test_lost_worker_lease_delete_then_late_gcs_write_is_swept(database, sink):
    worker = PostgresStore(database)
    deleter = PostgresStore(database)
    row, _ = records()
    worker.intake_served({"records": [row]})
    before_write, resume = threading.Event(), threading.Event()
    original_put = sink.put

    class PausedSink:
        def put(self, name, content):
            if name.endswith(".jsonl"):
                before_write.set()
                assert resume.wait(10)
            return original_put(name, content)

        def remove(self, name):
            return sink.remove(name)

    pid = worker.connection.info.backend_pid
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(Exporter(worker, PausedSink()).flush, True)
        try:
            assert before_write.wait(10)
            with psycopg.connect(database, autocommit=True) as admin:
                admin.execute("SELECT pg_terminate_backend(%s)", (pid,))
            Exporter(deleter, sink).delete("reader")
            assert deleter.counts() == {"served": 0, "actions": 0}
            assert len(deleter.deletion_targets()) == 2
        finally:
            resume.set()
        with pytest.raises(Exception):
            future.result(timeout=10)
    worker.close()
    # The already-issued external upload can still finish after deletion.
    names = [b.name for b in sink.client.list_blobs(sink.bucket, prefix=sink.prefix)]
    assert len(names) == 1 and names[0].endswith(".jsonl")
    assert not deleter.jobs(True)
    recovered = PostgresStore(database)
    assert Exporter(recovered, sink).flush(True) == 0
    assert not list(sink.client.list_blobs(sink.bucket, prefix=sink.prefix))
    with pytest.raises(ValueError, match="USER_REVOKED"):
        recovered.intake_actions({"events": [records()[1]]}, "reader", True)
    recovered.close()
    deleter.close()


def test_postgres_batch_contract(database):
    from test_batch_intake import exercise_batch
    with closing(PostgresStore(database)) as store:
        exercise_batch(store)
