"""Exercise the actual worker with blocked writes, a full cache and a network outage."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright

WORKER = (Path(__file__).resolve().parents[1] / 'llm_usage/web/sw.js').read_text()
ASSET = '/assets/fixture-12345678.js'
# Hold the writes until both the HTML and script reach the page. A worker
# waiting for cache.put() before responding would deadlock on this barrier.
STORAGE = """
const put = Cache.prototype.put;
let release;
const gate = new Promise(resolve => { release = resolve; });
self.addEventListener('message', event => { if (event.data === 'release') release(); });
Cache.prototype.put = async function (key, value) {
  if (value.headers.get('X-Full')) throw new DOMException('Full', 'QuotaExceededError');
  await gate;
  return put.call(this, key, value);
};
"""


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path == '/sw.js':
            mime, body = 'text/javascript', STORAGE + WORKER
        elif self.path == ASSET:
            mime, body = 'text/javascript', 'window.loaded = true;'
        elif self.path in ('/', '/?full'):
            title = 'new' if self.path == '/?full' else 'old'
            mime, body = 'text/html', f'<title>{title}</title><script src="{ASSET}"></script>'
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Cache-Control', 'no-store')
        if self.path == '/?full':
            self.send_header('X-Full', '1')
        self.end_headers()
        self.wfile.write(body.encode())


def exercise(page, url):
    page.goto(url)
    page.evaluate("""async () => {
        await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller)
          await new Promise(resolve => { navigator.serviceWorker.oncontrollerchange = resolve; });
    }""")
    page.reload(timeout=10000)
    assert page.evaluate('window.loaded')
    page.evaluate(
        """async asset => {
          navigator.serviceWorker.controller.postMessage('release');
          const cache = await caches.open('llm-usage-v2');
          for(let i = 0; i < 100; i++) {
            if (await cache.match('/') && await cache.match(asset)) return;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          throw Error('Offline copies missing');
        }""",
        ASSET,
    )
    page.goto(url + '?full')
    assert page.title() == 'new'
    page.context.set_offline(True)
    page.goto(url)
    assert page.title() == 'old' and page.evaluate('window.loaded')


if __name__ == '__main__':
    with ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as server, sync_playwright() as pw:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            browser = pw.chromium.launch()
            exercise(browser.new_page(), f'http://127.0.0.1:{server.server_port}/')
            browser.close()
        finally:
            server.shutdown()
            worker.join()
    print('Service worker cache and offline fallback checks passed')
