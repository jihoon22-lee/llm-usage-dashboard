"""Personal workflows at phone and desktop widths, using the isolated Flask fixture."""

from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from browser_support import fixture_page, watch_csp

URL = 'https://dashboard.test/'


def fits(page):
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (page.url, page.viewport_size)


def overview(page):
    calls = []
    page.on('request', lambda request: calls.append(request.url))
    page.route('**/api/limits*', lambda r: r.fulfill(status=503, json={'error': 'fixture quota unavailable'}), times=1)
    page.goto(URL)
    expect(page.locator('#view-overview article').first).to_be_visible()
    expect(page.locator('#updated')).to_be_visible()
    page.get_by_role('button', name='한도 다시 조회').click()
    expect(page.get_by_text('실시간 구독 한도 요약')).to_be_visible()
    assert calls.count(URL + 'api/overview') == 1
    assert [u for u in calls if '/api/limits' in u] == [URL + 'api/limits?summary=1'] * 2
    with page.expect_response(URL + 'api/limits') as full:
        page.get_by_role('button', name='한도 상세 보기').click()
    assert full.value.json()['history_days'] == 1
    expect(page.locator('#view-quota #limits')).to_be_visible()
    page.locator('#tab-overview').click()
    expect(page.locator('#view-overview article').first).to_be_visible()
    page.get_by_text('개요 편집', exact=True).click()
    page.get_by_role('button', name='이번 주 위로').click()
    page.get_by_role('checkbox', name='최근 30일', exact=True).uncheck()
    for width in [320, 390, 768, 1024, 1440, 1920]:
        page.set_viewport_size(dict(width=width, height=900))
        fits(page)
        expect(page.locator('#updated')).to_be_visible()
    page.reload()
    expect(page.locator('#view-overview article').first).to_contain_text('이번 주')
    expect(page.get_by_role('button', name='최근 30일 사용량 상세')).to_have_count(0)
    page.get_by_role('button', name='이번 주 사용량 상세').click()
    expect(page.locator('#cards')).to_be_visible()
    assert 'period=custom' in page.url


def filters(page):
    calls = []
    page.on('request', lambda request: calls.append(request.url))
    page.goto(URL + '?view=usage')
    expect(page.locator('#cards')).to_be_visible()
    assert not any('/api/reports' in url or '/api/sessions?' in url for url in calls)
    assert any('sections=core' in url for url in calls)
    page.get_by_text('저장한 조건', exact=False).click()
    page.get_by_label('조회 조건 이름').fill('매주 확인')
    page.get_by_role('button', name='현재 조건 저장').click()
    page.get_by_label('기본 기간', exact=True).select_option('30d')
    page.goto(URL + '?view=usage')
    expect(page.locator('#cards')).to_be_visible()
    assert 'period=30d' in page.url
    page.get_by_text('저장한 조건', exact=False).click()
    page.get_by_role('button', name='매주 확인', exact=True).click()
    expect(page.locator('#cards')).to_contain_text('요청당 평균 1.33K')
    page.get_by_role('button', name='매주 확인 삭제').click()
    page.get_by_role('tab', name='프로젝트 · 세션').click()
    expect(page.get_by_label('세션 역할')).to_be_visible()
    assert any('sections=projects' in url for url in calls)
    assert not any('/api/reports' in url for url in calls)
    page.get_by_role('tab', name='효율 · 패턴 · 시뮬레이터').click()
    page.get_by_label('증감 분석 기준').select_option('project')
    expect(page.get_by_role('heading', name='전기 대비 증감 기여 프로젝트')).to_be_visible()
    assert any('sections=efficiency' in url for url in calls)
    assert not any('sections=all' in url for url in calls)
    for width in [320, 390, 768, 1024, 1440, 1920]:
        page.set_viewport_size(dict(width=width, height=900))
        fits(page)


def reports(page):
    calls = []
    page.on('request', lambda request: calls.append(request.url))
    page.route('**/api/reports', lambda r: r.fulfill(status=503, json={'error': 'fixture weekly unavailable'}), times=1)
    page.goto(URL + '?view=reports')
    expect(page.get_by_text('최근 26주 활동 달력')).to_be_visible()
    page.get_by_role('button', name='리포트 다시 조회').click()
    expect(page.get_by_role('button', name='리포트 다시 조회')).to_have_count(0)
    assert sum('sections=calendar' in url for url in calls) == 1
    assert not any('/api/utilization' in url for url in calls)
    page.get_by_text('구독 활용 분석', exact=False).click()
    expect(page.get_by_text('기록이 있는 날').first).to_be_visible()
    with page.expect_response('**/api/utilization?days=90') as selected:
        page.get_by_role('button', name='90일', exact=True).click()
    assert selected.value.ok
    expect(page.locator('#view-reports')).to_contain_text('/ 90일')
    for width in [320, 390, 768, 1024, 1440, 1920]:
        page.set_viewport_size(dict(width=width, height=900))
        fits(page)


def settings(page):
    page.set_viewport_size(dict(width=390, height=844))
    page.locator('#btn-settings').click()
    dialog = page.locator('#settings-dialog')
    refresh = dialog.get_by_label('자동 갱신 주기 (초)')
    refresh.fill('180')

    def decline(d):
        d.dismiss()

    page.on('dialog', decline)
    page.keyboard.press('Escape')
    expect(dialog).to_be_visible()
    dialog.get_by_role('button', name='모델 단가', exact=True).click()
    expect(refresh).to_have_value('180')
    page.remove_listener('dialog', decline)
    writes = []
    page.on('request', lambda request: writes.append(request.url) if request.method == 'POST' else None)
    dialog.get_by_role('button', name='일반 설정 저장').click()
    expect(dialog.get_by_text('월 환산 알림 설정을 저장했습니다.', exact=False)).to_be_visible()
    assert [urlsplit(url).path for url in writes if '/api/config/' in url] == ['/api/config/general']
    page.keyboard.press('Escape')
    expect(dialog).not_to_be_visible()


with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(service_workers='block', viewport={'width': 320, 'height': 840})
    fixture_page(page)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    watch_csp(page, errors)
    overview(page)
    filters(page)
    reports(page)
    settings(page)
    assert not errors, errors
    browser.close()
print('Personal dashboard workflows passed')
