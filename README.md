# LLM Usage Dashboard

개인 LLM 도구의 **구독 한도 · 초기화권 · 크레딧**과 **토큰 사용량 · 정가 환산 비용**을 한곳에서 확인하는 자체 호스팅 대시보드입니다.
Linux/WSL에서 웹과 수집기를 독립 프로세스로 실행하며, 사설 Tailscale 소유자 계정으로만 접근합니다(Resource Guard 불필요).

> Self-hosted dashboard for personal LLM quotas, credits, and token usage. Linux/WSL, private Tailscale access, local-first collection. Korean UI and docs. Independent project; not an official provider product.

현재 릴리스: **[v0.16.8](https://github.com/jihoon22-lee/llm-usage-dashboard/releases/tag/v0.16.8)** · [변경 기록](CHANGELOG.md) · [설치 안내](docs/setup.md) · [운영 문서](docs/operations.md)

![합성 데이터로 본 개요 화면](docs/assets/dashboard.png)

<sub>개인 데이터가 포함되지 않은 합성 데이터 예시입니다.</sub>

---

## 주요 기능

| 영역 | 제공 기능 |
|---|---|
| **개요** | 24시간 내 만료 임박 자원 배너 · 오늘/이번 주/최근 30일 KPI 스파크라인 · 실시간 구독 한도 요약 · 최근 30일 서비스별 일간 추이 · 상위 모델/프로젝트 · 이번 달 구독 효율 · 클릭 가능한 관측 사실 |
| **한도 · 자원** | 서비스별 잔여 한도 링 · 초기화 카운트다운 · 균등 사용 비교 · 24시간 변화 이력 · 다중 Claude/Antigravity 계정 묶음 · 보유 크레딧/초기화권(개별 만료일 포함) · 2단계 수동 자원 기록 |
| **사용량 분석** | 4개 하위 탭(**추이 · 모델** / **프로젝트 · 세션** / **효율 · 패턴 · 시뮬레이터** / 조건부 **Codex 클라우드 · 소비**), 세션 호출 트리(`main`/`sub`/`advisor`)·추론 강도·캐시 적중률 분석, 프로젝트 별칭 비파괴 병합, 모델 A→B 비용 시뮬레이터, CSV 내보내기 |
| **리포트** | 최근 26주 활동 달력 · 주간 사용/한도 활용 리포트 · 월간 구독 정산 및 효율 비교 · 원클릭 Markdown 복사 |
| **진단 · 설정** | DB/WAL/백업 상태 및 30초 쿨다운 수동 온라인 백업 · 대상별 선택 갱신 · `llm-usage doctor` CLI · Claude/Codex 공개 서비스 상태(`provider_status`) · Light/Dark/System × 4종 강조색 · 모델 단가 편집 · 알림(ntfy/Webhook/Telegram) · 비밀 제외 JSON 내보내기/불러오기 |
| **성능 · 보안** | 로컬 번들 가변 폰트(외부 CDN 없음, 엄격 CSP) · `zstd`/`gzip` 응답 압축 · 병렬 한도 조회 · 스트리밍/재수집/Windows·WSL 사본 중복 제거 · 허용된 통계 경로만 저장하는 오프라인 사본 |

---

## 지원 도구

| 도구 | 토큰 원본 | 한도 · 자원 경로 | 주요 제약 |
|---|---|---|---|
| **Codex** | 로컬 JSONL(`.jsonl.zst` 포함), App Server 계정 일별 합계 | CLI App Server 한도 · 크레딧 · 초기화권, 클라우드/리뷰 소비율(%) | 계정 일별 범위는 KST 09:00–다음 날 09:00. 날짜 미배분량과 로컬 미기록 차이는 별도 표시하며 소비율을 토큰으로 환산하지 않음 |
| **Claude Code** | 로컬 JSONL(부모 · `advisor` · 캐시 TTL), 클라우드 transcript/events/`modelUsage` | 기존 OAuth · 상태줄, 선불 잔액 · 지출 조건 · 초기화권 | 다중 계정은 훅(`llm-usage install-hooks`)·프로세스·telemetry 근거로 귀속. 내부 OAuth/세션 API의 장기 호환성은 보장하지 않음 |
| **Antigravity** | CLI/앱 대화 SQLite (기본 + Paseo zerosub 홈) | 상태줄 · Paseo zerosub 캐시 · `agy usage` 대체 조회 · 구형 WSL 앱 RPC | 2.34.0+ standalone/hub 서버는 앱 RPC 미지원(상태줄·zerosub 캐시·대화 DB 유지). `agy usage`는 수집기 홈 기본 계정 1개만 지원(`agy` 1.5.28+) |
| **OpenCode Go** | 로컬 SQLite | 계정 usage 경로 | 구독 계정의 실제 한도 수신 미검증 |
| **Devin CLI** | 로컬 SQLite | 기존 CLI 계정 경로 | 내부 API 의존, Cloud 세션 미지원 |
| **Aside** | 세션 JSONL(`.aside`) | 없음(사용한 Codex/Claude 구독 한도에 포함) | ChatGPT(Codex)·Claude 구독 요청만 수집, 비공개 형식 |

> Windows는 선택한 프로필의 **기록 수집 대상**으로 지원합니다. Windows/macOS 네이티브 서버 설치는 지원하지 않습니다.

---

## 빠른 시작

### 요구 사항

- **OS · 런타임:** systemd가 동작하는 Linux/WSL, Python 3.11+, [uv 0.12.23](https://docs.astral.sh/uv/getting-started/installation/), Node 24(프런트엔드 빌드용), Git
- **네트워크:** 로그인된 Tailscale과 HTTPS Serve 환경 (Funnel 공개 미지원)
- **경로 제약:** 설치 경로·사용자 홈에는 ASCII 영문자·숫자·`_ . / -`만 허용 ([설치 안내](docs/setup.md))

### 설치 명령 (`v0.16.8`)

```bash
git clone --branch v0.16.8 https://github.com/jihoon22-lee/llm-usage-dashboard.git
cd llm-usage-dashboard
git switch -c main
uv sync --locked --no-dev
.venv/bin/llm-usage init
.venv/bin/llm-usage collect --once
sudo ./install.sh --owner "$USER"
```

- 태그 clone은 detached HEAD이므로 `git switch -c main`으로 설치·업데이트용 로컬 `main`을 만듭니다.
- 설치기가 출력하는 개인 Tailscale HTTPS 주소로 접속합니다. Windows 기록·상태줄·Claude 훅 연결은 [설치 안내](docs/setup.md)에서 명시적으로 선택합니다.
- Git checkout이 서비스 설치·업데이트의 공식 경로입니다. GitHub Release의 wheel/sdist는 CLI·웹 런타임 배포본이며 `SHA256SUMS`와 `release-manifest.json`으로 무결성을 검증할 수 있습니다.

---

## 데이터 원칙 및 알려진 제약

- **미확인 · 오래된 값 비보간:** 수집 실패, 미제공, 오래된 값(`stale`)을 0이나 100% 정상으로 채우지 않으며, 초기화 시각이 지났다는 이유로 잔여량을 임의 복원하지 않습니다.
- **비용 환산 기준:** 비용은 공개 API 기본 단가로 환산한 추정치이며 장문·시간대·속도 할증은 반영하지 않습니다. 구독 한도 차감과 별도 크레딧 규정은 [API 환산액과 구독 사용량](docs/usage.md#api-환산액과-구독-사용량)을 따릅니다.
- **토큰 · 캐시 · 추론 분리:** 캐시 생성(5분/1시간 TTL)과 추론(`reasoning`)은 별도 보존하되 합계에 중복 추가하지 않습니다.
- **자원 비합산 · 읽기 전용:** 크레딧·지출 한도·초기화권·클라우드 전용 프로모션은 서로 합산하지 않으며, 초기화권 사용·크레딧 구매·자동 충전 변경 같은 쓰기 작업은 수행하지 않습니다.
- **다중 계정 및 원본 대조:** 근거 없는 Claude 요청은 `계정 미확인`으로 분리하며([Claude 계정 구분](docs/architecture.md#claude-계정-구분)), 일일 원본 대조와 클라우드 누계 보완 규칙은 [클라우드 사용량 대조와 telemetry](docs/collection-reconciliation.md)에 정리되어 있습니다.
- **Codex 클라우드·리뷰 한계:** 작업 목록과 한도 소비율(%)만 조회 가능하며 작업별 원본 토큰은 미제공입니다([실계정 조회 확인 범위](docs/architecture.md#codex-클라우드리뷰-조회로-확인한-범위)).
- **개인정보 주의:** 인증키와 대화 본문은 저장하지 않지만, 세션 ID·프로젝트명·사용 시각도 민감 정보일 수 있으므로 실제 DB·화면·원본 로그를 공개 이슈에 올리지 마세요.

---

## 문서 안내

| 문서 | 다루는 내용 |
|---|---|
| [설치와 설정](docs/setup.md) | 사전 준비, Tailscale/systemd 설치, Windows·상태줄·훅 연결 |
| [화면과 CLI](docs/usage.md) | 탭별 화면 해석, 한도/자원/리포트 규칙, CLI(`usage`, `limits`, `doctor`, `brief`) |
| [구조 · API · 데이터 의미](docs/architecture.md) | 프로세스 아키텍처, 모델 단가표, Claude/Antigravity 계정 구분, API 명세 |
| [클라우드 대조와 telemetry](docs/collection-reconciliation.md) | KST 합계 경계, 클라우드 누계 대조, 원본 대조, 선택적 로컬 OTLP 수신기 |
| [운영 · 업데이트 · 복구](docs/operations.md) | 릴리스 환경 배포(`deploy.py`), `doctor` 점검, 백업/롤백, 버전별 업그레이드 안내 |
| [기여 안내](CONTRIBUTING.md) · [보안 정책](SECURITY.md) · [변경 기록](CHANGELOG.md) | 개발/테스트 검증 절차, 개인정보/보안 범위, 릴리스 이력 |

[MIT 라이선스](LICENSE)를 따릅니다.
