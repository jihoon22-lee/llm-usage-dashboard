"""A render error in one view (an unexpected API shape) shows a message in that view; the
header, the other views and the retry keep working, at desktop and mobile widths."""

import csv

from playwright.sync_api import expect, sync_playwright

from browser_support import fixture_json, fixture_page, watch_csp

URL = 'https://dashboard.test/'


def broken_overview(route):
    payload = fixture_json(route.request)
    payload['models'] = None  # the overview reads models.length
    route.fulfill(json=payload)


def check_usage_recovery(page):
    pending = []
    refreshes = []
    page.on('request', lambda req: refreshes.append(req.method) if '/api/refresh' in req.url else None)
    page.route('**/api/usage?period=7d*', lambda route: pending.append(route), times=1)
    with page.expect_request('**/api/usage?period=7d*'):
        page.goto(URL + '?view=usage&sub=codex')
    export = page.get_by_role('button', name='CSV', exact=True)
    expect(export).to_be_disabled()
    assert 'sub=codex' in page.url
    route = pending.pop()
    data = fixture_json(route.request)
    route.fulfill(json=data)
    expect(page.get_by_role('heading', name='Codex 한도 소비 분석')).to_be_visible()
    page.get_by_role('tab', name='추이 · 모델').click()
    expect(page.locator('#cards')).to_contain_text('요청당 평균 1.33K')
    gap = data['reconciliation']['unallocated_tokens']
    assert gap > 0
    expect(page.locator('#view-usage')).to_contain_text(f'차트 미배분 {gap:,} 토큰')
    with page.expect_download() as download:
        export.click()
    with download.value.path().open(encoding='utf-8-sig', newline='') as file:
        rows = list(csv.DictReader(file))
    assert sum(int(row['합계']) for row in rows) == data['totals']['total_tokens']
    unpriced = sum(int(row['미산정 토큰']) for row in rows)
    assert unpriced == data['totals']['unpriced']
    assert all(int(row['합계 미산정 토큰']) == unpriced for row in rows)
    residual = next(row for row in rows if int(row['미분류 토큰']))
    assert all(not residual[k] for k in ('일반입력', '캐시읽기', '출력', '캐시생성', '비용(USD)', '1M당비용(USD)'))

    page.route(
        '**/api/usage?period=30d*', lambda route: route.fulfill(status=503, json={'error': '조회 오류'}), times=1
    )
    page.locator('[data-period="30d"]').click()
    alert = page.locator('#view-usage').get_by_role('alert')
    expect(alert).to_contain_text('조회 오류')
    expect(export).to_be_disabled()
    expect(page.locator('#rows tr')).to_have_count(0)
    alert.get_by_role('button', name='다시 조회').click()
    expect(export).to_be_enabled()
    expect(page.locator('#cards')).to_contain_text('요청 수90')
    with page.expect_download() as retry:
        export.click()
    assert '30d' in retry.value.suggested_filename
    with retry.value.path().open(encoding='utf-8-sig', newline='') as file:
        assert sum(int(row['요청수']) for row in csv.DictReader(file)) == 90
    assert not refreshes
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')


def check_refresh_outcome(page):
    requests = []
    polls = []

    def accept(route):
        requests.append(route.request.method)
        route.fulfill(status=202, json=dict(accepted=True, request_id=12))

    def progress(route):
        polls.append(route.request.method)
        state = 'pending' if len(polls) == 1 else 'failed'
        route.fulfill(
            json=dict(
                completed_id=12,
                follow_up=dict(request_id=12, status=state, started=12, finished=None if state == 'pending' else 13),
            )
        )

    page.route('**/api/refresh', accept)
    page.route('**/api/collection', progress)
    button = page.locator('#refresh')
    button.click()
    expect(button).to_be_disabled()
    expect(page.get_by_role('status').filter(has_text='후속 조회 중')).to_be_visible()
    expect(page.get_by_role('status').filter(has_text='후속 조회 실패')).to_be_visible()
    expect(button).to_be_enabled()
    assert requests == ['POST']
    assert polls == ['GET', 'GET']
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')


def check_evidence(page):
    with page.expect_response('**/api/usage?period=7d*') as served:
        page.goto(URL + '?view=usage&period=7d&cumulative=1')
    data = served.value.json()
    base = data['evidence']['recorded_tokens']
    added = data['reconciliation']['supplemental_tokens']
    assert base + added == data['totals']['total_tokens']
    disclosure = page.get_by_role('button', name='데이터 근거 확인')
    disclosure.focus()
    page.keyboard.press('Enter')
    panel = page.get_by_role('region', name='데이터 근거')
    expect(panel).to_be_visible()
    expect(panel).to_contain_text(f'상세 기록 {base:,} + 제공사 보완 {added:,} = {base + added:,} 토큰')
    expect(panel).to_contain_text('마지막 누계')
    expect(panel).to_contain_text(f"차트 미배분{data['reconciliation']['unallocated_tokens']:,}")
    expect(panel).to_contain_text(f"미산정 합계{data['totals']['unpriced']:,}")
    expect(panel.get_by_role('alert')).to_have_count(0)
    for private in ('fixture-session', 'fixture-codex-acct', 'fixture-project'):
        expect(panel).not_to_contain_text(private)
    for title in ('캐시 절감 · 적중률', '정가 환산 비용', '요청 수'):
        button = page.locator('#cards').get_by_role('button', name=title)
        button.focus()
        page.keyboard.press('Space')
        expect(panel.get_by_role('heading', name=title + ' 계산 근거')).to_be_visible()
        expect(button).to_have_attribute('aria-expanded', 'true')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    panel.get_by_role('button', name='진단 열기').focus()
    page.keyboard.press('Escape')
    expect(panel).not_to_be_visible()
    expect(button).to_be_focused()
    disclosure.click()
    panel.get_by_role('button', name='모델 단가 보기').click()
    dialog = page.locator('#settings-dialog')
    expect(dialog.get_by_placeholder('모델명', exact=True)).to_be_visible()
    dialog.get_by_role('button', name='닫기').click()
    panel.get_by_role('button', name='진단 열기').click()
    expect(page.locator('#view-status')).to_be_visible()


with sync_playwright() as p:
    browser = p.chromium.launch()
    for viewport in ({'width': 1440, 'height': 900}, {'width': 390, 'height': 844}):
        page = browser.new_page(service_workers='block', viewport=viewport)
        fixture_page(page)
        errors = []
        # A caught render error is logged, never thrown to the page.
        page.on('pageerror', lambda e: errors.append(str(e)))
        watch_csp(page, errors)

        page.route('**/api/overview', broken_overview)
        assert page.goto(URL).status == 200
        alert = page.get_by_role('alert').filter(has_text='개요 화면을 표시하지 못했습니다.')
        expect(alert).to_be_visible()
        expect(page.locator('#tabs')).to_be_visible()

        # Another tab works and the message goes with the view it belonged to.
        page.locator('#tab-quota').click()
        expect(page.locator('#view-quota')).to_be_visible()
        expect(alert).to_have_count(0)

        # Back on the failing view, a retry fetches again and shows the view once the data is fine.
        page.locator('#tab-overview').click()
        expect(alert).to_be_visible()
        page.unroute('**/api/overview', broken_overview)
        alert.get_by_role('button', name='다시 시도').click()
        expect(page.locator('#view-overview')).to_be_visible()
        expect(alert).to_have_count(0)

        check_usage_recovery(page)
        check_refresh_outcome(page)
        check_evidence(page)
        assert not errors, errors
        page.close()
    browser.close()
print('React render-error resilience check passed')
