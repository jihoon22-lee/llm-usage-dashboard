"""Portable Chromium smoke regression using disposable synthetic data or optional read-only live origin."""

import argparse
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from browser_support import artifact_directory, fixture_page, watch_csp
from llm_usage.notify import notification_url

parser = argparse.ArgumentParser()
parser.add_argument('--artifacts', type=Path)
parser.add_argument('--origin', help='Explicit HTTPS origin for optional read-only live smoke; never used in CI')
args = parser.parse_args()

if args.origin:
    try:
        parsed = notification_url(args.origin, allow_private=True)
        if parsed.path not in ('', '/') or '?' in args.origin or '#' in args.origin:
            raise ValueError
    except ValueError:
        parser.error('--origin must be a complete HTTPS origin without credentials, path, query or fragment')
    live = args.origin.rstrip('/')
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(service_workers='block', viewport={'width': 1440, 'height': 1000})

        def read_only(route):
            request = route.request
            destination = urlsplit(request.url)
            if (
                request.method != 'GET'
                or destination.scheme != 'https'
                or destination.hostname != parsed.hostname
                or (destination.port or 443) != (parsed.port or 443)
            ):
                route.abort('blockedbyclient')
            else:
                route.continue_()

        page.route('**/*', read_only)
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        watch_csp(page, errors)
        assert page.goto(live + '/').status == 200
        expect(page.locator('#updated')).to_contain_text('마지막 갱신')
        page.locator('#tab-usage').click()
        expect(page.locator('#cards .stat').first).to_be_visible()
        expect(page.locator('#chart svg')).to_be_visible()
        page.set_viewport_size({'width': 390, 'height': 844})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        assert not errors, errors
        browser.close()
    print('Optional live read-only smoke passed; no provider collection or settings writes attempted.')
    raise SystemExit(0)

url = 'https://dashboard.test/'
artifacts = artifact_directory(args.artifacts)
artifacts.mkdir(exist_ok=True)

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(service_workers='block', viewport={'width': 1440, 'height': 1000})
    fixture_page(page)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    watch_csp(page, errors)

    assert page.goto(url).status == 200
    expect(page.locator('#updated')).to_contain_text('마지막 갱신')
    expect(page.locator('section[data-view="overview"]')).to_be_visible()
    assert 'view=' not in page.url, page.url
    assert [b.inner_text() for b in page.locator('#tabs [role=tab]').all()] == ['개요', '한도', '사용량', '리포트']

    # Legacy ?view= URL redirects
    for old, new in (
        ('plan', 'quota'),
        ('analysis', 'usage'),
        ('insights', 'reports'),
        ('sources', 'status'),
        ('status', 'status'),
    ):
        page.goto(url + '?view=' + old)
        if new == 'status':
            expect(page.locator('#tabs [aria-selected="true"]')).to_have_count(0)
        else:
            expect(page.locator(f'#tab-{new}')).to_have_attribute('aria-selected', 'true')
        expect(page.locator(f'#view-{new}')).to_be_visible()
        assert 'view=' + new in page.url, page.url

    # Quota view & dormant fold & simplified 2-step manual resource creation
    page.locator('#tab-quota').click()
    expect(page.locator('#view-quota')).to_be_visible()
    expect(page.locator('#limits .limit-card').first).to_be_visible()
    expect(page.locator('#limits .quota-dormant > summary')).to_contain_text('관측 중단')
    # Even-use comparison: a line and a bar marker on current windows longer than a day only.
    even_use = page.locator('#limits [data-even-use]')
    expect(even_use.first).to_be_visible()
    texts = even_use.all_inner_texts()
    assert all(t.startswith('경과 ') and ' · 사용 ' in t for t in texts), texts
    assert texts == ['경과 43% · 사용 52%'], texts  # the unused 3rd-party weekly window has none
    assert page.locator('#limits [data-even-use-marker]').count() == len(texts), texts

    # Usage view & 4 purposeful sub-tabs
    page.locator('#tab-usage').click()
    expect(page.locator('#view-usage')).to_be_visible()
    expect(page.locator('#cards .stat').first).to_be_visible()
    expect(page.locator('#chart svg')).to_be_visible()
    expect(page.locator('#composition .donut')).to_be_visible()
    expect(page.locator('#ranking svg').first).to_be_visible()
    expect(page.get_by_role('heading', name='모델별 사용량 상세', exact=True)).to_be_visible()
    assert page.locator('#rows tr').count() >= 3

    # Sub-tabs switch cleanly
    page.get_by_role('tab', name='프로젝트 · 세션').click()
    expect(page.get_by_role('heading', name='프로젝트별 사용량 및 월 예산')).to_be_visible()
    page.get_by_role('tab', name='효율 · 패턴 · 시뮬레이터').click()
    expect(page.locator('#simulator-panel')).to_be_visible()
    page.get_by_role('tab', name='Codex 클라우드 · 소비').click()
    expect(page.get_by_role('heading', name='Codex 한도 소비 분석')).to_be_visible()

    # Reports view
    page.locator('#tab-reports').click()
    expect(page.locator('#view-reports')).to_be_visible()
    expect(page.get_by_role('heading', name='최근 26주 활동 달력')).to_be_visible()

    # Diagnostics view
    page.locator('#btn-status').click()
    expect(page.locator('#view-status')).to_be_visible()
    expect(page.locator('#btn-manual-backup')).to_be_visible()

    # Theme one-click toggle
    before_theme = page.evaluate('document.documentElement.dataset.theme')
    page.locator('#btn-theme-toggle').click()
    after_theme = page.evaluate('document.documentElement.dataset.theme')
    assert before_theme != after_theme, (before_theme, after_theme)

    # Mobile viewport zero horizontal overflow across key views
    page.set_viewport_size({'width': 390, 'height': 844})
    for tab_sel in ('#tab-overview', '#tab-quota', '#tab-usage', '#tab-reports', '#btn-status'):
        page.locator(tab_sel).click()
        page.wait_for_timeout(150)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), tab_sel

    assert not errors, errors
    browser.close()
print('React browser smoke passed')
