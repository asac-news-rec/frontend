"""Validate GitHub inputs and send only a fixed controller over the existing IAP path."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from remote import validate, PROJECT, ZONE


def configuration(env):
    if env.get('COLLECTOR_ENABLED') != 'true':
        raise ValueError('COLLECTOR_NOT_ACTIVATED')
    # The existing broad frontend deployment identity must never be reused.
    if env.get('COLLECTOR_SERVICE_ACCOUNT') != 'collector-button@final-project-513508.iam.gserviceaccount.com':
        raise ValueError('DEDICATED_SERVICE_ACCOUNT_REQUIRED')
    if env.get('COLLECTOR_WIF') != 'projects/981523912705/locations/global/workloadIdentityPools/collector-button/providers/github':
        raise ValueError('DEDICATED_OWNER_WIF_REQUIRED')
    supplied = json.loads(env.get('CONTROL_INPUTS', '{}'))
    request = {k: supplied.get(k, '') for k in ['operation', 'selection', 'hours', 'interval_minutes', 'daily_budget_usd', 'job_name']}
    request.update(cluster=env.get('COLLECTOR_CLUSTER', ''), image=env.get('COLLECTOR_IMAGE', ''), run_id=env.get('GITHUB_RUN_ID', ''))
    return validate(request)


def publish(report):
    print(json.dumps(report, ensure_ascii=False))
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as output:
            output.write('### 수집 작업 결과\n\n```json\n' + json.dumps(report, ensure_ascii=False, indent=2) + '\n```\n')


def main():
    request = configuration(os.environ)
    if '--validate' in sys.argv:
        print('Collector configuration validated.')
        return
    encoded = base64.b64encode(json.dumps(request).encode()).decode()
    source = "import base64,json\nCONTROL_REQUEST=json.loads(base64.b64decode('" + encoded + "'))\n" + Path(__file__).with_name('remote.py').read_text(encoding='utf-8')
    try:
        result = subprocess.run(['gcloud', 'compute', 'ssh', 'news-rec-bastion', '--zone', ZONE, '--project', PROJECT,
            '--tunnel-through-iap', '--quiet', '--command', 'python3 -'], input=source, text=True, capture_output=True, timeout=450)
        report = json.loads(result.stdout.strip())
        if not isinstance(report, dict):
            raise ValueError('INVALID_REMOTE_REPORT')
    except (subprocess.TimeoutExpired, ValueError):
        if request['operation'] == 'start':
            publish({'operation': 'start', 'job': 'nemotron-button-' + request['run_id'], 'status': 'submission_unknown',
                'note': 'Run status and verify this Job and all state_pods before another start. SSH termination does not roll back remote work.'})
        raise RuntimeError('REMOTE_RESULT_UNKNOWN') from None
    if result.returncode:
        try:
            code = json.loads(result.stdout.strip()).get('error', '')
        except (ValueError, AttributeError):
            code = ''
        raise RuntimeError(code if re.fullmatch(r'[A-Z_]{1,80}', code) else 'REMOTE_CONTROL_FAILED')
    # Publish only the controller's sanitized JSON, never kubectl output or raw logs.
    publish(report)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(str(error) if re.fullmatch(r'[A-Z_]{1,80}', str(error)) else 'COLLECTOR_CONTROL_FAILED', file=sys.stderr)
        raise SystemExit(1)
