# LLM Usage Dashboard

[![Release](https://img.shields.io/github/v/release/jihoon22-lee/llm-usage-dashboard)](https://github.com/jihoon22-lee/llm-usage-dashboard/releases/latest)
[![CI](https://github.com/jihoon22-lee/llm-usage-dashboard/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jihoon22-lee/llm-usage-dashboard/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**여러 AI 코딩 도구의 남은 한도와 토큰 사용량을 한 화면에서 확인하세요.**

내 Linux 또는 WSL 환경에서 실행하고, 개인 Tailscale 계정으로 접속합니다.
PC와 휴대폰에서 같은 대시보드를 볼 수 있습니다.

A self-hosted dashboard for AI coding quotas, credits, and token usage. Korean UI and docs.

[빠른 시작](#빠른-시작) · [사용법](docs/usage.md) · [업데이트](docs/operations.md#업데이트) · [변경 기록](CHANGELOG.md)

![합성 데이터 예시 — 오늘과 이번 주 사용량, 구독별 잔여 한도, 최근 30일 추이](docs/assets/dashboard.png)

## 무엇을 볼 수 있나요?

- **구독 한도** — 다음 초기화까지 남은 시간과 계정별 잔여량을 확인합니다.
- **사용량 분석** — 토큰 사용량이 늘어난 날을 골라 모델, 프로젝트, 세션별로 살펴봅니다. [데이터 근거 확인](docs/usage.md#데이터-근거-확인)에서 차트와 총계가 다른 이유, 비용에서 빠진 토큰과 마지막 원본 대조 상태를 확인합니다.
- **비용 비교** — 같은 사용량을 공개 API 단가로 환산해 월 구독료와 비교합니다.
- **리포트** — 최근 7·30·90일의 구독별 사용일과 한도 소진을 확인하고, 주간 내역과 월별 결산을 Markdown으로 복사합니다.
- **알림** — 브라우저에서 만료 임박 알림을 받거나 외부 채널로 일일 요약을 받습니다.

## 지원 도구

| 도구 | 토큰 기록 | 구독 한도 | 자동 조회 자원 |
| --- | --- | --- | --- |
| Codex | 로컬·계정 합계 | 지원 | 크레딧·초기화권 |
| Claude Code | 로컬·클라우드 | 지원 | 선불 잔액·초기화권 |
| Antigravity | CLI·앱 | 지원 | — |
| OpenCode Go | 로컬 | 실수신 미확인 | — |
| Devin CLI | 로컬 | 지원 | — |
| Aside | 구독 요청 | 원래 구독에 포함 | — |

계정과 실행 환경에 따라 받을 수 있는 값이 다릅니다.
[도구별 수집 경로와 확인 범위](docs/architecture.md#수집과-검증-수준)를 참고하세요.

## 빠른 시작

systemd가 동작하는 Linux 또는 WSL에 Git, Python 3.11 이상, uv 0.12.23, Node.js 24를 준비하세요.
개인 계정으로 Tailscale에 로그인하고 HTTPS와 Serve를 활성화합니다.

```bash
git clone --branch v0.17.0 https://github.com/jihoon22-lee/llm-usage-dashboard.git
cd llm-usage-dashboard
git switch -c main
uv sync --locked --no-dev
.venv/bin/llm-usage doctor --preflight
.venv/bin/llm-usage init
.venv/bin/llm-usage collect --once
sudo ./install.sh --owner "$USER"
```

설치기가 출력한 HTTPS 주소를 같은 Tailscale 네트워크에서 여세요.
**진단**에서 수집기의 마지막 실행 시각과 도구별 수집 상태를 확인할 수 있습니다.
나중에 설치한 도구는 [수집원 다시 찾기](docs/setup.md#수집원-다시-찾기)로 추가하세요. 최신 백업은 [시험 복원](docs/operations.md#백업복구)으로 점검할 수 있습니다.

설치 경로와 홈에는 영문자, 숫자, 밑줄, 마침표, 슬래시, 하이픈만 사용하세요.
Windows 기록을 읽거나 상태줄을 연결하려면 [설치 안내](docs/setup.md)를 따르세요.

## 알아두세요

- 개요에서 첫 수집을 기다리는 동안과 일부 기록이 누락된 동안에는 수집 안내를 확인하세요. **개요 편집**과 **저장한 조건**은 브라우저별로 관리합니다.
- 개요에서 한도 요약과 사용량 통계를 따로 불러옵니다. [수동 갱신](docs/usage.md#설정-편집조회-실패csv)을 접수해도 이전 수집이 진행 중이면 결과 반영까지 시간이 걸릴 수 있습니다.
- 환산액은 실제 청구액과 다릅니다. 구독 차감률에서 토큰 수를 추정하지 않습니다.
- 이번 달에 종료한 구독을 정산에 포함하려면 [구독 설정](docs/usage.md#구독-종료)에서 월 구독료를 남겨 두세요. 비운 금액은 자동으로 복구되지 않습니다.
- 원본이 삭제된 과거 기록은 그대로 보관합니다. 새로 수집할 기록이나 확인할 수 없는 이력이 있으면 [원본 대조](docs/collection-reconciliation.md#원본-대조와-과거-재처리)는 부분 확인으로 표시합니다.
- 초기화 시각이 지나도 새 값이 올 때까지 잔여량을 복원하지 않습니다. 오래된 값, 수집 실패, 미제공은 구분해 표시합니다.
- Codex 클라우드·리뷰는 작업별 토큰을 제공하지 않습니다. Devin Cloud와 최신 Antigravity 앱의 직접 한도 조회는 지원하지 않습니다.
- 일부 연동은 도구 내부 형식에 의존합니다. 제공사 공식 제품이 아니며 크레딧 구매나 초기화권 사용을 대신하지 않습니다.
- 통계 DB에 인증키와 대화 본문을 저장하지 않습니다. 프로젝트명과 세션 ID는 남으므로 실제 DB와 화면을 공개하지 마세요.

## 더 알아보기

- [설치와 선택 설정](docs/setup.md) · [화면과 CLI](docs/usage.md)
- [업데이트·백업·복구](docs/operations.md) · [보안과 개인정보](SECURITY.md)
- [구조와 API](docs/architecture.md) · [사용량 대조와 집계 기준](docs/collection-reconciliation.md)
- [기여 안내](CONTRIBUTING.md) · [MIT 라이선스](LICENSE)
