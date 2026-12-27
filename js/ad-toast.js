/**
 * TrustRecord toast adverts.
 *
 * A small, non-blocking advert drops down from the top like a chat-app
 * notification (logo + short write-up), stays for a few seconds, then
 * disappears. It cannot be dismissed, it is always labelled "Ad", and tapping
 * it opens the advertiser's link. Adverts come from the server at random
 * (Super Admin → Ad Campaigns). Timing is controlled from Super Admin too.
 *
 * Usage: <script src="/js/ad-toast.js" data-placement="student" defer></script>
 * Placements: student | teacher | school-admin | check-result | all
 */
(function () {
  'use strict';
  if (window.__SC_AD_TOAST__ || window.SC_ADS_DISABLED) return;
  window.__SC_AD_TOAST__ = true;

  var script = document.currentScript;
  var PLACEMENT = (script && script.getAttribute('data-placement')) || window.SC_AD_PLACEMENT || 'all';
  var ENDPOINT = '/.netlify/functions/ad-serve';

  var shown = 0;
  var recent = [];
  var settings = null;
  var timer = null;
  var hideTimer = null;
  var busy = false;

  function injectCss() {
    if (document.getElementById('sc-adtoast-css')) return;
    var st = document.createElement('style');
    st.id = 'sc-adtoast-css';
    st.textContent =
      '#sc-adtoast-host{position:fixed;left:0;right:0;top:0;z-index:2147483000;display:flex;justify-content:center;pointer-events:none;' +
      'padding:calc(env(safe-area-inset-top,0px) + 10px) 12px 0}' +
      '.sc-adtoast{pointer-events:auto;display:flex;align-items:center;gap:12px;width:100%;max-width:420px;box-sizing:border-box;' +
      'padding:11px 14px 11px 11px;border-radius:16px;text-decoration:none;color:#fff;cursor:pointer;position:relative;' +
      'background:linear-gradient(135deg,rgba(16,18,38,.58),rgba(30,34,70,.46));' +
      '-webkit-backdrop-filter:blur(16px) saturate(1.4);backdrop-filter:blur(16px) saturate(1.4);' +
      'border:1px solid rgba(255,255,255,.22);box-shadow:0 10px 34px rgba(0,0,0,.38);' +
      'font-family:"DM Sans",system-ui,-apple-system,Segoe UI,Roboto,sans-serif;' +
      'transform:translateY(-140%);opacity:0;transition:transform .45s cubic-bezier(.2,.9,.3,1.1),opacity .35s ease}' +
      '.sc-adtoast.in{transform:translateY(0);opacity:1}' +
      '.sc-adtoast.out{transform:translateY(-140%);opacity:0}' +
      '.sc-adtoast-logo{flex:0 0 46px;width:46px;height:46px;border-radius:12px;overflow:hidden;display:flex;align-items:center;justify-content:center;' +
      'background:rgba(255,255,255,.16);font-weight:800;font-size:18px;color:#fff;border:1px solid rgba(255,255,255,.2)}' +
      '.sc-adtoast-logo img{width:100%;height:100%;object-fit:cover;display:block}' +
      '.sc-adtoast-body{min-width:0;flex:1}' +
      '.sc-adtoast-title{font-weight:700;font-size:14px;line-height:1.25;padding-right:34px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
      'text-shadow:0 1px 6px rgba(0,0,0,.65)}' +
      '.sc-adtoast-msg{font-size:12.5px;line-height:1.35;margin-top:2px;color:rgba(255,255,255,.96);text-shadow:0 1px 6px rgba(0,0,0,.7);' +
      'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}' +
      '.sc-adtoast-tag{position:absolute;top:8px;right:10px;font-size:10px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;' +
      'padding:2px 7px;border-radius:999px;background:rgba(255,255,255,.2);border:1px solid rgba(255,255,255,.28);color:#fff}' +
      '@media (prefers-reduced-motion:reduce){.sc-adtoast{transition:opacity .2s ease;transform:none}.sc-adtoast.out{transform:none}}' +
      '@media print{#sc-adtoast-host{display:none!important}}';
    document.head.appendChild(st);
  }

  function host() {
    var h = document.getElementById('sc-adtoast-host');
    if (!h) {
      h = document.createElement('div');
      h.id = 'sc-adtoast-host';
      h.setAttribute('aria-live', 'polite');
      document.body.appendChild(h);
    }
    return h;
  }

  function post(body, beacon) {
    var json = JSON.stringify(body);
    if (beacon && navigator.sendBeacon) {
      try { return navigator.sendBeacon(ENDPOINT, new Blob([json], { type: 'application/json' })); } catch (e) { /* fall through */ }
    }
    return fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json, keepalive: true });
  }

  function pick() {
    return post({ type: 'pick', placement: PLACEMENT, exclude: recent.slice(-3) })
      .then(function (r) { return r.json(); })
      .catch(function () { return null; });
  }

  function safeUrl(u) {
    return /^https:\/\//i.test(String(u || '')) ? u : null;
  }

  function render(ad) {
    var link = safeUrl(ad.linkUrl);
    var a = document.createElement(link ? 'a' : 'div');
    a.className = 'sc-adtoast';
    if (link) { a.href = link; a.target = '_blank'; a.rel = 'noopener noreferrer sponsored'; }
    var logo = document.createElement('div');
    logo.className = 'sc-adtoast-logo';
    if (ad.image && /^(data:image\/|https:\/\/)/i.test(ad.image)) {
      var img = document.createElement('img');
      img.alt = '';
      img.src = ad.image;
      logo.appendChild(img);
    } else {
      logo.textContent = String(ad.title || 'A').trim().charAt(0).toUpperCase();
    }
    var body = document.createElement('div');
    body.className = 'sc-adtoast-body';
    var t = document.createElement('div'); t.className = 'sc-adtoast-title'; t.textContent = ad.title || '';
    var m = document.createElement('div'); m.className = 'sc-adtoast-msg'; m.textContent = ad.message || '';
    body.appendChild(t); body.appendChild(m);
    var tag = document.createElement('span'); tag.className = 'sc-adtoast-tag'; tag.textContent = 'Ad';
    a.appendChild(logo); a.appendChild(body); a.appendChild(tag);
    a.addEventListener('click', function () { post({ type: 'click', adId: ad.id }, true); });
    return a;
  }

  function show(ad) {
    injectCss();
    var h = host();
    h.innerHTML = '';
    var el = render(ad);
    h.appendChild(el);
    busy = true;
    shown += 1;
    recent.push(ad.id);
    post({ type: 'impression', adId: ad.id }, true);
    requestAnimationFrame(function () { requestAnimationFrame(function () { el.classList.add('in'); }); });
    var ms = Math.max(2000, Number(settings.toastSeconds || 4) * 1000);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(function () {
      el.classList.remove('in'); el.classList.add('out');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); busy = false; }, 500);
    }, ms);
  }

  function nextDelay() {
    var lo = Number(settings.minIntervalSec || 25), hi = Number(settings.maxIntervalSec || 55);
    return (lo + Math.random() * Math.max(0, hi - lo)) * 1000;
  }

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(tick, ms);
  }

  function tick() {
    if (!settings || shown >= Number(settings.maxPerSession || 12)) return;
    if (document.hidden || busy) return schedule(4000);
    pick().then(function (data) {
      if (data && data.settings) settings = data.settings;
      if (data && data.ad) show(data.ad);
      schedule(nextDelay() + Number(settings.toastSeconds || 4) * 1000);
    });
  }

  function start() {
    pick().then(function (data) {
      if (!data || !data.settings || data.settings.enabled === false) return;
      settings = data.settings;
      // First fetch only reads settings + warms the pick; the first toast follows the configured delay.
      schedule(Number(settings.firstDelaySec || 8) * 1000);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
