import threading
import pytest
from concurrent.futures import ThreadPoolExecutor

from logging_service.postgres_pool import CapacitySample


def test_simultaneous_expired_reads_refresh_once_and_share_preinsert_total(monkeypatch):
    reached, release, second_started = threading.Event(), threading.Event(), threading.Event()
    calls = []

    def counts(db):
        calls.append(db)
        reached.set()
        assert release.wait(3)
        return {"served": 4, "actions": 3}

    monkeypatch.setattr("logging_service.postgres_pool.postgres_counts", counts)
    sample = CapacitySample()
    with ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(sample.read, "first")
        try:
            assert reached.wait(2)
            def read_second():
                second_started.set()
                return sample.read("second")
            second = workers.submit(read_second)
            assert second_started.wait(2)
            assert not second.done()
        finally:
            release.set()
        assert first.result(timeout=2) == second.result(timeout=2) == 7
    assert calls == ["first"]


def test_slow_refresh_waiter_times_out_without_using_stale_count(monkeypatch):
    reached, release = threading.Event(), threading.Event()
    monkeypatch.setattr("logging_service.postgres_pool.CAPACITY_SAMPLE_WAIT_SECONDS", .02)

    def counts(db):
        reached.set()
        assert release.wait(3)
        return {"served": 4, "actions": 3}

    monkeypatch.setattr("logging_service.postgres_pool.postgres_counts", counts)
    sample = CapacitySample()
    with ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(sample.read, None)
        try:
            assert reached.wait(2)
            with pytest.raises(TimeoutError, match="CAPACITY_SAMPLE_BUSY"):
                workers.submit(sample.read, None).result(timeout=1)
        finally:
            release.set()
        assert first.result(timeout=2) == 7
    assert sample.read(None) == 7
