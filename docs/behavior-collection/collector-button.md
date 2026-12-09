# 본인 전용 수집 실행 버튼

## 구현 및 활성화 상태

`collector-control.yml`은 GitHub Actions의 **가상 독자 수집 제어 → Run workflow**에 시작·중지·상태 조회를 제공한다. 버튼은 저장소 쓰기 권한자에게 보일 수 있지만 실제 서버 작업은 `hosose`(GitHub ID `112751572`)만 허용하도록 설계했다. 저장소/GCP 관리자의 권한 변경까지 막는 장치는 아니다.

2026-12-09 현재 `collector-production` GitHub 환경을 만들고 허용 브랜치를 `main`으로 제한했다. 전용 인증 식별자는 설정했으며 `COLLECTOR_ENABLED=false`이다. 코드/격리 테스트는 완료했지만 **운영 실행 버튼은 아직 활성화하지 않았다**. main 머지, 전용 GCP 인증 배포·접근 확인, 승인 이미지와 클러스터 설정이 필요하다. 인증 이름을 변수에 넣었다고 실제 IAM 리소스를 만든 것은 아니다.

워크플로 파일이 기본 브랜치에 있어야 수동 실행 버튼이 제공된다. 저장소의 팀원 2명 승인 후 squash merge 규칙을 따르며 우회하지 않는다. [GitHub 수동 실행 문서](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)를 참고한다.

## 사용자 조작

활성화 후 `main`을 선택하고 다음 입력으로 실행한다.

| 입력 | 값 |
|---|---|
| operation | `status` 상태 조회 / `start` 시작 / `stop` 중지 |
| selection | `llm` DeepSeek / `topics` 기존 규칙 |
| hours | 1 / 6 / 24시간 |
| interval_minutes | 평균 5 / 10 / 30분, 실제 간격 ±10% |
| daily_budget_usd | $0.5 / $1 / $2 / $5 |
| job_name | 중지할 때만 status 결과의 `nemotron-button-숫자` 입력 |

독자는 기존 100명으로 고정하고 야간 수면을 항상 켠다. 선택 방식·시간·예산은 시작에만 적용된다. Actions는 작업을 제출한 뒤 종료하며 k6는 GKE에서 계속 실행한다. PC나 Cloud Shell을 켜둘 필요가 없다. Actions의 Cancel은 GKE Job을 중지하지 않으므로 `stop`을 별도로 실행한다. 완료된 실행의 Re-run은 허용하지 않으며 새 Run workflow로 실행한다.

결과는 Actions Summary에 Job 이름과 상태만 남긴다. `submitted`는 제출 성공이며 Pod 실행·이벤트 저장 성공을 뜻하지 않는다. `status`의 Pod phase와 terminating 여부를 확인한다. audit·쿠키·독자 ID·토큰은 Actions 로그로 가져오지 않는다.

## 권한 경계

1. 인증 전 실행자 ID·로그인·실제 재실행자·저장소 ID·main·workflow_dispatch·최초 실행을 확인한다.
2. GCP는 **별도 WIF pool/provider**에서 동일한 고정 사용자 ID, 저장소/소유자 ID, main 워크플로 경로, 환경, event와 run_attempt를 검사해야 한다. 다른 팀원이 워크플로의 `if`를 바꿔도 해당 사용자로 GCP 토큰을 얻을 수 없게 하는 경계다.
3. `frontend-deploy`나 기존 공용 pool을 재사용하지 않는다. collector 계정에 기존 공용 pool의 impersonation 바인딩을 추가하면 안 된다.

정확한 provider 설정 계약은 [wif-provider.json](../../scripts/collector-control/wif-provider.json)이다. `google.subject=assertion.actor_id`를 사용하므로 계정의 `roles/iam.workloadIdentityUser` 바인딩 대상은 다음 한 개 principal이다.

```text
principal://iam.googleapis.com/projects/981523912705/locations/global/workloadIdentityPools/collector-button/subject/112751572
```

전용 계정은 `collector-button@final-project-513508.iam.gserviceaccount.com`이다. GitHub OIDC의 `actor_id`, `run_attempt`, `workflow_ref`는 [공식 claim 목록](https://docs.github.com/en/actions/reference/security/oidc)을 따른다. provider 조건은 [GCP WIF 배포 파이프라인 지침](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)에 따라 infra에서 적용·검증한다. JWT subject의 이름/ID 형식 변경에 의존하지 않는다.

IAP로 기존 `news-rec-bastion`에 접속해 고정 Python 제어기를 실행한다. infra는 이 계정의 대상 VM IAP 터널·OS Login·필요한 VM 조회 및 부착 서비스 계정 사용 권한을 검토해야 한다. Owner/Editor·프로젝트 전체 GKE 관리자 권한을 편의상 부여하지 않는다. 원격 kubectl은 배스천에서 사용할 인증 주체/RBAC를 따른다. 이 SSH 경로가 허용하는 원격 셸 권한도 infra 검토 범위다.

main 변경 보호도 권장한다. 현재 조회 시 main 보호 및 ruleset이 없었으므로, 워크플로 파일의 계정 검사만으로 접근 통제가 완성됐다고 주장하지 않는다. WIF 리소스/권한과 원격 인증이 검증되기 전에는 환경을 활성화하지 않는다.

## 운영 자원과 중복 방지

- 프로젝트 `final-project-513508`, zone `asia-northeast3-a`, namespace `behavior-collector`로 고정한다. 클러스터 이름은 실제 운영 값을 확인해 환경 변수로 지정한다. 배스천의 기존 kubeconfig는 바꾸지 않고 실행별 임시 kubeconfig를 만든 뒤 제거한다.
- PVC `behavior-collector-state`의 `/collection/nemotron-100-20261208/state`와 기존 키·simulator Secret을 사용한다. `COLLECT_REQUIRE_EXISTING=1`로 새 독자 생성이나 쿠키 초기화를 금지한다.
- `nemotron-collector-8011a12` ConfigMap에서는 `personas.json`만 마운트한다. 이전 코드 파일은 사용하지 않는다. 입력 바이트 SHA-256이 기존 코호트와 다르면 실행을 거부한다.
- LLM은 `behavior-collector-openrouter` Secret의 `api-key`를 사용한다. Secret 값은 GKE에만 두고 GitHub 변수·파일에 넣지 않는다.
- `COLLECTOR_IMAGE`는 PR #83의 수면·LLM 기능, PR #93의 요청 재시도 정책과 기존 tini/flock 진입점이 포함된 검증 이미지의 Artifact Registry digest여야 한다. 태그·임의 레지스트리를 거부한다. 단순히 digest 형식이 맞는다고 기능 검증이 끝난 것은 아니다.
- 버튼은 `COLLECT_HTTP_MAX_ATTEMPTS=6`, `COLLECT_RETRY_DEFER_SECONDS=300`을 지정한다. 일시적 오류는 첫 요청 포함 최대 6회 시도하고 실패한 독자만 5분 이상 보류한다. 이벤트는 같은 ID로 재전송한다. 인증·독자 불일치 오류는 즉시 중단한다. Kubernetes `backoffLimit=0`은 유지한다. 이는 HTTP 재시도 횟수가 아니며, 치명적 오류로 종료된 Job을 자동 재실행하지 않기 위한 설정이다.
- served ACK 타임아웃을 재시도하려면 PR #93의 `collection_retryable` 표시를 제공하는 게이트웨이를 먼저 배포한다. 저장 확인 없이 수집을 허용하지 않으며, 해당 표시가 없는 기존 게이트웨이에서는 수집 비활성 응답을 임의로 재시도하지 않는다.
- 시작 전 기존 수동 Job을 포함해 같은 PVC를 사용하는 활성 Job과 종료 중 Pod를 확인한다. server dry-run 뒤 생성하며, 여러 실행 간 마지막 보호는 기존 파일시스템 flock이다. 겹친 외부 실행은 잠금 획득에 실패할 수 있으며 성공 실행으로 처리하지 않는다.
- 중지는 버튼이 생성한 정확한 Job에 `suspend=true`만 적용한다. PVC·Secret·보고서·완료 Job을 삭제하지 않는다. Pod 종료 확인 후 새 실행을 시작한다. 처리 중 이벤트는 기존 수집기의 복구 규칙을 따른다.

## 활성화 순서

1. PR #93 게이트웨이 배포와 #83+#93 수집기 검증 이미지 게시, 기존 100명 상태와 현재 운영 클러스터·Secret·ConfigMap 확인.
2. infra에서 전용 WIF provider를 계약 파일의 조건 그대로 배포하고 단일 principal의 서비스 계정 impersonation 및 대상 배스천 접근을 확인.
3. GitHub `collector-production` 환경에 `COLLECTOR_CLUSTER`, `COLLECTOR_IMAGE` 설정. 기존 변수는 `COLLECTOR_SERVICE_ACCOUNT`, `COLLECTOR_WORKLOAD_IDENTITY_PROVIDER`, `COLLECTOR_ENABLED`.
4. 팀원 2명 승인 후 버튼 PR을 main에 squash merge. 전용 인증 조건과 접근 검증이 끝난 뒤에만 `COLLECTOR_ENABLED=true`로 전환.
5. 본인 계정으로 `status`를 먼저 실행해 인증·접속·namespace를 확인하고, 1시간 시작으로 독자 연속성·이벤트 저장을 확인. 다른 계정/다른 브랜치/재실행 거절도 확인.

실제 GCP 설정 및 서버 실행 검증은 아직 수행하지 않았다. 로컬 검증은 Node 실행자 거절 테스트, Python 입력·중복 작업·중지 대상·영속 경로·WIF 조건 테스트, actionlint 문법 검사이며 실제 cloud 권한 검증과 구분한다.
