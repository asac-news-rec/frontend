# 서버에서 관심사 독자 수집

현재 정책과 인증은 [합성 수집 인증](simulator-auth.md)을 우선합니다. ML 제외 조건 반영 전 운영 수집은 보류하며, 아래 Airflow 방식은 독립 Kubernetes Job과 비교 검토 중인 기존 초안입니다.

[현재] Node 24.21.0 + k6 2.4.0 컨테이너와 영속 상태 재사용을 구현했습니다. 운영 서버 적용은 아직 하지 않았습니다. Airflow DAG는 data-ml-pipeline #67에서 관리합니다.

```bash
docker build -f scripts/logging-load/container/Dockerfile -t behavior-collector:<commit> .
```

베이스 이미지는 digest로 고정합니다. 빌드 후 Artifact Registry에 올린 결과 digest를 Airflow `interest_collector_image`에 지정합니다. Docker context에는 수집 스크립트만 포함되며 키·쿠키·data·.local은 포함되지 않습니다. 프로덕션 API 요청 없이 로컬 이미지 테스트부터 수행합니다.

## 저장과 실행 계약

- `/collection/state`: 기존 암호화 `*.enc`, 삭제하면 기존 독자 연속성이 사라집니다.
- `/collection/inputs/patterns.json`, `mapping.json`: 기존 원본을 바이트 단위로 보존합니다. fingerprint에 파일 내용이 들어갑니다.
- `/collection/reports`: 실행마다 UTC 시각+UUID prefix의 audit, summary, state-summary, verification. Pod가 없어져도 PVC에 남습니다. GCS 자동 업로드는 없습니다.
- `/var/run/collector-key/state.key`: 기존 키를 별도 read-only Secret으로 주입합니다. 저장 상태와 함께 공개 저장소·이미지에 넣지 않습니다.
- UID/GID 1000, POSIX flock 지원 디스크, 쓰기 가능한 `/tmp`가 필요합니다. PVC만 읽기·쓰기를 허용하고 root filesystem은 read-only로 사용할 수 있습니다.

ENTRYPOINT는 tini로 전체 프로세스 그룹에 종료 신호를 전달하고, 공유 디스크 `collector.flock`을 잡은 다음 Node와 k6를 실행합니다. 경쟁 실행은 종료 코드 75로 끝납니다. 컨테이너가 완전히 종료되면 커널 잠금은 해제됩니다. PID 기반 `writer.lock`은 컨테이너별 임시 디렉터리에만 두므로 다음 Pod의 hostname/PID와 충돌하지 않습니다. 이 모드에서 ENTRYPOINT를 우회하거나 `COLLECT_LOCK_DIR`만 수동 지정하면 단일 writer 보장이 사라집니다.

원래 로컬 모드는 기존 PID/hostname 잠금을 그대로 유지합니다. 이전할 때 PC 수집기를 먼저 중단하고 `writer.lock`을 복사하지 않습니다. 서버 상태 폴더에 legacy writer.lock이 발견되면 자동 삭제하지 않고 중단합니다. `collector.flock`은 실행 중이든 아니든 삭제하지 않습니다.

종료 후 검증이 `needs_review`/`collection_failed`이거나 예외가 발생하면 프로세스는 실패로 끝납니다. `api_checks_complete_features_pending`도 ML 피처 반영·추천 품질을 보장하지 않습니다. raw/clean/Feast 확인은 별도입니다.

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
