# k6 화면 API 기반 로그 입력·부하 실험

## 결정과 범위

2026-11-25, 이슈 #59. Python/Locust 초안을 k6로 교체했습니다. 전송기와 부하 도구를
따로 운영하지 않고 k6 하나로 쿠키·피드·이벤트 API를 호출하고 성능을 측정합니다.
로깅 서버에 직접 접속하지 않으며 클라이언트에 내부 Bearer/IAM 토큰이 필요하지 않습니다.

기존 AI 브라우저 실험에서 파생한 5개 페르소나·30세션·41클릭 패턴을 입력으로 사용합니다.
원본과 생성 JSON은 `data/`에 로컬 보존하며 커밋하지 않습니다. `patterns.json`의 논리 독자·기사
키와 `mapping.json`을 분리했습니다. 실제 독자는 실행 중 백엔드가 발급합니다.
원본 데이터 파일이 없는 환경에서는 아래 통합 시험의 작은 fixture로 동작을 검증할 수 있습니다.

## 요청 순서와 성공 의미

1. GET `/api/behavior/status`: enabled=true 확인. 꺼져 있으면 실행 중단.
2. POST `/api/v1/user/anonymous`: 각 VU의 쿠키 저장소로 UUID7 독자 발급.
3. POST `/api/behavior/session`: 발급받은 reader_id와 서버 서명 쿠키로 수집 세션 생성.
4. POST `/api/v1/news/feed`에 `{"sort_by":"recommended"}` 전송: 실제 추천 기사·impression_id 수신. 모든 선택 모드에서 category/subcategory 필터는 보내지 않습니다.
5. `collection_enabled=true` 확인 후 POST `/api/behavior/events`: article_open 전송.

모든 요청은 화면 서버 origin을 사용합니다. Origin 헤더를 보내고 리다이렉트를 따라가지 않습니다.
`noCookiesReset=true`로 한 실행 내 VU별 쿠키를 유지합니다. 반복 방문에서 익명 발급 API를 다시
호출했을 때 reader_id가 바뀌면 실패입니다. 여러 VU가 같은 페르소나를 참고할 수 있지만 각 VU는
별도 독자입니다. 프로세스 종료 후 쿠키를 보존하는 재접속 기능은 구현하지 않았습니다.

피드의 collection_enabled는 게이트웨이가 served 저장 ACK를 확인했다는 의미입니다.
이벤트는 HTTP 200뿐 아니라 정확히 일치하는 event_id의 accepted/duplicate를 확인합니다.
일시적 오류·불완전 ACK는 최대 3회 시도하며 같은 ID·시각·본문을 유지합니다.
SESSION_REQUIRED는 같은 독자로 수집 세션을 한 번 복구합니다. 영구 거절·최종 미확인은
실험 전체를 중단합니다. 응답 유실 후 duplicate는 성공입니다. 재시도는 실제 부하에 포함됩니다.
Retry-After를 존중하며 30초가 넘는 대기는 조기 재시도 대신 실패 처리합니다.
30초는 서버 계약이 아니라 이 실험의 대기 상한입니다. 더 긴 대기가 필요하면 실행을 중단하고
부하·실행 시간을 재설계합니다. 서버가 요청한 대기보다 일찍 재전송하지 않습니다.
현재 게이트웨이의 SESSION_REQUIRED 응답은 로깅 서버 전송 전에 반환되므로 **그 요청**은
저장되지 않습니다. 다만 앞선 시도에서 ACK가 유실되었다면 이미 저장됐을 수 있어 같은 event_id를
유지합니다. 복구 뒤 다시 403이면 fatal로 처리하고 event_unconfirmed를 기록한 뒤 전체 중단합니다.
세션 복구 자체가 실패하면 즉시 중단되므로 event_unconfirmed 없이 event_intent만 남을 수 있습니다.

ACK는 DB 커밋에 대한 서버 응답입니다. 독립적인 PostgreSQL 행 대조와 GCS 내보내기 검증은
별도 단계이며 결과 JSON의 database_verified/gcs_verified는 false입니다.

중단 후 대조는 로컬 감사 기록의 run_id로 실행을 고르고 reader_id/event_id를 추출하여,
권한 있는 환경에서 PostgreSQL 이벤트 행과 대조합니다. event_unconfirmed는 미저장 확정이 아니라
저장 여부 미확인입니다. event_intent 중 event_ack가 없는 항목도 모두 대조 대상입니다
(복구 실패·다른 VU의 중단·프로세스 종료로 최종 기록이 없을 수 있습니다).
같은 event_id의 행 존재 여부와 reader_id, impression_id, event_type, event_time을 비교하고,
행이 없거나 본문이 다르면 별도 미확인/불일치로 남깁니다. 자동 재전송·삭제는 하지 않습니다.
이 대조 절차는 후속 수동 검증이며 이번 실행 결과의 database_verified는 계속 false입니다.

재실행 간 쿠키 유지·저속 반복 방문·가상 노출 이벤트·종료 후 비교는 별도 [지속 수집 실행기](continuous-collection.md)를 사용합니다. 아래 단일 실행 부하 시험과 구분합니다.

## 데이터 패턴과 실제 기사 연결

- `SELECTION=interest`: 기존 5개 AI 페르소나를 실제 카테고리에 명시적으로 연결합니다.
  테크·과학/스포츠/문화/사회, 생활형은 건강으로 좁힙니다. 제목을 LLM이 해석하는 방식이 아닙니다.
  카테고리 제한 없는 추천 피드를 요청하고, 받은 후보 중 실제 응답의 category가 관심사와 맞는 기사만 클릭합니다.
  기존 세션별 클릭 수(0건 포함)를 유지하되, ACK를 받은 클릭 이력에서 덜 읽은 기사를 우선하며
  매 4번째 방문은 이미 읽은 기사를 우선합니다. 일치 기사가 부족하면 shortfall을 기록하고
  관계없는 기사로 대체하지 않습니다. 적합 기사가 하나도 없으면 적재를 중단합니다.
  smoke/load 모두 지원하며 VUS는 페르소나 수의 배수, MAX_VUS=VUS, AUDIT=1을 요구합니다.
  한 VU가 한 독자를 유지하고 실제 발급 독자가 VUS와 같아야 통과합니다.
  클릭은 명시적 관심사 규칙으로 선택하므로 이 실험만으로 개인화 추천 모델의 효과를 입증하지 않습니다.
- `SELECTION=rank`(기본): 원본 패턴의 클릭 횟수·클릭 위치를 현재 피드에 적용합니다.
  예를 들어 논리 목록의 세 번째 기사 클릭은 현재 피드의 세 번째 기사를 클릭합니다.
  같은 독자의 반복 방문·기사 겹침은 가능하지만 **원본 기사 의미나 관심사 선호는 재현하지 않습니다.**
- `SELECTION=mapped`: mapping.articles[].backend_article_id에 실제 기사 ID를 지정합니다.
  해당 기사가 현재 피드에 없으면 실패하며 다른 기사로 자동 대체하지 않습니다.
- 제공 목록은 백엔드가 결정합니다. 원본의 가상 기사 5개를 강제로 제공하거나 별도 served API로
  등록하지 않습니다. 피드가 20개라면 제공 기록도 20개입니다.
- 실제 화면을 렌더링하거나 노출·스크롤·체류를 측정하지 않습니다. 현재 행동은 article_open만입니다.
- RECOMMEND_EVERY 옵션으로 같은 독자의 추천 응답을 관측할 수 있습니다. 피드 성공을
  개인화 품질 검증으로 판정하지 않으며 결과의 inference_verified는 false입니다.

### 출처와 테스트 식별

일반 화면 게이트웨이는 source를 **browser로 고정**합니다. k6가 simulator 헤더나 임의 reader_id를
넣어 이를 바꾸지 않습니다. 따라서 테스트 데이터 분리는 별도 실행 로그의 run_id 및 발급된
reader_id/event_id로 해야 합니다. 이 경로의 source=browser는 실제 사람이 사용했다는 증거가 아닙니다.
부하 측정용 실험의 ID는 실제 이용자 학습·분석에서 구분할 목록으로 활용합니다.
관심사 적재는 합성 독자의 피처·추론 검증에 사용할 수 있지만 실제 사용자 데이터로 간주하지 않습니다.
별도 manifest에 목적과 독자·이벤트 ID를 보존하고, 학습 포함/제외를 자동 변경하지 않습니다.
`AUDIT=1`은 쿠키·토큰 없이 독자 연결, 제공 기록, 전송 의도와 최종 ACK를 JSON 메시지로 남깁니다.
`--log-format raw --console-output data/<실행명>-audit.jsonl`과 함께 사용합니다.
고유한 파일명을 쓰고 이전 실행 결과를 덮어쓰지 않습니다. 원본 식별자는 공개 이슈·PR에 붙이지 않습니다.

reader_key는 페르소나/패턴 그룹 키이며 실제 독자 식별자가 아닙니다. VU 수가 그룹 수를 넘으면
같은 reader_key를 여러 VU가 공유하므로 reader_key:reader_id는 1:N입니다. 분석 시 실제 독자는
run_id + vu + reader_id로 구분하고 reader_key는 패턴별 집계에만 사용합니다.
execution.vu.iterationInScenario는 smoke와 load 모두 해당 VU의 시나리오 내 0부터 시작하는
반복 번호입니다. 각 VU는 sessions[visit % sessions.length]로 자신의 패턴을 순회하며,
load 도중 새로 할당된 VU도 첫 패턴부터 시작합니다. 시나리오 전체 번호는 별도 속성인
execution.scenario.iterationInTest입니다.

## 설치와 실행

공식 k6 실행 파일을 설치합니다. 개발 검증 버전은 **k6 v2.4.0 (Windows amd64)**입니다.
Python/Locust 설치는 필요하지 않습니다. 저장소 루트에서 실행합니다.
원격 대상은 smoke/load 모두 기본 차단합니다. 대상과 합성 데이터 제외 절차를 확인한 뒤
ALLOW_REMOTE_LOAD=1을 명시해야 HTTPS 원격 요청을 허용합니다. localhost, 127.0.0.1, [::1]은
확인 변수 없이 실행할 수 있습니다. 이 변수는 실수 방지 장치이며 운영 주소 판별/허용 목록은 아닙니다.

```powershell
$env:BASE_URL='https://<화면 서버 주소>'
$env:ALLOW_REMOTE_LOAD='1' # 대상과 합성 데이터 제외 절차 확인 후에만 설정
$env:PATTERNS=(Resolve-Path 'data/load-sample-12a31b39-patterns.json').Path
$env:MAPPING=(Resolve-Path 'data/load-sample-12a31b39-mapping.json').Path
$env:SELECTION='rank'
$env:MODE='smoke'
$env:VUS='1'
$env:VISITS='2'
$env:AUDIT='1'
$env:SUMMARY_PATH='data/k6-smoke-<고유 실행명>.json'
k6 run --log-format raw --console-output 'data/k6-smoke-<고유 실행명>-audit.jsonl' scripts/logging-load/browser-flow.k6.js
```

첫 실행은 1명·2회로 쿠키 재사용을 확인합니다. 원본 30세션을 순회하려면 VUS=5, VISITS=6입니다.
실행당 VU가 같은 페르소나 그룹의 세션을 순서대로 반복합니다. PAUSE_MS는 클릭 전·방문 종료의
대기 시간이며 기본 200ms입니다. 데이터의 옛 시각은 재사용하지 않고 전송 시각을 생성합니다.
스모크는 최대 10분이며 완료 방문 수가 VUS×VISITS에 못 미치면 실패입니다.

```powershell
# 스모크 성공 후 30초 동안 초당 1회 방문부터 단계적으로 증가
$env:MODE='load'
$env:RATE='1'
$env:DURATION_SECONDS='30'
$env:VUS='5'
$env:MAX_VUS='10'
$env:SUMMARY_PATH='data/k6-load-<고유 실행명>.json'
k6 run --log-format raw --console-output 'data/k6-load-<고유 실행명>-audit.jsonl' scripts/logging-load/browser-flow.k6.js
```

RATE는 **초당 방문 시작 수**이며 HTTP RPS가 아닙니다. 방문마다 독자 확인·세션·피드와
0~여러 클릭 요청이 발생합니다. 요청 RPS와 지연은 k6의 실제 http_reqs/http_req_duration을 봅니다.
MAX_VUS가 부족해 생긴 dropped_iterations는 서버 거절과 구분하며 0이 아니면 실패입니다.
interest 모드는 독자 수를 고정하므로 MAX_VUS를 늘려 부족분을 숨길 수 없습니다.
기본 판정은 check 전부 성공, 흐름 실패 0건, HTTP p95 5초 미만입니다.
모든 ensure 실패는 즉시 전체 실행을 중단합니다. flow_failed의 rate==0은 결과 판정용이며
오류 허용 예산이나 지연 중단 조건이 아닙니다. 이벤트 하나라도 최종 ACK를 확인하지 못하면
측정의 신뢰성을 보장할 수 없어 중단하는 정책입니다.
인증·수집 비활성·최종 이벤트 미확인은 즉시 중단하며 이미 저장된 로그는 남습니다.
이벤트 재시도는 한 실행 안에서만 지원합니다. 중단된 실행의 디스크 재개 기능은 없습니다.

## 관심사 행동 적재 예시

기존 BASE_URL/PATTERNS/MAPPING/ALLOW_REMOTE_LOAD 설정 후 실행합니다.
이 기능은 #75의 전송기 변경만 사용하며 #79의 시험 헤더·서버 배포·시험용 키를 요구하지 않습니다.
아래는 독자 5명 × 20회이며 기본은 article_open만 전송합니다.
실제 화면 노출·체류를 꾸며 기록하지 않습니다.
VISIT_PAUSE_MS는 방문 간 대기, PAUSE_MS는 클릭 전 대기입니다. 쿠키는 실행 중에만 유지됩니다.

```powershell
$env:SELECTION='interest'
$env:MODE='smoke'
$env:VUS='5'
$env:MAX_VUS='5'
$env:VISITS='20'
$env:AUDIT='1'
$env:PAUSE_MS='1000'
$env:VISIT_PAUSE_MS='3000'
$env:SUMMARY_PATH='data/<고유 실행명>-summary.json'
k6 run --log-format raw --console-output 'data/<고유 실행명>-audit.jsonl' scripts/logging-load/browser-flow.k6.js
```

audit의 interest_selection에는 category·선택 기사·이전 클릭 수·선택 정책·부족 건수가 남습니다.
전송 의도와 ACK를 대조해 독자별 성공 클릭, 반복 기사, 서로 다른 기사 수를 집계합니다.

### 좋아요 포함

`$env:LIKE_EVERY='3'`을 추가하면 독자별 수락된 클릭 3건마다 해당 기사에 좋아요를 시도합니다.
기본값 `0`은 비활성이며 interest 모드와 AUDIT=1에서만 허용합니다.
화면과 동일하게 쿠키를 포함한 `PUT /api/v1/news/{article_id}/like`를 먼저 호출하고,
article_id·is_liked=true·changed를 확인한 뒤 changed=true인 경우에만 `like` 행동 로그를 보냅니다.
이미 좋아요 상태이거나 이번 실행에서 좋아요한 기사는 다시 누르거나 취소하지 않습니다.
따라서 실제 좋아요 수는 클릭 수의 1/3보다 적을 수 있습니다.
좋아요 API 응답이 유실되거나 실패하면 실제 반영 여부가 불명확하므로 재시도 없이 중단합니다.
좋아요 저장과 로그 전송은 서로 다른 요청이며 원자적이지 않습니다. 로그 실패 시 저장만 남을 수 있습니다.
audit의 like_intent/like_result/like_existing와 like 이벤트 ACK를 각각 확인해야 합니다.
events_accepted는 좋아요 포함 시 article_open과 like 합계이며 클릭 수가 아닙니다.
이전 2026-12-01 적재는 LIKE_EVERY=0이므로 클릭 140건에 좋아요가 포함되지 않았습니다.
기존 실행의 쿠키를 보관하지 않아 이번 옵션으로 재실행하면 새 독자가 생성됩니다.

### 고정 독자 100명과 초당 총 20회 방문

```powershell
$env:SELECTION='interest'
$env:MODE='load'
$env:VUS='100'
$env:MAX_VUS='100'
$env:RATE='20'
$env:DURATION_SECONDS='120'
$env:AUDIT='1'
$env:LIKE_EVERY='3'
$env:PAUSE_MS='200'
$env:VISIT_PAUSE_MS='0'
$env:RECOMMEND_EVERY='0' # 추천 관측을 켜려면 아래 설명 확인
$env:SUMMARY_PATH='data/<고유 실행명>-summary.json'
k6 run --log-format raw --console-output 'data/<고유 실행명>-audit.jsonl' scripts/logging-load/browser-flow.k6.js
```

기존 5개 페르소나에 실제 독자 20명씩 배정합니다. 독자별 1 VU 시나리오를 고정하고 첫 방문을
50ms 간격으로 분산하며, 각 독자는 약 5초마다 방문합니다. 전체 목표는 초당 20회 방문 시작이며
클릭·좋아요·추천 조회를 포함한 HTTP RPS는 이보다 큽니다. 120초는 방문 시작 구간이며
마지막 요청은 gracefulStop 30초 범위 안에서 더 진행될 수 있습니다.
k6의 종료 경계 스케줄링에 따라 총 방문 수가 목표 RATE×기간과 소폭 다를 수 있어 실제 summary를 기준으로 보고합니다.
VUS는 최대 500, RATE는 최대 1000이고 DURATION_SECONDS×RATE가 VUS보다 작으면 거절합니다.
모든 독자의 첫 방문이 가능하도록 한 주기 이상의 시간을 요구합니다.
동일 독자의 요청이 다음 방문 시각까지 끝나지 않으면 방문이 누락되어 dropped_iterations로 실패합니다.
서로 다른 독자로 자동 확장하거나 관심사를 변경하지 않습니다. load의 방문 후 기본 대기는 0이며,
PAUSE_MS와 별도 VISIT_PAUSE_MS를 크게 잡으면 방문 누락을 유발할 수 있습니다.
계획상 관심사별 비중은 같지만 오류·지연에 따른 실제 방문·클릭 수는 audit로 확인해야 합니다.

### 동일 독자 추천 관측

`RECOMMEND_EVERY=20`을 설정하면 독자마다 첫 행동 전에 baseline을 한 번 조회하고,
20회 방문마다 after_activity를 조회합니다. `RECOMMEND_TOP_K`는 기본 10입니다.
해당 독자가 20회 미만 방문하면 after_activity는 없으며, 보고서의 readers_with_after_activity로 관측 범위를 확인합니다.
백엔드의 `POST /api/v1/news/feed`에 **`{"sort_by":"recommended"}`만 보내며 category/subcategory는 넣지 않습니다.**
현재 VU의 동일 쿠키를 사용하고 추천 목록에서는 추가 클릭·좋아요를 생성하지 않습니다.
추천 조회 자체의 served 기록과 HTTP 부하는 발생하므로 적재 전용 실행과 구분합니다.

audit의 recommendation_snapshot에 다음을 보존합니다.

- 실제 기사·순위·카테고리, 상위 K개 관심사 일치 비율
- 이미 클릭한 기사 수, 아직 클릭하지 않은 관심사 기사 수
- 응답에 존재하는 model_version·features_as_of·score(누락을 임의로 채우지 않음)
- baseline/after_activity 구분과 독자 ID

추천 API 오류나 잘못된 응답은 실행을 중단합니다. 유효한 빈 추천은 returned=0, 일치 비율=null로
기록합니다. 카테고리가 누락된 경우도 일치 비율을 null로 두며 모델 정보가 없으면 미확인입니다.
모델 버전이 보인다는 사실만으로 최신 클릭 피처 반영이나 fallback 미사용을 확정하지 않습니다.
2026-12-01 확인한 backend main의 FeedItem/FeedResponse에는 model_version·score·features_as_of 필드가
선언돼 있지 않습니다. 추천 내부 코드에 모델 정보가 있어도 공개 응답에서는 빠질 수 있으므로,
현재 경로의 모델 확인은 미확인으로 남을 수 있습니다. 백엔드 응답 계약 확장 또는 서버 기록 대조가 필요합니다.
계약 근거: [backend main](https://github.com/asac-news-rec/backend/blob/main/app/main.py),
[추천 어댑터](https://github.com/asac-news-rec/backend/blob/main/app/recommendation.py).
첫 방문 baseline은 같은 합성 독자의 행동 전 결과이며 별도의 신규 독자 대조군을 만드는 기능은 아닙니다.
운영의 배치·피처 갱신 시간을 확인하고 실행 길이/관측 간격을 맞춰야 합니다. 즉시 추천이 달라진다고
가정하지 않습니다. 예시 120초 실행은 5분 배치 반영을 기다리는 검증을 대신하지 않습니다.
쿠키는 실행 종료 시 사라집니다. 이후 같은 독자로 재조회하는 영속 쿠키 저장 기능은 없습니다.

독자별 기록과 전후 추천 비교를 파일로 정리하려면 다음을 실행합니다.

```powershell
node scripts/logging-load/summarize-interest.mjs data/<실행명>-audit.jsonl
```

`-readers.json`에 설정/실제 독자 수, 독자별 방문·수락 클릭·좋아요·서로 다른 기사 수와
baseline/최신 추천 및 일치 비율 변화가 남습니다. 미확인 이벤트·잘린 audit·독자 변경을 보고하며,
값이 높아졌다는 이유만으로 추천 품질 통과를 판정하지 않습니다. 이 보고서는 원본 audit와 함께
로컬 보관하며, 독자 ID와 이벤트를 실제 이용자 데이터로 혼동하지 않도록 ML 담당자와 사용 범위를 맞춥니다.

## 로컬 검증

```powershell
npm run check
npm test
# npm test의 사전 빌드 후, 설치한 k6 실행 파일 지정
$env:K6_BIN='C:\<k6 설치 위치>\k6.exe'
node --test tests/integration/k6-flow.test.mjs
```

통합 시험은 실제 k6와 저장소의 Node 게이트웨이를 사용하고 백엔드·로깅 서버는 엄격한
메모리 HTTP fixture로 대체합니다. 2명×2회에서 쿠키 재사용, 독자 간 격리, served 소유자,
수락 응답 유실 후 동일 이벤트 재시도, 수집 장애 시 클릭 중단을 검사합니다.
이는 실제 PostgreSQL·GCS·추론 서버 검증을 대체하지 않습니다.

## 진행 기록

### 2026-12-01 관심사 행동 적재

- 운영 프런트엔드에서 `SELECTION=interest`, 독자 5명 × 20회 방문 완료.
- 기사 제공 기록 2,000건, 클릭 140건 모두 ACK 확인. HTTP 442건, p95 91.51ms.
- 독자별 20회 동안 동일 reader_id 유지. 미확인 이벤트·관심사 불일치·선택 부족 모두 0건.
- 클릭은 실제 피드 응답의 category로 선택합니다. 기사 내용의 사실성이나 제목 의미를 별도로 검증한 것은 아닙니다.

| 관심사 | 클릭 | 서로 다른 기사 | 이전에 클릭한 기사 재클릭 |
|---|---:|---:|---:|
| 테크·과학 | 23 | 17 | 6 |
| 스포츠 | 20 | 15 | 5 |
| 문화 | 14 | 10 | 4 |
| 사회 | 28 | 20 | 8 |
| 건강 | 55 | 20 | 35 |

원본 세션의 클릭 수를 유지해 문화 6회·사회 3회는 클릭 없이 방문했습니다.
이는 관심사 조건으로 피드를 요청한 합성 행동 이력이며, 추천 모델이 관심사를 학습했다는 결과는 아닙니다.
DB 직접 대조·GCS 내보내기·추론 결과는 이번 실행에서 확인하지 않았습니다.
쿠키는 k6 실행 중 유지했으며 재실행용 쿠키 파일은 내보내지 않았습니다.
로컬 증거는 `data/k6-interest-seed-20261201-053612-{audit.jsonl,summary.json,review.json}`이며
review에 후속 피처·추론 대조용 독자 ID 매핑이 있습니다. 원본 증거와 ID는 Git에 올리지 않습니다.
검증: `npm run check`, `npm test` 45개, `npm run build`, 실제 k6 통합 시험 통과.
실행 환경 Node.js 24.19.0은 저장소 권장 24.21.0과 차이가 있습니다.

### 이전 실행

- 원본 AI 결과 분석 및 논리 패턴·매핑 샘플 생성 완료.
- k6 화면 API 시나리오, 소량·일정 방문률 모드, 개별 ACK 검증 구현.
- 배포 화면 `/api/behavior/status`: HTTP 200, enabled=true 확인.
- 로컬 단위 시험 36개 통과. 실제 k6+게이트웨이 시험에서 2명×2회 쿠키 유지, 응답 유실 재시도,
  일정 방문률 모드와 수집 장애 중단을 검증했습니다.
- 배포 화면 소량 시험: 1명×2회, HTTP 9건, check 11개 성공, 제공 기록 40건 수락 표시,
  클릭 2건 accepted. HTTP p95 약 554ms는 이 작은 실행의 관측치이며 최대 처리량을 뜻하지 않습니다.
  DB 직접 대조·GCS·추론 결과는 아직 검증하지 않았습니다.
- 로컬 증거: `data/k6-deployed-smoke-20261125-01.json` 및 같은 이름의 `-audit.jsonl`.
- 후속: 단계별 부하 확대, PostgreSQL/GCS ID 대조, 실제 기사 매핑 후 추천 검증.

근거: [쿠키](https://grafana.com/docs/k6/latest/using-k6/cookies/),
[VU별 반복](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/per-vu-iterations/),
[실행 정보](https://grafana.com/docs/k6/latest/javascript-api/k6-execution/).
