/**
 * My School Ad Carousel — multi-placement
 * placements: home | check-result | find-school | partner | all
 * Super-admin writes platformAds/{id} in Firebase RTDB
 */
(function () {
  const PREVIEW_ADS = [
    {
      id: '1',
      title: 'My School — One Student. One Record.',
      imageUrl: '',
      linkUrl: '/',
      placement: 'all',
      bg: 'linear-gradient(135deg,#5B6EF5 0%,#7B8EFF 50%,#38BDF8 100%)'
    },
    {
      id: '2',
      title: 'Verify any result in seconds',
      imageUrl: '',
      linkUrl: '/verify-result.html',
      placement: 'all',
      bg: 'linear-gradient(135deg,#0F766E 0%,#14B8A6 55%,#5EEAD4 100%)'
    },
    {
      id: '3',
      title: 'Partner with My School — earn for life',
      imageUrl: '',
      linkUrl: '/partner.html',
      placement: 'all',
      bg: 'linear-gradient(135deg,#7C3AED 0%,#EC4899 55%,#F59E0B 100%)'
    }
  ];

  const INTERVAL = 4500;
  let cache = null;

  async function fetchAllAds() {
    // Do not permanently freeze the carousel to the first Firebase snapshot.
    // The homepage should reflect the current active promotion set.
    if (cache && cache.length) return cache;
    try {
      const db = window.__SC_FIREBASE_DB__;
      if (db) {
        const { ref, get } = await import('https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js');
        const snap = await get(ref(db, 'platformAds'));
        if (snap.exists()) {
          const val = snap.val();
          const raw = Array.isArray(val) ? val.map((a, i) => ({ id: a?.id || String(i), ...(a || {}) })) : Object.keys(val || {}).map(k => ({ id: k, ...(val[k] || {}) }));
          const list = raw
            .filter(a => a && a.active !== false && String(a.active).toLowerCase() !== 'false')
            .sort((a, b) => Number(a.order || 0) - Number(b.order || 0));
          if (list.length) { cache = list; return list; }
        }
      }
    } catch (_) {}
    try {
      const res = await fetch('/.netlify/functions/ads?limit=20');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.ads) && data.ads.length) { cache = data.ads; return data.ads; }
      }
    } catch (_) {}
    cache = PREVIEW_ADS;
    return PREVIEW_ADS;
  }

  async function fetchAds(placement) {
    const all = await fetchAllAds();
    if (!placement || placement === 'all') return all;
    const target = String(placement || 'all').toLowerCase();
    const filtered = all.filter(a => {
      const placements = Array.isArray(a.placements)
        ? a.placements.map(x => String(x).toLowerCase())
        : String(a.placement || 'all').split(',').map(x => x.trim().toLowerCase());
      const normalized = placements.map(x => x === 'homepage' ? 'home' : x);
      // Homepage is the single promotional campaign location. Any active
      // promotion explicitly marked home/homepage/all belongs here.
      if (target === 'homepage' || target === 'home') {
        return normalized.includes('all') || normalized.includes('home') || normalized.includes('homepage');
      }
      return normalized.includes('all') || normalized.includes(target);
    });
    return filtered.length ? filtered : all;
  }

  function mount(container, { compact = false, placement = 'home' } = {}) {
    if (!container) return;

    const height = compact ? 100 : 140;
    container.innerHTML = `
      <div class="sc-ad-wrap" style="height:${height}px">
        <div class="sc-ad-track" id="sc-ad-track-${placement}-${Math.random().toString(36).slice(2,7)}"></div>
        <div class="sc-ad-dots"></div>
        <button type="button" class="sc-ad-nav prev" aria-label="Previous"><i class="fa-solid fa-chevron-left"></i></button>
        <button type="button" class="sc-ad-nav next" aria-label="Next"><i class="fa-solid fa-chevron-right"></i></button>
      </div>`;

    // Ensure minimal CSS if design-system not loaded
    if (!document.getElementById('sc-ad-inline-css')) {
      const st = document.createElement('style');
      st.id = 'sc-ad-inline-css';
      st.textContent = `
        .sc-ad-slot{margin:0 0 14px;border-radius:14px;overflow:hidden}
        .sc-ad-wrap{position:relative;width:100%;border-radius:14px;overflow:hidden;background:#111122;border:1px solid rgba(255,255,255,.08)}
        .sc-ad-track{position:relative;width:100%;height:100%}
        .sc-ad-slide{position:absolute;inset:0;display:block;opacity:0;transform:scale(1.02);transition:opacity .45s ease,transform .45s ease;text-decoration:none;color:#fff}
        .sc-ad-slide.current{opacity:1;transform:scale(1);z-index:1}
        .sc-ad-scrim{position:absolute;inset:0;background:linear-gradient(to top,rgba(0,0,0,.55),transparent 55%);pointer-events:none}
        .sc-ad-label{position:absolute;left:14px;right:14px;bottom:14px;z-index:2;font-weight:700;font-size:.95rem;text-shadow:0 1px 8px rgba(0,0,0,.4)}
        .sc-ad-fallback{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:20px;text-align:center}
        .sc-ad-fallback span{font-weight:800;font-size:1.1rem;max-width:90%}
        .sc-ad-dots{position:absolute;bottom:10px;left:50%;transform:translateX(-50%);display:flex;gap:6px;z-index:3}
        .sc-ad-dot{width:7px;height:7px;border-radius:50%;border:none;padding:0;background:rgba(255,255,255,.4);cursor:pointer}
        .sc-ad-dot.active{background:#fff}
        .sc-ad-nav{position:absolute;top:50%;transform:translateY(-50%);z-index:3;width:32px;height:32px;border-radius:50%;border:none;background:rgba(0,0,0,.35);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity .2s}
        .sc-ad-wrap:hover .sc-ad-nav{opacity:1}
        .sc-ad-nav.prev{left:8px}.sc-ad-nav.next{right:8px}
      `;
      document.head.appendChild(st);
    }

    const wrap = container.querySelector('.sc-ad-wrap');
    const track = container.querySelector('.sc-ad-track');
    const dots = container.querySelector('.sc-ad-dots');
    let ads = [];
    let current = 0;
    let timer = null;
    let startX = 0;

    function render() {
      track.innerHTML = ads.map((ad, i) => {
        const hasImg = ad.imageUrl && String(ad.imageUrl).trim();
        const bg = hasImg
          ? `url('${String(ad.imageUrl).replace(/'/g, '%27')}') center/cover no-repeat`
          : (ad.bg || 'linear-gradient(135deg,#5B6EF5,#38BDF8)');
        return `<a class="sc-ad-slide ${i === 0 ? 'current' : ''}" data-i="${i}" href="${ad.linkUrl || '#'}" ${String(ad.linkUrl || '').startsWith('http') ? 'target="_blank" rel="noopener"' : ''} style="background:${bg}">
          ${!hasImg ? `<div class="sc-ad-fallback"><span>${ad.title || 'My School'}</span></div>` : ''}
          <div class="sc-ad-scrim"></div>
          ${ad.title ? `<div class="sc-ad-label">${ad.title}</div>` : ''}
        </a>`;
      }).join('');
      dots.innerHTML = ads.map((_, i) =>
        `<button type="button" class="sc-ad-dot ${i === 0 ? 'active' : ''}" data-i="${i}" aria-label="Ad ${i + 1}"></button>`
      ).join('');
    }

    function goTo(index) {
      const total = ads.length;
      if (!total) return;
      const next = (index + total) % total;
      track.querySelectorAll('.sc-ad-slide').forEach((el) => {
        el.classList.toggle('current', parseInt(el.dataset.i, 10) === next);
      });
      dots.querySelectorAll('.sc-ad-dot').forEach((d, i) => d.classList.toggle('active', i === next));
      current = next;
    }
    function start() {
      stop();
      if (ads.length < 2) return;
      timer = setInterval(() => goTo(current + 1), INTERVAL);
    }
    function stop() { if (timer) clearInterval(timer); timer = null; }

    wrap.querySelector('.sc-ad-nav.prev')?.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); goTo(current - 1); start(); });
    wrap.querySelector('.sc-ad-nav.next')?.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); goTo(current + 1); start(); });
    dots.addEventListener('click', (e) => {
      const d = e.target.closest('.sc-ad-dot');
      if (!d) return;
      goTo(parseInt(d.dataset.i, 10));
      start();
    });
    wrap.addEventListener('touchstart', (e) => { startX = e.touches[0].clientX; stop(); }, { passive: true });
    wrap.addEventListener('touchend', (e) => {
      const dx = e.changedTouches[0].clientX - startX;
      if (Math.abs(dx) > 40) goTo(current + (dx < 0 ? 1 : -1));
      start();
    }, { passive: true });
    // Do not use mouseenter/mouseleave on touch devices. Mobile Chrome can
    // synthesize a mouseenter for the first tap and leave the carousel paused.
    if (window.matchMedia && window.matchMedia('(hover: hover)').matches) {
      wrap.addEventListener('mouseenter', stop);
      wrap.addEventListener('mouseleave', start);
    }

    fetchAds(placement).then((list) => {
      ads = Array.isArray(list) ? list.filter(Boolean) : [];
      // If homepage filtering leaves a single campaign because older records
      // use a different placement label, show the complete active campaign set
      // rather than silently reducing the carousel to one slide.
      if ((placement === 'home' || placement === 'homepage') && ads.length < 2) {
        fetchAllAds().then(all => {
          if (Array.isArray(all) && all.length > ads.length) {
            ads = all;
            render();
            start();
          } else {
            render();
            start();
          }
        });
        return;
      }
      render();
      start();
    });
  }

  window.MYSCHOOLAds = { mount, fetchAds, fetchAllAds };
})();
