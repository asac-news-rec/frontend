# 시험 로그 식별과 자동 제외 목록

## 구현과 운영 적용 구분

이슈 #78 구현입니다. 코드 검증과 운영 배포는 별개이며, 이 문서 작성 시 운영 적용은 미완료입니다.
기존 부하 시험·관심사 기록에 표시를 소급 추가하지 않습니다. 과거 데이터는 공유한 ID 목록으로 처리합니다.

## 계약

- served의 선택 필드 `test_run_id`(영숫자·하이픈·밑줄 1~80자), `test_purpose`는 두 필드를 함께 보냅니다.
- purpose는 `load_test`, `recommendation_validation`만 허용합니다. 일반 로그에는 두 필드가 없습니다.
- 인증된 게이트웨이만 served를 등록하며, 별도 시험 키를 검증해 독자 증명 쿠키에 표시를 서명합니다.
- actions는 서버가 impression의 원본에서 두 필드를 상속합니다. 이벤트 요청에 직접 지정할 수 없습니다.
- source/measurement_version은 유지합니다. raw canonical_json과 내보낸 JSONL에 추가 필드를 보존합니다.
- 추가 필드도 canonical hash에 포함되므로 같은 ID의 표시가 바뀌면 충돌입니다. 기존 일반 로그의 hash는 바뀌지 않습니다.
- 별도 DB 컬럼·SQL 마이그레이션은 없습니다. 기존 과거 로그에는 표시가 없으므로 null을 시험 확정으로 해석하지 않습니다.

## 배포 순서

1. 로깅 서버의 schema.py/store.py를 먼저 배포합니다. 표시를 이해하지 못하는 구버전은 served를 거절합니다.
2. 프런트엔드 behavior gateway에 새 코드를 배포하고 Secret Manager 등으로 별도 LOGGING_TEST_TOKEN을 주입합니다.
   LOGGING_TOKEN 재사용은 금지되며 키는 32자 이상입니다. 토큰 미설정 시 일반 수집은 유지되고 시험 인증은 거절됩니다.
3. 실행 환경에 동일 LOGGING_TEST_TOKEN과 K6_BIN을 주입합니다. 실행 명령은 `node scripts/logging-load/run.mjs`입니다.
4. 소량 시험 후 raw served/actions의 test_run_id·test_purpose와 제외 목록을 대조합니다.
5. 윤모님 측 clean 변환에서 새 필드를 보존하고 학습·피처 쿼리 정책을 반영해야 합니다.
   이 PR은 다른 저장소의 clean 스키마·학습 쿼리를 변경하지 않습니다.

Airflow가 logging_service를 포함하는 이미지라면 같은 버전으로 정렬하는 것을 권장합니다.
현재 exporter는 canonical_json을 읽으므로 필드를 보존하지만 실제 운영 GCS 결과로 최종 확인해야 합니다.
되돌릴 때는 먼저 시험 실행을 중지합니다. 구버전 로깅 서버에 표시된 요청을 보내면 수집 ACK가 거절됩니다.

## 실행 산출물과 분리 정책

TEST_RUN_ID는 생략 시 UUID를 생성합니다. 실행별 고유 ID를 사용하고 재실행 때 재사용하지 않습니다.
TEST_OUTPUT_PREFIX 생략 시 data/k6-<run-id>입니다. 같은 경로에 파일이 있으면 덮어쓰지 않고 중단합니다.
manifest/audit/summary/exclusions는 data에 보존하고 커밋하지 않습니다. wrapper 외 직접 k6 실행은 차단합니다.
manifest에는 실행 시작 시각, run ID, purpose가 남고 제외 목록에는 종료 상태와 세 종류 ID가 남습니다.
정상 종료와 k6 abort·시작 실패를 처리하며 OS가 부모까지 강제 종료하면 audit 복구 명령을 사용합니다.
목록은 관측된 ID에 대한 보조 자료입니다. 응답 유실로 누락된 upstream 행은 test_run_id로도 걸러야 합니다.

일반 학습·분석에서는 두 purpose 모두 가상 데이터입니다. 추천 검증용 피처는 선택한 run ID만
별도 허용하는 방식으로 윤모님과 합의합니다. raw·clean 원본 삭제나 학습 포함/제외 자동 변경은 하지 않습니다.
시험 헤더는 UI 기능이 아니며 사용자 브라우저에 키를 제공하지 않습니다.
