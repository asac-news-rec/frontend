# 수집기 계측

수집 실행의 `-summary.json`은 `metrics_version: 2`를 기록합니다. 운영에 쓰려면 머지 커밋으로 수집기 이미지를 재빌드하고 Job digest를 교체해야 합니다. 이벤트 전송 계약은 유지하며, 콜드 스타트 재시도와 게이트웨이 배포 순서는 아래 절을 따릅니다.

| 지표 | 의미 |
| --- | --- |
| `event_delivery_attempts` | 이벤트 HTTP 전송 시작 횟수. 첫 시도 포함 |
| `event_delivery_retries` | 같은 delivery 루프에서 실제 시작한 두 번째·세 번째 전송 횟수 |
| `events_unconfirmed` | ACK와 simulator 출처 검증을 완료하지 못한 이벤트 수. 세션 재발급 실패 포함 |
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

## 실패 및 재실행 해석

리다이렉트를 따라가지 않으므로 3xx도 `remote_http_failed`에서 실패로 셉니다. HTTP 2xx는 여전히 논리적 ACK 성공을 뜻하지 않습니다.

실제 k6의 `execution.test.abort()`는 JavaScript `finally`를 실행하지 않습니다. 따라서 `ensure`가 중단하기 전에 활성 delivery의 미확인 카운터/audit를 기록합니다. 일반 예외는 finally에서 기록하며, 중복 기록 방지와 ACK 확인 후 저장 실패 제외를 유지합니다. 다른 VU의 중단·강제 종료까지 기록을 보장하지는 않습니다.

`event_unconfirmed.reason`은 고정 검사명(예: `simulator_event_source_required`, `collection_session_ready`, `event_ack_verified`) 또는 `delivery_exception`입니다. 서버 응답의 ACK는 `event_delivery_attempt.ack_status`에서 별도로 확인합니다. accepted 응답이어도 출처 검증에 실패하면 accepted/duplicate 성공 카운터는 증가하지 않으며 pending을 유지합니다. 원인을 고친 뒤 같은 event_id로 재실행하여 유효한 duplicate를 받으면 그 실행에서 duplicate로 집계합니다. 이미 저장된 이벤트의 출처가 수정됐다는 뜻은 아니므로 서버 저장값도 대조해야 합니다.

실행별 attempts는 전송 횟수이고 accepted+duplicate는 검증을 마친 이벤트 횟수여서 일치할 필요가 없습니다. 실패 뒤 성공, ACK 손실, 출처 검증 실패 등은 attempts만 늘릴 수 있습니다. 실행 간 재생 여부는 동일 event_id의 이전/현재 audit와 pending 체크포인트를 대조합니다. 이전 audit가 없으면 duplicate 응답만으로 과거의 정확한 전송 횟수를 복원할 수 없습니다.

## 로컬 검증 범위

Node 회귀 테스트는 실제 delivery 로직에 HTTP·sleep·abort 대역을 주입합니다. 모듈 변환은 import/export 개수와 잔여 구문을 검사하여 지원하지 않는 구조 변경을 실패로 드러냅니다. 실제 네트워크, 대기 시간, 스케줄링, 강제 종료는 보장하지 않습니다.

Docker에 `news-behavior-collector:local` 이미지가 준비된 환경에서 `node tests/integration/collector-abort.mjs`를 실행하면 실제 k6 abort 동작으로 출처 검증 실패·세션 재발급 실패·재시도 소진을 확인합니다. HTTP는 대역이고 컨테이너 네트워크도 차단합니다. 각 실행의 의도된 종료 코드 108과 미확인 카운터 1을 함께 검사합니다. 운영 수집 검증을 대신하지 않습니다.

### 콜드 스타트 재시도 (#88)

수집기의 상태 확인과 피드 조회는 연결 실패(status 0), HTTP 502/503/504에 한해 최대 3회 요청하며 추가 요청 전 1초·2초 대기합니다. 피드는 게이트웨이가 `collection_retryable=true`로 명시한 served ACK 타임아웃도 재시도합니다. 게이트웨이는 인증·독자 불일치·불완전 ACK에는 이 값을 false로 반환합니다. 기존 게이트웨이에는 이 필드가 없어 ACK 타임아웃 재시도가 적용되지 않으므로 게이트웨이 배포 후 수집기 이미지를 교체합니다.

재요청은 같은 쿠키와 필터를 사용하지만 새 피드를 받습니다. ACK를 못 받은 이전 피드로 노출·클릭·좋아요를 생성하지 않습니다. 이전 served 행이 이미 저장됐을 가능성은 있으며, 이를 실제 노출로 해석하면 안 됩니다. 최대 횟수 후에는 기존 검증으로 중단합니다. 이벤트 전송과 좋아요 복구 규칙은 그대로입니다.

`cold_start_retry` audit는 route, attempt(실패한 시도 번호), http_status, 고정 reason만 남깁니다. 모든 요청은 기존 remote 지표에 포함되어 HTTP 실패를 숨기지 않습니다. 이것은 수집 중단 완화이며 인스턴스 시작 시간 자체를 줄이는 변경은 아닙니다. 운영 완료 판단은 배포 후 25~35분 유휴 재방문을 포함한 1시간 시험으로 따로 확인합니다.

재방문 첫 요청인 `user/anonymous`는 news-feed의 관측된 약 11초 콜드 스타트를 기다릴 수 있도록 타임아웃을 20초로 둡니다. 독자 발급 요청을 자동 재전송하지 않으며, 응답의 독자 ID가 저장된 ID와 같은지는 계속 검증합니다.
