"""A render error in one view (an unexpected API shape) shows a message in that view; the
header, the other views and the retry keep working, at desktop and mobile widths."""

from playwright.sync_api import expect, sync_playwright

from browser_support import fixture_json, fixture_page, watch_csp

URL = 'https://dashboard.test/'


def broken_overview(route):
    payload = fixture_json(route.request)
    payload['models'] = None  # the overview reads models.length
    route.fulfill(json=payload)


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

        assert not errors, errors
        page.close()
    browser.close()
print('React render-error resilience check passed')
