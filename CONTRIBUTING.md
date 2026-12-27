# 개발과 기여

[구조](docs/architecture.md)와 [보안](SECURITY.md)을 먼저 확인하세요. 실제 계정·DB 없이 합성 테스트로 기여할 수 있습니다.
uv 0.12.23과 Node.js 24를 준비하세요. 운영 가상환경을 사용하지 말고 별도 checkout과 독립 .venv에서 개발합니다.

```bash
uv sync --locked
.venv/bin/python -m playwright install chromium
.venv/bin/python -m unittest discover -s tests -q
.venv/bin/ruff check . && .venv/bin/ruff format --check .
node --check llm_usage/web/sw.js
(cd frontend && npm ci --no-audit --no-fund && npm run lint && npm run typecheck && npm test && npm run build)
PYTHONPATH=. .venv/bin/python tests/browser_ci.py
```

CI는 Python에 Ruff, 프런트엔드에 ESLint와 TypeScript 검사를 실행합니다. Linux 브라우저 라이브러리가 없으면 playwright install --with-deps chromium이 필요합니다.
Python 파일의 배치는 ruff 포매터가 정합니다(`ruff format .`). 개발 그룹 없이 만든 환경에서는 `uvx ruff@0.17.5`로 같은 검사를 실행합니다. 전체 포맷 커밋은 `.git-blame-ignore-revs`에 있어 `git blame --ignore-revs-file .git-blame-ignore-revs`로 건너뜁니다.
기본 브라우저 검사는 임시 DB·합성 응답·예제 origin을 사용합니다. 실제 레이아웃·CSP·모바일 검사와 실제 계정 인증은 다릅니다.
`tests/browser_ci.py`는 위에서 빌드한 화면을 실제 Flask API와 합성 DB로 띄워 `browser_contract.py`(Flask 응답의 필수 필드·타입·null 허용 여부와 TypeScript 호환성), `browser_smoke.py`(화면 전환·이전 주소·모바일 가로 넘침), `browser_features_e2e.py`(세션 분석·시뮬레이터·수동 자원 기록·진단·설정), `browser_privacy_csp.py`(엄격 CSP·오프라인 사본 범위), `browser_resilience.py`(렌더링·조회 실패 복구, CSV와 수동 갱신 결과, 1440/390px), `browser_provider_status.py`(제공사 상태)를 차례로 실행합니다. 제공사 읽기와 초기화권 소비·구매 검증을 혼동하지 않습니다. 공개 fixture에는 실제 잔액·계정 식별자·인증정보를 넣지 않습니다.
`browser_smoke.py --origin https://dashboard.example.ts.net:9444`는 본인의 사설 사이트를 명시하는 운영 검사이며 공개 CI에서 실행하지 않습니다.
### 문서와 화면 예시

문서 변경은 `python3 scripts/check_public.py`와 `git diff --check`로 확인하고 바뀐 제목으로 연결되는 링크도 열어 봅니다.
화면 예시는 빌드 후 `tests/browser_support.py`의 `fixture_page`로 합성 데이터를 띄워 촬영합니다. 실제 계정이나 운영 DB 화면은 사용하지 않습니다. 스크린샷은 CI에서 자동 갱신되지 않습니다.

## 변경과 릴리스

작업 브랜치에서 변경·회귀 검증 후 PR을 엽니다. ci-required 성공 후 merge commit으로 병합하고 로컬 main을 동기화합니다.
첫 root push만 bootstrap 예외입니다. 실패 검사를 숨기거나 보호를 우회하지 않습니다. 에이전트는 [AGENTS.md](AGENTS.md)를 따릅니다.
날짜별 작업 기록 문서는 두지 않습니다. 변경 이유는 커밋 메시지, 검증 결과는 PR 본문에 적고, 계속 유효한 내용은 [변경 기록](CHANGELOG.md)의 `미출시` 구획과 용도별 문서(README, docs)에 반영합니다. 개인 주소·경로·로그는 넣지 않습니다.
태그는 공개 main에 포함되고 패키지 버전과 같아야 합니다. 검증한 동일 산출물을 게시하고 게시 job은 재빌드하지 않습니다.
공개 태그·파일은 덮어쓰지 않습니다. wheel은 런타임이고 시스템 서비스 설치에는 Git checkout이 필요합니다.
웹 자산을 추가하면 `scripts/check_package.py`의 명시적 자산 목록도 갱신하고 wheel·소스 배포본과 설치된 환경에서 실제로 제공되는지 확인합니다.
버전은 pyproject.toml과 uv.lock의 프로젝트 항목을 함께 갱신하고 CHANGELOG·설치/업데이트 안내를 맞춥니다. 버전 PR이 병합되고 필수 CI가 성공한 main 커밋에 일치하는 `vX.Y.Z` 태그를 만듭니다.
태그 push는 Release 워크플로를 실행합니다. 태그/버전/main 포함 검사와 전체 검사를 통과한 wheel·소스 배포본·release-manifest.json·SHA256SUMS를 같은 artifact ID에서 가져와 초안에 업로드하고, 다시 다운로드해 검증한 뒤 게시합니다. 로컬 재빌드 파일로 교체하지 않습니다. 게시 후 내려받은 파일도 manifest·SHA256SUMS와 대조하고 릴리스 노트에 변경 사항·업데이트 주의사항·CI 출처를 남깁니다.
운영 자동 배포·PyPI는 별도 범위입니다. 실제 수신과 fixture 성공을 구분해 기록합니다.

의존성은 pyproject.toml과 uv.lock으로 관리하며 uv 0.12.23을 사용합니다. `uv lock --upgrade-package NAME`으로 의도한 패키지만 갱신하고 lock diff를 검토합니다. `uv sync --locked`는 lock 일치 여부를 검사하며 불필요한 패키지를 제거하므로 운영 환경에서 실행하지 않습니다. 최소 버전 검사에서 별도 override를 적용한 뒤에는 `uv run --no-sync`로 자동 동기화를 막습니다. wheel 호환 검사만 독립된 표준 pip 설치를 유지합니다.

## 합성 성능 검사

`tests/performance.py`는 임시 SQLite에 1년치 사용량과 30일치 한도 이력을 만듭니다. 설치 설정이나 제공사 인증을 사용하지 않습니다.
Python CI의 축소 검사는 합계와 동시 요청을 확인합니다. 아래 정밀 검사는 4 vCPU, 메모리 8GB, 로컬 SSD의 Linux와 WSL2에서 같은 조건으로 변경 전후를 비교합니다.

```bash
TMPDIR=/var/tmp .venv/bin/python tests/performance.py --events 10000 --sessions 5000
TMPDIR=/var/tmp .venv/bin/python tests/performance.py --events 100000 --sessions 50000
TMPDIR=/var/tmp .venv/bin/python tests/performance.py --events 1000000 --sessions 50000 --projects 100 --runs 30 --ingest --check
.venv/bin/python tests/browser_performance.py --runs 3 --widths 320 390 768 1024 1440 1920
```

최초 조회는 새 앱 캐시, 반복 조회는 같은 조건, 갱신 직후는 요청 하나를 추가한 뒤 측정합니다. p95는 가까운 상위 순위를 사용합니다.
동시 요청은 4개 응답 중 가장 늦은 시간을 기준으로 합니다. `--check`는 JSON의 지연 목표 초과 시 실패합니다.
`--ingest`는 Codex와 Claude 합성 원본 1,000개에 10만 요청을 기록하고 증분·복사본 재수집과 독립 원본 대조를 실행합니다.
CPU·최대 RSS는 시험 프로세스 전체이며 서비스 메모리는 별도로 측정합니다. 브라우저 검사는 빌드한 화면의 로컬 표시 시간과 압축 전송량 추정치, 레이아웃 이동 합과 관측된 긴 입력 이벤트를 제공합니다. 실제 네트워크와 사용자의 Core Web Vitals는 별도 관측이 필요합니다.
