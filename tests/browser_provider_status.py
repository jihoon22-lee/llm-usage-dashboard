"""Providers' status block and quota badge with synthetic /api/collection payloads."""

import time

from playwright.sync_api import expect, sync_playwright

from browser_support import fixture_json, fixture_page, watch_csp

URL = 'https://dashboard.test/'
NOW = time.time()


def entry(route, indicator='none', components=None, error=None, last_success=NOW - 60, incidents=None):
    names = (
        ['Claude Code', 'Claude API (api.anthropic.com)', 'claude.ai']
        if route == 'claude-code'
        else [
            'Codex in ChatGPT Desktop',
            'Responses',
            'Login',
        ]
    )
    return dict(
        route=route,
        provider='anthropic' if route == 'claude-code' else 'openai',
        page='status.example',
        state='normal',
        checked=NOW - 60,
        last_success=last_success,
        error=error,
        indicator=indicator,
        description='All Systems Operational' if indicator == 'none' else 'Partial System Outage',
        components=components or [dict(name=n, status='operational') for n in names],
        other=[],
        incidents=incidents if route == 'claude-code' else None,
    )


SCENARIOS = {
    'normal': dict(enabled=True, providers=[entry('claude-code', incidents=[]), entry('codex')]),
    'degraded': dict(
        enabled=True,
        providers=[
            entry(
                'claude-code',
                indicator='minor',
                components=[
                    dict(name='Claude Code', status='degraded_performance'),
                    dict(name='Claude API (api.anthropic.com)', status='operational'),
                    dict(name='claude.ai', status=None),
                ],
                incidents=[
                    dict(name='Elevated errors on Claude Code', status='investigating', impact='minor', updated_at=None)
                ],
            ),
            entry('codex'),
        ],
    ),
    'unknown': dict(
        enabled=True,
        providers=[entry('claude-code', error='HTTP 503', incidents=[]), entry('codex', last_success=NOW - 3600)],
    ),
    'disabled': dict(enabled=False, providers=[]),
}


def collection(name):
    def handle(route):
        body = fixture_json(route.request)
        body['provider_status'] = dict(SCENARIOS[name], now=time.time(), stale_after=900)
        route.fulfill(json=body)

    return handle


with sync_playwright() as p:
    browser = p.chromium.launch()
    errors = []
    for viewport in ({'width': 1440, 'height': 960}, {'width': 390, 'height': 844}):
        page = browser.new_page(service_workers='block', viewport=viewport)
        fixture_page(page)
        page.on('pageerror', lambda e: errors.append(str(e)))
        watch_csp(page, errors)
        for name in SCENARIOS:
            page.unroute('**/api/collection')
            page.route('**/api/collection', collection(name))
            assert page.goto(URL + '?view=status').status == 200
            block = page.locator('#provider-status')
            expect(block).to_be_visible()
            claude = block.locator('[data-provider="claude-code"]')
            codex = block.locator('[data-provider="codex"]')
            if name == 'normal':
                expect(claude).to_have_attribute('data-state', 'normal')
                expect(claude).to_contain_text('정상')
                expect(codex).to_have_attribute('data-state', 'normal')
            elif name == 'degraded':
                expect(claude).to_have_attribute('data-state', 'degraded')
                expect(claude).to_contain_text('일부 저하')
                expect(claude).to_contain_text('Claude Code 성능 저하')
                expect(claude).to_contain_text('Elevated errors on Claude Code')
                expect(claude).to_contain_text('claude.ai 미제공')
                expect(codex).to_have_attribute('data-state', 'normal')
            elif name == 'unknown':
                expect(claude).to_have_attribute('data-state', 'unknown')
                expect(claude).to_contain_text('상태 미확인')
                expect(claude).to_contain_text('HTTP 503')
                expect(codex).to_have_attribute('data-state', 'unknown')
                expect(block).not_to_contain_text('정상')
                expect(block.locator('.badge-ok')).to_have_count(0)
            else:
                expect(block).to_contain_text('꺼져 있음')
                expect(claude).to_have_count(0)
            overflow = page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
            assert overflow <= 0, (viewport, name, overflow)

            page.goto(URL + '?view=quota')
            card = page.locator('.limit-card[data-route="claude-code"]')
            expect(card).to_be_visible()
            if name == 'degraded':
                expect(card.locator('.provider-notice')).to_have_text('제공사 성능 저하 공지')
            else:
                expect(card.locator('.provider-notice')).to_have_count(0)
            expect(page.locator('.limit-card[data-route="codex"] .provider-notice')).to_have_count(0)
            expect(page.locator('.limit-card[data-route="antigravity"] .provider-notice')).to_have_count(0)
        page.close()
    assert not errors, errors
    browser.close()
print('Provider status browser check passed')
