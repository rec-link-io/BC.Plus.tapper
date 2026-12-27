/**
 * Platform notifications — frontend
 * Later: super-admin writes to Firebase `platformNotifications`
 * Shape: { id, title, body, link, createdAt, active }
 */
(function () {
  const PREVIEW = [
    { id: '1', title: 'Welcome to My School', body: 'Your unified Teacher, Student and public tools app is ready.', createdAt: Date.now() - 86400000, link: '/' },
    { id: '2', title: 'Result verification is live', body: 'Anyone can verify a My School result slip in seconds.', createdAt: Date.now() - 3600000, link: '/verify-result.html' }
  ];

  async function load() {
    // Try Firebase RTDB if available
    try {
      const db = window.__SC_FIREBASE_DB__;
      if (db) {
        const { ref, get } = await import('https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js');
        const snap = await get(ref(db, 'platformNotifications'));
        if (snap.exists()) {
          const val = snap.val();
          const list = Object.keys(val).map(k => ({ id: k, ...val[k] }))
            .filter(n => n.active !== false)
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          if (list.length) return list;
        }
      }
    } catch (_) {}
    // Try Netlify function later
    try {
      const res = await fetch('/.netlify/functions/api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'listPlatformNotifications', data: { limit: 20 } })
      });
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.notifications) && json.notifications.length) {
          return json.notifications;
        }
      }
    } catch (_) {}
    return PREVIEW;
  }

  function unreadCount(list) {
    try {
      const seen = JSON.parse(localStorage.getItem('sc_notif_seen') || '[]');
      return list.filter(n => !seen.includes(n.id)).length;
    } catch (_) { return list.length; }
  }

  function markAllSeen(list) {
    try {
      localStorage.setItem('sc_notif_seen', JSON.stringify(list.map(n => n.id)));
    } catch (_) {}
  }

  function formatTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const diff = Date.now() - d.getTime();
    if (diff < 3600000) return Math.max(1, Math.floor(diff / 60000)) + 'm ago';
    if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
    return d.toLocaleDateString();
  }

  async function mount(el) {
    if (!el) return;
    el.innerHTML = `<div class="notif-box"><div class="notif-loading">Loading notifications…</div></div>`;
    const list = await load();
    markAllSeen(list);
    // Clear badge
    document.querySelectorAll('.notif-badge').forEach(b => { b.textContent = ''; b.classList.add('hidden'); });

    if (!list.length) {
      el.innerHTML = `<div class="notif-box"><div class="notif-empty">No notifications yet</div></div>`;
      return;
    }
    el.innerHTML = `<div class="notif-box">${list.map(n => `
      <a class="notif-item" href="${n.link || '#'}" ${n.link && n.link.startsWith('http') ? 'target="_blank" rel="noopener"' : ''}>
        <div class="notif-item-title">${escapeHtml(n.title || 'Update')}</div>
        <div class="notif-item-body">${escapeHtml(n.body || '')}</div>
        <div class="notif-item-time">${formatTime(n.createdAt)}</div>
      </a>`).join('')}</div>`;
  }

  async function refreshBadge() {
    const list = await load();
    const n = unreadCount(list);
    document.querySelectorAll('.notif-badge, #header-notif-badge').forEach(b => {
      if (n > 0) { b.textContent = n > 9 ? '9+' : String(n); b.classList.remove('hidden'); }
      else { b.textContent = ''; b.classList.add('hidden'); }
    });
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  window.SchoolCoreNotifications = { load, mount, refreshBadge, unreadCount };
})();
