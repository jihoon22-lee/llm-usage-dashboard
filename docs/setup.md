# 설치와 설정

## 준비와 설치

- **서버** — systemd를 켠 Linux 또는 WSL을 사용합니다. Windows와 macOS에는 서버를 직접 설치할 수 없습니다.
- **도구** — Git, Python 3.11 이상, [uv 0.12.23](https://docs.astral.sh/uv/getting-started/installation/), Node.js 24와 npm이 필요합니다.
- **경로** — 설치 경로, 홈, 데이터 경로에는 영문자와 숫자, 밑줄, 마침표, 슬래시, 하이픈만 사용하세요.
- **접속** — Tailscale에서 HTTPS와 Serve를 준비하고 `tailscale status`로 개인 계정 로그인을 확인하세요. 태그가 지정된 기기로는 개인 계정을 초기화할 수 없습니다. HTTPS 9444와 로컬 8766을 사용하며 기존 Funnel이나 다른 프록시와 충돌하면 설치가 중단됩니다.

### 처음 설치하기

서비스를 실행할 일반 사용자로 [빠른 시작의 설치 명령](../README.md#빠른-시작)을 실행하세요. Windows 기록도 읽으려면 `init` 또는 `init --rescan`을 실행할 때 [Windows 홈](#windows와-상태줄)을 지정하세요.

태그로 복제한 뒤 업데이트용 로컬 `main`을 만듭니다. Git 기반 서비스 설치와 업데이트에는 전체 저장소가 필요합니다. Release의 wheel과 소스 배포본은 CLI와 웹 런타임용입니다.

의존성을 준비한 뒤 `.venv/bin/llm-usage doctor --preflight`를 실행하세요. 설정 파일이 없어도 Python·uv·Node.js·설치 도구, systemd, 홈과 현재 경로, 여유 공간, 로컬 8766, Tailscale 로그인과 Serve 9444 충돌을 읽기 전용으로 점검합니다. `--json`으로 같은 항목을 확인할 수 있습니다. 기존 서비스가 있으면 8766 바인딩 검사는 생략합니다. HTTPS 사용 승인이나 관리 권한까지 확인해 주지는 않습니다.

`init`은 설정을 만들고 `collect --once`는 로컬 기록과 로그인된 계정의 한도를 조회합니다.
설치기는 관리자 권한으로 systemd와 Serve를 설정합니다. 화면 빌드와 서비스 실행은 지정한 일반 사용자 권한으로 진행합니다. `--owner`를 생략하면 일반 사용자인 `SUDO_USER`를 사용합니다. root에서 직접 실행할 때는 소유자를 명시하세요.

### 접속 확인

설치기가 출력한 HTTPS 주소를 같은 Tailscale 네트워크에서 엽니다. **진단**에서 마지막 수집 시각과 도구별 상태를 확인하세요.

```bash
.venv/bin/llm-usage doctor
curl --fail http://127.0.0.1:8766/healthz
```

웹이 열려도 한도가 비어 있다면 [문제 해결](operations.md#문제-해결)을 참고하세요.
처음에는 설치한 저장소에서 서비스가 실행됩니다. 코드와 의존성을 버전별로 관리하려면 [릴리스 환경으로 전환](operations.md#릴리스-환경으로-전환)하세요.

다음 설정은 필요한 도구에만 적용하세요.

### 수집원 다시 찾기

도구를 나중에 설치했다면 서비스 소유자로 `.venv/bin/llm-usage init --rescan`을 실행하세요. 기존 홈에서 Codex 기록·보관함, Claude Code 프로젝트, OpenCode·Devin의 로컬 DB를 다시 찾습니다. 기록 파일이 없는 도구는 한 번 사용한 뒤 다시 실행하세요. 기존에 등록한 원본과 사용자 설정을 유지하고, 같은 실제 경로를 중복 등록하지 않습니다. 설정에 없던 Windows 홈은 직접 선택해야 합니다.

```bash
.venv/bin/llm-usage init --rescan --windows-home /mnt/c/Users/Example
```

새 항목이 추가되면 수집기를 재시작한 뒤 **진단**에서 로컬 기록을 확인합니다. 이 명령은 상태줄과 훅을 설치하거나 계정 인증 정보를 바꾸지 않습니다.

## Windows와 상태줄

Windows 홈은 자동 탐색하지 않습니다. 선택한 프로필의 WSL 절대 경로를 명시하며 여러 홈은 인수를 반복합니다.

```bash
.venv/bin/llm-usage init --windows-home /mnt/c/Users/Example
.venv/bin/llm-usage install-hooks
.venv/bin/llm-usage install-hooks --windows-home /mnt/c/Users/Example
```

다른 드라이브도 `wslpath`로 변환 가능해야 합니다. Windows 상태줄은 Windows의 `python` 명령이 필요합니다.
기존 config가 있으면 기본 init은 덮어쓰지 않습니다. 새 경로는 [수집원 다시 찾기](#수집원-다시-찾기)로 추가하고, 경로를 제거할 때는 원본 설정을 비공개 백업한 뒤 homes·sources·status_inboxes를 검토하세요.
Windows 상태줄 쓰기는 init의 선택과 별도로 매 실행 명시해야 합니다. Linux 홈은 기본 연결 대상입니다.
상태줄은 기존 stdin/stdout/종료값을 유지하는 래퍼이며 기존 `.claude/settings.json`, `.gemini/antigravity-cli/settings.json`을 같은 위치의 `settings.json.llm-usage-backup-*`로 백업합니다.
원복은 도구 종료 후 올바른 백업의 statusLine을 복구합니다. 이후 다른 설정 변경이 있었다면 파일 전체를 덮어쓰지 마세요.
TUI가 아닌 앱·headless·원격 worker에서는 상태줄이 실행되지 않을 수 있습니다. 계정/앱 한도 조회와 구분합니다.

설정에 `statusline_summary: true`를 두면 수집기가 수집할 때마다 각 `status_inboxes` 폴더에 `summary.txt`(`brief` 한 줄)와 `limits-snapshot.v1.json`(`llm-usage limits --snapshot`과 같은 고정 형식, [CLI](usage.md#cli))을 원자적으로 씁니다. 두 파일은 수집기가 상태줄 이벤트로 읽는 파일(`<경로>.json`, `<경로>@<12자리 해시>.json`)과 이름이 달라 수집되지 않으며, 쓰지 못하는 폴더는 건너뜁니다.

`install-hooks`는 Linux 홈의 `.claude/settings.json`에 Claude 계정 구분 훅(SessionStart·UserPromptSubmit·Stop)도 추가합니다. 기존 훅은 유지하고 같은 백업을 남기며, 다시 실행해도 중복 추가하지 않습니다. zerosub 관리 홈처럼 이 설정 파일을 공유하는 홈도 같은 훅을 실행합니다. 훅은 세션 ID·시각·해시된 계정·설정 홈 경로만 상태 수신함의 `claude-accounts.db`에 기록하고 아무것도 출력하지 않습니다. 훅은 Claude Code 프로세스가 시작될 때 적용되므로 이미 실행 중인 세션은 프로세스 기록으로만 구분합니다. 상태줄 래퍼도 다시 복사되어 기본 홈이 아닌 홈의 상태줄을 `claude-code@<홈 태그>.json`에 따로 남깁니다. 이 파일을 읽지 못하면 그 파일이 마지막으로 알려 준 계정의 상태줄 오류로 표시하고, 한 번도 읽지 못한 파일은 어느 계정에도 붙이지 않습니다.

## 개인 설정

| 위치 | 내용 |
|---|---|
| `~/.config/llm-usage/config.json` | 신원·서명키·DB·원본 경로 |
| DB 폴더의 `local.json` | 웹 구독료·예산·알림·표시 설정 |
| DB 폴더의 `pricing.json` | 웹에서 수정한 단가 |
| `~/.local/share/llm-usage/usage.db` | 기본 통계 DB |

CLI/직접 웹 실행은 LLM_USAGE_CONFIG로 기본 설정 경로를 바꿀 수 있습니다. 시스템 설치기는 owner의 기본 config 경로를 사용합니다.
웹 수정 키는 local.json이 기본 설정을 덮어씁니다. 단가 우선순위는 내장 → config pricing → config 폴더 pricing.json → DB 폴더 pricing.json입니다.
웹 쓰기는 systemd 쓰기 허용 데이터 폴더에 저장합니다. [비밀·백업 취급](../SECURITY.md)을 따르세요.
사용하지 않는 제공사 경로는 추가할 필요가 없습니다. 인증 발급·갱신은 원래 도구에서 수행합니다.

Claude 추가 자원 조회는 선택한 인증 홈의 `.claude/.credentials.json`과 같은 홈의 `.claude.json`에 있는 기본 계정·조직 정보를 사용합니다. 기본 도구에서 로그인한 뒤 수집 상태를 확인하세요. 인증 파일을 비표준 경로로 지정했다면 기본 config의 `claude_account_file`에 해당 기본 계정 메타데이터 파일의 절대 경로를 별도로 지정할 수 있습니다. 파일 내용·인증값을 대시보드 설정이나 공개 로그에 붙이지 않습니다.

Claude 초기화권 조회에는 설치된 Claude Code의 CLI 버전과 클라이언트 헤더가 필요합니다. 기본 PATH 또는 `~/.local/bin/claude`에서 버전을 확인하며 로그인 세션을 새로 시작하거나 인증을 갱신하지 않습니다. 조회 경로 제한 응답은 보유 0회로 표시하지 않습니다.

Codex 활동·한도 소비 수집은 기존 CLI의 `CODEX_HOME/auth.json`(환경 변수가 없으면 `~/.codex/auth.json`)을 읽습니다. 기본 설정의 `codex_auth`로 이미 승인된 다른 인증 파일을 지정할 수 있습니다. 로그인·인증 갱신은 원래 Codex에서 수행하며 별도 API 키나 브라우저 상시 실행은 필요하지 않습니다. 이 추가 경로만 중지하려면 기본 설정의 `codex_activity_enabled`를 `false`로 지정합니다.

Antigravity 한도의 `agy usage` 대체 조회는 기본으로 켜져 있으며, 수집기 홈에 Antigravity CLI 로그인이 있고 `agy` 1.5.28 이상이 수집기의 PATH(`~/.local/bin` 포함)에 있을 때 상태줄·Paseo 캐시의 값이 5분 넘게 갱신되지 않으면 실행됩니다. 다른 위치의 실행 파일은 기본 설정의 `antigravity_binary`에 절대 경로로 지정하고, 끄려면 `antigravity_cli_quota`를 `false`로 지정합니다. 로그인·인증 갱신은 원래 `agy`에서 수행합니다. 실행 조건과 확인한 범위는 [아키텍처](architecture.md#antigravity-계정-구분)에 있습니다.

제공사 공개 서비스 상태(status.claude.com, status.openai.com) 조회는 기본으로 켜져 있습니다. 기본 설정의 `provider_status`를 `false`로 지정하면 조회를 멈추고 저장된 값을 지우며, 진단에는 꺼져 있다고 표시합니다. 설정 화면의 토글과 설정 내보내기에는 포함하지 않습니다. 보내는 내용은 [보안 문서](../SECURITY.md)에 있습니다.

Codex·Claude 크레딧/초기화권은 원본이 제공하는 범위만 자동 조회합니다. API 전용 크레딧이나 자동 수신되지 않는 자원은 한도 탭의 수동 기록으로 보완합니다. 한도 감소량은 충분한 연속 관측이 있을 때만 표시하며, 자세한 조건은 [화면 안내](usage.md)를 따릅니다.

## 제거

```bash
sudo systemctl disable --now llm-usage.service
sudo systemctl stop llm-usage-collector.service
sudo tailscale serve --https=9444 off
```

9444가 이 앱의 설정인지 먼저 확인하세요. 이 앱의 두 systemd 유닛과 `/etc/sudoers.d/llm-usage`만 검토해 제거하고 daemon-reload를 실행합니다.
상태줄 원복 후 checkout을 제거합니다. 설정·통계·복구 백업은 자동 삭제하지 않습니다. Resource Guard를 선택 설치했다면 해당 등록도 해제합니다.
