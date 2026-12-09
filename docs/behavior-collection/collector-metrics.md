# 수집기 계측

수집 실행의 `-summary.json`은 `metrics_version: 2`를 기록합니다. 운영에 쓰려면 변경 코드로 이미지를 재빌드하고 Job digest를 교체해야 합니다. 현재 요청 정책은 [최대 6회 시도와 독자별 보류](continuous-collection.md#요청-6회-시도와-독자별-방문-보류)를 따릅니다. 이벤트 ID·ACK 계약은 유지합니다.

| 지표 | 의미 |
| --- | --- |
| `event_delivery_attempts` | 이벤트 HTTP 전송 시작 횟수. 첫 시도 포함 |
| `event_delivery_retries` | 같은 delivery 루프에서 실제 시작한 두 번째부터 여섯 번째 전송 횟수 |
| `events_unconfirmed` | ACK와 simulator 출처 검증을 완료하지 못한 delivery 묶음 수. 세션 재발급 실패 포함. 고유 이벤트 수가 아님 |
| `remote_requests` | 외부 API 호출 횟수. 로컬 체크포인트 제외 |
| `remote_http_failed` | 외부 호출 중 HTTP 상태가 200~299가 아닌 비율. 전송 예외도 실패 |
| `remote_elapsed_ms` | 외부 HTTP 호출 시작~반환/예외까지의 전체 시간(ms). 연결 수립·대기 포함 |
| `remote_<route>_elapsed_ms` | 고정 API별 전체 시간 Trend. avg·p95·max 등은 k6 summary 값 |
| `remote_<route>_http_failed` | 고정 API별 HTTP 실패 비율 |

`<route>`는 `behavior_status`, `category`, `user_anonymous`, `behavior_session`, `news_feed`, `news_recommended`, `behavior_events`, `news_like`입니다. 실제 URL·기사/독자 ID·토큰은 지표 이름/태그에 넣지 않습니다. 호출하지 않은 경로의 샘플 부재는 지연 0을 뜻하지 않습니다. 전체 p95는 경로별 p95의 평균이 아닙니다.

기존 `http_req_*`는 로컬 암호화 체크포인트 요청을 포함합니다. 외부 API 성능 판단에는 `remote_*`를 사용합니다. HTTP 200이어도 ACK가 잘못되거나 `collection_enabled=false`일 수 있으므로 HTTP 실패율만으로 수집 성공을 판단하지 않습니다. checks·ACK·pending/inflight를 함께 확인합니다.

비공개 audit에는 `event_delivery_attempt`와 `event_id`, 1부터 시작하는 `attempt`, `http_status`, `ack_status`가 추가됩니다. 응답 본문·쿠키·인증 헤더를 추가로 기록하지 않습니다. 첫 실행 전송 후 프로세스가 종료되어 다음 실행에서 체크포인트를 재생하는 경우, 재시도 카운터는 이어지지 않으므로 여러 실행의 event_id를 대조해야 합니다. 강제 종료 시 마지막 전송의 완료/최종 summary가 없을 수 있으며, 지표가 없는 것을 0회로 해석하지 않습니다.

Cloud Shell의 임시 준비 유지 프로세스는 24시간 운영 보장이 아닙니다. 12/7 실행에서는 정상 종료 표시 없이 로그가 끊겼습니다. 최소 인스턴스·시작 준비 검사·실패 알림 정책은 인프라에서 결정합니다. 응답 제한 보완(#85)은 실제 처리 속도 개선과 구분합니다.

ACK 검증 성공 후 체크포인트 저장이 실패한 경우에는 미확인 이벤트로 세지 않습니다. 체크포인트 오류와 pending 상태를 별도로 확인합니다.

한 묶음의 6회 실패는 finally에서 unconfirmed를 한 번 기록한 뒤 pending/queue 그대로 보류 체크포인트를 저장합니다. 다음 묶음도 실패하면 같은 event_id가 다시 집계될 수 있습니다. 복구의 duplicate ACK는 해당 묶음에서 duplicate 한 번, cursor 증가와 pending 해제를 저장하며 이전 unconfirmed를 차감하지 않습니다. 따라서 두 지표의 합은 고유 이벤트 수가 아닙니다. 최종 미해결 수는 audit의 event_id별 ACK 대조와 pending으로 판단합니다. ACK 직후 체크포인트 전에 종료되면 duplicate 지표도 다음 실행에 다시 잡힐 수 있습니다.

## 실패 및 재실행 해석

리다이렉트를 따라가지 않으므로 3xx도 `remote_http_failed`에서 실패로 셉니다. HTTP 2xx는 여전히 논리적 ACK 성공을 뜻하지 않습니다.

실제 k6의 `execution.test.abort()`는 JavaScript `finally`를 실행하지 않습니다. 따라서 `ensure`가 중단하기 전에 활성 delivery의 미확인 카운터/audit를 기록합니다. 일반 예외는 finally에서 기록하며, 중복 기록 방지와 ACK 확인 후 저장 실패 제외를 유지합니다. 다른 VU의 중단·강제 종료까지 기록을 보장하지는 않습니다.

`event_unconfirmed.reason`은 고정 검사명(예: `simulator_event_source_required`, `collection_session_ready`, `event_ack_verified`) 또는 `delivery_exception`입니다. 서버 응답의 ACK는 `event_delivery_attempt.ack_status`에서 별도로 확인합니다. accepted 응답이어도 출처 검증에 실패하면 accepted/duplicate 성공 카운터는 증가하지 않으며 pending을 유지합니다. 원인을 고친 뒤 같은 event_id로 재실행하여 유효한 duplicate를 받으면 그 실행에서 duplicate로 집계합니다. 이미 저장된 이벤트의 출처가 수정됐다는 뜻은 아니므로 서버 저장값도 대조해야 합니다.

실행별 attempts는 전송 횟수이고 accepted+duplicate는 검증을 마친 이벤트 횟수여서 일치할 필요가 없습니다. 실패 뒤 성공, ACK 손실, 출처 검증 실패 등은 attempts만 늘릴 수 있습니다. 실행 간 재생 여부는 동일 event_id의 이전/현재 audit와 pending 체크포인트를 대조합니다. 이전 audit가 없으면 duplicate 응답만으로 과거의 정확한 전송 횟수를 복원할 수 없습니다.

## 로컬 검증 범위

Node 회귀 테스트는 실제 delivery 로직에 HTTP·sleep·abort 대역을 주입합니다. 모듈 변환은 import/export 개수와 잔여 구문을 검사하여 지원하지 않는 구조 변경을 실패로 드러냅니다. 실제 네트워크, 대기 시간, 스케줄링, 강제 종료는 보장하지 않습니다.

Docker에 `news-behavior-collector:local` 이미지가 준비된 환경에서 `node tests/integration/collector-abort.mjs`를 실행하면 실제 k6로 출처·세션 검증 실패의 종료 코드 108과 재시도 소진의 방문 보류를 확인합니다. 모두 미확인 이벤트를 1회 기록합니다. `node tests/integration/collector-retries.mjs`는 5회 실패 후 6회 성공과 6회 소진 뒤 다른 VU의 수집 지속을 확인합니다. HTTP는 대역이고 컨테이너 네트워크도 차단합니다. 운영 수집 검증을 대신하지 않습니다.
