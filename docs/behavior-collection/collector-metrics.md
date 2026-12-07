# 수집기 계측

수집 실행의 `-summary.json`은 `metrics_version: 2`를 기록합니다. 이 문서의 변경은 수집기 코드이며, 운영에 쓰려면 머지 커밋으로 이미지를 재빌드하고 Job digest를 교체해야 합니다. 재시도 횟수·대기 정책과 이벤트 계약은 바꾸지 않습니다.

| 지표 | 의미 |
| --- | --- |
| `event_delivery_attempts` | 이벤트 HTTP 전송 시작 횟수. 첫 시도 포함 |
| `event_delivery_retries` | 같은 delivery 루프에서 실제 시작한 두 번째·세 번째 전송 횟수 |
| `events_unconfirmed` | ACK와 simulator 출처 검증을 완료하지 못한 이벤트 수. 세션 재발급 실패 포함 |
| `remote_requests` | 외부 API 호출 횟수. 로컬 체크포인트 제외 |
| `remote_http_failed` | 외부 호출 중 HTTP 상태가 200~399가 아닌 비율. 전송 예외도 실패 |
| `remote_elapsed_ms` | 외부 HTTP 호출 시작~반환/예외까지의 전체 시간(ms). 연결 수립·대기 포함 |
| `remote_<route>_elapsed_ms` | 고정 API별 전체 시간 Trend. avg·p95·max 등은 k6 summary 값 |
| `remote_<route>_http_failed` | 고정 API별 HTTP 실패 비율 |

`<route>`는 `behavior_status`, `category`, `user_anonymous`, `behavior_session`, `news_feed`, `news_recommended`, `behavior_events`, `news_like`입니다. 실제 URL·기사/독자 ID·토큰은 지표 이름/태그에 넣지 않습니다. 호출하지 않은 경로의 샘플 부재는 지연 0을 뜻하지 않습니다. 전체 p95는 경로별 p95의 평균이 아닙니다.

기존 `http_req_*`는 로컬 암호화 체크포인트 요청을 포함합니다. 외부 API 성능 판단에는 `remote_*`를 사용합니다. HTTP 200이어도 ACK가 잘못되거나 `collection_enabled=false`일 수 있으므로 HTTP 실패율만으로 수집 성공을 판단하지 않습니다. checks·ACK·pending/inflight를 함께 확인합니다.

비공개 audit에는 `event_delivery_attempt`와 `event_id`, 1부터 시작하는 `attempt`, `http_status`, `ack_status`가 추가됩니다. 응답 본문·쿠키·인증 헤더를 추가로 기록하지 않습니다. 첫 실행 전송 후 프로세스가 종료되어 다음 실행에서 체크포인트를 재생하는 경우, 재시도 카운터는 이어지지 않으므로 여러 실행의 event_id를 대조해야 합니다. 강제 종료 시 마지막 전송의 완료/최종 summary가 없을 수 있으며, 지표가 없는 것을 0회로 해석하지 않습니다.

Cloud Shell의 임시 준비 유지 프로세스는 24시간 운영 보장이 아닙니다. 12/7 실행에서는 정상 종료 표시 없이 로그가 끊겼습니다. 최소 인스턴스·시작 준비 검사·실패 알림 정책은 인프라에서 결정합니다. 응답 제한 보완(#85)은 실제 처리 속도 개선과 구분합니다.

ACK 검증 성공 후 체크포인트 저장이 실패한 경우에는 미확인 이벤트로 세지 않습니다. 체크포인트 오류와 pending 상태를 별도로 확인합니다.
