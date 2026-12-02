# 현재 구현: INSERT 우선 수신 (이슈 #80)

`LOGGING_POSTGRES_POOL_ENABLED=true`에서 신규 로그는 PK에 맡겨 일괄 INSERT합니다.
기본값 false인 직렬 경로와 SQLite의 수신 방식은 유지합니다. 아래 과거 절의
카운터 설치, 정확한 풀 용량 상한, 이전 이미지로 즉시 롤백 설명은 v2에 적용하지 않습니다.

## 수신·중복·추적 계약

- `impression_id` / `event_id` PK를 유지합니다. 재전송은 같은 ID를 사용합니다.
- 형식·시각·수집 동의/철회·독자 소유권 검증 후 ID 정렬 순서로 한 번에
  `INSERT ... ON CONFLICT (PK) DO NOTHING RETURNING PK`를 실행합니다.
- 삽입되지 않은 ID만 후속 SELECT로 비교합니다. READ COMMITTED의 새 스냅샷으로
  동시 요청이 먼저 커밋한 행을 읽습니다. 같은 본문은 duplicate, 다른 본문은 기존
  CONFLICT 오류입니다. 행동의 source와 measurement_version도 비교합니다.
- 한 요청 안에서 같은 ID는 첫 유효 후보가 삽입 대상입니다. 후속 후보는 실제 저장된
  행과 비교합니다. atomic 파일 요청의 충돌은 새 삽입까지 모두 롤백하며 ACK는 커밋 후 반환합니다.
- 이벤트별 advisory lock과 전역 CAPACITY lock은 제거합니다. 공유 INTAKE gate와
  정렬된 독자별 락은 유지하여 삭제/철회, 보관 정리, 직렬 수신과의 경쟁을 제어합니다.
- GCS job/member, 파일 경로·gzip·manifest·재시도·삭제 흐름은 유지합니다.
  원천 ID와 발생 시각/수신 시각도 그대로 유지합니다. 이 PR은 배치 정제 DAG를 변경하지 않습니다.

## 용량 제한 의미 변경

풀별로 최대 1초 동안 재사용하는 정확한 COUNT 표본을 사용합니다. 별도 카운터 행이나
INSERT/DELETE 트리거는 없습니다. 신규 삽입 건수와 표본의 합이 LOGGING_MAX_RECORDS를
넘으면 요청 트랜잭션을 롤백하여 기존 INBOX_CAPACITY 응답을 반환합니다. 중복만 있는 요청은
기준 도달 후에도 성공합니다. `/ready`는 캐시 대신 실제 COUNT를 반환합니다.

이는 **과부하 방지 기준이며 정확한 전역 quota가 아닙니다.** 여러 요청/프로세스가 이전
표본을 공유하는 동안 저장된 건수만큼 초과할 수 있고, 유입량에 따른 고정 상한은 보장하지
않습니다. 삭제 직후에도 다음 표본 갱신까지 일시적으로 거절할 수 있습니다. 표본은 첫 유효
저장 요청에서 지연 갱신하며 DB 오류 시 수신을 실패 처리합니다. `/ready` 결과로 캐시를
갱신하지 않습니다. API 프로세스당 약 1회/초의 전체 COUNT 비용은 남으므로 큰 보관량에서는
읽기 비용도 관측합니다. 엄격한 상한이 필요하면 같은 v2 패키지에서 풀을 끕니다.

## 스키마 v2 전환과 복구

공용 파생 카운터 `inbox_counts`, 관련 트리거 2개·함수만 제거하고 내부 DB 스키마 버전을
1 → 2로 올립니다. 원본 로그·export 작업/멤버·철회·삭제 대상은 삭제하지 않습니다.
이벤트/manifest의 `schema_version=1`과 내부 DB 스키마 버전은 별개입니다.

1. 기존 API 리비전으로 새 요청을 보내지 않고 진행 중 요청을 배출합니다. Airflow export도
   일시 중지하고 실행 중 태스크 종료를 확인합니다. 구 코드와 v2 스키마의 혼용은 지원하지 않습니다.
2. 새 패키지의 `PostgresStore(..., initialize=True)` 또는 새 API 초기화를 스키마 소유자로
   실행합니다. 기존 공유 gate의 배타 락 아래 트랜잭션으로 이전 카운터를 제거합니다.
   초기화는 재실행 가능하며 초기화하지 않는 worker는 v1 스키마에서 명시적으로 실패합니다.
3. API와 Airflow worker 모두 같은 v2 패키지로 전환하고 `sql/airflow-grants.sql`을 적용합니다.
   기존 원본 SELECT 권한으로 집계하므로 카운터 UPDATE 권한은 더 이상 필요 없습니다.
4. 풀 활성화 상태에서 소량 수신·중복 ACK·export·철회를 확인한 후 트래픽과 DAG를 재개합니다.
   기존 1.5초 프런트엔드 served 대기와 재시도 TTL 때문에 전환 중 수집 누락 가능성은 관측합니다.
5. 문제가 생기면 **새 v2 이미지에서** `LOGGING_POSTGRES_POOL_ENABLED=false`로 전환합니다.
   직렬 경로는 같은 v2 스키마에서 정확한 COUNT와 배타 gate를 사용합니다. 이전 v1 이미지로
   트래픽을 바로 돌리지 않습니다. v1로 돌아가려면 별도 중단/역마이그레이션이 필요합니다.

## 검증과 성능 측정

합성 독자만 사용한 로컬 PostgreSQL 16에서 동일 조건(동시 요청 8, 요청당 20행,
총 200요청/제공 기록 4,000행, 별도 준비 요청 1회)으로 측정했습니다.

| 지표 | 변경 전 main | 변경 후 첫 측정 |
|---|---:|---:|
| 처리량 | 1,583행/초 | 6,650행/초 |
| 요청 p50 | 91.73ms | 22.63ms |
| 요청 p95 | 154.98ms | 34.31ms |

Python 82개(PostgreSQL/GCS 포함), 프런트엔드 49개, FastAPI HTTP 연동 1개, 브라우저 회귀 25개와 정적 검사·빌드가 통과했습니다.

단일 로컬 비교이며 HTTP, Cloud Run, 운영 DB 규모, GCS 동시 부하는 포함하지 않습니다.
운영 개선 폭을 보장하지 않습니다. 재현 스크립트는 `python_tests/benchmark_intake.py`이며
TEST_POSTGRES_URL에 지정한 서버에 고유 테스트 DB를 만들고 그 DB만 정리합니다.

관측 로그는 `pool_wait_ms`, `maintenance_wait_ms`, `reader_wait_ms`, `work_ms`, `failed`를
유지합니다. 제거된 ID/용량 락의 record_wait_ms·capacity_wait_ms 필드는 더 이상 내보내지
않습니다. PK 충돌 대기와 표본 갱신 시간은 work_ms에 포함됩니다.

---

# 과거 구현과 시험 기록

아래는 v1 당시 기록입니다. 현재 수신·용량·마이그레이션·롤백 기준은 위 v2 절을 따릅니다.

# 멘토 제안 반영: 구간 SELECT 기반 내보내기

PR #73의 최신 구현은 아래 초기 개선안의 **내보내기 500행/keyset 페이지 처리**를 제거했습니다.

- Airflow data_interval_start/end를 전달받아 SQL에서 `received_at >= start AND received_at < end`로 조회합니다. 구간 없는 수동 flush는 미내보내기 전체 대상입니다.
- 스트림별 단일 SELECT를 서버 커서로 순회하므로 구간 전체를 Python 메모리에 올리지 않습니다. DB 커서의 전송 단위는 파일 생성이나 트랜잭션 경계가 아닙니다.
- 조회에서 이미 내보낸 기록·철회 독자를 제외하고 소유자를 JOIN합니다. 별도 PREPARE 잠금과 공유 INTAKE 잠금은 유지하여 풀 수신과 병행하고 삭제/정리와 일관성을 지킵니다.
- 준비 작업은 한 트랜잭션입니다. 실패하면 해당 준비의 job/member를 모두 롤백합니다. 이미 업로드된 작업은 재시도 시 유지됩니다. 긴 구간은 삭제/정리·구 API를 오래 기다리게 할 수 있으므로 운영 구간과 실행 시간을 관측해야 합니다.
- 파일은 기존 독자/스트림/시간 경로, JSONL/gzip/manifest 계약과 기존 파일당 최대 1,000행 정책을 유지합니다. **500행 원본 페이지 때문에 파일이 나뉘는 동작은 제거**했습니다.
- 오래된 기록 삭제에만 `PRUNE_BATCH_SIZE=500`을 사용합니다. SELECT가 아니라 DELETE 트랜잭션의 점유 범위를 줄이는 별도 정책입니다.
- 관측 로그는 `logging_export_prepare_interval`로 변경됩니다. 운영 부하 시험은 아직 미실시입니다.

최신 검증: 독립 PostgreSQL 16.16/GCS 에뮬레이터를 포함한 Python 76개, 프런트엔드 43개, 정적 검사·빌드·diff 검사가 통과했습니다. 500행 페이지 동작 전용 테스트는 구간 경계·전체 준비 롤백/재시도·600행 파일 검증으로 교체했습니다.

아래는 초기 PR 구현과 과거 시험 기록입니다. 내보내기 페이지 관련 설명·시험 수치는 최신 구현에 적용하지 않습니다. 카운터 설치·권한 갱신·배포 절차는 동일합니다.

---

# DB 병목 개선 작업 상태

현재 작업 브랜치는 아래 기존 #70 설명에서 한 단계 더 변경했습니다. 아래 과거 시험 결과는 새 구현의 성능 검증 결과가 아닙니다.

- 내보내기 시작 시 기존 수신을 한 번 기다린 뒤, 각 페이지는 공유 INTAKE 잠금을 사용합니다. 풀 수신과 JSON/job 준비가 동시에 진행됩니다. 독립 prepare 호출은 별도 PREPARE 잠금으로 직렬화합니다. 삭제·prune·구 API는 배타 INTAKE 잠금을 유지합니다.
- 구간 조회는 SQL의 received_at 범위와 (received_at, ID) 복합 인덱스/keyset으로 수행합니다. 500행은 해당 구간의 원본 페이지 상한입니다. 구간이 없는 수동 export는 기존 ID 순회입니다.
- PostgreSQL 보관 건수는 inbox_counts에 저장하고 INSERT/DELETE 트리거가 같은 트랜잭션에서 갱신합니다. 수신의 전체 COUNT를 제거하지만 CAPACITY 잠금과 카운터 행의 짧은 직렬화는 유지합니다. 롤백·구 버전 writer·사용자 삭제·prune도 카운터에 반영됩니다. 원본 TRUNCATE는 지원하지 않으며 운영에서 사용하지 않습니다.
- 기존 JSONL/gzip/manifest 및 DB 커밋 후 ACK 계약은 유지합니다. 풀 비활성 API는 기존 배타 잠금이므로 동시성 개선을 받지 못합니다.

## 적용 순서와 한계

1. 운영 적용 전 독립 PostgreSQL에서 python_tests 전체를 실행합니다. 특히 export 페이지 내부에서 수신 커밋, 구간 밖 원본 제외, 카운터 롤백/삭제, 기존 제한 권한 Airflow 테스트를 확인합니다.
2. API 초기화가 추가 테이블·트리거·복합 인덱스를 설치합니다. 기존 데이터를 한 번 집계하며 인덱스 생성은 온라인 무중단 마이그레이션이 아닙니다. 트래픽이 낮은 유지보수 구간에 실행합니다.
3. sql/airflow-grants.sql을 다시 적용하여 Airflow에 inbox_counts SELECT/UPDATE 권한을 줍니다. 적용 전 새 코드의 Airflow를 실행하면 안 됩니다. API가 별도 DB 역할을 쓰면 그 역할에도 동일 권한 및 기존 원본 쓰기 권한이 필요합니다.
4. API와 Airflow 패키지를 함께 갱신하고 풀 4개로 검증합니다. 구 exporter가 남으면 기존 배타 잠금 경합이 남습니다. 코드 롤백 시 카운터/트리거는 유지해도 기존 writer와 호환됩니다.
5. 20 visits/s, 120초와 export/prune 전체 실행을 겹친 시험을 수행합니다. 오류 0, 대기 증가 없음, 접수한 ID의 최종 저장/중복/삭제 및 학습 입력 호환을 확인합니다. 통과 전 운영 성능 개선을 확정하지 않습니다.

prune는 최대 500행씩 삭제하고 커밋하여 배타 잠금을 반환합니다. 다만 후보 탐색 시간 자체를 500행으로 제한하지는 않습니다. prune와 사용자 삭제의 배타 잠금은 남은 위험입니다. 이번 변경은 병목이 전혀 없는 구조를 보장하지 않습니다. 이 작업들의 경합도 부하 시험에 포함해야 합니다. 검증 결과는 아래 작업 검증 절을 참조하세요.


## 작업 검증 (2026-12-01)

- 독립 PostgreSQL 16.16 및 fake-gcs-server 1.54에서 Python 전체 81개 통과 후, prune 분할/동시 수신 테스트를 추가하고 PostgreSQL/GCS 테스트 43개를 재실행해 모두 통과했습니다. 비DB Python 테스트 39개도 통과했습니다.
- npm run check, npm test(43개), npm run build 및 git diff --check 통과.
- 내보내기 페이지 안에서 풀 수신 커밋, 수신 구간 밖 원본 제외, 카운터 롤백/삭제, prune 배치 사이 수신, 기존 Airflow 제한 권한과 GCS 결과를 검증했습니다.
- 운영 설정/배포는 변경하지 않았습니다. 20 visits/s 120초 및 export/prune 중첩 운영 동등 부하 시험은 미실시이며 처리량 개선 수치를 주장하지 않습니다.

---

# PostgreSQL 수집 동시성 개선 (B안)

## 범위와 상태

이슈 #65. Pub/Sub Draft #64와 분리한 `main` 기반 변경입니다. HTTP ACK는 여전히
**DB 트랜잭션 커밋 완료**이며 PostgreSQL 스키마, GCS JSONL/gzip/manifest, Airflow
export 구간과 독자 식별 계약을 변경하지 않습니다. 외부 토픽·버킷·서명 키를 추가하지 않습니다.

`LOGGING_POSTGRES_POOL_ENABLED=true`로 새 경로를 선택합니다. 기본값은 `false`라서
이미지만 머지·배포하면 기존 경로가 유지됩니다. 실제 운영 설정 변경·성능 재시험은 별도입니다.

## 수집 경로

```text
요청 → 풀에서 연결 대여 → 공유 maintenance 잠금
     → 독자별 잠금 → 레코드 ID별 잠금
     → 기존 형식·소유자·중복 검증 (다른 독자와 병렬)
     → 짧은 전체 용량 잠금 → COUNT/일괄 INSERT/COMMIT → 연결 반환 → ACK
```

기존 API의 프로세스 RLock·연결 하나 대신 요청마다 독립 연결/트랜잭션을 사용합니다.
하나의 독자에 대한 순서는 유지하고 다른 독자의 검증/조회는 병렬 실행합니다.
DB 고유 키는 그대로 최종 무결성 방어선이며, 독자가 달라도 같은 impression/event ID를
보내는 경우는 레코드 잠금으로 직렬화해 기존 `duplicate`/`conflict` 결과를 유지합니다.

현재 전체 용량 제한을 정확히 지키기 위해 **전체 잠금을 완전히 제거하지 않습니다.**
새 레코드의 최종 용량 확인과 INSERT부터 COMMIT까지는 직렬화합니다. `COUNT`는 이 구간에
남아 있으므로 성능 한계가 사라졌다고 주장하지 않습니다. `capacity_wait_ms`가 커지면 다음
병목으로 평가합니다. 한 요청의 검증된 실제 신규 레코드 수로 제한을 검사하며, 무효 행과
동일 요청 내 중복은 신규 용량에 포함하지 않습니다. 초과 시 전체 삽입이 롤백됩니다.

파일 일괄 업로드는 전체 검증 실패 시 아무 행도 커밋하지 않습니다. 일반 수집은 기존처럼
행별 거절 결과를 반환하고 유효 행을 함께 커밋합니다. 응답 유실 후에는 원래 ID·내용으로
재시도하며, 오류가 났다는 이유만으로 저장되지 않았다고 가정하지 않습니다.

## 잠금과 기존 worker 호환

| 잠금 | 새 수집 | 기존 API / export / delete / prune |
|---|---|---|
| `INTAKE_LOCK=2700101` | 트랜잭션 공유 잠금 | 기존 트랜잭션 배타 잠금 |
| reader namespace `2700201` | 정렬된 독자 키에 배타 잠금 | 필요 없음: 전체 gate로 차단 |
| served/action namespace `2700202/2700203` | 정렬된 레코드 키에 배타 잠금 | 필요 없음: 전체 gate로 차단 |
| `CAPACITY_LOCK=2700103` | 최종 용량 확인~커밋 배타 잠금 | 필요 없음: 전체 gate로 차단 |
| `EXPORT_LOCK=2700102` | 사용하지 않음 | 기존 세션 잠금 유지 |

항상 gate → 독자 → 레코드 → 용량 순서로 획득합니다. 다중 독자/ID 배치는 정렬·중복 제거 후
획득하고, 한 도메인의 잠금들을 SQL 한 번으로 받아 기사 수만큼 DB 왕복하지 않습니다.
독자/레코드의 SHA-256 앞 32비트와 2인자 advisory namespace를 사용합니다. 해시 충돌은
추가 직렬화만 만들며 소유자·내용 검증을 대신하지 않습니다. 1인자 maintenance/export 키와
2인자 독자/레코드 키는 PostgreSQL의 별도 키 공간을 사용합니다.

기존 worker 코드를 바꾸지 않아도 공유/배타 gate로 동기화됩니다. 따라서 구/신 API가 섞인
rolling 배포 동안에도 기존 삭제·전체 용량 보호가 유지됩니다. 기존 API나 export 준비가 gate를
잡으면 새 수집이 기다릴 수 있습니다. 모든 작업이 독자별로 완전히 병렬화되는 설계는 아닙니다.

삭제 API는 풀 연결을 장시간 점유하는 대신 별도 `PostgresStore` 연결에서 기존 Exporter를
실행합니다. GCS 호출 전후의 export lease 확인, revoked tombstone, 지연 업로드 청소를
유지합니다. 세션 advisory lock을 가진 연결을 풀로 반환하지 않습니다. 일반 export/prune도
기존 전용 연결을 유지합니다. 새로운 Airflow 테이블 권한이나 raw 소비자 수정은 필요 없습니다.

풀 모드의 삭제 전용 연결은 프로세스당 동시에 1개만 허용합니다. 연결을 열기 전에
비차단 semaphore를 획득하며, 이미 삭제 중이면 `503 DELETE_BUSY`, `Retry-After: 1`을
반환합니다. 성공·실패 모두 연결을 닫은 뒤 슬롯을 반환합니다. 이 제한은 인스턴스 간
전역 제한이 아니므로 최대 인스턴스 수와 프로세스 수를 함께 반영해야 합니다.

## 설정과 타임아웃

| 변수 | 기본값 | 의미 |
|---|---|---|
| `LOGGING_POSTGRES_POOL_ENABLED` | `false` | `true`일 때 PostgreSQL 수집 API만 풀 사용 |
| `LOGGING_POSTGRES_POOL_SIZE` | `4` | 프로세스당 연결 수, 1~32 |
| `LOGGING_POSTGRES_POOL_TIMEOUT` | `1` | 연결 대여 대기 초, 0 초과~5 이하 |

pool 대기열은 64개로 제한합니다. 연결은 READ COMMITTED, `lock_timeout=1000ms`,
`statement_timeout=5000ms`로 설정합니다. 이 값들은 개별 대여/잠금/SQL 제한이며 요청 전체의
1초 제한이 아닙니다. 게이트웨이의 기존 1.5초 served ACK 제한은 유지합니다. 대기열 초과,
풀 고갈, DB 잠금 시간 초과는 503으로 응답하며 성공 ACK하지 않습니다.

DB 연결 예산은 정상 운영 시 `최대 인스턴스 수 × 프로세스 수 × (pool_size + 1)`에
기존 백엔드·Airflow 연결과 여유분을 더해 잡습니다. `+1`은 삭제 전용 연결입니다.
rolling 배포 중 구/신 리비전의 동시 인스턴스와 기동 확인 연결도 별도로 포함합니다.
운영 최대 인스턴스·프로세스·Cloud SQL 연결 한도/사용량은 아직 확인 전이며, 이를
수치로 확인하기 전에는 기능을 활성화하지 않습니다. 풀 크기를 늘리면 연결 수/부하도 늘어납니다.
처음에는 4로 검증하고 Cloud SQL의 실제 연결 여유를 확인합니다. 여러 인스턴스가 서로 다른
`LOGGING_MAX_RECORDS`를 쓰지 않도록 설정을 통일합니다.

### 실패 응답과 재시도

- 용량이 가득 차도 신규 행이 없는 중복 요청은 200/duplicate입니다. 일반 요청의 무효 행은
  200 응답의 rejected 결과이며, `atomic=True`는 검증 오류 시 전체 롤백 후 400
  (USER_REVOKED는 403)입니다. 유효 신규 행으로 상한을 넘으면 전체 롤백 후
  `503 INBOX_CAPACITY`, `Retry-After: 30`을 반환합니다.
- `lock_timeout`은 잠금 **획득 대기** 한도이며 획득 후 보유 시간을 제한하지 않습니다.
  개별 SQL은 `statement_timeout`의 적용을 받습니다. 풀 대기 시간 초과, 대기열 64개 초과,
  잠금 획득 시간 초과는 `503 STORAGE_UNAVAILABLE`이며 성공 ACK가 아닙니다.
- 클라이언트는 제한된 횟수로 backoff/jitter를 적용하고 원래 ID·내용 그대로 재시도해야 합니다.
  서버가 자동으로 요청을 재실행하지 않습니다. 응답 유실 전 커밋된 요청은 duplicate가 되며
  새 ID를 만들면 중복 제거가 되지 않습니다. served ACK 1.5초 제한 이후의 성공으로
  수집 동의를 소급해서 켜지 않습니다.

## 관측 지표와 재시험

### PostgreSQL export 준비 배치 (#70)

2026-11-27 운영 재시험에서 10회/초는 통과했지만, 20회/초 시험과 같은 시각에
Airflow `export_behavior_logs.upload`가 시작됐고 수집 연결 4개가 공유 INTAKE 잠금
획득에서 시간 초과했습니다. upload는 약 115초 후 완료됐습니다. 이는 export 준비가
유력한 경합 원인이라는 근거이며, 보유 PID나 정확한 잠금 보유 시간까지 확인한 것은 아닙니다.
복구 시점이 export 종료와 겹치므로 풀 자체의 결함이나 20회/초 처리량 한계로 단정하지 않습니다.

PostgreSQL `prepare_exports`는 이제 스트림별 최대 **500행**을 한 트랜잭션으로 준비합니다.
기존 API/삭제와 같은 배타 INTAKE 잠금 안에서 다음 작업을 수행한 뒤 커밋하고 잠금을 반환합니다.

- 레코드 ID 순서의 keyset 조회로 **필터 적용 전 원본 500행**을 가져옵니다.
- 이 후보 안에서 수신 구간을 검사하고, 소유자·철회·membership을 일괄 조회합니다.
- 적격 행이 0개인 배치도 마지막 원본 ID로 진행합니다. 종료 조건은 적격 행 수가 아닌 원본 후보 수입니다.
- JSONL과 작업 목록을 만들고 job/member를 각각 일괄 삽입합니다. 두 목록은 함께 커밋하거나 함께 롤백합니다.

다음 배치는 새 트랜잭션으로 철회와 membership을 다시 확인합니다. 중간 실패 시 앞서 커밋한
job/object 이름은 유지되며, 재시도는 membership이 없는 행만 준비합니다. 세션 EXPORT 잠금은
전체 flush와 GCS 호출 동안 계속 유지하므로 기존 삭제·재업로드 방어와 worker 간 단일 실행은
그대로입니다. GCS 네트워크 호출은 기존처럼 INTAKE 잠금 밖에서 수행합니다.

500행은 **건수 제한이며 시간 제한은 아닙니다.** SQL 검색·정렬, JSON 변환과 커밋도 배치 안에
있으므로 운영 DB에서 잠금 시간이 1초 이내라고 보장하지 않습니다. 정리(prune)의 트랜잭션과
수집의 최종 용량 잠금은 이번 변경 대상이 아닙니다. SQLite export의 트랜잭션 범위는 유지합니다.
전체 flush는 여전히 원본을 순회하므로 구간 밖/기존 membership이 많은 경우 왕복 횟수가 늘어납니다.
각 SQL의 실행 계획·dead tuple·디스크 I/O에 따라 물리적 조회량과 시간은 달라집니다.

2026-11-27 로컬 PostgreSQL에서 가상 served 100,000행, 기존 membership 99,999행을 넣고
ANALYZE 후 `EXPLAIN (ANALYZE, BUFFERS)`로 비교했습니다. 기존 필터 후 LIMIT 쿼리는
원본 Seq Scan 100,000행 + membership index probe 100,000회로 1행을 반환(396.634ms)했습니다.
수정 쿼리의 첫 원본 페이지는 PK Index Scan 500행(0.577ms), 그 500개 membership 조회는
Index Only Scan 500행(1.513ms)이었습니다. 반대로 빈 수신 구간에서는 기존 received_at
인덱스가 0행을 즉시 반환(0.064ms)하므로 새 방식이 모든 경우의 총 처리량 개선은 아닙니다.
이는 독립 로컬 DB의 단일 실행 SQL 시간이며 JSON/삽입/커밋을 포함한 잠금 시간이나 운영 성능이 아닙니다.

JSONL 필드·gzip·manifest 형식은 유지하지만 한 독자의 레코드가 여러 배치에 나뉘면 파일 수가
늘어날 수 있습니다. 구간 없는 flush 중 이미 지난 ID 위치에 들어온 행은 다음 flush에서 처리합니다.
종료된 Airflow 구간 `[start,end)`은 수집 서버가 INTAKE gate를 획득한 뒤 부여하는 `received_at`을
기준으로 합니다. 시계가 정상이고 end 이후 실행한다면 새 수신은 다음 구간에 속하며, 먼저
시작한 수집은 exporter의 첫 배타 gate 획득 전에 커밋됩니다. 철회·삭제는 후보를 줄일 뿐
이미 순회한 ID에 적격 레코드를 추가하지 않습니다.

이 보장은 시계 역행·서버 간 시계 오차·과거 received_at 직접 삽입에는 적용되지 않습니다.
그런 행이 커서 뒤에 삽입되면 기존 구간 재실행이 필요하며 이 패키지는 과거 Airflow 구간을
자동 재예약하지 않습니다. membership 때문에 같은 구간 재실행은 기존 job을 중복 생성하지 않습니다.
회귀 테스트는 커서 뒤 신규 수신의 다음 구간 처리와 의도적으로 과거 시각을 부여한 행의
원래 구간 재실행을 각각 검증합니다.

job만 커밋되면 재시도 시 membership이 없어 같은 원본의 새 job이 생성될 수 있으므로
job/member 삽입은 반드시 같은 트랜잭션입니다. 실제 중복 키 오류를 member 삽입에 주입해
두 목록 모두 0건으로 롤백되고 재시도되는 것을 SQLite/PostgreSQL에서 검증합니다.
독립된 두 prepare 호출도 PostgreSQL 배타 gate 및 SQLite BEGIN IMMEDIATE로 직렬화됩니다.
두 구현의 동시 호출 테스트를 추가했으며, PostgreSQL만 배치별 커밋/부분 실패 복구를 검증합니다.

`logging_export_prepare_batch`는 `stream`, `rows`, `jobs`, `total_ms`, `wait_ms`, `work_ms`,
`failed`를 기록합니다. 일반 배치는 INFO, 실패 또는 500ms 이상은 WARNING입니다. INFO를
수집하지 않는 환경에서는 느린 배치와 실패만 보입니다. 독자 ID·이벤트 내용은 기록하지 않습니다.
wait는 프로세스 잠금/연결 복구와 DB 잠금 획득 왕복을 포함하고, work는 조회·JSON·삽입·커밋/
롤백을 포함합니다. rows는 필터 전 후보 수, jobs는 생성 시도한 작업 수입니다.
실패 배치의 rows/jobs는 커밋 건수가 아닙니다.

**배포 순서:** PR 머지만으로 운영 Airflow가 새 패키지를 쓰는 것은 아닙니다. 인프라 담당자가
Airflow worker 이미지/설치 경로의 `logging_service`를 이 변경 커밋으로 업데이트하고 실제
버전을 확인해야 합니다. DAG의 schedule·구간과 DB 스키마·IAM 변경은 필요 없습니다.
먼저 풀 비활성 상태에서 export와 소량 수집을 겹쳐 검증하고, 배치 시간과 수집 ACK를 확인한 뒤
풀을 다시 활성화해 10회/초 → 20회/초를 재시험합니다. API 이미지 배포만으로 해결됐다고
판정하지 않습니다. exporter 롤백은 기존 패키지로 가능하며, 이미 커밋한 job/member는 유지합니다.
원본·DB·GCS 파일 삭제는 필요 없습니다.

### 수집 지표

500ms 이상이거나 예외가 발생한 작업은 `logging_pool_transaction` 로그를 남깁니다.

- `pool_wait_ms`: 연결 대여 시간, 연결 반환은 포함하지 않음
- `maintenance_wait_ms`: 공유 gate 획득 SQL 시간
- `reader_wait_ms`, `record_wait_ms`: 각 도메인의 잠금 획득 SQL 시간
- `capacity_wait_ms`: 최종 용량 잠금 획득 SQL 시간
- `work_ms`: 전체 시간에서 위 시간을 뺀 나머지. 검증·일반 SQL·커밋/롤백·연결 반환 포함
- `failed`: 작업 예외 여부. `false`라도 개별 이벤트가 검증 거절될 수 있음

잠금 지표에는 DB 왕복/획득 SQL 실행 시간도 포함됩니다. 순수 DB lock wait나 CPU 시간으로
해석하지 않습니다. 식별자·이벤트·쿠키·접속 문자열은 이 로그에 기록하지 않습니다.
인증된 `/ready`에는 기존 집계와 pool 통계가 추가됩니다. 집계는 모니터링용이며 원자적인
전체 DB 스냅샷이나 성능 합격 판정이 아닙니다.

리뷰·CI 통과 후 새 이미지를 배포하고 작은 트래픽에서 pool 설정을 켭니다. 동일 데이터 패턴,
방문 속도, VU 사전 할당과 중단 기준으로 10회/초 → 20회/초 순서로 재시험합니다. HTTP 200
비율뿐 아니라 collection_enabled, 클릭 ACK, p95, 위 대기 지표, Cloud SQL 연결·CPU,
GCS export·삭제 결과를 확인합니다. 로컬 병렬성 테스트 통과만으로 운영 처리량 개선을
확정하지 않습니다. 이상 시 즉시 증량을 멈춥니다.

롤백은 `LOGGING_POSTGRES_POOL_ENABLED=false`로 바꾸거나 이전 리비전으로 트래픽을
되돌립니다. 동일 스키마·ACK·export 계약이므로 별도 데이터 변환이나 토픽 정리가 없습니다.
이미 커밋됐으나 ACK를 잃은 요청은 기존 ID로 재시도합니다. DB/볼륨은 삭제하지 않습니다.

## 검증 명령

`TEST_POSTGRES_URL`은 CREATE DATABASE 권한이 있는 **로컬 테스트 DB**로 지정합니다.
테스트는 고유 이름의 임시 DB를 생성하고 그 DB만 정리하며 전달된 원본 DB를 truncate하지
않습니다. GCS 테스트는 `STORAGE_EMULATOR_HOST`로 로컬 에뮬레이터를 지정합니다.

```bash
cd services/logging-server
python -m pip install -r requirements-dev.txt
python -m pytest python_tests -q
```

실제 PostgreSQL에서 서로 다른 독자의 병렬 진행, 동일 ID 중복·내용 충돌, 다중 독자 배치
잠금 순서, 여러 pool/구 API의 전체 용량 제한, 수집과 삭제 경쟁, 연결 고갈/잠금 timeout 후
복구, 기존 GCS JSONL/manifest·재시도·삭제를 검증합니다.

참조: [Psycopg 연결 풀](https://www.psycopg.org/psycopg3/docs/advanced/pool.html),
[PostgreSQL advisory lock](https://www.postgresql.org/docs/16/explicit-locking.html#ADVISORY-LOCKS).
