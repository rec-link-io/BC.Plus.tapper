/**
 * Education Hub news widget for More screen
 * Uses /.netlify/functions/education-featured (same as landing)
 */
(function () {
  const API = '/.netlify/functions/education-featured?limit=6';
  const HUB = '/education-hub.html';
  const PREVIEW = [
    { title: 'WAEC 2026 registration guidelines', summary: 'Deadlines and required documents for candidates.', category: 'waec', url: HUB },
    { title: 'JAMB UTME registration timeline', summary: 'Official calendar for the upcoming UTME cycle.', category: 'jamb', url: HUB },
    { title: 'Federal scholarship window open', summary: 'New round of scholarships now accepting applications.', category: 'scholarships', url: HUB }
  ];
  const EMOJI = { waec: '📝', neco: '📋', jamb: '🎯', nabteb: '📊', admissions: '🎓', scholarships: '💰', general: '📰' };

  async function mount(el) {
    if (!el) return;
    el.innerHTML = `<div class="edu-widget"><div class="edu-widget-head">
      <span class="edu-widget-title"><i class="fa-solid fa-newspaper"></i> Education news</span>
      <a href="${HUB}" class="edu-widget-all">See all</a>
    </div><div class="edu-widget-body" id="edu-w-body"><div class="edu-widget-loading">Loading…</div></div></div>`;

    let items = PREVIEW;
    try {
      const res = await fetch(API);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.articles) && data.articles.length) items = data.articles;
      }
    } catch (_) {}

    const body = el.querySelector('#edu-w-body');
    body.innerHTML = items.slice(0, 5).map((a) => {
      const cat = (a.category || 'general').toLowerCase();
      const emoji = EMOJI[cat] || '📰';
      const href = a.url || HUB;
      return `<a class="edu-widget-item" href="${href}" ${href.startsWith('http') ? 'target="_blank" rel="noopener"' : ''}>
        <span class="edu-widget-emoji">${emoji}</span>
        <span class="edu-widget-text">
          <span class="edu-widget-item-title">${escapeHtml(a.title || 'Update')}</span>
          <span class="edu-widget-item-sum">${escapeHtml(a.summary || a.excerpt || '')}</span>
        </span>
        <i class="fa-solid fa-chevron-right edu-widget-chev"></i>
      </a>`;
    }).join('');
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  window.MYSCHOOLEduWidget = { mount };
})();
