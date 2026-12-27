/**
 * My School Unified — Dashboard with ads + role previews
 * School Admin excluded. Greeting removed → ad carousel.
 */
import '/js/auth.js';

(async function () {
  let tries = 0;
  while (!window.MYSCHOOLAuth && tries < 50) {
    await new Promise(r => setTimeout(r, 50));
    tries++;
  }
  const Auth = window.MYSCHOOLAuth;
  const Router = window.MYSCHOOLRouter;
  function hideSplash() {
    const el = document.getElementById('splash');
    if (!el) return;
    el.classList.add('hidden');
    el.setAttribute('aria-hidden', 'true');
  }

  function markPortalVisit() {
    try { localStorage.setItem('myschool_last_portal_visit', String(Date.now())); } catch (_) {}
  }

  function startOnboardingIfNeeded() {
    const overlay = document.getElementById('onboarding');
    if (!overlay) { markPortalVisit(); return; }
    let seen = false;
    try { seen = localStorage.getItem('myschool_onboarding_complete') === '1'; } catch (_) {}
    if (seen) { markPortalVisit(); return; }
    const slides = [...overlay.querySelectorAll('.onboarding-slide')];
    const dots = document.getElementById('onboarding-dots');
    const next = document.getElementById('onboarding-next');
    const skip = document.getElementById('onboarding-skip');
    let index = 0;
    if (dots) {
      slides.forEach((_, i) => {
        const dot = document.createElement('span');
        dot.className = 'onboarding-dot' + (i === 0 ? ' active' : '');
        dots.appendChild(dot);
      });
    }
    const finish = () => {
      try { localStorage.setItem('myschool_onboarding_complete', '1'); } catch (_) {}
      markPortalVisit();
      overlay.classList.remove('open');
      overlay.setAttribute('aria-hidden', 'true');
    };
    const render = () => {
      slides.forEach((el, i) => el.classList.toggle('active', i === index));
      dots?.querySelectorAll('.onboarding-dot').forEach((el, i) => el.classList.toggle('active', i === index));
      if (next) next.textContent = index === slides.length - 1 ? 'Enter My School' : 'Next';
    };
    next?.addEventListener('click', () => {
      if (index >= slides.length - 1) finish();
      else { index += 1; render(); }
    });
    skip?.addEventListener('click', finish);
    overlay.classList.add('open');
    overlay.setAttribute('aria-hidden', 'false');
    render();
  }

  if (!Auth) {
    console.error('My School auth failed');
    hideSplash();
    startOnboardingIfNeeded();
    return;
  }

  // Load supporting modules
  async function loadScript(src) {
    if (document.querySelector('script[src="' + src + '"]')) return;
    await new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = resolve;
      document.head.appendChild(s);
    });
  }
  await loadScript('/js/ads.js');
  await loadScript('/js/edu-widget.js');
  await loadScript('/js/notifications.js');
  await loadScript('/js/calculator.js');
  await loadScript('/js/chat.js');
  if (window.SchoolCoreNotifications) window.SchoolCoreNotifications.refreshBadge();

  const HOME_TOOLS = [
    { id: 'check-result', title: 'Check Result', desc: 'View results with pin', icon: '<i class="fa-solid fa-magnifying-glass"></i>', iconClass: 'result', path: '/check-result.html' },
    { id: 'verify-result', title: 'Verify Result', desc: 'Confirm authenticity', icon: '<i class="fa-solid fa-circle-check"></i>', iconClass: 'verify', path: '/verify-result.html' },
    { id: 'school-fees', title: 'Pay School Fees', desc: 'Check balance & pay', icon: '<i class="fa-solid fa-money-bill-wave"></i>', iconClass: 'fees', path: '/school-fees.html' },
    { id: 'bursar', title: 'Bursar Portal', desc: 'Fees, pins & approvals', icon: '<i class="fa-solid fa-cash-register"></i>', iconClass: 'bursar', path: '/bursar.html' },
    { id: 'manual-publish', title: 'Digital Certificate', desc: 'Publish digital certificates', icon: '<i class="fa-solid fa-certificate"></i>', iconClass: 'publish', path: '/manual-publish.html' },
    { id: 'teacher-network', title: 'Teacher Network', desc: 'Connect teachers & schools', icon: '<i class="fa-solid fa-people-arrows"></i>', iconClass: 'teacher', path: '/teacher-network.html' },
    { id: 'education-hub', title: 'Education Hub', desc: 'News & resources', icon: '<i class="fa-solid fa-graduation-cap"></i>', iconClass: 'hub', path: '/education-hub.html' },
    { id: 'TR-verify', title: 'TR Verify', desc: 'Verify students, teachers & schools', icon: '<i class="fa-solid fa-shield-halved"></i>', iconClass: 'verify', popup: true }
  ];

  const TRStyle = document.createElement('style');
  TRStyle.textContent = `
    body.modal-open{overflow:hidden}
    .TR-modal{position:fixed;inset:0;z-index:99990;display:none;overflow-y:auto;overflow-x:hidden;padding:16px 0;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}
    .TR-modal.open{display:block}
    .TR-backdrop{position:fixed;inset:0;background:rgba(2,3,12,.68);backdrop-filter:blur(8px)}
    .TR-dialog{position:relative;width:min(560px,calc(100% - 28px));margin:auto;padding:28px;max-height:calc(100dvh - 32px);overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;background:var(--sc-bg2,#fff);color:var(--sc-text,#12121F);border:1px solid var(--sc-border,rgba(0,0,0,.1));border-radius:24px;box-shadow:0 30px 90px rgba(0,0,0,.35);transform:translateY(12px);opacity:0;transition:.2s ease}
    .TR-modal.open .TR-dialog{transform:translateY(0);opacity:1}
    .TR-close{position:absolute;right:16px;top:16px;width:38px;height:38px;border:1px solid var(--sc-border,rgba(0,0,0,.1));background:transparent;color:inherit;border-radius:12px;cursor:pointer}
    .TR-icon{width:52px;height:52px;border-radius:16px;background:rgba(91,110,245,.14);color:#5B6EF5;display:grid;place-items:center;font-size:22px;margin-bottom:16px}
    .TR-kicker{font-size:11px;text-transform:uppercase;letter-spacing:.1em;font-weight:800;color:#5B6EF5}
    .TR-dialog h2{margin:4px 0 5px;font-family:var(--sc-font-display,'Syne',sans-serif);font-size:1.6rem}
    .TR-dialog>p{margin:0 0 20px;color:var(--sc-text2,#6b7280);font-size:.9rem}
    .TR-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    .TR-grid a{display:flex;flex-direction:column;gap:6px;padding:17px;border:1px solid var(--sc-border,rgba(0,0,0,.1));border-radius:16px;color:inherit;text-decoration:none;background:rgba(127,127,127,.04);transition:.18s ease}
    .TR-grid a:hover{transform:translateY(-2px);border-color:#5B6EF5;background:rgba(91,110,245,.07)}
    .TR-grid i{font-size:20px;color:#5B6EF5}
    .TR-grid span{font-weight:800}
    .TR-grid small{color:var(--sc-text2,#6b7280);line-height:1.45}
    @media(max-width:520px){.TR-modal{padding:8px 0}.TR-dialog{width:min(100% - 16px,560px);padding:22px 18px;max-height:calc(100dvh - 16px);border-radius:20px}.TR-grid{grid-template-columns:1fr}.TR-close{right:12px;top:12px}.TR-dialog h2{font-size:1.35rem}.TR-dialog>p{padding-right:42px}}
  `;
  document.head.appendChild(TRStyle);

  const $ = (sel, ctx = document) => ctx.querySelector(sel);
  const $$ = (sel, ctx = document) => [...ctx.querySelectorAll(sel)];

  function makeTile(mod) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'app-tile';
    btn.innerHTML = `
      <div class="tile-icon ${mod.iconClass}">${mod.icon}</div>
      <div>
        <div class="tile-title">${mod.title}</div>
        <div class="tile-desc">${mod.desc}</div>
      </div>`;
    btn.addEventListener('click', () => {
      if (mod.popup) { openTRVerify(); return; }
      window.location.href = mod.path;
    });
    return btn;
  }

  let qrScanner = null;
  let qrScannerLoading = null;

  function qrStatus(message, error = false) {
    const el = document.getElementById('qr-scan-status');
    if (!el) return;
    el.textContent = message;
    el.style.color = error ? '#ef4444' : '';
  }

  async function loadQrScannerLibrary() {
    if (window.Html5Qrcode) return window.Html5Qrcode;
    if (qrScannerLoading) return qrScannerLoading;
    qrScannerLoading = new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-myschool-qr-scanner]');
      if (existing) {
        existing.addEventListener('load', () => resolve(window.Html5Qrcode));
        existing.addEventListener('error', reject);
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';
      script.async = true;
      script.dataset.myschoolQrScanner = '1';
      script.onload = () => window.Html5Qrcode ? resolve(window.Html5Qrcode) : reject(new Error('QR scanner library failed to load.'));
      script.onerror = () => reject(new Error('Unable to load the QR scanner. Check your internet connection.'));
      document.head.appendChild(script);
    });
    return qrScannerLoading;
  }

  async function closeQrScanner() {
    const modal = document.getElementById('qr-scanner-modal');
    if (!modal) return;
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('qr-scanner-open');
    const scanner = qrScanner;
    qrScanner = null;
    if (scanner) {
      try { await scanner.stop(); } catch (_) {}
      try { scanner.clear(); } catch (_) {}
    }
  }

  function resolveQrDestination(raw) {
    const text = String(raw || '').trim();
    if (!text) throw new Error('The QR code is empty.');

    let url;
    try {
      url = new URL(text, window.location.origin);
    } catch (_) {
      throw new Error('This is not a valid My School QR code.');
    }

    const path = url.pathname.toLowerCase();
    const student = url.searchParams.get('student') || url.searchParams.get('studentId');
    const teacher = url.searchParams.get('teacher') || url.searchParams.get('teacherId');
    const school = url.searchParams.get('school') || url.searchParams.get('schoolId');

    if (!school || (!student && !teacher)) {
      throw new Error('This QR code does not contain a My School student or teacher record.');
    }

    if (path.endsWith('/verify.html') || path.endsWith('/verify-result.html') || path === '/' || path === '') {
      const target = new URL('/verify.html', window.location.origin);
      target.searchParams.set('school', school);
      if (student) target.searchParams.set('student', student);
      if (teacher) target.searchParams.set('teacher', teacher);
      return target.href;
    }

    const target = new URL('/verify.html', window.location.origin);
    target.searchParams.set('school', school);
    if (student) target.searchParams.set('student', student);
    if (teacher) target.searchParams.set('teacher', teacher);
    return target.href;
  }

  async function startQrScanner() {
    const modal = document.getElementById('qr-scanner-modal');
    const reader = document.getElementById('qr-reader');
    const retry = document.getElementById('qr-scan-retry');
    if (!modal || !reader) return;

    if (qrScanner) {
      try { await qrScanner.stop(); } catch (_) {}
      try { qrScanner.clear(); } catch (_) {}
      qrScanner = null;
    }
    reader.innerHTML = '';
    retry?.classList.add('hidden');
    qrStatus('Requesting camera access…');

    try {
      const Html5Qrcode = await loadQrScannerLibrary();
      qrScanner = new Html5Qrcode('qr-reader');
      let handled = false;
      await qrScanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: Math.min(260, Math.max(180, Math.floor(window.innerWidth * 0.58))), height: Math.min(260, Math.max(180, Math.floor(window.innerWidth * 0.58))) }, aspectRatio: 1 },
        async decodedText => {
          if (handled) return;
          handled = true;
          try {
            const destination = resolveQrDestination(decodedText);
            qrStatus('QR code found. Opening verification…');
            await qrScanner.stop();
            qrScanner.clear();
            qrScanner = null;
            modal.classList.remove('open');
            modal.setAttribute('aria-hidden', 'true');
            document.body.classList.remove('qr-scanner-open');
            window.location.href = destination;
          } catch (err) {
            handled = false;
            qrStatus(err.message || 'That QR code is not supported.', true);
          }
        },
        () => {}
      );
      qrStatus('Point the camera at the student QR code.');
    } catch (err) {
      qrStatus(err?.message || 'Camera access failed. Allow camera permission and try again.', true);
      retry?.classList.remove('hidden');
    }
  }

  function openQrScanner() {
    const modal = document.getElementById('qr-scanner-modal');
    if (!modal) return;
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('qr-scanner-open');
    startQrScanner();
  }

  document.getElementById('qr-scan-header')?.addEventListener('click', openQrScanner);
  document.querySelectorAll('[data-qr-close]').forEach(el => el.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); closeQrScanner(); }));
  document.getElementById('qr-scan-retry')?.addEventListener('click', startQrScanner);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeQrScanner(); });

  /** Read teacher session for preview stats (frontend-only until API) */
  function teacherPreview(snap) {
    let extra = {};
    try { extra = JSON.parse(localStorage.getItem('sc_teacher_session') || '{}'); } catch (_) {}
    return {
      name: snap.displayName || extra.teacherName || 'Teacher',
      school: snap.schoolName || extra.schoolName || 'Your school',
      stats: [
        { val: extra.classesCount != null ? extra.classesCount : '—', lbl: 'Classes' },
        { val: extra.studentsCount != null ? extra.studentsCount : '—', lbl: 'Students' },
        { val: extra.pendingScores != null ? extra.pendingScores : '—', lbl: 'Pending' }
      ],
      path: '/teacher.html'
    };
  }

  /** Read student session for preview stats */
  function studentPreview(snap, account) {
    let extra = {};
    if (account) {
      extra = account;
      // A specific child was requested: never fall back to the active child's name/school.
      snap = { displayName: null, schoolName: null };
    } else {
      try {
        extra = JSON.parse(localStorage.getItem('sc_student_session') || localStorage.getItem('sc_student') || '{}');
      } catch (_) {}
    }

    const student = extra.student || {};
    const data = extra.DATA || {};
    const results = Array.isArray(extra.UNLOCKED_RESULTS)
      ? extra.UNLOCKED_RESULTS
      : Object.values(data.results || student.results || {});
    const latest = results.slice().sort((a,b) => Number(b.viewedAt || b.publishedAt || b.createdAt || 0) - Number(a.viewedAt || a.publishedAt || a.createdAt || 0))[0] || {};
    const averages = results.map(r => Number(r.average)).filter(Number.isFinite);
    const average = averages.length ? (averages.reduce((a,b)=>a+b,0)/averages.length).toFixed(1).replace(/\.0$/,'') : (student.average != null ? student.average : '—');
    const attendance = latest.attendance || extra.attendance || student.attendance || null;
    const attendanceValue = attendance && typeof attendance === 'object'
      ? (attendance.rate != null ? `${attendance.rate}%` : (attendance.present != null ? attendance.present : '—'))
      : (attendance != null ? attendance : '—');
    const name = student.name || student.fullName || student.studentName
      || [student.firstName, student.lastName].filter(Boolean).join(' ').trim()
      || snap.displayName || extra.displayName || extra.studentName || extra.name
      || 'Student';
    const school = snap.schoolName || extra.schoolName || extra.school?.schoolName || extra.school?.name
      || (window.SCHOOLCORE_CONFIG && (window.SCHOOLCORE_CONFIG.schoolName || window.SCHOOLCORE_CONFIG.appFullName))
      || 'Your school';

    return {
      name,
      school,
      photoUrl: student.photoUrl || student.photo || extra.photoUrl || '',
      stats: [
        { val: average, lbl: 'Average' },
        { val: latest.position ?? student.position ?? extra.position ?? '—', lbl: 'Position' },
        { val: attendanceValue, lbl: 'Attend.' }
      ],
      path: '/student.html'
    };
  }

  function renderPreviewCard(type, data) {
    const stats = data.stats.map(s => `
      <div class="preview-stat">
        <div class="val">${s.val}</div>
        <div class="lbl">${s.lbl}</div>
      </div>`).join('');
    const escAttr = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const first = String(data.name || 'Student').trim().split(/\s+/)[0];
    const cta = data.childKey && data.multi
      ? `Open ${escAttr(first)}'s portal`
      : `Open ${type === 'teacher' ? 'Teacher' : 'Student'} portal`;
    return `
      <div class="preview-card${data.active && data.multi ? ' is-active' : ''}" data-go="${data.path}"${data.childKey ? ` data-child-key="${escAttr(data.childKey)}"` : ''}>
        <div class="preview-head">
          <div class="preview-avatar ${type}${type === 'student' && data.photoUrl ? ' has-photo' : ''}">
            ${type === 'student' && data.photoUrl
              ? `<img src="${String(data.photoUrl).replace(/"/g, '&quot;')}" alt="${String(data.name || 'Student').replace(/"/g, '&quot;')}" loading="eager" referrerpolicy="no-referrer">`
              : `<i class="fa-solid ${type === 'teacher' ? 'fa-chalkboard-user' : 'fa-user-graduate'}"></i>`}
          </div>
          <div class="preview-meta">
            <div class="name">${data.name}</div>
            <div class="sub">${data.school} · ${type === 'teacher' ? 'Teacher' : 'Student'}</div>
          </div>
        </div>
        <div class="preview-stats">${stats}</div>
        <div class="preview-cta">
          <span>${cta}</span>
          <i class="fa-solid fa-chevron-right"></i>
        </div>
      </div>`;
  }

  function openTRVerify() {
    let modal = document.getElementById('TR-verify-modal');
    if (modal) { modal.classList.add('open'); document.body.classList.add('modal-open'); return; }

    modal = document.createElement('div');
    modal.id = 'TR-verify-modal';
    modal.className = 'TR-modal';
    modal.innerHTML = `
      <div class="TR-backdrop" data-TR-close></div>
      <section class="TR-dialog" role="dialog" aria-modal="true" aria-labelledby="TR-title">
        <button class="TR-close" type="button" aria-label="Close" data-TR-close><i class="fa-solid fa-xmark"></i></button>
        <div class="TR-icon"><i class="fa-solid fa-shield-halved"></i></div>
        <div class="TR-kicker">Verification Centre</div>
        <h2 id="TR-title">TR Verify</h2>
        <p>Choose what you want to verify.</p>
        <div class="TR-grid">
          <a href="/verify.html"><i class="fa-solid fa-user-graduate"></i><span>Verify Student</span><small>Check a student record</small></a>
          <a href="/verify.html"><i class="fa-solid fa-chalkboard-user"></i><span>Verify Teacher</span><small>Check a teacher record</small></a>
          <a href="/find-school.html"><i class="fa-solid fa-school"></i><span>Verify School</span><small>Find and confirm a school</small></a>
          <a href="/verify-result.html"><i class="fa-solid fa-database"></i><span>Verify Data</span><small>Confirm published academic data</small></a>
        </div>
      </section>`;
    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add('open'));
    document.body.classList.add('modal-open');
    modal.addEventListener('click', (e) => {
      if (e.target.closest('[data-TR-close]')) closeTRVerify();
    });
    document.addEventListener('keydown', handleTREscape, { once: true });
  }

  function handleTREscape(e) {
    if (e.key === 'Escape') closeTRVerify();
  }

  function closeTRVerify() {
    const modal = document.getElementById('TR-verify-modal');
    if (!modal) return;
    modal.classList.remove('open');
    document.body.classList.remove('modal-open');
  }

  /** Parent dashboard: one card per signed-in child. */
  function renderChildrenDashboard(snap) {
    const SA = window.SCStudentAccounts;
    const accounts = SA ? SA.list() : [];
    if (!accounts.length) return renderPreviewCard('student', studentPreview(snap));
    const activeKey = SA.activeKey();
    const multi = accounts.length > 1;
    const summary = multi
      ? `<div class="children-summary"><i class="fa-solid fa-users"></i><span><strong>${accounts.length} children</strong> signed in</span></div>`
      : '';
    const cards = accounts.map((a) => {
      const key = SA.keyOf(a);
      return renderPreviewCard('student', Object.assign(studentPreview(snap, a), { childKey: key, active: key === activeKey, multi }));
    }).join('');
    const add = `<button type="button" class="btn btn-ghost btn-sm" data-go="/student.html?addChild=1" style="width:100%;margin-bottom:14px"><i class="fa-solid fa-plus"></i> Add another child</button>`;
    return summary + cards + add;
  }

  function renderHome(container, snap) {
    let roleHtml = '';
    if (snap.isTeacher) {
      roleHtml = renderPreviewCard('teacher', teacherPreview(snap));
    } else if (snap.isStudent) {
      roleHtml = renderChildrenDashboard(snap);
    } else {
      // Guest: dual entry cards (compact)
      roleHtml = `
        <div class="launcher-grid" style="margin-bottom:14px">
          <button type="button" class="app-tile" data-go="/teacher.html">
            <div class="tile-icon teacher"><i class="fa-solid fa-chalkboard-user"></i></div>
            <div><div class="tile-title">Teachers</div><div class="tile-desc">Sign in to your workspace</div></div>
          </button>
          <button type="button" class="app-tile" data-go="/student.html">
            <div class="tile-icon student"><i class="fa-solid fa-user-graduate"></i></div>
            <div><div class="tile-title">Students</div><div class="tile-desc">Results, fees & profile</div></div>
          </button>
        </div>`;
    }

    container.innerHTML = `
      <div class="module-view">
        <!-- Primary ad carousel (replaces greeting) -->
        <div class="sc-ad-slot" id="ad-slot-hero"></div>

        ${roleHtml ? `
        <div class="launcher-section">
          <h2>${snap.isAuthenticated ? 'Your dashboard' : 'Workspaces'}</h2>
          <div id="role-area">${roleHtml}</div>
        </div>` : ''}

        <div class="launcher-section">
          <h2>Tools</h2>
          <div class="launcher-grid" id="tools-grid"></div>
        </div>

        ${snap.isAuthenticated ? `
        <div class="mt-4">
          <button class="btn btn-ghost btn-sm" id="btn-logout">Sign out</button>
        </div>` : ''}
      </div>`;

    const toolsGrid = $('#tools-grid', container);
    HOME_TOOLS.forEach(m => toolsGrid && toolsGrid.appendChild(makeTile(m)));

    // Tapping a child's card makes that child the active one before the portal opens
    container.querySelectorAll('[data-child-key]').forEach(el => {
      el.addEventListener('click', () => {
        if (window.SCStudentAccounts) window.SCStudentAccounts.setActive(el.getAttribute('data-child-key'));
      });
    });

    // Wire preview / guest tiles
    container.querySelectorAll('[data-go]').forEach(el => {
      el.addEventListener('click', () => { window.location.href = el.getAttribute('data-go'); });
    });
    $('#btn-logout', container)?.addEventListener('click', async () => {
      await Auth.logout();
      Router.navigate('/');
    });

    // Mount ad carousels
    if (window.MYSCHOOLAds) {
      // Keep promotional campaigns in one place: the homepage hero slot.
      window.MYSCHOOLAds.mount($('#ad-slot-hero', container), { compact: false, placement: 'homepage' });
    }
  }

  function renderMore(container, snap) {
    const theme = document.documentElement.getAttribute('data-theme') || 'dark';
    container.innerHTML = `
      <div class="module-view">
        <div style="margin-bottom:14px">
          <h1 style="font-size:1.3rem;font-family:var(--sc-font-display)">More</h1>
          <p class="text-secondary text-sm">Tools, news, notifications & links</p>
        </div>

        <!-- Education Hub widget (replaces ad in More) -->
        <div class="launcher-section">
          <div id="edu-widget-slot"></div>
        </div>

        <!-- Student calculator -->
        <div class="launcher-section">
          <h2>Student calculator</h2>
          <div id="calc-slot"></div>
        </div>

        <!-- Exam boards & result portals -->
        <div class="section-card">
          <h3>Exam boards & results</h3>
          <div class="link-grid">
            <a class="link-chip" href="https://www.waecdirect.org" target="_blank" rel="noopener"><i class="fa-solid fa-file-lines"></i><span>WAEC results</span></a>
            <a class="link-chip" href="https://www.mynecoexams.com" target="_blank" rel="noopener"><i class="fa-solid fa-file-circle-check"></i><span>NECO results</span></a>
            <a class="link-chip" href="https://www.jamb.gov.ng" target="_blank" rel="noopener"><i class="fa-solid fa-bullseye"></i><span>JAMB</span></a>
            <a class="link-chip" href="https://www.nabteb.gov.ng" target="_blank" rel="noopener"><i class="fa-solid fa-clipboard-list"></i><span>NABTEB</span></a>
            <a class="link-chip" href="/verify-result.html"><i class="fa-solid fa-shield-halved"></i><span>Verify result</span></a>
            <a class="link-chip" href="/check-result.html"><i class="fa-solid fa-magnifying-glass"></i><span>Check result</span></a>
          </div>
        </div>

        <!-- Universities & admissions -->
        <div class="section-card">
          <h3>Universities & admissions</h3>
          <div class="link-grid">
            <a class="link-chip" href="https://www.nuc.edu.ng" target="_blank" rel="noopener"><i class="fa-solid fa-landmark"></i><span>NUC</span></a>
            <a class="link-chip" href="https://www.ui.edu.ng" target="_blank" rel="noopener"><i class="fa-solid fa-building-columns"></i><span>UI</span></a>
            <a class="link-chip" href="https://www.unilag.edu.ng" target="_blank" rel="noopener"><i class="fa-solid fa-building-columns"></i><span>UNILAG</span></a>
            <a class="link-chip" href="https://www.oauife.edu.ng" target="_blank" rel="noopener"><i class="fa-solid fa-building-columns"></i><span>OAU</span></a>
            <a class="link-chip" href="https://www.abu.edu.ng" target="_blank" rel="noopener"><i class="fa-solid fa-building-columns"></i><span>ABU</span></a>
            <a class="link-chip" href="https://www.unn.edu.ng" target="_blank" rel="noopener"><i class="fa-solid fa-building-columns"></i><span>UNN</span></a>
          </div>
        </div>

        <!-- Study & utilities -->
        <div class="section-card">
          <h3>Study & utilities</h3>
          <div class="link-grid">
            <a class="link-chip" href="https://www.google.com/search?q=scholarship+nigeria" target="_blank" rel="noopener"><i class="fa-solid fa-award"></i><span>Scholarships</span></a>
            <a class="link-chip" href="https://nyif.nmfb.com.ng" target="_blank" rel="noopener"><i class="fa-solid fa-hand-holding-dollar"></i><span>NYIF</span></a>
            <a class="link-chip" href="https://www.education.gov.ng" target="_blank" rel="noopener"><i class="fa-solid fa-landmark-dome"></i><span>Fed. Education</span></a>
            <a class="link-chip" href="https://sabuss.com/bilpay7" target="_blank" rel="noopener"><i class="fa-solid fa-mobile-screen"></i><span>Airtime</span></a>
            <a class="link-chip" href="/teacher-network.html"><i class="fa-solid fa-people-arrows"></i><span>Teacher Network</span></a>
            <a class="link-chip" href="/manual-publish.html"><i class="fa-solid fa-certificate"></i><span>Digital Certificate</span></a>
            <a class="link-chip" href="/print-logins.html"><i class="fa-solid fa-print"></i><span>Print Login</span></a>
            <a class="link-chip" href="/partner.html"><i class="fa-solid fa-handshake"></i><span>Become a partner</span></a>
            <a class="link-chip" href="/advertise.html"><i class="fa-solid fa-bullhorn"></i><span>Advertise with us</span></a>
            <a class="link-chip" href="/support.html"><i class="fa-solid fa-headset"></i><span>Support</span></a>
            <a class="link-chip" href="/feedback.html"><i class="fa-solid fa-message"></i><span>Feedback</span></a>
            <a class="link-chip" href="/find-school.html"><i class="fa-solid fa-school"></i><span>School Directory</span></a>
          </div>
        </div>

        <!-- Appearance & account -->
        <div class="card" style="padding:4px 16px;margin-bottom:14px">
          <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 0;border-bottom:1px solid var(--sc-border)">
            <div>
              <div style="font-weight:600;font-size:0.95rem">Appearance</div>
              <div class="text-xs text-secondary">Day / Night mode</div>
            </div>
            <button type="button" class="theme-switch ${theme === 'light' ? 'on' : ''}" id="theme-switch" aria-label="Toggle day night"></button>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 0;border-bottom:1px solid var(--sc-border)">
            <span style="font-weight:500">Role</span>
            <span class="text-secondary text-sm">${snap.role || 'guest'}</span>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 0">
            <span style="font-weight:500">School</span>
            <span class="text-secondary text-sm">${snap.schoolName || '—'}</span>
          </div>
        </div>

        <!-- About -->
        <div class="section-card" style="text-align:center">
          <div style="font-family:var(--sc-font-display);font-weight:800;font-size:1.1rem;margin-bottom:4px">My School</div>
          <div class="text-sm text-secondary" style="margin-bottom:8px">Your school tools, connected</div>
          <div class="text-xs text-muted">Version 1.0.0</div>
          <div class="text-xs text-muted" style="margin-top:4px">Powered by Trust Record</div>
          <div class="flex gap-2" style="justify-content:center;margin-top:12px;flex-wrap:wrap">
            <a href="/school-admin.html" class="btn btn-ghost btn-sm">School Admin</a>
            <a href="/about.html" class="btn btn-ghost btn-sm">About Trust Record</a>
          </div>
        </div>

        ${snap.isAuthenticated
          ? `<button class="btn btn-ghost" style="width:100%;margin-bottom:24px" id="btn-logout">Sign out</button>`
          : `<div class="flex gap-2" style="justify-content:center;margin-bottom:24px">
               <a class="btn btn-primary btn-sm" href="/teacher.html">Teacher sign in</a>
               <a class="btn btn-ghost btn-sm" href="/student.html">Student sign in</a>
             </div>`}
      </div>`;

    // Mount widgets
    if (window.MYSCHOOLEduWidget) window.MYSCHOOLEduWidget.mount(container.querySelector('#edu-widget-slot'));
    if (window.MYSCHOOLCalculator) window.MYSCHOOLCalculator.mount(container.querySelector('#calc-slot'));

    const sw = $('#theme-switch', container);
    sw?.addEventListener('click', () => {
      if (window.SchoolCoreTheme) {
        window.SchoolCoreTheme.toggle();
        sw.classList.toggle('on', window.SchoolCoreTheme.current() === 'light');
        return;
      }
      const cur = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try {
        localStorage.setItem('sc_theme', next);
        localStorage.setItem('kok-theme', next === 'light' ? 'day' : 'night');
      } catch (_) {}
      sw.classList.toggle('on', next === 'light');
      const icon = document.getElementById('theme-icon-header');
      if (icon) icon.className = next === 'light' ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.content = next === 'light' ? '#F4F5FA' : '#06060F';
    });

    $('#btn-logout', container)?.addEventListener('click', async () => {
      await Auth.logout();
      Router.navigate('/');
    });
  }



  function renderChat(container) {
    container.innerHTML = `<div class="module-view"><div id="chat-root"></div></div>`;
    if (window.SchoolCoreChat) window.SchoolCoreChat.mount(container.querySelector('#chat-root'));
  }

  function renderNotifications(container, snap) {
    container.innerHTML = `
      <div class="module-view">
        <div class="notif-page-head">
          <div>
            <button type="button" class="btn btn-ghost btn-sm" id="notif-back" style="margin-bottom:8px">← Back</button>
            <h1>Notifications</h1>
            <p class="text-secondary text-sm">Updates from My School</p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="notif-refresh">Refresh</button>
        </div>
        <div id="notif-page-slot"></div>
      </div>`;
    const slot = container.querySelector('#notif-page-slot');
    const load = () => {
      if (window.SchoolCoreNotifications) window.SchoolCoreNotifications.mount(slot);
    };
    load();
    container.querySelector('#notif-back')?.addEventListener('click', () => { if (window.history.length > 1) window.history.back(); else Router.navigate('/'); });
    container.querySelector('#notif-refresh')?.addEventListener('click', load);
  }

  function setNavActive(key) {
    $$('[data-nav]').forEach(el => el.classList.toggle('active', el.dataset.nav === key));
  }

  function updateChrome(snap) {
    const chip = $('#profile-chip');
    if (chip) {
      if (snap.isAuthenticated) {
        chip.classList.remove('hidden');
        const avatar = chip.querySelector('.avatar');
        if (snap.isStudent) {
          let saved = {};
          try { saved = JSON.parse(localStorage.getItem('sc_student_session') || localStorage.getItem('sc_student') || '{}'); } catch (_) {}
          const student = saved.student || {};
          const photo = student.photoUrl || student.photo || saved.photoUrl || '';
          const name = student.name || student.fullName || student.studentName
            || [student.firstName, student.lastName].filter(Boolean).join(' ').trim()
            || snap.displayName || saved.displayName || saved.studentName || saved.name
            || 'Student';
          if (photo) {
            avatar.innerHTML = `<img src="${String(photo).replace(/"/g, '&quot;')}" alt="${String(name).replace(/"/g, '&quot;')}" loading="eager" referrerpolicy="no-referrer">`;
            avatar.classList.add('photo');
          } else {
            avatar.textContent = (String(name).trim()[0] || 'S').toUpperCase();
            avatar.classList.remove('photo');
          }
          chip.querySelector('.name').textContent = String(name).trim().slice(0, 5) || 'Student';
          chip.querySelector('.name').title = String(name).trim();
          const n = window.SCStudentAccounts ? window.SCStudentAccounts.count() : 1;
          let badge = chip.querySelector('.chip-count');
          if (n > 1) {
            if (!badge) { badge = document.createElement('span'); badge.className = 'chip-count'; chip.appendChild(badge); }
            badge.textContent = n + ' kids';
          } else if (badge) badge.remove();
        } else {
          avatar.textContent = (snap.displayName || 'U')[0].toUpperCase();
          avatar.classList.remove('photo');
          const displayName = snap.displayName || 'User';
          chip.querySelector('.name').textContent = String(displayName).trim().slice(0, 5) || 'User';
          chip.querySelector('.name').title = String(displayName).trim();
        }
      } else chip.classList.add('hidden');
    }
  }

  function boot() {
    const main = $('#app-main');
    if (!main) return;

    Router.register('/', () => {
      const snap = Auth.getSnapshot();
      renderHome(main, snap);
      setNavActive('home');
      updateChrome(snap);
    });
    Router.register('/more', () => {
      const snap = Auth.getSnapshot();
      renderMore(main, snap);
      setNavActive('more');
      updateChrome(snap);
    });
    Router.register('/chat', () => {
      renderChat(main);
      setNavActive('chat');
      updateChrome(Auth.getSnapshot());
    });
    Router.register('/notifications', () => {
      const snap = Auth.getSnapshot();
      renderNotifications(main, snap);
      setNavActive('more'); // soft highlight
      updateChrome(snap);
    });
    Router.register('*', () => Router.navigate('/', true));

    Auth.onChange((snap) => {
      const path = Router.getPath();
      if (path === '/') renderHome(main, snap);
      else if (path === '/more') renderMore(main, snap);
      else if (path === '/chat') renderChat(main);
      else if (path === '/notifications') renderNotifications(main, snap);
      updateChrome(snap);
    });

    document.body.addEventListener('click', (e) => {
      const nav = e.target.closest('[data-nav]');
      if (!nav) return;
      e.preventDefault();
      const t = nav.dataset.nav;
      if (t === 'home') Router.navigate('/');
      else if (t === 'chat') Router.navigate('/chat');
      else if (t === 'teacher') window.location.href = '/teacher.html';
      else if (t === 'student') window.location.href = '/student.html';
      else if (t === 'more') Router.navigate('/more');
    });

    Router.start();
    requestAnimationFrame(() => setTimeout(() => { hideSplash(); startOnboardingIfNeeded(); }, 350));

    const offlineEl = document.createElement('div');
    offlineEl.style.cssText = 'display:none;position:fixed;bottom:calc(var(--sc-nav-height)+10px);left:50%;transform:translateX(-50%);z-index:150;background:var(--sc-bg-card);color:var(--sc-text);padding:8px 14px;border-radius:999px;font-size:12px;border:1px solid var(--sc-border)';
    offlineEl.textContent = 'You are offline';
    document.body.appendChild(offlineEl);
    const sync = () => { offlineEl.style.display = navigator.onLine ? 'none' : 'block'; };
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    sync();
  }

  // Never leave the app trapped behind a splash if a remote module is slow.
  setTimeout(hideSplash, 6000);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
