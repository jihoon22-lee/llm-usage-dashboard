# 구조·수집 경로·API

```mermaid
flowchart LR
 A[로컬 JSONL / SQLite] --> C[독립 수집기]
 B[상태줄 / 계정·앱 한도] --> C
 C --> D[(통계 SQLite)]
 T[Tailscale Serve] --> U[권한 제한 Unix socket]
 U --> W[Gunicorn / Flask]
 W --> D
 W --> V[브라우저]
 W --> R[수동 요청 ID]
 R --> C
```

## 역할과 집계

웹과 수집기는 독립 프로세스입니다. Resource Guard 없이도 동작합니다.

- **수집** — 로컬 기록과 계정 한도는 기본 5분마다, 상태줄 수신함은 2초마다 확인합니다. 첫 수집은 더 오래 걸릴 수 있습니다. 수집기는 작업 완료 시점과 대기 중 30초마다 heartbeat를 남깁니다.
- **수동 갱신** — 웹이 요청 ID를 기록합니다. 수집기는 기본 처리가 끝나면 완료 ID와 후속 조회 상태를 함께 저장합니다. 상태줄은 도구가 보낸 값만 받을 수 있습니다.
- **저장** — SQLite 스키마는 `PRAGMA user_version` 순서로 갱신합니다. 스키마 8은 프로젝트별 조회(`events(project, ts)`), 비로컬 출처 부분 인덱스(`usage_origins_nonlocal`), 자원 이력 시각 인덱스(`resource_history_time`), 한도 이력 커버링 인덱스(`limit_history_covering`)와 트리거 기반 일별 세션 롤업(`session_daily`)을 사용합니다. 대용량 기존 DB는 웹 기동을 막지 않도록 수집기가 첫 기동에서 `session_daily`를 만들고 백그라운드에서 `usage_links`·`usage_origins`의 `WITHOUT ROWID` 압축 및 24시간 지난 동일 5분 구간 `limit_history` 중복 정리를 1회 수행합니다.
- **화면** — Flask가 React 빌드 결과를 제공합니다. 해시가 붙은 정적 파일은 브라우저에 1년간 캐시하고 서버 메모리에 압축본을 재사용하며 API 응답은 `no-store`로 보냅니다. 응답 압축은 클라이언트 지원에 따라 zstd, gzip 순으로 선택합니다.

사용량의 [데이터 근거 확인](usage.md#데이터-근거-확인)은 같은 API 응답의 `evidence`, `totals`, `series`, `reconciliation`, `sources`를 사용합니다. 추가 제공사 조회 없이 상세 기록과 보완량, 차트와 기간 총계, 미산정 사유별 합계를 대조합니다. 마지막 원본 대조 상태와 시각은 해당 응답을 만들 때의 전체 이력 진단 결과입니다.

개요와 진행 중인 리포트는 사용량과 같은 기간 집계와 수집원 상태를 읽습니다. 사용량 화면에서만 쓰는 월별 프로젝트 예산, 계정 차이와 급증 진단은 생략합니다. 이 선택은 캐시된 기간 집계에 영향을 주지 않습니다.

개요는 오늘·이번 주·최근 30일·이번 달 집계와 수집 상태, 저장된 리포트를 같은 SQLite 읽기 트랜잭션에서 가져옵니다. 보완량을 계산할 때는 필요한 기간과 겹친 누계의 이전 관측까지 유지합니다. 최초 수신 범위와 계정별 중복 판단에는 이전 기록도 사용합니다. 이벤트·연결·누계·계정 귀속 변경을 추적하는 트리거가 있을 때, 같은 DB와 같은 변경 버전·조회 범위의 읽기 요청은 보완량 계산을 공유합니다. 수집기의 상태 시각만 바뀌면 보완량은 재사용하고 최신 수집 상태는 다시 읽습니다.

`/api/collection`과 `/api/diagnostics/system`의 갱신 정보에서 `completed_id`는 기본 처리를 마친 요청을 가리킵니다. `follow_up`은 해당 요청의 ID, 상태, 시작·종료 시각입니다. 로컬 처리만 한 경우에는 `null`입니다. 클라우드·스레드 등 후속 조회는 대기·실행 중(`pending`), 종료(`completed`), 일부 확인 필요(`partial`), 실패(`failed`), 수집기 재시작으로 중단(`interrupted`)을 구분합니다. 조회 종료 표시는 모든 제공사에서 새 값을 받았다는 보장이 없습니다. 실제 수신 결과는 수집원별 상태와 관측 시각에서 확인합니다.

### 요청과 합계

모델 제작사(`provider`), 구독 경로(`route`), 모델(`model`)을 구분하고 요청/세션 식별자로 스트리밍·재수집·사본·부모 상속 중복을 제거합니다.
Codex 누적 카운터의 초기화·부분 시작·동일 시각 모호성은 별도 표시합니다. Antigravity의 상충 요청 수치는 한 관측을 유지하고 경고합니다.
events와 usage_hourly, session_daily는 같은 트랜잭션의 트리거로 유지합니다. 정확한 시각 경계(최근 1시간 등)와 개별 세션 상세는 이벤트를, 일 경계에 맞는 세션·프로젝트 집계는 `session_daily`를 사용합니다. [날짜 경계와 누계 보완 규칙](collection-reconciliation.md#한국시간과-합계)을 따릅니다.

세션 통계는 먼저 SQLite에서 후보를 정렬한 뒤 필요한 세션만 계정·모델·날짜별로 읽습니다. 프로젝트 및 요일·시간대별 환산에는 같은 모델의 같은 단가 구간을 묶어 사용합니다. 세션이 없는 요청도 프로젝트 합계에 포함하고, 별칭을 합친 한 프로젝트 안에서는 같은 세션을 한 번만 셉니다. 출처가 겹치는 요청은 클라우드, telemetry, Aside, 로컬 순으로 한 곳에만 배정합니다. 요청 수가 많은 조회에서는 보완 전 총계에서 앞의 세 출처를 차감해 로컬 합계를 구합니다.

`/api/usage`의 세션 목록은 클라우드 보충량을 반영한 뒤 상위 100개로 정렬합니다. 로컬 상위 목록 밖의 보충 대상은 같은 기간·필터로 다시 읽어 요청 수·비용·계정 정보를 합치며, 전체 세션 수에 중복 추가하지 않습니다.
단가의 명시적 숨김은 정확한 모델과 그 모델을 상속하는 변형의 비용 계산을 막습니다. 숨김 해제는 하위 설정이나 상위 모델의 단가를 복원하며, 설정 변경만으로 조회 캐시와 저장 리포트가 다시 계산됩니다.

DB 스키마는 v8을 유지합니다. 이벤트의 추가·수정·삭제 트리거가 같은 트랜잭션에서 `state.event_revision`을 올립니다. 토큰 수가 같은 귀속 변경도 캐시에 반영됩니다. 마지막 로컬 확인 시각만 바뀌면 저장된 기간 합계·프로젝트 통계를 다시 사용합니다. 계정 보완량과 수집 상태, 실패 및 마지막 성공 시각은 따로 읽습니다.

같은 조건의 사용량 응답에서 달력 구간별 상세 기록을 재사용합니다. 경과 시각 비교와 구독료의 기간별 가중치는 요청마다 갱신합니다. 정각에 맞는 구간은 시간별 집계로 읽고, 요금 변경이나 비교 종료 시각이 시간 중간이면 경계 구간의 원본 이벤트를 읽습니다. 현재·비교 차트는 같은 누적 규칙을 따르며 각 날짜의 모델 단가를 사용합니다.

### 종료한 구독의 집계

`/api/overview`와 `/api/reports`의 `current_month`는 월간 결산과 같은 KST 월 경계를 사용합니다. `ended_subscriptions`의 종료 시각이 이번 달에 속하고 월 구독료가 설정된 경로는 이달 계산에 남습니다. 지난달까지 종료했거나 종료 시각을 알 수 없는 경로는 제외합니다. 미사용 구독 안내와 현재 한도 조회에서는 종료 즉시 제외합니다. 기존 종료 기록의 `since`가 빠졌거나 `null`이면 복원·재저장 후에도 원래 상태를 유지합니다. 새로 종료한 구독만 저장 시각을 기록합니다.

`POST /api/simulate`의 전체 API 환산액에는 선택 기간의 모든 경로가 들어갑니다. 기본 구독료 비교에서는 종료한 경로의 사용량을 빼고, 제외한 경로를 `ended_routes_excluded`에 담습니다. `by_route[].ended`는 설정의 종료 여부입니다. 요청에 해당 경로의 가상 구독료를 명시하면 그 경로를 비교에 포함합니다.

`GET /api/limits`에서 종료한 구독에 귀속된 자원의 상태는 `ended`입니다. 이전 계정과 확정 만료 상태가 우선하며, 구독과 독립적인 수동 API 크레딧은 영향을 받지 않습니다. 다중 계정 진단의 `claude-accounts`는 등록 이력과 현재 확인한 계정 수를 구분하고, 내용이 같아도 점검 시각을 갱신합니다.

### 모델 단가

100만 토큰당 USD이며 표의 숫자는 **일반 입력 / 캐시 읽기 / 출력** 순서입니다. 화살표 앞은 이전 환산 단가입니다. 날짜는 KST 일별 적용 기준으로, 첫 항목에 `since`가 없으면 첫 변경 전 기간에 사용합니다. 실제 구독 차감 규정은 [사용법](usage.md#api-환산액과-구독-사용량)에서 구분합니다.

| API 근거 | 모델 | 기본 단가 | 캐시 생성 또는 적용 기준 |
|---|---|---|---|
| [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing) | Fable 5.2 | 8 / 0.2 / 40 | Claude는 5분 / 1시간 순으로 10 / 16 |
| Anthropic | Fable 5.1, 5 | 10 / 0.25 / 50, 5는 읽기 1 | 12.5 / 20 |
| Anthropic | Opus 5.6, 5.5 | 4 / 0.2 / 20 | 5 / 8 |
| Anthropic | Opus 5, 4.8, 4.7, 4.6, 4.5 | 5 / 0.5 / 25 | 6.25 / 10 |
| Anthropic | Opus 4.1, 4 | 15 / 1.5 / 75 | 18.75 / 30 |
| Anthropic | Sonnet 5.6, 5.5, 5 | 2 / 0.1 / 10, 5는 읽기 0.2 | 2.5 / 4 |
| Anthropic | Sonnet 4.6, 4.5, 4 | 3 / 0.3 / 15 | 3.75 / 6 |
| Anthropic | Haiku 5.5 | 0.1 / 0.01 / 0.5 | 0.125 / 0.2 |
| Anthropic | Haiku 4.5 | 1 / 0.1 / 5 | 1.25 / 2 |
| [OpenAI](https://developers.openai.com/api/docs/pricing.md) | GPT-6.3 Astra 신규, 6.2 Astra | 8 / 0.4 / 40 | GPT-6과 5.6은 기본 30분 쓰기 단가 사용, 이 두 모델은 10 |
| OpenAI | GPT-6 Astra | 10 / 1 / 50 | 12.5 |
| OpenAI | GPT-6.2 Sol, 6.1 Sol, 6 Sol | 2 / 0.1 / 10, 6 Sol은 읽기 0.2 | 2.5 |
| OpenAI | GPT-6.1 Terra | 1 / 0.05 / 5 | 1.25 |
| OpenAI | GPT-6 Luna | 0.1 / 0.01 / 0.5 | 0.125 |
| [OpenAI](https://developers.openai.com/api/docs/models/gpt-5.6-sol) | GPT-5.6 Sol | 4 / 0.4 / 20 → 5 / 0.5 / 30 | 5 → 6.25, 2026-12-12부터 |
| OpenAI | GPT-5.6 Terra | 2 / 0.2 / 12 | 2.5 |
| OpenAI | GPT-5.6 Luna | 0.2 / 0.02 / 1.2 | 0.25 |
| [OpenAI](https://developers.openai.com/api/docs/models/gpt-5) | GPT-5 | 1.25 / 0.125 / 10 | 입력과 같은 값으로 추정 |
| [OpenAI](https://developers.openai.com/api/docs/models/gpt-5-mini) | GPT-5 mini | 0.25 / 0.025 / 2 | 입력과 같은 값으로 추정 |
| [Google](https://aistudio.google.com/docs/pricing) | Gemini Carbon, 4 Argon | 2 / 0.1 / 10 → 4 / 0.2 / 20 | 2026-12-01부터. 캐시 생성은 입력과 같은 값 → 5, 2027-01-12부터 |
| Google | Gemini 4 Neon | 3 / 0.15 / 15 | 입력과 같은 값 → 3.75, 2027-01-12부터 |
| Google | Gemini Helium, 4 Hydrogen | 1.5 / 0.075 / 7.5 | 입력과 같은 값 → 1.875, 2027-01-12부터 |
| Google | Gemini 3.6, 3.7, 3.8 Flash | 0.75 / 0.075 / 3.75 → 1.5 / 0.15 / 7.5 | 2027-01-01부터 |
| Google | Gemini 3.1 Pro | 2 / 0.2 / 12 | 20만 이하 |
| Google | Gemini 2.5 Pro | 1.25 / 0.125 / 10 → 0.75 / 0.075 / 3.75 → 1.5 / 0.15 / 7.5 | 20만 이하 → 2026-12-01부터 3.8 Flash 단가 → 2027-01-01부터 |
| Google | Gemini 2.5 Flash | 0.3 / 0.03 / 2.5 | 텍스트 기준 |
| [Meta](https://dev.meta.ai/docs/pricing-rate-limits) | Muse Spark 1.2, 1.3 | 1.25 / 0.15 / 4.25 | Standard |
| Meta | Muse Spark 1.2, 1.3 Contributor | 0.1 / 0.002 / 0.2 | Contributor |
| [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing) | deepseek-flash 신규, V4.1 Flash | 0.15 / 0.003 / 0.6 | 비혼잡 시간 |
| [DeepSeek 전환 공지](https://api-docs.deepseek.com/news/news260910) | V4 Flash | 0.14 / 0.0028 / 0.28 → 0.15 / 0.003 / 0.6 | 2026-09-10부터 |
| [Z.ai](https://docs.z.ai/guides/overview/pricing) | GLM-5.3-Flash | 0.15 / 0.03 / 0.5 | 저장 요금 제외 |

[GPT-5.6 Sol 할인 공지](https://developers.openai.com/api/docs/changelog)에는 최소 보장일만 있어 API 표준가 복귀를 확인한 날부터 적용합니다. DeepSeek 전환은 한국 시각 13시였으나 일별 환산에서는 당일 전체에 새 가격을 씁니다. [Google 변경 기록](https://aistudio.google.com/docs/changelog)에 따라 Argon 요청은 2026-12-15부터 Carbon으로, 2.5 Pro와 2.5 Flash 요청은 2026-12-01부터 각각 3.8 Flash와 3.5 Flash-Lite로 처리됩니다. 2.5 Flash는 전환 후에도 단가가 같습니다. OpenAI의 12시간 쓰기는 Claude의 1시간 쓰기와 구분하며 현재 별도로 환산하지 않습니다.

## 수집과 검증 수준

아래 실제 수신은 공개 전 개발 과정의 확인 기록입니다. 공개 CI는 합성 원본을 사용하며 계정을 조회하지 않습니다.

| 경로 | 원본·한도 | 과거 확인 및 제약 |
|---|---|---|
| Codex | sessions/archived_sessions JSONL, account/rateLimits/read | 토큰·계정 한도·크레딧·초기화권 실수신 확인; 저장된 누적 관측 대조는 원본 전체 대조와 다름 |
| Claude | projects JSONL, 기존 OAuth usage·선불 잔액·초기화권·상태줄 | 읽기 실수신 확인; OAuth는 공개 외부 연동 API 보장 없음, headless 상태줄 제약 |
| OpenCode Go | opencode.db, Go usage 경로 | 토큰 수집; 당시 계정 구독 오류로 한도 실수신 미확인 |
| Antigravity | CLI/앱 conversations DB, 상태줄·`agy usage`·구형 WSL RPC | CLI 1.1.28/language server 2.19.1 원본 확인; `agy usage --json`은 CLI 1.5.28·1.5.29의 기본 계정 응답 확인(잔여 0과 1만 관측); 2.34.0+ standalone/hub 서버는 `--csrf_token` 미노출로 앱 RPC 미지원(상태줄·대화 DB 사용), 내부 스키마 의존 |
| Devin CLI | sessions.db, 기존 CLI 계정 상태 경로 | 로컬 요청·일/주간 한도 실수신; Cloud 미지원, 당시 Windows DB 빈 스키마 |
| Aside | `.aside/u/<프로필>/sessions/*/messages.jsonl`, 자체 한도 없음 | Aside 1.26.1115의 세션 기록으로 확인; 비공개 형식, 구독 외 경로(API 키 등)의 요청은 읽지 않음 |

### Aside 수집

Aside는 에이전트가 ChatGPT(Codex)·Claude 구독으로 모델을 직접 부르는 브라우저입니다.

- **수집 범위:** 선택한 홈의 Aside 세션 파일에서 모델·토큰·추론 수준·시각만 읽어 해당 구독 경로(`codex`, `claude-code`)에 저장합니다. 웹 채팅(`chatgpt.com`, `claude.ai`)은 토큰 기록이 없어 수집하지 않습니다.
- **중복 제거 · 프로젝트:** 응답 ID로 한 번만 집계하며, Aside에만 있는 요청은 프로젝트 `Aside`로 묶습니다. 같은 Claude 응답 ID가 Claude Code 원본에도 있으면 그 세션·프로젝트를 사용하고 Aside 출처를 함께 보존합니다.
- **계정 귀속:** Codex는 계정 일별 합계에 이미 포함된 사용이라 `로컬 미기록`이 그만큼 줄어듭니다. Claude 다중 계정 환경에서는 `config.json`의 `aside_claude_account`에 계정 경로(`claude-code` 또는 `claude-code:<id>`)를 지정해 귀속할 수 있으며, 미지정 시 `계정 미확인`, 잘못된 경로 지정 시 수집 상태에 `Aside 계정` 오류를 표시합니다.

### 제공사별 조회 · 재시도 정책

- **Antigravity loopback RPC:** 자체 서명 인증서를 쓰는 로컬 서버에만 연결하며 최소 TLS 1.2를 요구합니다. `RetrieveUserQuotaSummary`를 우선하고 `GetUserStatus`로 대체할 수 있으며 응답에 없는 창은 만들지 않습니다. 2.34.0+ `--standalone --subclient_type hub` 서버는 `--csrf_token`을 CLI 인수로 넘기지 않아 `antigravity-app` RPC를 쓸 수 없으며, 상태줄(`status_limits`)·Paseo 캐시·대화 SQLite DB 수집을 사용합니다.
- **Claude 조회 간격 · 백오프:** 일반 한도는 최소 5분, 429는 10/20/40/60분(또는 더 긴 `Retry-After`), 네트워크 오류는 1/2/4/8/10분 대기합니다. 인증 오류는 인증 파일 변경을 기다립니다. 선불 잔액과 초기화권은 정상 15분 간격으로 별도 대기 상태를 유지합니다.
- **Claude 특수 프로모션 · 헤더:** `iguana_necktie`는 클라우드 세션 전용 프로모션으로 별도 저장해 범용 선불 잔액·지출 한도에 더하지 않습니다. 초기화권의 `ineligible_reason=surface`는 빈 `grants`가 있어도 미확인으로 둡니다. 인증 발급·갱신은 기존 도구가 담당합니다.

### 제공사 공개 서비스 상태 (`provider_status.py`)

- **조회 대상 · 주기:** 정기 한도 조회 직후 `status.claude.com`(`claude-code`)과 `status.openai.com`(`codex`)의 Statuspage `summary.json`을 페이지당 최대 5분에 한 번 병렬 조회합니다.
- **안전 장치:** 고정 HTTPS 주소, 10초 제한, 리다이렉트 거부, 최대 1 MiB JSON 객체만 허용하며 실패 시 5/10/20/30분(또는 `Retry-After`) 백오프를 적용하고 예외를 외부로 전파하지 않습니다.
- **저장 · 표시:** 결과는 `state`의 `provider_status` 키에 저장하고 `sources`에는 넣지 않습니다(조치 필요·`doctor`·외부 알림 미영향). 마지막 성공이 15분을 넘거나 오류가 있으면 `상태 미확인`으로 표시합니다. 합성 응답과 2026-12-11 정상 응답 1회로 검증했으며 실제 장애 응답은 미관측 상태입니다.

### Codex 클라우드·리뷰 조회로 확인한 범위

2026년 10월 개인 Pro 계정에서 기존 Codex CLI 인증으로 읽기 조회만 해서 확인한 결과입니다. 내부 경로이며, 경로가 있거나 HTTP 200을 받았다는 것이 공식 외부 연동 지원을 뜻하지 않습니다.

| 조회 | 받은 것 | 판단할 수 있는 범위 |
|---|---|---|
| App Server `account/usage/read` | 계정 summary와 일별 토큰 | 계정 총량. 작업·모델·입출력 배분은 없음 |
| 작업 목록 기본·`all`·`archived` | 빈 목록 | 자동 리뷰가 없다는 뜻이 아님 |
| 작업 목록 `task_filter=code_review` | 리뷰 목록과 cursor | 작업·PR·생성/갱신 시각·상태 |
| 리뷰 상세 | 모델·작업 이력. 토큰 필드 없음 | 토큰 수신의 근거가 아님 |
| 리뷰의 실제 스레드 ID로 공식 RPC 조회 | `threadUsage=null` | 작업별 토큰은 미수신 |
| 구형 `thread_usage/query`·`thread-estimates/query` | HTTP 403 | 이 인증으로 쓸 수 없음. 권한을 바꿔 우회하지 않음 |
| 웹의 `thread_usage/query_v2` | 스레드별 `partial`/`unavailable`, 5시간·주간 한도 소비율, 크레딧, 모델·추론 강도·속도 | 일부 작업의 한도 소비. 입력·출력·캐시 토큰은 없음 |
| 웹의 `daily-token-usage-breakdown` | `units=percent`의 일별 분해(출처·모델·제품 화면) | 한도 소비 분해. 토큰 수가 아님 |
| 플랜 한도 이력 | `coverage_complete=false`, `approximate=true` | 불완전한 근사값 |

해석할 때 지키는 기준입니다.

- 소비율과 `credits`는 원본 토큰이나 결제 금액이 아닙니다. 경로 이름의 `token`이 아니라 응답의 `units`를 따르고, 소비율을 토큰으로 환산하거나 계정 차액을 리뷰에 배정하지 않습니다.
- 작업 목록은 `task_filter`별로 따로 읽습니다. `all`이 비어도 `code_review`에는 기록이 있을 수 있습니다.
- task ID와 실행 스레드 ID는 다른 식별자입니다. 상세의 `current_assistant_turn`과 `current_diff_task_turn`은 같은 실행을 두 번 나타낼 수 있어 따로 세지 않습니다.
- 요청한 모델, 화면에서 고른 값, 실제 실행 모델(`model_version`)을 구분합니다.
- 실패한 리뷰도 한도를 소비합니다. 취소돼 스레드가 없는 작업, `unavailable`인 작업을 소비 0으로 채우지 않습니다. 오래 기다린다고 미제공이 모두 채워지지도 않았습니다.
- 서로 다른 분해(기능별, 모델별, 제품 화면별)의 합은 날짜에 따라 맞지 않았습니다. 분해끼리 더하거나 차이를 특정 출처에 배정하지 않습니다.

작업별 원본 토큰과 전체 ChatGPT·dot 세션 목록은 확보하지 못했습니다. 참고한 공식 문서: [App Server의 계정 토큰 조회](https://learn.chatgpt.com/docs/app-server#7-token-usage-chatgpt), [Codex CLI의 cloud 명령](https://learn.chatgpt.com/docs/cli/reference#codex-cloud), [사용량 분석 지표 해석](https://learn.chatgpt.com/docs/enterprise/usage-insights), [Codex telemetry](https://learn.chatgpt.com/docs/config-file/config-advanced#observability-and-telemetry).

## 자원·관측 데이터

기존 events·usage_hourly·limits·limit_history는 보존합니다. 추가 테이블은 resource_accounts(불투명 계정 식별·관측 구간), quota_context(한도 적용 범위), resource_items(자동/수동 자원·수정 버전), resource_history(수치 관측)입니다. 반복 초기화가 안전한 추가 테이블 방식이며 기존 사용량을 다시 쓰지 않습니다.

계정 식별자는 해시로 보존하고, 계정·구독 조건 변경 시 이전 구간으로부터 속도를 계산하지 않습니다. 원본 한도 ID·묶음의 의미를 유지하며 공유 크레딧을 모델마다 합산하지 않습니다. 최근 응답에서 빠진 이전 한도를 최신으로 남기지 않습니다. 작업 가능 여부나 서비스 추천을 제공하지 않습니다. 별도 계정 식별이 없는 로컬 수신은 계정 조회와 같은 신뢰 수준으로 승격하지 않습니다.

원본의 초기화·유효 시각만 사용합니다. 잔여 증가·초기화·수집 오류·긴 공백은 관측 구간을 끊습니다. 화면에는 최근 30분 안에서 연속 15분 이상 확인된 실제 감소량만 표시하며 미래 소진 시간을 환산하지 않습니다. 계정 전체의 소비 범위를 입증할 수 없는 로컬 토큰으로 남은 요청 수를 환산하지 않습니다.

하루보다 긴 서비스 공통 창의 현재 관측에는 균등 사용 비교(`baseline`)를 붙입니다. `elapsed_percent`는 `1 − (초기화 시각 − 확인 시각) ÷ 창 길이`, `used_percent`는 `100 − 잔여`이며 둘 다 한 번의 관측에서 나온 값입니다. 관측 사이의 변화나 속도를 쓰지 않으므로 위의 감소량 관측 조건과 무관하고, 미래 시각으로 환산하지 않습니다. 조건은 ‘초기화 전 남은 한도’ 알림과 같으며(현재 값, 계정 확인, 모델별 추가 한도 제외) 조건에 맞지 않으면 `null`입니다.

지출 여유는 보유 잔액이 아닌 사용 조건입니다. 독립 자원 카드에서는 제외하고 같은 계정의 크레딧에 관련 조건을 연결합니다. 활성화 여부와 통화 일치 여부를 분리하며 금액은 단위가 같을 때만 연결합니다. 통화의 원본 소수 단위 또는 확인된 변환만 적용하며, 없는 통화·무제한 조건·만료를 추론하지 않습니다. 초기화권은 실제 사용 전 잔여율에 더하지 않습니다. 수동 기록은 계정/적용 범위·확인 시각·수정 버전과 함께 보존합니다. 독립 API 기록은 구독 경로의 추가 자원이 아닙니다.

## Claude 계정 구분

Claude Code는 계정마다 설정 홈(`CLAUDE_CONFIG_DIR`, 기본 `~/.claude`)을 쓰지만 zerosub처럼 여러 홈이 `projects`를 심볼릭 링크로 공유하면 transcript에는 계정이 남지 않습니다. 계정은 하나의 서비스(route `claude-code`) 안의 하위 차원입니다.

- 계정 키: 각 홈의 `.claude.json` oauthAccount의 accountUuid·organizationUuid 해시(resources의 계정 키와 동일). DB에 이미 식별된 계정이 `claude-code` 경로를 유지하고, 다른 계정은 `claude-code:<키 앞 12자>` 경로입니다. 한도·자원·소스 상태(`claude-oauth:<…>` 등)·구독료는 이 경로별로 저장합니다.
- 홈 탐색: 기본 홈, 설정의 `claude_homes`, `~/.paseo/zerosub/homes/claude-*`(`claude_discover_homes: false`로 끔), 훅이 보고한 사용자 홈 아래의 홈, Windows 홈(transcript 귀속용, 인증값은 읽지 않음). 계정별로 만료되지 않은 로그인을 우선해 조회합니다.
- 기록 탐색은 선택된 홈과 명시적 설정에 한정해 위 홈의 `projects`를 연결하고 실제 경로가 같은 폴더를 중복 등록하지 않습니다. 분리된 테스트/수집 설정에서 프로세스의 실제 사용자 홈을 임의로 추가하지 않습니다.
- Claude telemetry가 요청 ID와 계정/조직 UUID를 함께 제공하면 해시한 요청별 근거를 저장하고 부모와 advisor를 같은 계정에 배정합니다. 같은 시각에 충돌하는 세션 근거만 있으면 미확인으로 남기며, 클라우드의 확정 귀속과 상충하는 telemetry는 거부합니다.
- 요청 귀속: events.account에 계정 경로를 저장하고 usage_hourly(rollup v2)도 계정별로 유지합니다. 근거 시점은 claude_evidence에 보관합니다. 훅(SessionStart·UserPromptSubmit·Stop)과 각 홈의 `sessions/<pid>.json`(프로세스 시작·busy 전환, 수집기 5초 주기 관찰)이 근거입니다. 요청 시각 이전의 가장 최근 근거가 계정을 정합니다. 계정 전환은 새 프로세스로만 일어나고 턴 중간에 옮기지 않으므로, 근거를 남긴 프로세스가 요청을 만든 프로세스입니다.
- 근거가 없을 때: 한 계정만 쓰는 폴더(Windows 등)는 그 계정입니다. 공유 폴더는 두 번째 계정이 연결된 시각(공유 링크 생성 시각, 한 번 기록하면 늦어지지 않음) 전에는 폴더 원래 계정이고, 이후에는 `claude-code:unknown`(계정 미확인)입니다. 훅이 실행되지 않고 프로세스 기록도 남지 않은 실행(실제 사례: Python Agent SDK 실행)은 근거가 하나도 없으므로 같습니다. 클라우드 세션은 요청과 `modelUsage` 누계 모두 읽은 계정으로 바로 배정합니다(누계는 읽은 로그인의 조직 키로 저장). 이전에 transcript(teleport) 경로가 키 없이 저장한 누계는 수집할 때 점검합니다. 같은 누계의 키 있는 복사본이 있으면 지우고, 같은 세션의 키 있는 누계나 클라우드에서 읽은 요청이 한 계정만 가리키면 그 키로 옮기며, 근거가 없으면 원래 계정에 남깁니다. 새 근거가 오면 그 시각 이후 요청만 다시 판정합니다.
- 추가 테이블·열만 사용합니다(claude_accounts, claude_evidence, claude_dirty, events.account). 이전 릴리스로 되돌려도 events·limits를 그대로 읽으며 rollup 버전이 다르면 서로 다시 만듭니다.

기본 홈이 미식별이어도 소유 계정을 아는 단독 폴더는 해당 계정 경로를 사용합니다. 기본 계정 없이 먼저 식별한 키는 `claude_accounts:unbound-keys`로 예약해 한도 조회 전 귀속도 경로를 유지합니다. 나중에 같은 키로 기본 홈에 로그인해도 원래 해시 경로에 사용량·한도·상태줄·설정을 모으며, 아직 경로가 없는 다른 계정은 기본 경로에 연결할 수 있습니다.

`claude_accounts:folder-routes-v1` 보정은 시작 전에 기본 계정이 미확정이고 원본 폴더가 하나로 입증되는 과거 기본 경로 배정만 다시 판정합니다. 클라우드·확정된 별도 계정 귀속은 보존하며, 여러 독립 폴더의 복사본이나 이미 확정된 기본 계정의 과거 기록은 자동 이동하지 않습니다. 계정 경로 변경은 롤업과 조회 revision에도 반영합니다.

## Antigravity 계정 구분

Paseo zerosub 등으로 여러 Google/Antigravity 계정을 함께 쓰면 각 계정이 독립된 홈 디렉터리(`~/.paseo/zerosub/homes/antigravity-*` 또는 설정의 `antigravity_homes`)에 대화 DB와 로그인 메타데이터를 보관합니다. Claude와 마찬가지로 계정은 `antigravity` 서비스 안의 하위 차원입니다.

- 계정 키: 각 홈의 `.gemini/antigravity-cli/antigravity-oauth-token`의 `id_token_email`을 소문자 정규화 후 SHA-256 해시한 불투명 키(없으면 `zerosub/state.json`의 해시 이메일). 이메일·원본 토큰·zerosub 표시 이름은 저장하지 않습니다. 기본 홈에 이미 식별된 계정이 `antigravity` 경로를 유지하고, 추가 계정은 `antigravity:<키 앞 12자>` 경로를 사용합니다(`antigravity_accounts` 테이블, 스키마 v5).
- Paseo 추가 계정 등록: 새 계정은 이메일 기반 키와 로컬 OAuth 파일의 비어 있지 않은 액세스 토큰을 모두 확인한 뒤 등록합니다. 토큰의 존재만 검사하며 유효 기간은 별도 상태로 표시합니다. 등록 전에는 해당 홈의 대화 DB 수집과 원본 대조를 보류합니다. 기존 ID 기반 키는 이미 등록된 계정에만 사용하며, 인증 만료나 홈 삭제로 과거 이력을 지우지 않습니다.
- 홈 탐색 및 귀속: 기본 홈·`homes`·`antigravity_homes`·선택된 홈 아래의 `.paseo/zerosub/homes/antigravity-*`(`antigravity_discover_homes: false`로 끔)를 탐색하며, 분리된 설정에서는 프로세스의 실제 `HOME`을 임의로 탐색하지 않습니다. 각 대화 DB의 요청은 해당 홈의 계정 경로를 `events.account`에 기록해 `usage_hourly`·구독 효율·월간 정산·주간 리포트·시뮬레이터에 반영하며, 일일 원본 대조도 같은 탐색 경로를 검증합니다.
- 한도 수신: 상태줄(`antigravity.json`, 별도 홈은 `antigravity@<홈 태그>.json`)과 구형 데스크톱 앱 RPC(`antigravity-app`) 외에, Paseo zerosub가 갱신한 로컬 `~/.paseo/zerosub/usage.json`을 읽기 전용으로 읽어 계정별 `antigravity-zerosub` 소스로 반영합니다(원본 `fetchedAt` 시각과 오류 상태를 그대로 보존).
- **`agy usage` 대체 조회 (`antigravity-cli`):**
  - **실행 조건:** 수집기 홈에 로그인한 기본 계정 1개만 대상이며(`agy` 1.5.28+), 기본 4개 창 중 하나라도 상태줄·Paseo 캐시로 5분 넘게 갱신되지 않을 때 `agy usage --json`을 실행합니다. 주간 창이 소진(0)된 동안 제공사가 적용하지 않는 5시간 창은 실행 조건에서 제외합니다.
  - **안전 장치 · 파싱:** 자동 업데이트를 끄고 stdin/stderr 없이 45초 제한(초과 시 프로세스 그룹 종료)으로 실행하며, stdout은 임시 파일로 수신합니다. `num_turns != 0`이거나 로그인 계정이 바뀌면 응답을 버리고, `groups[].buckets[]`에서 `id`·`remaining_fraction`·`reset_time`·`disabled`만 사용합니다(`disabled` 창은 `scope.provider_disabled`로 보존).
  - **백오프 · 검증 범위:** 성공 후 4분, 실패 후 1/2/4/8/10분 대기하며, 한 번도 성공한 적 없는 로그인은 3회 연속 실패 후 미제공(6시간 주기)으로 전환합니다. 2026-12-11 CLI 1.5.28·1.5.29 기본 계정(주간 0·5시간 disabled)과 읽기 전용 홈 제한 유닛으로 확인했고, 0~1 사이 잔여 및 풀 버킷은 합성 응답으로 검증했습니다.

로그인이 바뀐 홈에서 과거 DB를 다시 읽을 때 요청별로 처음 확인한 계정을 유지합니다. 처음에 계정을 확인할 수 없었던 요청은 이후 관측으로 채울 수 있습니다. 서로 다른 DB 사본에 계정 근거가 충돌하면 첫 귀속을 보존하고 원본 대조에 충돌 건수를 기록합니다. Paseo의 로컬 계정 ID는 해당 데이터 디렉터리의 캐시에만 연결합니다.

## API·신뢰 경계

요청 인증과 브라우저 저장 범위는 [보안 정책](../SECURITY.md#보호-경계와-저장-데이터)을 참고하세요.

| API | 역할 |
|---|---|
| GET /healthz | loopback TCP 상태 검사 |
| GET /api/usage | 기간·간격·분류·scope 통계. 기본 `sections=all`과 `core`, `insights`, `calendar`를 유지하며 `projects`는 핵심 통계와 프로젝트·세션, `efficiency`는 핵심 통계와 효율 분석을 반환 |
| GET /api/sessions | 선택 범위의 전체 세션 검색. 사용량 응답의 시간대 포함 `start`와 `end_exclusive`, `scope`, 검색어 `q`, 역할 `kind`, 정렬 `sort`와 `dir`, 1부터 시작하는 `page` 사용 |
| GET /api/utilization | `days=7`, `30`, `90` 중 선택. KST 사용일과 계정별 구독 효율·관측된 한도 이력 |
| POST /api/config/general | 화면 자동 갱신 주기·임계값·월 환산 알림을 일괄 검증하고 local.json을 한 번 교체 |
| GET /api/overview | 개요: 오늘·이번 주·최근 30일 합계(사용량 탭과 같은 계산), 상위 모델·프로젝트, 지난달 결산, 관측 사실 |
| GET /api/limits, /api/collection | 한도·자원 관측 / 수집 상태와 저장된 제공사 공개 서비스 상태(`provider_status`: `enabled`·`now`·`stale_after`·제공사별 `state`·구성요소·공지, GET은 조회를 일으키지 않으며 오프라인 사본에 저장하지 않음) |
| GET /api/session, /api/project | 세션 심층 분석(호출 트리·추론 강도/속도·시간대 캐시/컨텍스트)·프로젝트 상세(병합 별칭 포함) |
| POST /api/simulate | 모델 A→B 부분 대체 및 월 구독료 대비 API 종량제 손익 시뮬레이션 |
| GET /api/diagnostics/system, POST /api/diagnostics/backup | DB/WAL 크기·스키마 버전·백업 목록·훅 점검 / 30초 쿨다운 수동 온라인 백업(수집기 실행 시 202 비동기 큐 등록, 단독 실행 시 200 동기 실행) |
| GET /api/reports, /api/notify/log | 저장된 주간 리포트(주마다 그 주의 관측 사실 `facts` 포함)·월간 구독 결산과 이번 주 현황·비밀 제외 알림 결과 |
| GET /api/bootstrap, /api/config | CSRF 초기화·마스킹 설정(`project_aliases`·`raw_projects` 포함) |
| GET /api/config/export, POST /api/config/import | 비밀키·알림 토큰을 제외한 설정·사용자 단가 JSON 내보내기/불러오기 |
| POST /api/refresh | JSON 객체 필수. `{}` 또는 `{"targets":null}`은 전체, `{"targets":["local"]}`은 로컬만 수집합니다. 202 응답의 요청 ID를 collection의 완료 ID와 대조합니다. 본문이 없거나 잘렸거나 객체가 아닌 경우, 또는 알 수 없는 필드가 있으면 400을 반환합니다. |
| POST /api/config/*, /api/notify/test | 허용 설정(`project-aliases` 포함) 저장·알림 시험 |
| POST /api/resources/manual | 수동 자원 생성, 같은 request_id의 재시도 중복 방지 |
| PATCH /api/resources/manual/{id} | revision이 일치할 때 수동 기록 수정 |
| DELETE /api/resources/manual/{id} | revision이 일치할 때 수동 기록 삭제 |

건강 검사 이외 요청은 Gunicorn의 실제 AF_UNIX 연결과 Tailscale 로그인 allowlist를 확인합니다. TCP 헤더 위조는 허용하지 않습니다.
쓰기는 정확한 Origin·JSON·세션 CSRF를 요구합니다. 쿠키는 독립 이름/키와 Secure·HttpOnly·SameSite=Strict를 사용합니다.
Serve는 0700 폴더의 socket으로 연결하며 Funnel을 거부합니다. 공용 reverse proxy로 임의 대체하지 마세요.
정적 자산은 내용 해시로 버전 관리합니다. 서버 no-store와 브라우저 명시적 통계 사본 저장은 별개입니다. [개인정보 범위](../SECURITY.md)를 확인하세요.

설정 API `GET /api/config`의 `subscription_routes`는 지원 서비스·관측 route·등록된 Claude 및 Antigravity 계정·구독료 설정 route를 중복 없이 합친 문자열 배열입니다. 기본 홈 없이 식별된 별도 계정 하나도 포함합니다. 구독료 미설정과 편집 가능한 서비스 목록을 분리하며 기존 저장 API는 유지합니다.

`GET /api/limits`는 한도·resources·quota_policies와 관측 이력을 제공합니다(`?history=0`을 넘기면 `trends`·`decreases`·`events`는 유지하고 `history` 배열만 비워 전송량을 줄입니다). 개요의 `?summary=1`은 현재 관측·이전 값 여부·차단 사유·자원을 유지하고 이력 계산을 생략합니다. `history_days`는 0, `history`·`trends`·`decreases`는 빈 배열, `history_source`·`window`·`events`는 `null`로 보냅니다. 한도 행의 `baseline`은 균등 사용 비교이며 없으면 `null`입니다. 0.4.0부터 planning 응답을 제공하지 않으며 이전 route/model/hours/pace/today_hours/week_hours 쿼리는 무시합니다. GET은 제공사 수집을 강제로 실행하지 않습니다.

`GET /api/usage?period=1h`는 서버 기준 최근 60분을 원본 events에서 집계합니다. 응답의 period, start, end_exclusive로 범위를 확인할 수 있습니다. 선택적인 as_of(Unix 초)는 이 기간에서만 허용하며 과거의 동일 종료 시각으로 상세를 조회하는 데 사용합니다. 미래·비유한 값은 400입니다. 브라우저는 사용량 응답의 종료 시각을 1시간 시뮬레이션의 `as_of`로 전달합니다. 초 단위 종료 시각이 캐시 키에 포함돼 수집이 없더라도 구간이 이동합니다. 다른 기간은 기존 달력 경계와 롤업을 유지합니다.

수동 생성의 필수 필드는 route, kind(usage_credit/api_credit/reset), label, amount, unit, scope, checked입니다. 선택 필드로 model, expires, enabled, spend_remaining, spend_unlimited, auto_reload, linked_id를 받습니다. 확인/만료는 Unix 초 또는 시간대를 포함한 ISO 시각입니다. 새 기록의 request_id는 32자리 소문자 16진수이며 같은 본문·계정 조건의 재시도를 구분합니다. 수정·삭제에는 서버가 반환한 revision이 필요하고 충돌은 409입니다. 자동 관측은 이 API로 수정·삭제하지 않습니다.
