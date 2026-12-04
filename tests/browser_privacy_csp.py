"""Verify strict CSP (zero inline style/script violations) and offline cache privacy invariants."""

from playwright.sync_api import expect, sync_playwright

from browser_support import fixture_page, watch_csp

URL = 'https://dashboard.test/'

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(service_workers='block', viewport={'width': 1440, 'height': 900})
    fixture_page(page)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    watch_csp(page, errors)

    assert page.goto(URL).status == 200
    expect(page.locator('#view-overview')).to_be_visible()

    # Visit every view & open settings/shortcuts in both light & dark modes
    for mode in ('first', 'toggled'):
        for sel in ('#tab-overview', '#tab-quota', '#tab-usage', '#tab-reports', '#btn-status'):
            page.locator(sel).click()
            page.wait_for_timeout(120)
        page.locator('#btn-settings').click()
        expect(page.locator('#settings-dialog')).to_be_visible()
        page.keyboard.press('Escape')
        if mode == 'first':
            page.locator('#btn-theme-toggle').click()

    # Verify zero <style> tags were injected into the DOM
    style_tags = page.evaluate('document.querySelectorAll("style").length')
    assert style_tags == 0, f'Expected 0 inline <style> tags under strict CSP, got {style_tags}'

    # Verify offline cache never stores config/bootstrap/diagnostics
    cached_urls = page.evaluate(
        """async () => {
            if (!('caches' in window)) return [];
            const cache = await caches.open('llm-usage-data-v1');
            const keys = await cache.keys();
            return keys.map(k => new URL(k.url).pathname);
        }"""
    )
    allowed = {'/api/usage', '/api/overview', '/api/limits', '/api/reports', '/api/session', '/api/project'}
    for path in cached_urls:
        assert path in allowed, f'Non-statistics endpoint leaked to offline cache: {path}'

    # An overview copy remains labelled after the live limits response. Switching
    # to the live quota view drops the indicator even though the old copy is kept.
    page.route('**/api/overview', lambda route: route.abort())
    page.locator('#tab-overview').click()
    expect(page.locator('#updated')).to_contain_text('오프라인 사본')
    page.locator('#tab-quota').click()
    expect(page.locator('#updated')).not_to_contain_text('오프라인 사본')

    assert not errors, errors
    browser.close()
print('React privacy & strict CSP check passed')
