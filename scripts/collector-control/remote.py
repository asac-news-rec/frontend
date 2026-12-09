"""Fixed GKE job controller, transported over IAP. No shell evaluation of inputs."""
import hashlib
import json
import os
import re
import subprocess
import tempfile

PROJECT = 'final-project-513508'
ZONE = 'asia-northeast3-a'
NAMESPACE = 'behavior-collector'
PVC = 'behavior-collector-state'
COHORT = '/collection/nemotron-100-20261208'
INPUT_MAP = 'nemotron-collector-8011a12'
INPUT_SHA = '9f3a99231938e016583db29bcc8c07a4585eead83fe9b99fcafbdc5e0f874af8'
LABEL = 'collector.news/asac-button'


def validate(request):
    if request.get('operation') not in ('status', 'start', 'stop'):
        raise ValueError('INVALID_OPERATION')
    if not re.fullmatch(r'[a-z][a-z0-9-]{0,39}', request.get('cluster', '')):
        raise ValueError('INVALID_CLUSTER')
    if not re.fullmatch(r'[1-9][0-9]{0,19}', request.get('run_id', '')):
        raise ValueError('INVALID_RUN_ID')
    if request['operation'] == 'stop':
        if not re.fullmatch(r'nemotron-button-[1-9][0-9]{0,19}', request.get('job_name', '')):
            raise ValueError('INVALID_STOP_TARGET')
    if request['operation'] == 'start':
        if request.get('selection') not in ('topics', 'llm') or request.get('hours') not in ('1', '6', '24'):
            raise ValueError('INVALID_START_OPTIONS')
        if request.get('interval_minutes') not in ('5', '10', '30') or request.get('daily_budget_usd') not in ('0.5', '1', '2', '5'):
            raise ValueError('INVALID_START_LIMITS')
        if not re.fullmatch(r'asia-northeast3-docker\.pkg\.dev/final-project-513508/news-rec/behavior-collector@sha256:[a-f0-9]{64}', request.get('image', '')):
            raise ValueError('APPROVED_IMAGE_DIGEST_REQUIRED')
    return request


def terminal(job):
    return any(c.get('type') in ('Complete', 'Failed') and c.get('status') == 'True' for c in job.get('status', {}).get('conditions', []))


def uses_state(job):
    return any(v.get('persistentVolumeClaim', {}).get('claimName') == PVC for v in job.get('spec', {}).get('template', {}).get('spec', {}).get('volumes', []))


def state_pod(pod):
    return any(v.get('persistentVolumeClaim', {}).get('claimName') == PVC for v in pod.get('spec', {}).get('volumes', []))


def blocking_pod(pod):
    return bool(pod.get('metadata', {}).get('deletionTimestamp')) or pod.get('status', {}).get('phase') not in ('Succeeded', 'Failed')


def job_manifest(request):
    validate(request)
    seconds = int(request['hours']) * 3600
    interval = int(request['interval_minutes']) * 60
    values = {
        'BASE_URL': 'https://news-feed-981523912705.asia-northeast3.run.app',
        'ALLOW_REMOTE_LOAD': '1', 'PERSONAS': '/var/run/nemotron-input/personas.json',
        'VUS': '100', 'LIKE_EVERY': '3', 'RECOMMEND_EVERY': '1',
        'DURATION_SECONDS': str(seconds), 'COLLECT_MIN_INTERVAL_SECONDS': str(interval * 9 // 10),
        'COLLECT_MAX_INTERVAL_SECONDS': str(interval * 11 // 10),
        'COLLECT_INITIAL_SPREAD_SECONDS': '600', 'COLLECT_RESUME_SPREAD_SECONDS': '120',
        'COLLECT_STATE_DIR': COHORT + '/state', 'COLLECT_OUTPUT_DIR': COHORT + '/reports',
        'COLLECT_KEY_FILE': '/var/run/collector-key/state.key',
        'COLLECT_SIMULATOR_TOKEN_FILE': '/var/run/collector-auth/token',
        'COLLECT_REQUIRE_EXISTING': '1', 'COLLECT_VERIFY_AFTER': '0',
        'COLLECT_SLEEP_ENABLED': '1', 'COLLECT_SELECTION': request['selection'],
        'COLLECT_HTTP_MAX_ATTEMPTS': '6', 'COLLECT_RETRY_DEFER_SECONDS': '300',
        'COLLECT_LLM_DAILY_BUDGET_USD': request['daily_budget_usd'],
        'OPENROUTER_MODEL': 'deepseek/deepseek-v4.1-flash-1017',
    }
    env = [{'name': k, 'value': v} for k, v in values.items()]
    if request['selection'] == 'llm':
        env.append({'name': 'OPENROUTER_API_KEY', 'valueFrom': {'secretKeyRef': {'name': 'behavior-collector-openrouter', 'key': 'api-key'}}})
    labels = {LABEL: 'true', 'app.kubernetes.io/name': 'behavior-collector'}
    mounts = [{'name': n, 'mountPath': p, **({'readOnly': True} if ro else {})} for n, p, ro in [
        ('collection', '/collection', False), ('key', '/var/run/collector-key', True),
        ('simulator-auth', '/var/run/collector-auth', True), ('personas', '/var/run/nemotron-input', True), ('tmp', '/tmp', False)]]
    volumes = [{'name': 'collection', 'persistentVolumeClaim': {'claimName': PVC}},
        {'name': 'key', 'secret': {'secretName': 'behavior-collector-key', 'defaultMode': 288, 'items': [{'key': 'state.key', 'path': 'state.key'}]}},
        {'name': 'simulator-auth', 'secret': {'secretName': 'behavior-collector-simulator', 'defaultMode': 288, 'items': [{'key': 'token', 'path': 'token'}]}},
        {'name': 'personas', 'configMap': {'name': INPUT_MAP, 'items': [{'key': 'personas.json', 'path': 'personas.json'}]}},
        {'name': 'tmp', 'emptyDir': {'sizeLimit': '128Mi'}}]
    return {'apiVersion': 'batch/v1', 'kind': 'Job', 'metadata': {'name': 'nemotron-button-' + request['run_id'], 'namespace': NAMESPACE, 'labels': labels},
        'spec': {'backoffLimit': 0, 'completions': 1, 'parallelism': 1, 'activeDeadlineSeconds': seconds + 900,
            'template': {'metadata': {'labels': labels}, 'spec': {'restartPolicy': 'Never', 'serviceAccountName': 'behavior-collector',
                'automountServiceAccountToken': False, 'terminationGracePeriodSeconds': 60,
                'securityContext': {'runAsNonRoot': True, 'runAsUser': 1000, 'runAsGroup': 1000, 'fsGroup': 1000, 'seccompProfile': {'type': 'RuntimeDefault'}},
                'containers': [{'name': 'collector', 'image': request['image'], 'imagePullPolicy': 'IfNotPresent', 'env': env,
                    'securityContext': {'allowPrivilegeEscalation': False, 'readOnlyRootFilesystem': True, 'capabilities': {'drop': ['ALL']}},
                    'resources': {'requests': {'cpu': '250m', 'memory': '512Mi'}, 'limits': {'cpu': '1', 'memory': '1Gi'}}, 'volumeMounts': mounts}], 'volumes': volumes}}}}


def control(request, kube):
    validate(request)
    jobs = kube(['get', 'jobs', '-o', 'json'])['items']
    managed = [j for j in jobs if j.get('metadata', {}).get('labels', {}).get(LABEL) == 'true']
    if request['operation'] == 'status':
        pods = kube(['get', 'pods', '-o', 'json'])['items']
        return {'operation': 'status', 'jobs': [{'name': j['metadata']['name'], 'active': j.get('status', {}).get('active', 0),
            'succeeded': j.get('status', {}).get('succeeded', 0), 'failed': j.get('status', {}).get('failed', 0),
            'suspended': j['spec'].get('suspend', False), 'terminal': terminal(j)} for j in managed],
            'pods': [{'name': p['metadata']['name'], 'phase': p.get('status', {}).get('phase', 'Unknown'), 'terminating': bool(p.get('metadata', {}).get('deletionTimestamp'))}
                for p in pods if p.get('metadata', {}).get('labels', {}).get(LABEL) == 'true'],
            'state_pods': [{'name': p['metadata']['name'], 'phase': p.get('status', {}).get('phase', 'Unknown'),
                'terminating': bool(p.get('metadata', {}).get('deletionTimestamp')), 'blocks_start': blocking_pod(p)} for p in pods if state_pod(p)],
            'other_state_jobs': [{'name': j['metadata']['name'], 'suspended': j['spec'].get('suspend', False), 'terminal': terminal(j)}
                for j in jobs if uses_state(j) and j not in managed]}
    if request['operation'] == 'stop':
        target = next((j for j in managed if j['metadata']['name'] == request['job_name']), None)
        if target is None:
            raise ValueError('MANAGED_JOB_NOT_FOUND')
        if not terminal(target):
            kube(['patch', 'job', request['job_name'], '--type=merge', '-p', json.dumps({'spec': {'suspend': True}}), '-o', 'json'])
        return {'operation': 'stop', 'job': request['job_name'], 'status': 'stop_requested', 'note': 'Wait for Pod termination in status before starting again.'}
    # Include older manually launched jobs and terminating pods, not just button jobs.
    if any(uses_state(j) and not terminal(j) and not j['spec'].get('suspend', False) for j in jobs):
        raise ValueError('COLLECTOR_ALREADY_ACTIVE')
    pods = kube(['get', 'pods', '-o', 'json'])['items']
    for pod in pods:
        if state_pod(pod) and blocking_pod(pod):
            raise ValueError('STATE_VOLUME_POD_STILL_PRESENT')
    source = kube(['get', 'configmap', INPUT_MAP, '-o', 'json'])
    if hashlib.sha256(source.get('data', {}).get('personas.json', '').encode()).hexdigest() != INPUT_SHA:
        raise ValueError('PERSONA_INPUT_CHANGED')
    manifest = job_manifest(request)
    kube(['create', '--dry-run=server', '-f', '-', '-o', 'json'], manifest)
    result = kube(['create', '-f', '-', '-o', 'json'], manifest)
    return {'operation': 'start', 'job': result['metadata']['name'], 'status': 'submitted', 'note': 'Submission is not proof of event storage or recommendation quality.'}


def main(request):
    validate(request)
    with tempfile.TemporaryDirectory(prefix='collector-control-') as directory:
        env = {**os.environ, 'KUBECONFIG': os.path.join(directory, 'config')}
        def call(args, payload=None):
            result = subprocess.run(args, input=json.dumps(payload) if payload is not None else None, text=True, capture_output=True, env=env, timeout=90)
            if result.returncode:
                raise RuntimeError('REMOTE_COMMAND_FAILED')
            return result.stdout
        call(['gcloud', 'container', 'clusters', 'get-credentials', request['cluster'], '--zone', ZONE, '--internal-ip', '--project', PROJECT, '--quiet'])
        def kube(args, payload=None):
            return json.loads(call(['kubectl', '--namespace', NAMESPACE] + args, payload))
        return control(request, kube)


if __name__ == '__main__':
    try:
        print(json.dumps(main(CONTROL_REQUEST)))
    except Exception as error:
        print(json.dumps({'error': str(error) if re.fullmatch(r'[A-Z_]{1,80}', str(error)) else 'CONTROL_FAILED'}))
        raise SystemExit(1)
