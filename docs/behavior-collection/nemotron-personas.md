# Nemotron 페르소나 확장

## [현재] 목적과 범위

NVIDIA의 [Nemotron-Personas-Korea](https://huggingface.co/datasets/nvidia/Nemotron-Personas-Korea)를 기존 `reader_id`, `persona` 배열로 변환합니다. 기본 200건의 제한된 원본 풀에서 seed로 20명을 선택합니다. 전체 인구를 대표하는 층화 표본이 아니며, 독자 수와 서버 동시 접속 수는 별개입니다. GPU·LLM 키 없이 변환할 수 있습니다.

원본은 NVIDIA의 합성 데이터이며 CC BY 4.0입니다. 생성 파일의 `provenance`에 저작자 데이터셋 이름·원본 URL·라이선스·입력 및 행 SHA-256·변환 버전을 보존합니다. 원본 데이터에 관심사 추정 및 시뮬레이션 가정을 추가한 파생 데이터입니다. 외부 공유 시 이 출처와 변경 사실을 유지하세요. 라이선스: https://creativecommons.org/licenses/by/4.0/ .

## 실행

저장소 루트에서 실행합니다. 생성 파일은 Git에서 제외되는 `data/`에 둡니다. 기존 파일은 덮어쓰지 않으므로 다시 실행할 때 출력 이름을 바꾸세요.

```powershell
# 공개 Hugging Face rows API: 최대 100건씩, 기본 풀 200건
npm run personas:import -- --count 20 --seed 42 --output data/nemotron-personas.json

# 로컬 검증: 빌드 후 가상 기사 8건을 사용, LLM 및 서버 호출 없음
npm run agent:local -- --personas data/nemotron-personas.json --seed 42 --output data/nemotron-local.json

# 더 큰 표본: 입력 풀 안의 고유 UUID 수 이상은 요청할 수 없음
npm run personas:import -- --count 100 --pool-size 1000 --offset 0 --seed 42 --output data/nemotron-100.json

# 다운로드해 둔 원본 JSON 배열 또는 행 단위 JSONL 사용
npm run personas:import -- --input data/nemotron-source.jsonl --count 20 --output data/nemotron-from-file.json

# 기존 생성 파일의 독자 ID·순서·원본 설명을 유지하고 관심사만 재분류
npm run personas:import -- --reclassify --input data/nemotron-personas-20-v2.json --output data/nemotron-personas-20-v3.json
```

`--pool-size`는 1~10000, `--count`는 1~10000, `--offset`은 0 이상의 정수입니다. 로컬 입력에서는 pool-size/offset을 사용하지 않습니다. 원본에는 문자열 `uuid`, `persona`가 필요하며 `professional_persona`, `hobbies_and_interests`, `skills_and_expertise`는 선택 문자열입니다. Parquet와 Hugging Face API 응답 래퍼는 직접 입력하지 않습니다. JSON/JSONL로 내보낸 **원본 행**을 넣으세요. HTTP 오류·잘린 필드·잘못된 행은 실패로 처리하며 다른 샘플로 몰래 대체하지 않습니다. `--reclassify`에서는 원본 행 대신 기존 생성 파일을 받으며 count/seed로 다시 뽑지 않고 모든 독자를 원래 순서대로 보존합니다. 기존 출처 해시와 행동 확률은 유지하고 변환 버전만 3으로 갱신합니다. 외부 요청은 없습니다.

같은 원본과 seed는 같은 선택을 만듭니다. 원격 데이터는 갱신될 수 있으므로 엄격한 재현에는 로컬 원본 스냅샷을 사용하세요. 입력 해시는 내용을 식별하지만 원격 버전을 고정하지 않습니다. 중복 UUID는 첫 행만 사용하고 집계에 표시합니다. 선택한 원본 UUID를 SHA-256으로 변환한 `synthetic-nemotron-...` 독자 ID는 seed를 바꿔도 동일 인물에 대해 유지됩니다. 원본 UUID는 `origin_persona_id`로 추적합니다. 이 ID는 로컬 실험 식별자이며 서버가 발급한 인증 독자 ID가 아닙니다.

## 변환 결과와 행동 가정

- `persona`: 원본 인물 설명·직업 설명·취미·기술 설명을 합친 문자열. 기존 모델 선택·브라우저 에이전트의 `--personas` 입력과 호환됩니다.
- `is_synthetic: true`, `provenance`, `origin_persona_id`: 합성 출처와 원본 추적 정보.
- `profile`: 원본 나이·직업·지역. 연령/성별/지역을 클릭 확률 산정에 사용하지 않습니다.
- `source_fields`: 원본 설명을 필드별로 보존하여 재분류 시 사용합니다. 이전 버전 파일은 `persona` 문자열의 필드 구분을 복원합니다.
- `interests`: 구체적인 키워드로 시연 카테고리를 최대 3개 추정합니다. 취미 필드는 가중치 3, 인물 소개 2, 직업 설명 1이며 기술 보유 목록(`skills_and_expertise`)은 관심사의 근거로 사용하지 않습니다. 동의어나 겹치는 표현은 `topics`로 정규화하고 같은 주제는 가장 높은 가중치 한 번만 더합니다. 예를 들어 미술·미술관·전시·그림, 골프·라운딩은 각각 하나의 주제입니다. `score`는 규칙 점수이고 신뢰 확률이 아닙니다. `evidence`는 키워드, `matches`는 근거 필드·절·주제·가중치를 담습니다. ‘기술’, ‘책’, ‘사회’처럼 오분류가 많던 단독 키워드를 제거하고 배드민턴·골프·트로트·문학 등을 추가했습니다. 한국어 조사와 검증한 활용형만 허용하여 시집간·사회운동 같은 부분 문자열 오분류를 차단합니다. 책을 읽는다는 표현을 독서로 연결하고, 하지만/지만 등으로 절을 나누어 부정 범위를 제한합니다. 일부 명시적 부정 표현은 제외하지만 일반적인 문맥/부정 이해는 지원하지 않아 수동 검토가 필요합니다. 근거가 없으면 빈 배열을 유지합니다.
- `behavior`: `assumption:true`. 선호 카테고리 후보가 있으면 0.7, 없으면 0.05의 가정 확률로 한 기사를 선택합니다. 그 외에는 클릭하지 않습니다. 선택 가능한 기사 안에서는 균등 선택합니다. 이 수치는 관측 데이터에서 추정한 값이 아닙니다.

변환 명령은 입력 수·중복 수·선택 수·관심사 없는 독자 수·카테고리별 독자 수만 출력합니다. 인물 설명 전체는 콘솔에 출력하지 않습니다. 카테고리별 수는 중복 집계입니다.

## 로컬 결과 확인

결과의 `mode: rule-selection-only`, `is_synthetic:true`, `source:simulator`, `model:null`, `seed`, `browser_used:false`, `logging_server_used:false`를 확인하세요. 독자별 원본 출처·관심사·행동 가정·후보·선택·제공 기록·합성 이벤트를 남깁니다. 클릭은 제공 기록의 `impression_id`를 참조하는 `article_open` 한 건이고, 클릭하지 않으면 이벤트는 빈 배열입니다. 기존 이벤트 계약에 새 필드를 추가하지 않습니다. 합성 출처는 보고서에 있으며, 이벤트 배열만 떼어 실제 로그나 학습 데이터에 합치면 안 됩니다.

같은 seed/독자/후보 순서에서는 선택이 같지만, 실행 ID·이벤트 UUID·발생 시각은 매번 새로 생성됩니다. 이 모드는 독자별 1회 선택이며 상시 방문·재시도·체류 시뮬레이션을 구현하지 않습니다. 제공 기록은 실제 화면 노출의 증거가 아닙니다.

자체 기사 JSON 배열을 쓰려면 `--articles data/articles.json`을 추가합니다. 각 기사에 `article_id`(문자열), `position`(1 이상의 정수), `title`(문자열), `category`(문자열)가 필요합니다. 빌드 없이 실행하려면 `node scripts/run-synthetic-experiment.mjs --selection rules --personas data/nemotron-personas.json --articles data/articles.json`을 사용하세요. 추천 모델 점수는 선택에 사용하지 않습니다.

실제 LLM으로 비교하려면 기존 `.env`에 키를 설정하고 `npm run agent:json -- --personas data/nemotron-personas.json`을 실행합니다. 이때 인물 설명과 기사 제목이 OpenRouter로 전송되고 비용이 발생합니다. 로컬 규칙 모드의 키워드 관심사와 행동 확률은 LLM 모드에 적용되지 않으며, LLM은 원본 설명으로 선택합니다.

## 검증과 다음 단계

`node --test tests/persona-interest-quality.test.js`는 직접 작성한 회귀 예문 40개에 대해 카테고리 완전 일치 수, 잘못 붙인 분류(FP), 놓친 분류(FN), precision/recall을 출력합니다. 같은 카테고리 안에서도 골프가 남고 축구가 제외되는지, 동의어 중복 점수가 사라졌는지 검증합니다. 이 예문은 개발에 사용한 회귀 자료이며 독립 평가셋이나 실제 인구의 분류 정확도가 아닙니다. 새로운 표현·반어·다른 사람의 취향·복잡한 부정문은 여전히 수동 검토가 필요합니다.

[현재] 카테고리 `score`는 관심사 상위 3개를 고르는 데 사용합니다. `agent:local`은 기존 카테고리 내 균등 선택이며, 세부 주제 기반 선택은 아래 `agent:topics`에서 지원합니다.

`node --test tests/nemotron-personas.test.js tests/synthetic-experiment.test.js`는 결정적 선택·중복·잘못된 입력·다운로드 페이지 처리·클릭 없음·클릭 연결·CLI 오프라인 실행·덮어쓰기 차단을 검증합니다. 테스트 입력은 직접 작성한 가상 fixture이며 NVIDIA 원본으로 사칭하지 않습니다.

[현재] 아래 k6 연결은 서버 발급 ID·암호화 쿠키 재사용과 주제 선택을 지원합니다. 운영 배포·피처 반영·합성 학습 제외는 별도 검증하며, 합성 클릭률로 실제 추천 품질 향상을 주장하지 않습니다.

## 쿠키를 유지하는 k6 수집과 추천 비교

[현재] `PERSONAS`를 지정하면 main의 `collect.mjs` / `collect.k6.js`와 같은 AES-256-GCM 체크포인트, 쿠키 복구, pending 이벤트 재전송을 사용합니다. 프로필 배열 하나가 독자 코호트입니다. `synthetic-nemotron-...`는 프로필 키이며 인증 ID가 아닙니다. 서버가 발급한 UUID와 `news_reader`, `news_behavior_reader`, `news_behavior` 쿠키를 독자별로 암호화해 저장합니다. 체크포인트와 키 파일을 함께 보존해야 재실행해도 같은 독자입니다. 프로필 키도 암호화 상태에 고정하며 다른 프로필로 바뀌면 실패합니다.

기존 5유형 k6 독자 상태와 Nemotron 상태는 별도 디렉터리를 사용합니다. 입력 JSON 원본, 배열 순서, 서버 URL, 독자 수, LIKE_EVERY는 fingerprint로 보호됩니다. 기존 쿠키가 있는 상태에서 파일을 다시 샘플링하거나 VUS만 바꾸지 마세요. 현재 입력 변경/증원은 자동 마이그레이션하지 않고 실패합니다. 이번 100명 파일은 처음부터 100개 고유 프로필로 시작하며, VUS 기본값도 100입니다. 지정한다면 프로필 수와 같아야 합니다. 작은 표본 테스트에는 별도 입력·상태·출력을 사용하고, 그 상태를 100명 상태라고 취급하지 않습니다.

```powershell
# k6가 PATH에 있거나 K6_BIN으로 지정되어 있어야 합니다.
# 토큰은 기존 수집기와 같은 simulator 전용 토큰 파일입니다.
# 최초 키 파일은 한 번 생성합니다. 이미 있으면 덮어쓰지 않습니다.
node -e "const f=require('node:fs'),c=require('node:crypto');f.mkdirSync('data/nemotron-collection',{recursive:true});f.writeFileSync('data/nemotron-collection/state.key',c.randomBytes(32).toString('base64'),{flag:'wx',mode:0o600})"
$env:BASE_URL='https://news-feed-981523912705.asia-northeast3.run.app'
$env:ALLOW_REMOTE_LOAD='1'
$env:PERSONAS='data/nemotron-personas-100.json'
$env:COLLECT_STATE_DIR='data/nemotron-collection/state'
$env:COLLECT_KEY_FILE='data/nemotron-collection/state.key'
$env:COLLECT_SIMULATOR_TOKEN_FILE='<기존 simulator 토큰 파일>'
$env:COLLECT_OUTPUT_PREFIX='data/nemotron-collection/run-01'
$env:COLLECT_REQUIRE_EXISTING='0'
$env:DURATION_SECONDS='180'
$env:COLLECT_INITIAL_SPREAD_SECONDS='60'
$env:COLLECT_RESUME_SPREAD_SECONDS='60'
$env:LIKE_EVERY='0'
$env:RECOMMEND_EVERY='1'
$env:COLLECT_VERIFY_AFTER='1'
node scripts/logging-load/collect.mjs

# 다음 실행: 프로필·키·상태 경로는 유지하고 출력 prefix만 새로 지정
$env:COLLECT_REQUIRE_EXISTING='1'
$env:COLLECT_OUTPUT_PREFIX='data/nemotron-collection/run-02'
node scripts/logging-load/collect.mjs
```

이 명령 예시는 운영 배포 완료를 뜻하지 않습니다. 기존 원격 인증과 서버 실행 전제는 [서버 수집](server-collection.md)을 따릅니다. 파일은 Git에서 제외하고 Windows에서도 키 파일 ACL을 제한합니다. 컨테이너에서도 `PERSONAS` 파일을 입력 볼륨으로 전달하고 기존 tini/flock 진입점을 유지합니다. 본 코드가 포함된 이미지가 필요합니다.

Nemotron 모드는 `POST /api/v1/news/feed`에 `{"sort_by":"recommended"}`만 보내 받은 추천 피드에서 실제 노출 대상으로 정한 최대 5개 기사의 제목/요약을 관심 주제와 비교합니다. 매 방문 최대 한 번 클릭하며 관련 주제가 없으면 노출만 쌓습니다. 로컬의 주제·가중치 규칙을 공유하고 방문별 결정에는 k6/Node 공통의 결정적 32비트 해시 난수를 사용합니다(로컬 실험의 SHA-256 난수와 선택 결과가 같다고 보장하지 않습니다). 선택된 queue와 event_id는 먼저 저장하고 재시도 때 그대로 재사용합니다. 한국어 시연 카테고리를 서버 카테고리에 임의로 치환하지 않습니다.

Nemotron의 기본 `RECOMMEND_EVERY=1`입니다. 매 실행 첫 방문 전(`baseline` 또는 `before_activity`)과 행동 후(`after_activity`)에 **카테고리 필터 없이** `sort_by=recommended`를 조회합니다. 추천 기사·순위·점수·model_version·features_as_of(서버가 제공하는 경우), 관심 주제 일치율, 일치 근거를 보존합니다. 수면 일정이 기본 적용되므로 종료 시 전체 독자를 깨우는 `COLLECT_VERIFY_AFTER`는 기본 0입니다. 주간의 별도 검증에서 1로 지정하면 저장된 쿠키로 같은 독자인지 다시 확인하고, 클릭 이력이 없는 공통 대조 독자 한 명과 비교합니다. 갱신된 쿠키도 암호화 상태에 저장하며 방문 예정 시각은 바꾸지 않습니다. 독자별 수면과 DeepSeek 선택 연결은 [상시 수집 설정](llm-continuous-collection.md)을 따르세요.

`*-audit.jsonl`에는 선택 근거/전후 추천, `*-state-summary.json`에는 프로필↔서버 독자와 누적 행동 수, `*-verification.json`에는 동일 독자 확인·대조군·주제 일치율이 있습니다. 쿠키 값은 보고서에 포함하지 않습니다. 재시작 후 방문 예정 시각이 아직 오지 않았다면 행동이 없을 수 있고, 이 경우 검증 성공으로 간주하지 않습니다. 피처 반영 지연·모델/fallback 경로는 별도 확인해야 하므로 `personalization_verified`는 자동으로 true가 되지 않습니다. 합성 관심사 일치율은 실제 사용자 추천 만족도 지표가 아닙니다.

오프라인 통합 검증은 `tests/integration/nemotron-collection.mjs`입니다. 실제 k6와 로컬 HTTP fixture로 쿠키 암호화·재시작 동일 독자·ACK 유실 후 중복 처리·추천 전후 기록을 확인합니다. Docker에서 외부 네트워크를 끄고 실행하며 운영 추천 품질 테스트로 표시하지 않습니다.

```powershell
# 저장소 루트. 기존 로컬 수집기 이미지의 Node/k6를 사용하고 코드는 읽기 전용 마운트합니다.
docker run --rm --network none --read-only --tmpfs /tmp:rw,exec,mode=1777 -e NEMOTRON_TEST_READERS=100 --mount "type=bind,source=$($PWD.Path),target=/app,readonly" --entrypoint node news-behavior-collector:local tests/integration/nemotron-collection.mjs
```

기본 fixture는 3명이며 `NEMOTRON_TEST_READERS=100`은 직접 작성한 가상 fixture 100명으로 두 번 실행합니다. NVIDIA 원본이나 운영 추천 모델을 검증하는 테스트가 아닙니다. 100명은 30초에 걸쳐 분산 시작하고 각 실행은 60초 수집 후 같은 쿠키의 추천 검증을 수행합니다. k6 `SharedArray`로 전체 프로필 검사를 한 번만 수행하여 VU마다 전체 입력을 다시 검증하지 않습니다.

## 세부 주제 기반 로컬 선택 명령

```powershell
# 별도 준비·빌드·키·서버 없이 실행하는 비교 시나리오
npm run agent:topics-demo -- --trials 200 --seed 42 --output data/topic-demo.json

# 변환 버전 3 이상의 Nemotron 독자 + 기본 시연 기사
npm run agent:topics -- --personas data/nemotron-personas-20-v3-reviewed.json --output data/nemotron-topics.json

# 자체 기사 배열을 사용하면 빌드 없이 실행 가능
node scripts/run-synthetic-experiment.mjs --selection topics --personas data/nemotron-personas-20-v3-reviewed.json --articles data/articles.json --output data/custom-topics.json
```

`topics` 모드는 독자의 `interests[].topics`와 기사 제목·요약에서 인식한 주제의 교집합을 사용합니다. 예를 들어 골프 독자에게 축구 기사만 있으면 같은 스포츠 카테고리여도 클릭하지 않습니다. 기사에는 `article_id`, `position`, `title`이 필요하며 `summary`는 선택 문자열입니다. 기사 카테고리·추천 점수·순위는 선택 가중치에 사용하지 않습니다.

독자 주제 가중치는 `matches[].weight`의 최댓값(취미 3, 소개 2, 직업 1)입니다. 제목 일치는 2배, 요약만 일치하면 1배를 곱합니다. 같은 주제가 제목·요약에서 반복되거나 동의어로 반복돼도 한 번만 계산합니다. 겹치는 주제들의 가중치 합에 비례해 후보를 선택합니다. 이는 사람이 정한 가정이며 실제 클릭률을 학습한 모델이 아닙니다. 주제가 없는 구버전 프로필은 `--reclassify`로 먼저 갱신하세요.

관련 후보가 있으면 `behavior.preferred_click_probability`(변환 기본값 0.7)로 클릭 여부를 결정합니다. 관련 후보가 없으면 항상 클릭하지 않습니다. 카테고리 모드의 `other_click_probability`는 이 모드에 적용하지 않습니다. 기존 behavior 설정은 보존하고 실제 적용 정책은 결과의 `decision.policy: topic-overlap-v1`로 구분합니다. `decision.reason`은 `matched_topic`, `probability_skip`, `no_matching_topic` 중 하나이고, `candidate_scores`에는 기사별 가중치·일치 주제·근거 필드가 있습니다. 이벤트 API 형식은 바꾸지 않습니다.

같은 seed·독자·기사 내용에서는 동일한 선택을 만들며 후보 순서가 바뀌어도 선택은 같습니다. 시나리오 반복은 `seed:회차`로 별도 난수를 사용합니다. 시간·이벤트 UUID는 매번 달라집니다. 기사 추출은 주제 언급을 찾는 것이므로 ‘AI에 대한 관심 감소’ 기사도 AI 주제입니다. 문맥·정서·새로운 동의어를 이해하는 언어 모델은 아닙니다.

`examples/topic-selection-scenario.json`은 직접 작성한 독자 5명(골프·축구·AI·사진·정원)과 가상 기사 6건입니다. NVIDIA 데이터나 실제 수집 기사로 표시하지 않습니다. 매 회차 모두에게 같은 기사 목록을 제공하며 정원 기사는 없어 클릭 없음 대조군으로 사용합니다. 출력은 독자별 선택 횟수·클릭 없음 사유·첫 회차의 전체 이벤트와 제공 기록입니다. 모든 회차에서 클릭의 독자·기사·impression 연결을 검사한 후 `verified_click_links`로 집계합니다. 단순한 규칙 동작 검증이며 실제 추천 성능·CTR·상시 방문을 검증하지 않습니다.

`node --test tests/topic-selection.test.js`는 같은 카테고리의 다른 주제 구분, 제목/요약 가중치, 중복 주제, 선호 강도, 무관한 후보 클릭 방지, 추천 점수/순서 무시, 재현성, 이벤트 연결과 키 없는 CLI 실행을 검증합니다.
