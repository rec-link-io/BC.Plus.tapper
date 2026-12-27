// Stops repeat downloads while moving between sections: a read answered in the last 60 seconds is reused.
// Any change sent to the server, or tapping a Refresh/Reload button, clears it. Memory only, per tab.
(function () {
  const TTL = 60000;
  const READ = /^(get|list|load|search|preview)/;
  // Always fetched fresh: money, access, live and in-progress information.
  const LIVE = /wallet|payment|pin|debtor|ledger|fee|chat|message|notification|attendance|clock|signin|processing|request|status|draft|exam|cbt|presence|audit|activity|monitor|session(?!s)|^load/i;
  const realFetch = window.fetch.bind(window);
  const saved = new Map();
  const clear = () => saved.clear();
  window.trustReadCache = { clear };
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('button,a,[role="button"]');
    if (b && /refresh|reload/i.test(`${b.id} ${b.className} ${b.getAttribute('onclick') || ''} ${(b.textContent || '').slice(0, 30)}`)) clear();
  }, true);

  window.fetch = async function (url, options) {
    const method = String((options && options.method) || 'GET').toUpperCase();
    if (method !== 'POST' || !String(url).includes('/.netlify/functions/')) return realFetch(url, options);
    let body = null;
    try { body = JSON.parse(options.body); } catch (_) {}
    const action = String((body && (body.action || body.type)) || '');
    const isApi = /\/\.netlify\/functions\/api$/.test(String(url));
    if (!isApi || !READ.test(action) || LIVE.test(action)) {
      if (action !== 'loadDashboardData') clear();
      try { return await realFetch(url, options); }
      finally { if (!READ.test(action)) clear(); }
    }
    // The key includes the sign-in token, so one user never receives another's answer.
    const headers = new Headers(options.headers || {});
    const key = `${headers.get('Authorization') || ''}|${options.body}`;
    let hit = saved.get(key);
    if (!hit || hit.until < Date.now()) {
      hit = { until: Date.now() + TTL };
      hit.answer = realFetch(url, options).then(async (res) => {
        const text = await res.text();
        let ok = false;
        try { ok = res.ok && JSON.parse(text).success !== false; } catch (_) {}
        if (!ok && saved.get(key) === hit) saved.delete(key); // never remember a failure
        return { text, status: res.status, type: res.headers.get('Content-Type') || 'application/json' };
      });
      hit.answer.catch(() => saved.delete(key));
      saved.set(key, hit);
      if (saved.size > 100) saved.delete(saved.keys().next().value);
    }
    const a = await hit.answer;
    return new Response(a.text, { status: a.status, headers: { 'Content-Type': a.type } });
  };
})();
