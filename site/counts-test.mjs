import test from 'node:test';
import assert from 'node:assert/strict';
import { startCounts } from './assets/counts.js';
import { pkg } from './ui.mjs';

// Simulate document lifecycle changes without contacting a production service.
function fixture(path, { navigator = {}, dnt, hidden = false, prerender = false, reply } = {}) {
  const requests = [];
  const root = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    visibilityState: hidden ? 'hidden' : 'visible', prerendering: prerender,
    querySelector: selector => selector === '[data-pg-root]' ? root : null,
  });
  const location = new URL(path, pkg.homepage);
  startCounts({ document, location, navigator, doNotTrack: dnt, fetch(url, options) {
    requests.push({ url, ...options });
    return reply?.();
  } });
  return {
    requests,
    show() {
      document.visibilityState = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    },
    activate() {
      document.prerendering = false;
      document.dispatchEvent(new Event('prerenderingchange'));
    },
    run() { root.dispatchEvent(new Event('agentgate:playground-run')); },
  };
}

const sent = body => ({
  url: 'https://agentgate-mentor-catalog.vercel.app/count',
  method: 'POST', body, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', keepalive: true,
});

test('only one fixed event per visible current document, without URL or visitor data', () => {
  for (const path of ['', 'index.html', 'docs/', 'docs/quickstart/?note=private#section',
    'changelog/', 'reference/core/GatewayOptions/', 'examples/catalog/']) {
    const page = fixture(path);
    page.run();
    page.show();
    page.activate();
    assert.deepEqual(page.requests, [sent('docs_view')], path);
  }
  const page = fixture('docs/', { hidden: true, prerender: true });
  page.show();
  assert.deepEqual(page.requests, []);
  page.activate();
  page.show();
  assert.deepEqual(page.requests, [sent('docs_view')]);
});

test('no counting on other origins, project paths, archived, demo, Doctor and error pages', () => {
  for (const path of ['https://example.com/agentgate/docs/', 'http://127.0.0.1:4173/agentgate/playground/',
    'https://bdbrown4.github.io/agentgate-other/docs/', '/docs/', 'v/3.4.0/', '404.html', 'demo/', 'doctor/']) {
    const page = fixture(path);
    page.show();
    page.run();
    assert.deepEqual(page.requests, [], path);
  }
});

test('privacy signals and automation suppress both counters', () => {
  for (const opts of [{ dnt: '1' }, { navigator: { doNotTrack: '1' } }, { navigator: { msDoNotTrack: 'yes' } },
    { navigator: { globalPrivacyControl: true } }, { navigator: { webdriver: true } }]) {
    for (const path of ['docs/', 'playground/']) {
      const page = fixture(path, opts);
      page.run();
      assert.deepEqual(page.requests, [], JSON.stringify(opts));
    }
  }
});

test('only active playground runs count, with privacy checked again at delivery', () => {
  const navigator = { doNotTrack: '0' };
  const page = fixture('playground/index.html?name=Private#mcp', { hidden: true, navigator });
  page.run();
  page.show();
  assert.deepEqual(page.requests, []);
  page.run();
  navigator.globalPrivacyControl = true;
  page.run();
  assert.deepEqual(page.requests, [sent('playground_run')]);
});

test('a blocked or failed counter is ignored without retrying', async () => {
  for (const reply of [() => { throw Error('blocked'); }, () => Promise.reject(Error('offline')),
    () => Promise.resolve(new Response(null, { status: 503 }))]) {
    const page = fixture('', { reply });
    await new Promise(resolve => setImmediate(resolve));
    page.show();
    assert.deepEqual(page.requests, [sent('docs_view')]);
  }
});
