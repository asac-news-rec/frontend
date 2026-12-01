import json
import time
from contextlib import closing
from uuid import uuid4

from logging_service.schema import iso
from logging_service.store import Store


def test_test_context_inherited_and_exported_without_migration():
    with closing(Store(':memory:')) as store:
        stamp = iso(int(time.time() * 1000))
        row = dict(request_id='r', impression_id='i', reader_id='u', article_id='a', position=1,
                   served_at=stamp, test_run_id='k6-test', test_purpose='recommendation_validation')
        assert store.intake_served({'records': [row]})['results'][0]['status'] == 'accepted'
        event = dict(event_id=str(uuid4()), impression_id='i', event_type='like', event_time=stamp, page_type='list')
        assert store.intake_actions({'events': [event]}, 'u', True)['results'][0]['status'] == 'accepted'
        assert store.intake_actions({'events': [event]}, 'u', True)['results'][0]['status'] == 'duplicate'
        forged = {**event, 'event_id': str(uuid4()), 'test_run_id': 'forged'}
        assert store.intake_actions({'events': [forged]}, 'u', True)['results'][0]['code'] == 'UNKNOWN_FIELD'
        store.prepare_exports()
        jobs = store.db.execute('SELECT content FROM export_jobs').fetchall()
        assert len(jobs) == 2
        for job in jobs:
            data = json.loads(job['content'])
            assert data['test_run_id'] == 'k6-test'
            assert data['test_purpose'] == 'recommendation_validation'
        bad = {**row, 'impression_id': 'bad', 'test_purpose': 'organic'}
        assert store.intake_served({'records': [bad]})['results'][0]['code'] == 'INVALID_TEST_CONTEXT'
