// This module is independent of the SDK, navigation and playground. No visitor
// state is persisted. Only the two literal event names ever leave this module.
function optedOut(win) {
  const nav = win.navigator;
  return nav.webdriver || nav.globalPrivacyControl ||
    [nav.doNotTrack, win.doNotTrack, nav.msDoNotTrack].some(value => /^(1|yes)$/i.test(value));
}

export function startCounts(win) {
  const { document, location } = win;
  if (location.origin !== 'https://bdbrown4.github.io' || !location.pathname.startsWith('/agentgate/') || optedOut(win)) return;
  const visible = () => document.visibilityState === 'visible' && !document.prerendering;
  async function send(body) {
    if (!visible() || optedOut(win)) return;
    try {
      await win.fetch('https://agentgate-mentor-catalog.vercel.app/count', {
        method: 'POST', body, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', keepalive: true,
      });
    } catch { /* A blocked counter never interrupts a visit or triggers a retry. */ }
  }

  // Only the current documents and the playground include this module.
  if (/^\/agentgate\/playground\/(?:index\.html)?$/.test(location.pathname)) {
    document.querySelector('[data-pg-root]')?.addEventListener('agentgate:playground-run', () => send('playground_run'));
    return;
  }
  if (!/^\/agentgate\/(?:index\.html|(?:docs|examples|reference|changelog)\/.*)?$/.test(location.pathname)) return;
  function viewed() {
    if (!visible()) return;
    document.removeEventListener('visibilitychange', viewed);
    document.removeEventListener('prerenderingchange', viewed);
    void send('docs_view');
  }
  document.addEventListener('visibilitychange', viewed);
  document.addEventListener('prerenderingchange', viewed);
  viewed();
}

if (typeof window !== 'undefined') startCounts(window);
