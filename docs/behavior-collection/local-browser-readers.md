# 로컬 PC의 DeepSeek 브라우저 독자

`npm run agent:surf`는 로컬 Playwright Chromium을 실행해 배포된 뉴스 사이트의 **실제 화면**을 탐색합니다. Nemotron 프로필은 기존 파일을 그대로 사용합니다. k6나 이벤트 생성 API를 사용하지 않습니다. 화면에 보이는 텍스트·기사 링크·버튼만 DeepSeek에 전달하며 클릭, 스크롤, 읽기(2~30초), 돌아가기, 방문 종료를 선택합니다. 스크린샷 이미지 추론은 사용하지 않습니다.

브라우저가 기본 화면을 연 뒤 UI에서 추천순을 선택합니다. 초기 최신순 로딩의 노출도 실제 UI 행동이므로 수집될 수 있습니다. 이후 화면 밖 기사는 모델에게 제공하지 않습니다. 페이지의 정상 수집 코드가 `exposure`, `article_open`, `article_close`, `like`를 발생시킵니다. 스크롤 자체는 별도의 이벤트가 아니며 노출 구간을 종료/재개합니다. 기사 읽기는 실제 체류 시간입니다. 모델 판단 시간도 실제 노출 시간에 포함됩니다.

## 준비

README의 Node 버전으로 `npm ci` 후 `npx playwright install chromium`을 실행합니다. 로컬 앱 서버는 필요하지 않습니다. 배포 서비스의 행동 수집 기능이 활성화되어 있어야 합니다. `.env`에 `OPENROUTER_API_KEY`를 설정합니다. 모델 기본값은 기존 `deepseek/deepseek-v4.1-flash-1017`이며 `OPENROUTER_MODEL`로 DeepSeek 모델만 지정할 수 있습니다.

기존 Nemotron 프로필을 다시 생성하거나 순서를 바꾸지 마세요. 이전 k6 프로필과 서버 독자 ID를 모두 유지하려면 **기존 k6 수집기를 먼저 정지**하고, 미전송 큐를 처리한 상태 파일 및 같은 32바이트 base64 암호화 키를 로컬로 가져옵니다. 실행 중인 원격 수집기까지 로컬 lock으로 감지할 수는 없습니다. 복사 중 쓰기가 발생하지 않아야 합니다.

```bash
export BASE_URL='https://news-feed-981523912705.asia-northeast3.run.app'
export PERSONAS='data/nemotron-personas-100.json'
export COLLECT_KEY_FILE='data/nemotron-collection/state.key'
export BROWSER_IMPORT_K6_STATE_DIR='data/nemotron-collection/state'
export BROWSER_STATE_DIR='data/browser-readers'
# 기존 k6 fingerprint의 LIKE_EVERY와 정확히 같아야 합니다(기존 기본값 3).
export BROWSER_IMPORT_LIKE_EVERY='0'
export BROWSER_READER_LIMIT='1'
npm run agent:surf
```

원본 프로필 **파일 바이트**, URL, 프로필 수, 기존 LIKE_EVERY의 fingerprint와 각 프로필↔서버 독자 연결을 검증합니다. 대기 이벤트/큐/선택 후보가 있으면 이전을 거절합니다. 기존 상태를 수정하거나 삭제하지 않으며 별도 디렉터리에 브라우저 storageState를 암호화해 저장합니다. 첫 이전 이후에는 `BROWSER_IMPORT_K6_STATE_DIR`를 해제하고 나머지 경로를 유지합니다. 이미 완료된 import는 반복하지 않습니다. 부분 이전 실패 시 자동 덮어쓰기를 하지 않으므로 원본을 보존하고 별도 목적지로 다시 이전하세요.

```bash
unset BROWSER_IMPORT_K6_STATE_DIR
# 같은 전체 코호트 중 처음 100명까지 순차 방문. 파일을 잘라내지 않습니다.
export BROWSER_READER_LIMIT='100'
export BROWSER_DURATION_SECONDS='3600'
export BROWSER_MAX_CALLS='300'
export BROWSER_DAILY_BUDGET_USD='0.25'
npm run agent:surf
```

PowerShell은 `export NAME='value'` 대신 `$env:NAME='value'`, 해제는 `Remove-Item Env:BROWSER_IMPORT_K6_STATE_DIR`를 사용합니다. 환경 변수는 위와 동일합니다.

기존 서버 독자 이력을 유지할 필요가 없는 별도 실험만 `--new-cohort`를 사용합니다. 같은 Nemotron 프로필이어도 **새 서버 독자**가 발급됩니다. 새 상태 키가 필요하면 아래처럼 한 번 생성하며 기존 키를 덮어쓰지 않습니다.

```bash
node -e "const f=require('node:fs'),c=require('node:crypto');f.mkdirSync('data/browser-new',{recursive:true});f.writeFileSync('data/browser-new/state.key',c.randomBytes(32).toString('base64'),{flag:'wx',mode:0o600})"
export COLLECT_KEY_FILE='data/browser-new/state.key'
export BROWSER_STATE_DIR='data/browser-new/state'
unset BROWSER_IMPORT_K6_STATE_DIR
npm run agent:surf -- --new-cohort
```

## 비용과 실행 범위

| 설정 | 기본값 | 의미 |
|---|---|---|
| BROWSER_READER_LIMIT | 1 | 전체 프로필 중 앞에서부터 활성 독자 수 |
| BROWSER_DURATION_SECONDS | 600 | 새 방문/행동을 시작할 실행 시간 한도 |
| BROWSER_MAX_STEPS | 8 | 방문당 모델 판단 최대 횟수 |
| BROWSER_MAX_CALLS | 100 | 프로세스당 유료 호출 최대 횟수 |
| BROWSER_DAILY_BUDGET_USD | 0.25 | 상태 디렉터리별 KST 일일 예산 |
| BROWSER_VISIT_INTERVAL_SECONDS | 1800 | 방문 종료부터 다음 방문까지 간격 |

동시에 독자 1명만 실행하므로 PC 메모리·API 비용을 제한합니다. 100명을 한 번에 띄우는 부하 테스트가 아닙니다. 첫 방문은 순차 실행하며 이후 방문 간격과 기존 독자별 수면 일정을 적용합니다. 긴 방문은 실행 종료 시간보다 늦게 정리될 수 있습니다. Ctrl+C는 진행 중 요청과 브라우저 로그 정리를 기다린 후 종료합니다. `--headless`는 창 없이 실제 Chromium을 실행하고, `--ignore-sleep`은 짧은 검증을 위한 명시적 수면 무시 옵션입니다. 기본은 창 표시와 수면 적용입니다.

한 번의 모델 판단은 최대 300 출력 토큰, 45초 제한이며 자동 유료 재시도는 없습니다. 입력은 24KB 이하, 최근 기사 10개 이하로 제한합니다. 공급자 가격 상한은 입력 $0.10/백만·출력 $0.50/백만 토큰입니다. 요청 전 비용을 보수적으로 예약하고 알려진 비용만 정산하며, 오류/불명 비용은 예약을 유지합니다. 장부는 암호화되어 재시작·날짜 변경에도 남습니다. 예약을 넘는 비용이 관측되면 영속 중단합니다. 이 로컬 예산은 공급자의 강제 결제 상한이 아니므로 전용 API 키 한도도 설정할 수 있습니다. 호출 수에 따라 실제 비용이 달라지며 기본 예산만큼 반드시 소비하는 것은 아닙니다.

## 상태와 검증 해석

- 독자별 쿠키·localStorage·sessionStorage·읽은 기사·수면·다음 방문을 암호화 저장합니다. 모델에는 쿠키, 서버 독자 ID, API 키, 추천 점수를 보내지 않습니다. 가상 프로필과 보이는 뉴스 내용은 OpenRouter로 전송됩니다.
- 강제 종료된 방문은 자동 재현하지 않고 다음 방문까지 보류합니다. 마지막 체크포인트 이후의 행동/쿠키는 손실될 수 있습니다. 프론트엔드 pending 이벤트를 복원하지만 마지막 미저장 이벤트까지 정확히 한 번 수집한다고 보장하지 않습니다.
- 기존 독자 ID가 변경되면 중단하고 교체된 쿠키를 저장하지 않습니다. 쿠키 만료나 상태 손실을 새 독자로 조용히 대체하지 않습니다.
- `run-*.jsonl`에는 합성 실행 표시, 화면 후보, 모델 결정·usage, 이벤트 ID·종류·ACK, 실패 상태가 있습니다. 파일은 0600으로 생성하며 Git에서 제외된 `data/` 아래에 보관합니다. Windows에서는 폴더 ACL을 제한하세요.
- ACK `accepted`/`duplicate`만 확인된 이벤트를 성공으로 처리합니다. 이벤트가 없거나 거절/미확인이 있으면 실패로 남깁니다. ACK 확인은 운영 DB·GCS 저장 또는 추천 품질 검증이 아닙니다.
- 운영 수집 스키마는 바꾸지 않습니다. 브라우저 경로의 서버 `source`는 실제 사람도 쓰는 `browser`입니다. 합성 데이터는 로컬 audit의 run/event ID와 독자 상태로 구분해야 하며 이를 실제 독자 실험으로 분석하지 않습니다.

## 검증 명령

```bash
node --test tests/browser-reader-model.test.js tests/browser-reader-state.test.js
npm run build:local
node --test tests/browser/local-browser-readers.test.mjs
```

브라우저 통합 테스트는 실제 프론트엔드와 로컬 가상 백엔드/수집 서버를 사용합니다. 모델 응답을 고정하여 UI 노출·클릭·닫기 ACK, 화면 밖 후보 제외, 쿠키 재시작 동일 독자를 검증합니다. 일반 테스트는 배포 서비스나 유료 API를 호출하지 않습니다.
