"""End-to-end Playwright verification of the 5 new features in the React dashboard."""

from playwright.sync_api import expect, sync_playwright

from browser_support import fixture_json, fixture_page, watch_csp

URL = 'https://dashboard.test/'

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(service_workers='block', viewport={'width': 1440, 'height': 960})
    fixture_page(page)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    watch_csp(page, errors)

    assert page.goto(URL).status == 200
    expect(page.locator('#view-overview')).to_be_visible()
    expect(page.get_by_text('Gemini 48.0%')).to_be_visible()
    expect(page.get_by_text('3P 100.0%')).to_be_visible()

    # 1. Session deep analysis drawer
    page.locator('#tab-usage').click()
    page.get_by_role('tab', name='프로젝트 · 세션').click()
    expect(page.get_by_role('heading', name='상위 세션 (심층 분석)')).to_be_visible()
    page.locator('button.mono').first.click()
    expect(page.get_by_role('heading', name='세션 심층 분석')).to_be_visible()
    expect(page.get_by_role('heading', name='호출 트리 (메인 · 서브 에이전트 · Advisor)')).to_be_visible()
    expect(page.get_by_role('heading', name='시간대별 캐시 적중률 · 평균 컨텍스트')).to_be_visible()
    page.keyboard.press('Escape')

    # 2. Cost & Subscription Simulator
    page.get_by_role('tab', name='효율 · 패턴 · 시뮬레이터').click()
    expect(page.locator('#simulator-panel')).to_be_visible()
    page.get_by_role('button', name='대체 규칙 추가').click()
    expect(page.get_by_text('현재 월 환산 API 비용')).to_be_visible()
    expect(page.get_by_text('대체 후 월 환산 API 비용')).to_be_visible()

    # 3. Reset grant expiry visibility + 24h expiring alert + Antigravity family grouping + manual resource 2-step modal
    page.locator('#tab-quota').click()
    expect(page.get_by_text('24시간 이내 만료 예정 자원')).to_be_visible()
    expect(page.get_by_text('Gemini 48.0% · 3P 100.0%')).to_be_visible()
    expect(page.get_by_text('미사용 (사용 시 초기화 시작)').first).to_be_visible()
    expect(page.get_by_text('Codex 초기화권').first).to_be_visible()
    expect(page.get_by_text('보유 초기화권 상세 (2건)')).to_be_visible()
    expect(page.get_by_text('가장 빠른 만료').first).to_be_visible()
    page.locator('#btn-add-resource').click()
    page.get_by_placeholder('예: 프로모션 크레딧').fill('E2E 테스트 크레딧')
    page.get_by_placeholder('50').fill('25')
    page.get_by_role('button', name='저장', exact=True).click()
    expect(page.get_by_text('E2E 테스트 크레딧')).to_be_visible()

    # 4. Diagnostics operational controls (DB/WAL, manual backup, selective refresh)
    page.locator('#btn-status').click()
    expect(page.get_by_text('스키마 v')).to_be_visible()
    page.locator('#btn-manual-backup').click()
    expect(page.get_by_text('백업 완료:')).to_be_visible()
    page.locator('#selective-refresh-target').select_option('local')
    expect(page.locator('#view-status td').get_by_text('원본 대조', exact=True)).to_be_visible()
    page.route('**/api/collection', lambda r: r.fulfill(json={'completed_id': 100}))
    with page.expect_response('**/api/refresh'):
        page.locator('#btn-selective-refresh').click()
    with page.expect_response('**/api/refresh'):
        page.keyboard.press('r')
    expect(page.locator('#btn-selective-refresh')).to_be_enabled()

    # 5. Settings categorized tabs: Project aliases + JSON export/import
    page.route('**/api/config', lambda r: r.fulfill(status=503, json={'error': 'fixture read failed'}), times=1)
    page.locator('#btn-settings').click()
    expect(page.locator('#settings-dialog')).to_be_visible()
    page.get_by_role('button', name='구독 · 예산 · 별칭').click()
    expect(page.get_by_role('button', name='설정 다시 불러오기')).to_be_visible()
    expect(page.get_by_role('button', name='구독 · 계정 설정 저장')).to_have_count(0)
    page.get_by_role('button', name='설정 다시 불러오기').click()
    page.get_by_role('button', name='구독 · 예산 · 별칭').click()
    expect(page.locator('#project-aliases-section')).to_be_visible()
    page.get_by_text('기록된 구독료 변경 이력', exact=False).click()
    expect(page.locator('#settings-dialog details')).to_contain_text('2026.01.01 09:00까지 $19')
    page.get_by_role('button', name='별칭 추가').click()
    page.get_by_placeholder('원본 폴더명').last.fill('fixture-project')
    page.get_by_placeholder('통합 프로젝트명').last.fill('Unified Project')
    page.get_by_role('button', name='별칭 저장').click()
    expect(page.get_by_text('프로젝트 별칭을 저장했습니다.')).to_be_visible()

    page.get_by_role('button', name='모델 단가', exact=True).click()
    page.get_by_placeholder('모델명', exact=True).fill('review-new')
    page.get_by_placeholder('입력', exact=True).fill('7')
    page.get_by_role('button', name='저장', exact=True).click()
    expect(page.get_by_text('새 모델은 입력·출력 단가를 모두 입력하세요.')).to_be_visible()
    page.get_by_placeholder('모델명', exact=True).fill('gpt-test')
    with page.expect_response('**/api/config/pricing') as saved:
        page.get_by_role('button', name='저장', exact=True).click()
    assert saved.value.ok and 'output' not in saved.value.request.post_data_json
    expect(page.get_by_text('모델 단가를 저장했습니다.')).to_be_visible()

    # Export/import tab
    page.get_by_role('button', name='백업 · 복원').click()
    expect(page.locator('#btn-export-config')).to_be_visible()
    page.locator('#import-config-textarea').fill('{"format":"llm-usage-config-v1","settings":{"refresh_seconds":180}}')
    page.locator('#btn-import-config').click()
    expect(page.get_by_text('설정·단가 JSON을 가져왔습니다.')).to_be_visible()
    page.keyboard.press('Escape')

    # Verify merged alias shows up in Overview
    page.locator('#tab-overview').click()
    expect(page.get_by_text('Unified Project')).to_be_visible()

    def limits_after_partial_collection(route):
        payload = fixture_json(route.request)
        for row in payload['limits']:
            if row['route'] == 'antigravity' and row['bucket'].startswith('3p'):
                row.update(omitted_latest=True, status='unavailable')
            if row['route'] == 'codex':
                row.update(status='error', remaining=82, scope={'role': 'common'}, previous_account=False)
        route.fulfill(json=payload)

    page.route('**/api/limits*', limits_after_partial_collection)
    page.reload()
    summary = page.locator('#view-overview button.card-subtle')
    expect(summary.filter(has_text='Antigravity')).to_contain_text('48.0%')
    expect(summary.filter(has_text='Antigravity')).not_to_contain_text('3P')
    expect(summary.filter(has_text='Codex')).to_contain_text('수집 실패')
    page.locator('#tab-quota').click()
    codex = page.locator('.limit-card[data-route="codex"]')
    expect(codex).not_to_contain_text('현재 가용')
    expect(codex).to_contain_text('수집 실패')

    page.goto(URL + '?view=usage&scope=route:antigravity')
    expect(page.locator('#rows tr').first).to_be_visible()
    page.locator('#tab-reports').click()
    cells = page.locator('svg[aria-label="최근 26주 활동 달력"] rect title')
    expect(cells.last).to_be_attached()
    from_scope = cells.all_text_contents()
    page.goto(URL + '?view=reports')
    expect(cells.last).to_be_attached()
    assert from_scope == cells.all_text_contents()

    # End the synthetic subscription whose reset grant is still marked usable by the provider.
    page.unroute('**/api/limits*', limits_after_partial_collection)
    page.locator('#btn-settings').click()
    dialog = page.locator('#settings-dialog')
    dialog.get_by_role('button', name='구독 · 예산 · 별칭').click()
    dialog.get_by_text('OpenAI / Codex', exact=True).first.locator('..').get_by_role('checkbox').check()
    with page.expect_response('**/api/config/subscription-prices') as saved:
        dialog.get_by_role('button', name='구독 · 계정 설정 저장').click()
    assert saved.value.ok
    page.goto(URL + '?view=quota')
    reference = page.locator('#view-quota details').filter(has_text='Codex 초기화권')
    reference.locator('summary').click()
    expect(reference.get_by_text('구독 종료', exact=True).first).to_be_visible()
    expect(reference).not_to_contain_text('지금 사용 가능')
    expect(page.get_by_text('24시간 이내 만료 예정 자원')).to_have_count(0)
    page.locator('#tab-usage').click()
    page.get_by_role('tab', name='효율 · 패턴 · 시뮬레이터').click()
    simulator = page.locator('#simulator-panel')
    expect(simulator.locator('tr').filter(has_text='OpenAI / Codex')).to_contain_text('구독 종료')
    expect(simulator).to_contain_text('활성 월 구독료 비교에서 제외')
    page.set_viewport_size({'width': 390, 'height': 844})
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')

    assert not errors, errors
    browser.close()
print('React features E2E passed')
