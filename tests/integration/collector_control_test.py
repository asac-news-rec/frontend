import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sys
import unittest
from unittest.mock import patch
import subprocess

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts' / 'collector-control'))
import remote
import dispatch


def request(operation='start'):
    return {'operation': operation, 'selection': 'llm', 'hours': '1', 'interval_minutes': '10',
        'daily_budget_usd': '2', 'job_name': 'nemotron-button-42', 'run_id': '42',
        'cluster': 'verified-cluster', 'image': 'asia-northeast3-docker.pkg.dev/final-project-513508/news-rec/behavior-collector@sha256:' + 'a' * 64}


class ControlTests(unittest.TestCase):
    def test_uncertain_start_reports_expected_job_without_raw_output(self):
        cases = [subprocess.TimeoutExpired('gcloud', 450), subprocess.CompletedProcess([], 0, 'noise secret-cookie', '')]
        for result in cases:
            with patch.object(dispatch, 'configuration', return_value=request()), patch.object(dispatch.sys, 'argv', ['dispatch.py']), \
                    patch.object(dispatch.subprocess, 'run', **({'side_effect': result} if isinstance(result, Exception) else {'return_value': result})), \
                    patch.object(dispatch, 'publish') as publish:
                with self.assertRaisesRegex(RuntimeError, 'REMOTE_RESULT_UNKNOWN'): dispatch.main()
                report = publish.call_args.args[0]
                self.assertEqual(report['job'], 'nemotron-button-42')
                self.assertEqual(report['status'], 'submission_unknown')
                self.assertNotIn('secret-cookie', json.dumps(report))

    def test_status_includes_manual_suspended_job_and_terminating_state_pod(self):
        job = remote.job_manifest(request()); job['metadata']['labels'] = {}; job['spec']['suspend'] = True
        pod = {'metadata': {'name': 'manual-pod', 'deletionTimestamp': 'now'}, 'spec': job['spec']['template']['spec'], 'status': {'phase': 'Succeeded'}}
        result = remote.control(request('status'), lambda args: {'items': [job] if args[1] == 'jobs' else [pod]})
        self.assertTrue(result['other_state_jobs'][0]['suspended'])
        self.assertEqual(result['state_pods'][0]['name'], 'manual-pod')
        self.assertTrue(result['state_pods'][0]['blocks_start'])
        with self.assertRaisesRegex(ValueError, 'POD_STILL_PRESENT'):
            remote.control(request(), lambda args: {'items': [job] if args[1] == 'jobs' else [pod]})

    def test_manifest_preserves_identity_paths_and_entrypoint(self):
        m = remote.job_manifest(request())
        c = m['spec']['template']['spec']['containers'][0]
        env = {e['name']: e.get('value') for e in c['env']}
        self.assertNotIn('command', c)
        self.assertNotIn('args', c)
        self.assertEqual(env['COLLECT_STATE_DIR'], '/collection/nemotron-100-20261208/state')
        self.assertEqual(env['COLLECT_REQUIRE_EXISTING'], '1')
        self.assertEqual(env['COLLECT_SLEEP_ENABLED'], '1')
        self.assertEqual(env['COLLECT_HTTP_MAX_ATTEMPTS'], '6')
        self.assertEqual(env['COLLECT_RETRY_DEFER_SECONDS'], '300')
        self.assertEqual(env['VUS'], '100')
        self.assertEqual(env['COLLECT_VERIFY_AFTER'], '0')
        self.assertEqual(m['spec']['backoffLimit'], 0)
        self.assertNotIn('ttlSecondsAfterFinished', m['spec'])
        self.assertTrue(remote.uses_state(m))
        r = request(); r['selection'] = 'topics'
        self.assertNotIn('OPENROUTER_API_KEY', [e['name'] for e in remote.job_manifest(r)['spec']['template']['spec']['containers'][0]['env']])

    def test_input_limits_and_command_injection(self):
        for key, value in [('cluster', 'cluster; rm -rf /'), ('image', 'image:latest'), ('hours', '999'), ('interval_minutes', '0'), ('selection', 'anything'), ('daily_budget_usd', '1000'), ('run_id', '42\n')]:
            r = request(); r[key] = value
            with self.assertRaises(ValueError): remote.validate(r)
        for name in ['', 'other-job', 'nemotron-button-42;echo bad']:
            r = request('stop'); r['job_name'] = name
            with self.assertRaises(ValueError): remote.validate(r)

    def test_legacy_active_jobs_and_terminating_pods_block_start(self):
        legacy = remote.job_manifest(request()); legacy['metadata']['labels'] = {}; legacy['metadata']['name'] = 'manual-old-job'
        calls = []
        def kube(args, payload=None):
            calls.append(args)
            if args[:2] == ['get', 'jobs']: return {'items': [legacy]}
            self.fail('should not mutate')
        with self.assertRaisesRegex(ValueError, 'ALREADY_ACTIVE'): remote.control(request(), kube)
        pod = {'spec': legacy['spec']['template']['spec'], 'metadata': {'deletionTimestamp': 'now'}, 'status': {'phase': 'Running'}}
        def terminating(args, payload=None):
            if args[:2] == ['get', 'jobs']: return {'items': []}
            if args[:2] == ['get', 'pods']: return {'items': [pod]}
            self.fail('should not mutate')
        with self.assertRaisesRegex(ValueError, 'POD_STILL_PRESENT'): remote.control(request(), terminating)

    def test_stop_only_suspends_owned_job_and_never_deletes_storage(self):
        job = remote.job_manifest(request()); calls = []
        def kube(args, payload=None):
            calls.append(args)
            return {'items': [job]} if args[:2] == ['get', 'jobs'] else job
        result = remote.control(request('stop'), kube)
        self.assertEqual(result['status'], 'stop_requested')
        self.assertEqual(calls[-1][:3], ['patch', 'job', 'nemotron-button-42'])
        self.assertEqual(json.loads(calls[-1][5]), {'spec': {'suspend': True}})
        job['metadata']['labels'] = {}
        with self.assertRaisesRegex(ValueError, 'MANAGED_JOB_NOT_FOUND'): remote.control(request('stop'), kube)

    def test_changed_personas_fail_before_job_creation(self):
        def kube(args, payload=None):
            if args[1] in ('jobs', 'pods'): return {'items': []}
            if args[1] == 'configmap': return {'data': {'personas.json': 'changed'}}
            self.fail('must not create')
        with self.assertRaisesRegex(ValueError, 'PERSONA_INPUT_CHANGED'): remote.control(request(), kube)

    def test_start_dry_runs_before_create_and_status_does_not_return_secrets(self):
        old_sha = remote.INPUT_SHA
        remote.INPUT_SHA = hashlib.sha256(b'fixture').hexdigest()
        calls = []
        def kube(args, payload=None):
            calls.append(args)
            if args[0] == 'create': return payload
            if args[1] == 'configmap': return {'data': {'personas.json': 'fixture'}}
            return {'items': []}
        try:
            self.assertEqual(remote.control(request(), kube)['status'], 'submitted')
            self.assertIn('--dry-run=server', calls[-2]); self.assertNotIn('--dry-run=server', calls[-1])
        finally: remote.INPUT_SHA = old_sha
        job = remote.job_manifest(request()); job['spec']['private'] = 'secret-cookie'
        result = remote.control(request('status'), lambda *args: {'items': [job]})
        self.assertNotIn('secret-cookie', json.dumps(result))

    def test_disabled_environment_and_shared_identity_fail_closed(self):
        with self.assertRaisesRegex(ValueError, 'NOT_ACTIVATED'): dispatch.configuration({})
        with self.assertRaisesRegex(ValueError, 'DEDICATED_SERVICE_ACCOUNT'): dispatch.configuration({'COLLECTOR_ENABLED': 'true', 'COLLECTOR_SERVICE_ACCOUNT': 'frontend-deploy'})
        r = request()
        env = {'COLLECTOR_ENABLED': 'true', 'COLLECTOR_SERVICE_ACCOUNT': 'collector-button@final-project-513508.iam.gserviceaccount.com',
            'COLLECTOR_WIF': 'projects/981523912705/locations/global/workloadIdentityPools/collector-button/providers/github',
            'COLLECTOR_CLUSTER': r['cluster'], 'COLLECTOR_IMAGE': r['image'], 'GITHUB_RUN_ID': r['run_id'], 'CONTROL_INPUTS': json.dumps(r)}
        self.assertEqual(dispatch.configuration(env), r)
        env['COLLECTOR_WIF'] = 'projects/981523912705/locations/global/workloadIdentityPools/github/providers/github'
        with self.assertRaisesRegex(ValueError, 'DEDICATED_OWNER_WIF'): dispatch.configuration(env)

    def test_wif_condition_excludes_other_actor_branch_workflow_and_rerun(self):
        policy = json.loads((ROOT / 'scripts/collector-control/wif-provider.json').read_text())
        pairs = re.findall(r"assertion\.([a-z_]+) == '([^']+)'", policy['attributeCondition'])
        self.assertEqual(len(pairs), 8)
        claims = dict(pairs)
        def allowed(c): return all(c.get(k) == v for k, v in pairs)
        self.assertTrue(allowed(claims))
        for key in claims:
            self.assertFalse(allowed({**claims, key: 'other'}))
        self.assertEqual(claims['actor_id'], '112751572')
        self.assertEqual(claims['run_attempt'], '1')
        self.assertEqual(policy['attributeMapping'], {'google.subject': 'assertion.actor_id'})


if __name__ == '__main__':
    unittest.main()
