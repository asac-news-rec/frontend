# 관심사 합성 수집 인증과 source 표시

[현재] PR 코드에 구현했으며 운영 배포·수집은 보류 중입니다. 정책 근거는 ML 이슈 #67의 윤모님 답변(7339211391)입니다.

- 별도 Secret 값을 게이트웨이 `COLLECTOR_SIMULATOR_TOKEN`과 수집기의 read-only 파일 `COLLECT_SIMULATOR_TOKEN_FILE`에 같은 값으로 설정합니다. 32~128자 base64url 문자 토큰이며 LOGGING_TOKEN·체크포인트 암호화 키와 분리합니다. 값은 로그·Git·공개 댓글에 넣지 않습니다.
- 수집기는 `X-News-Simulator-Token`으로 HTTPS 게이트웨이에 인증합니다. 외부 source 헤더는 신뢰하지 않습니다. 게이트웨이가 상수 시간 비교 후 서명 세션에 source를 결합하고, 서버 전용 LOGGING_TOKEN으로 FastAPI에 `x-news-source=simulator`를 보냅니다. 잘못된 토큰·세션 source 불일치는 거절합니다. 기존 일반 브라우저는 browser로 유지됩니다.
- 게이트웨이는 수집 토큰을 백엔드/로깅 서버에 전달하지 않습니다. 원래 모델 버전·점수·features_as_of도 그대로 보존합니다. served 레코드에 새 source 필드를 추가하거나 model_version을 simulator로 덮어쓰지 않습니다.
- FastAPI는 기존 인증된 경로에서 source를 검사·저장하고 export actions까지 유지합니다. DB 스키마와 logging_service 패키지는 변경하지 않습니다. ML에서는 actions.source 또는 독자 제외 표로 학습·평가를 제외해야 하며, 클릭 없는 served 행도 빠지지 않는지 ML 측 확인이 필요합니다.
- 원격 collect/verify는 인증 토큰이 없으면 로컬에서 중단합니다. 수집은 status/session/events 응답 source도 확인하여 구버전 게이트웨이가 browser로 받으면 중단합니다. localhost fixture만 무인증을 허용합니다. 기존 부하용 browser-flow는 이 변경 대상이 아니며 운영 부하 시험 허가로 해석하지 않습니다.
- 기존 100명 상태·키·입력 fingerprint는 유지합니다. browser→simulator 전환 전에 pending/queue가 없어야 합니다. 남은 이벤트는 source 변경으로 EVENT_ID_CONFLICT가 날 수 있어 자동 변환하지 않고 수동 대조를 요구합니다. 상태에 collection_source를 저장하고 simulator→browser 강등은 차단합니다. 이미 저장된 browser 이력은 소급 수정하지 않습니다.

## 기존 쿠키와 토큰 교체

source 없는 기존 서명 쿠키는 browser입니다. 같은 reader_id라도 다른 세션/브라우저의 쿠키는 각각 판단하며, 이 설정이 독자 ID 전체를 영구 simulator로 등록하는 것은 아닙니다. 기존 무표시 독자 제외 표가 필요한 이유이기도 합니다.

| 요청 | /session | /events | onFeed |
|---|---|---|---|
| browser 쿠키, 토큰 없음 | browser 유지 | browser 전송 | 정상 수집 |
| browser 쿠키, 유효 토큰 | simulator 쿠키로 갱신(독자 proof 필요) | 갱신 전에는 403 | 갱신 전에는 수집 비활성 |
| simulator 쿠키, 유효 토큰 | simulator 유지 | simulator 전송 | 정상 수집 |
| simulator 쿠키, 토큰 없음 | 403 | 403 | 수집 비활성 |
| 잘못되거나 폐기된 토큰 전송 | 403 | 403 | 수집 비활성 |

토큰을 교체하면 구 토큰은 즉시 거절하며 새 토큰을 받은 수집기는 기존 simulator 쿠키를 재사용할 수 있습니다(쿠키 서명용 LOGGING_TOKEN은 별개). 서버에서 토큰 설정을 제거하면 simulator 요청은 중단됩니다. 토큰을 지워 browser로 강등하는 것은 거절합니다. 기존 일반 browser 쿠키는 영향을 받지 않습니다.

onFeed의 READER_PROOF_INVALID는 backend-proxy에서 처리하여 성공한 피드 응답 자체는 유지하고 `collection_enabled=false`를 붙입니다. served 수집을 생략하고 수집기는 이를 보고 중단합니다. 원래 백엔드 오류까지 HTTP 200으로 바꾸는 것은 아닙니다.

## 배포 순서

1. 게이트웨이 코드 리뷰·배포와 전용 토큰 Secret 주입, 요청 헤더가 Nginx 경유로 전달되는지 확인합니다. 수집기 토큰은 브라우저 번들에 포함하지 않습니다.
2. 윤모님 담당의 학습/평가 제외 조건과 기존 100명 제외 표 반영 완료를 확인합니다. 피처는 유지, 발표 전 모델 학습·평가는 제외합니다. reader_profile/article 집계까지의 실제 처리 범위는 ML 검증을 받습니다.
3. 인프라 #99에서 독립 Job 실행 방식, 상태/키 보존·복구·토큰 전달을 확정합니다. Airflow #68은 여전히 보류입니다.
4. 1시간 전에 소량으로 actions.source=simulator가 DB→raw/clean까지 유지되고 학습·평가에서 제외됨을 대조합니다. 성공 후 1시간/재시작 → 24시간 순서로 확대합니다.

코드 테스트 성공은 위 배포·데이터 파이프라인 검증을 대신하지 않습니다. 토큰은 인증 수단일 뿐 독자 목록 보존을 대체하지 않으며, 기존 무표시 데이터와 감사·복구에는 목록을 계속 사용합니다.
