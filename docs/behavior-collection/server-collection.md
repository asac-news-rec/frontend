# 서버에서 관심사 독자 수집

현재 정책과 인증은 [합성 수집 인증](simulator-auth.md)을 우선합니다. ML 제외 조건 반영 전 운영 수집은 보류합니다. 독립 Kubernetes Job 실행 예시를 준비했으며, 실행 방식·실제 리소스는 infra #99에서 확정합니다. 기존 Airflow PR #68은 보류 상태이고 이 실행에 필요하지 않습니다.

[현재] Node 24.21.0 + k6 2.4.0 컨테이너와 영속 상태 재사용을 구현했습니다. 2026-12-07 서버 소량 실행에서 시간 초과를 확인했습니다. 아래 대기 시간 수정은 코드에 반영했으며 게이트웨이 배포와 수집기 이미지 재빌드 후 다시 검증해야 합니다. 1시간·24시간 수집은 아직 시작하지 않았습니다.

```bash
docker build -f scripts/logging-load/container/Dockerfile -t behavior-collector:<commit> .
```

베이스 이미지는 digest로 고정합니다. 빌드 후 Artifact Registry에 올린 결과 digest를 Job의 `image`에 지정합니다. Docker context에는 수집 스크립트만 포함되며 키·쿠키·data·.local은 포함되지 않습니다. 프로덕션 API 요청 없이 로컬 이미지 테스트부터 수행합니다.

## 저장과 실행 계약

- `/collection/state`: 기존 암호화 `*.enc`, 삭제하면 기존 독자 연속성이 사라집니다.
- `/collection/inputs/patterns.json`, `mapping.json`: 기존 원본을 바이트 단위로 보존합니다. fingerprint에 파일 내용이 들어갑니다.
- `/collection/reports`: 실행마다 UTC 시각+UUID prefix의 audit, summary, state-summary, verification. Pod가 없어져도 PVC에 남습니다. GCS 자동 업로드는 없습니다.
- `/var/run/collector-key/state.key`: 기존 키를 별도 read-only Secret으로 주입합니다. 저장 상태와 함께 공개 저장소·이미지에 넣지 않습니다.
- `/var/run/collector-auth/token`: 게이트웨이 `COLLECTOR_SIMULATOR_TOKEN`과 같은 전용 인증 토큰입니다. 상태 암호화 키·`LOGGING_TOKEN`과 분리하며 read-only Secret으로 주입합니다.
- 서버 Job은 `COLLECT_REQUIRE_EXISTING=1`로 실행합니다. meta와 모든 독자 파일을 복호화하고 서로 다른 reader_id와 쿠키가 있는지 확인한 뒤 수집합니다. 누락·잘못된 키·중복 독자는 상태를 새로 만들지 않고 실패합니다. 쿠키의 서버 유효성·기존 독자 목록 일치는 별도 검증 대상입니다. 기본 로컬 신규 생성 동작은 유지됩니다.
- UID/GID 1000, POSIX flock 지원 디스크, 쓰기 가능한 `/tmp`가 필요합니다. PVC만 읽기·쓰기를 허용하고 root filesystem은 read-only로 사용할 수 있습니다.

ENTRYPOINT는 tini로 전체 프로세스 그룹에 종료 신호를 전달하고, 공유 디스크 `collector.flock`을 잡은 다음 Node와 k6를 실행합니다. 경쟁 실행은 종료 코드 75로 끝납니다. 컨테이너가 완전히 종료되면 커널 잠금은 해제됩니다. PID 기반 `writer.lock`은 컨테이너별 임시 디렉터리에만 두므로 다음 Pod의 hostname/PID와 충돌하지 않습니다. 이 모드에서 ENTRYPOINT를 우회하거나 `COLLECT_LOCK_DIR`만 수동 지정하면 단일 writer 보장이 사라집니다.

원래 로컬 모드는 기존 PID/hostname 잠금을 그대로 유지합니다. 이전할 때 PC 수집기를 먼저 중단하고 `writer.lock`을 복사하지 않습니다. 서버 상태 폴더에 legacy writer.lock이 발견되면 자동 삭제하지 않고 중단합니다. `collector.flock`은 실행 중이든 아니든 삭제하지 않습니다.

서버 Job 예시는 `COLLECT_VERIFY_AFTER=0`입니다. 자동 추천 비교는 새로운 대조 독자를 생성하므로, 기존 독자만 사전 제외한 실행에서 켜지 않습니다. 종료 후 audit·summary·state-summary의 ACK, 실패, pending/inflight를 확인하고 event_id를 DB→GCS→raw/clean까지 별도로 대조합니다. 추천 비교를 실행하려면 대조 독자까지 사전 제외할 수 있는 절차를 먼저 마련해야 합니다.

로컬에서 종료 후 검증을 명시적으로 켰을 때 결과가 `needs_review`/`collection_failed`이거나 예외가 발생하면 프로세스는 실패로 끝납니다. `api_checks_complete_features_pending`도 ML 피처 반영·추천 품질을 보장하지 않습니다. raw/clean/Feast 확인은 별도입니다.

### 저장 응답 대기 시간

- 게이트웨이는 유효한 전용 토큰과 서명 세션으로 인증한 simulator 요청에 대해 served ACK를 최대 8초 기다립니다. 일반 브라우저는 기존 1.5초를 유지합니다. 여러 청크가 있으면 하나의 마감 시간을 공유합니다.
- 수집기의 외부 API 요청 제한은 30초이며, 로컬 체크포인트 요청은 10초입니다. 30초는 게이트웨이 시작·백엔드 요청·served ACK 대기를 포함합니다. 무제한 재시도는 추가하지 않습니다.
- ACK가 없거나 불완전하면 여전히 `collection_enabled=false`이며 수집기는 중단합니다. 시간 초과 뒤 서버가 저장을 완료할 수 있으므로 실패 응답을 저장 0건으로 해석하지 않습니다.

2026-12-07 첫 실행에서는 status 요청이 11.26초 뒤 200을 반환해 당시 수집기의 10초 제한을 넘었습니다. 재실행에서는 `SERVED_ACK_TIMEOUT`이 발생했고, 같은 구간의 `/internal/served` 요청 중 하나는 2.965초 뒤 200을 반환했습니다. 이는 기존 1.5초 ACK 제한을 넘지만 지연 원인 전체가 DB 때문임을 입증하지는 않습니다. 해당 실행의 독자 3명은 DB에서 served 60행·action 0건으로 확인했습니다. 기존 독자 100명의 상태는 유지됐고 pending/inflight는 0이었습니다. 재배포 후 소량 실행에서 실제 action의 `source=simulator`와 저장 경로를 확인한 뒤 장시간 실행으로 넘어갑니다.

## 운영 적용 순서

로컬 검증 명령(외부 API 없이 실행):

```bash
docker run --rm --network none --read-only --tmpfs /tmp:rw,mode=1777 --entrypoint sh behavior-collector:<commit> /app/scripts/logging-load/container/verify-lock.sh
docker run --rm --network none --read-only --tmpfs /tmp:rw,exec,mode=1777 --entrypoint node behavior-collector:<commit> --test /app/scripts/logging-load/container/verify-entrypoint.mjs
```

두 번째 명령의 `exec`는 임시 테스트 대역 실행 파일용입니다. 운영 Pod가 임시 디렉터리 실행 권한을 요구하는 것은 아닙니다.

1. 인프라 담당자가 전용 PVC·ServiceAccount·Secret, HTTPS egress, 이미지 pull, 실패 알림을 준비합니다. GCP 자원/IAM 변경은 infra에서, DAG는 ML 저장소에서 관리합니다.
2. PC 실행 중단을 확인하고 기존 100명 상태·입력·키를 각각 이전합니다. URL, VUS=100, LIKE_EVERY=3도 유지합니다.
3. 서버에서 1시간 실행 → 독자 유지/ACK/DB→GCS→피처 확인 → Pod 종료와 재실행 검증을 진행합니다.
4. 통과 후 24시간 수집을 수동 실행합니다. 기본 자동 일정은 없습니다. 방문 25~35분 간격, 야간 3배로 설정합니다.

중단 시 원래 PVC와 키를 보존하고, 서버 Pod가 완전히 종료된 뒤 필요하면 최신 암호화 상태로 PC 실행을 재개합니다. 이전 PC 체크포인트로 되돌리면 event_id와 좋아요 상태가 오래된 값이므로 사용하지 않습니다.

## 독립 Kubernetes Job 실행 준비 (2026-12-03)

[Job 예시](../../scripts/logging-load/container/collection-job.example.yaml)는 인프라 검토용입니다. PVC·ServiceAccount·Secret을 생성하거나 적용하지 않습니다. 기본 `suspend: true`, 동시 실행 1개, 자동 재시도 0, 수집 1시간으로 설정했습니다. Job 하나의 동시성 제한은 여러 Job 사이를 막지 못하므로 기존 이미지의 flock을 함께 유지합니다. 실패 시 무조건 재시작하지 않고 실패 원인을 대조합니다.

### 현재 미충족 조건

- frontend #75 최신 변경 리뷰·머지와 게이트웨이 배포, 별도 토큰 주입.
- DML #67: 신규 actions.source=simulator, 기존 무표시 독자, 클릭 없는 served/음성 샘플의 학습·평가 제외 운영 적용 근거. 12/3 확인한 main은 여전히 served.model_version만으로 제외합니다.
- infra #99: 대상 GKE context/namespace, 실행 권한, 이미지 digest, PVC·ServiceAccount·두 Secret, 상태 이전 경로, 실패 알림. 이 PC에는 대상 GKE context가 없으며 현재 context는 다른 프로젝트입니다. 기본 context로 실행하지 않습니다.

### 이전 및 실행 순서

1. 인프라 담당자가 위 리소스와 GKE 접근을 준비하고 실행 방식을 확정합니다. Secret 이름은 예시의 `behavior-collector-key`(key: `state.key`), `behavior-collector-simulator`(key: `token`)와 실제 준비 값을 맞춥니다. Secret 값은 문서·명령 기록·Git에 넣지 않습니다.
2. PC 수집기 중단을 확인하고 상태·입력을 접근 제한된 위치에 백업합니다. 원본 patterns/mapping은 바이트 그대로, `meta.enc`와 `reader-0.enc`~`reader-99.enc`를 PVC로 옮깁니다. 기존 키는 별도 안전한 경로로 전달합니다. 전후 파일 해시와 100명 목록을 비공개로 대조하고 `writer.lock`은 이전하지 않습니다. UID/GID 1000의 상태 쓰기와 Secret 읽기를 확인합니다.
3. 이미지 placeholder를 이번 변경이 포함된 실제 `registry/image@sha256:...`로 바꾼 사본을 Git 밖에 준비합니다. namespace·PVC·계정·Secret·기존 BASE_URL을 확인합니다. ENTRYPOINT를 덮어쓰지 않습니다. 백엔드/게이트웨이 배포와 ML 제외 적용 근거를 기록합니다.
4. 아래 명령은 모든 조건을 확인한 운영자가 지정 GKE context에서만 실행합니다. 서버 dry-run은 RBAC·스키마·admission 검증이며 이미지 pull·Secret·PVC·ML 정책의 준비 완료를 증명하지 않습니다. 원본 예시는 placeholder가 있으므로 그대로 실행하지 않습니다.

```powershell
# 실제 접근 정보를 받은 뒤 입력합니다. 현재 context를 자동 채택하지 않습니다.
$collectorContext = '<확인된 GKE context>'
$collectorNamespace = 'airflow'
$collectorManifest = '<검토한 Job 사본의 절대 경로>'
kubectl --context $collectorContext -n $collectorNamespace auth can-i create jobs.batch
kubectl --context $collectorContext -n $collectorNamespace auth can-i patch jobs.batch
kubectl --context $collectorContext -n $collectorNamespace create --dry-run=server -f $collectorManifest -o name
# dry-run 성공과 배포 전제 확인 후 생성합니다. 아직 Pod를 시작하지 않습니다.
kubectl --context $collectorContext -n $collectorNamespace create -f $collectorManifest -o name
# 위 결과의 정확한 Job 이름을 지정합니다. 실행 전 마지막으로 설정을 대조합니다.
$collectorJob = '<생성된 Job 이름>'
kubectl --context $collectorContext -n $collectorNamespace get job $collectorJob
# 실행 승인과 데이터 제외 적용 확인 후에만 일시정지를 해제합니다.
kubectl --context $collectorContext -n $collectorNamespace patch job $collectorJob --type=merge -p '{"spec":{"suspend":false}}'
kubectl --context $collectorContext -n $collectorNamespace get pods -l "job-name=$collectorJob"
kubectl --context $collectorContext -n $collectorNamespace get job $collectorJob -o jsonpath='{.status.conditions}'
```

5. 소량 검증은 `DURATION_SECONDS=180`, `activeDeadlineSeconds=1080`인 별도 사본으로 시작합니다. 기존 상태의 다음 방문 예정 시각은 보존되므로 3분 안에 100명 모두 방문한다고 보장하지 않습니다. 수신이 없으면 검증 통과로 처리하지 않습니다. 전송된 event_id를 비공개로 DB→GCS→raw/clean까지 대조하고 합성 표시·학습 제외를 확인합니다.
6. 성공 후 기본 1시간 사본으로 새 Job을 만듭니다. 종료 보고서에서 같은 100명 ID, ACK, 요청 실패·미확인·pending/inflight를 확인하고, Pod 중단·교체 후 같은 상태로 복구되는지 검증합니다. Job Complete만으로 데이터 경로와 개인화 성공을 판정하지 않습니다.
7. 통과 후에만 `DURATION_SECONDS=86400`, `activeDeadlineSeconds=87300`인 새 Job으로 확대합니다. 각 실행은 생성된 고유 Job 이름·이미지 digest·시작/종료 시각·보고서 경로를 기록합니다. 재개는 이전 실행의 미완료 시간만 보충하지 않고 새로 설정한 시간만큼 실행됩니다. 기본 자동 일정은 없습니다.

완료·실패 Job과 Pod는 자동 삭제하지 않아 진단에 사용할 수 있습니다. audit/summary는 PVC에 남으며 독자 ID가 포함될 수 있으므로 접근을 제한합니다. 실패 알림은 infra 준비 항목이며 이 예시는 알림을 설치하지 않습니다. 운영 중 Pod 재생성·중복 실행 가능성이 있어 단일 writer를 Job 설정만으로 보장하지 않습니다.

중단할 때는 같은 context와 Job에 `spec.suspend=true`를 적용하고 Pod 종료를 확인합니다. PVC·Secret·잠금 파일을 삭제하지 않습니다. 실패 원인과 pending을 확인한 뒤 동일한 최신 상태·키로 새 Job을 검토합니다. 실패 Job을 성공으로 재분류하지 않습니다. 비용은 GKE CPU/메모리, 영속 디스크, 이미지 저장 및 기존 API/로그 파이프라인 사용량에 따릅니다. 리소스 예산·비선점 노드 배치는 infra에서 확정합니다.

동작 근거: [Kubernetes Job 일시정지와 재개](https://kubernetes.io/docs/concepts/workloads/controllers/job/#suspending-a-job).

### 이번 준비의 검증 범위

2026-12-03 로컬 타입/문법 검사, 테스트 61개, 브라우저 빌드를 통과했습니다. 네트워크를 차단한 컨테이너에서 빈 상태의 실행 거절, k6 대역 미기동, 강제 종료 후 동일 독자/이벤트 복원, 경쟁 writer 차단과 커널 잠금 해제를 확인했습니다. Job YAML 파싱과 환경변수 문자열·Secret 파일 권한·시간 제한·ENTRYPOINT 보존도 검사했습니다. 실제 k6/운영 API·GKE admission·이미지 pull·PVC 재부착·ML 제외 대조는 이번 검증에 포함되지 않습니다.
