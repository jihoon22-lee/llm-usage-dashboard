"""Lab timings for a disposable dashboard. No external origin or personal data."""

import argparse
import gzip
import json
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
from browser_support import fixture_client, fixture_response, ORIGIN
from performance import stats

READY = {
    'overview': '#view-overview article',
    'quota': '#limits .limit-card',
    'usage': '#chart svg',
    'reports': '#view-reports h2',
    'status': '#btn-manual-backup',
}


def measure(browser, width):
    page = browser.new_page(viewport={'width': width, 'height': 900}, service_workers='block')
    page.add_init_script("""window.lab = {lcp: null, cls: 0, longestEvent: null};
    new PerformanceObserver(list => {
        for (const e of list.getEntries()) window.lab.lcp = e.startTime;
    }).observe({type:'largest-contentful-paint',buffered:true});
    new PerformanceObserver(list => {
        for (const e of list.getEntries()) if(!e.hadRecentInput) window.lab.cls += e.value;
    }).observe({type:'layout-shift',buffered:true});
    new PerformanceObserver(list => {
        for (const e of list.getEntries()) if(e.interactionId) window.lab.longestEvent = Math.max(window.lab.longestEvent || 0, e.duration);
    }).observe({type:'event',durationThreshold:16,buffered:true});""")
    weights = {}

    def handle(route):
        req = route.request
        with fixture_response(req) as response:
            assert response.status_code < 400
            raw = response.get_data()
            path = urlsplit(req.url).path
            weights[path] = (
                len(gzip.compress(raw, compresslevel=6, mtime=0)) if not path.endswith(('.woff2', '.png')) else len(raw)
            )
            route.fulfill(
                status=response.status_code,
                body=raw,
                headers={k: v for k, v in response.headers.items() if k.lower() != 'content-length'},
            )

    page.route('**/*', handle)
    durations = {}
    try:
        for name, selector in READY.items():
            if name == 'overview':
                page.goto(ORIGIN + '/')
                start = 0
            else:
                start = page.evaluate('performance.now()')
                page.locator('#btn-status' if name == 'status' else '#tab-' + name).click()
            page.locator(selector).first.wait_for()
            end = page.evaluate(
                'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(performance.now()))))'
            )
            durations[name] = end - start
            if name == 'overview':
                initial = sum(weights.values())
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (width, name)
        return durations, initial, page.evaluate('window.lab')
    finally:
        page.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--runs', type=int, default=3)
    parser.add_argument('--widths', nargs='+', type=int, default=[390, 1440])
    args = parser.parse_args()
    fixture_client()
    with sync_playwright() as p:
        browser = p.chromium.launch()
        metrics = {}
        for width in args.widths:
            samples = [measure(browser, width) for _ in range(args.runs)]
            metrics[width] = dict(
                initial_estimated_gzip_bytes=max(s[1] for s in samples),
                screens_ms={name: stats([s[0][name] for s in samples]) for name in READY},
                lab=[s[2] for s in samples],
            )
        browser.close()
    print(json.dumps(metrics, indent=2))
