/* Offices navigation — collapsible slide-in menu opened from the app shell's bottom navigation (app.html).
   Office list mirrors functions/services/officeCatalog.js (a test keeps them in sync). */
(function () {
  'use strict';
  if (window.__officeNavLoaded) return; window.__officeNavLoaded = true;

  var DATA = {"layers":{"1":"Central Management","2":"Academic Operations","3":"Student Administration","4":"Finance & Human Resources","5":"Support Services","6":"Accountability & Intelligence"},"offices":[{"k":"principal","l":"Principal's Office","s":"Principal","f":"principal.html","y":1,"i":"fa-user-tie","t":"Head of the school — whole-school oversight and approvals"},{"k":"vice_principal","l":"Vice Principal's Office","s":"Vice Principal","f":"vice-principal.html","y":1,"i":"fa-user-shield","t":"Academic and administrative oversight (single Vice Principal)"},{"k":"vice_principal_academics","l":"Vice Principal (Academics)","s":"VP Academics","f":"vice-principal-academics.html","y":1,"i":"fa-graduation-cap","t":"Teachers, HODs, examinations, results and curriculum"},{"k":"vice_principal_admin","l":"Vice Principal (Administration)","s":"VP Administration","f":"vice-principal-administration.html","y":1,"i":"fa-briefcase","t":"Attendance, welfare, discipline and school operations"},{"k":"head_teacher","l":"Head Teacher's Office","s":"Head Teacher","f":"head-teacher.html","y":2,"i":"fa-chalkboard-user","t":"Primary-school supervision, teachers and classrooms"},{"k":"hod","l":"Department Management (HOD)","s":"HOD","f":"hod.html","y":2,"i":"fa-sitemap","t":"Your department’s teachers, subjects and classes"},{"k":"examination","l":"Examination Office","s":"Examination Officer","f":"examination-office.html","y":2,"i":"fa-file-signature","t":"Examination review and approval"},{"k":"academic_coordinator","l":"Academic Coordinator","s":"Academic Coordinator","f":"academic-coordinator.html","y":2,"i":"fa-book-open-reader","t":"Curriculum and academic coordination"},{"k":"registrar","l":"Registrar's Office","s":"Registrar","f":"registrar.html","y":3,"i":"fa-folder-open","t":"Official student registration and records"},{"k":"admissions","l":"Admissions Office","s":"Admissions Officer","f":"admissions-office.html","y":3,"i":"fa-door-open","t":"Applications and admission decisions"},{"k":"student_affairs","l":"Student Affairs Office","s":"Student Affairs Officer","f":"student-affairs.html","y":3,"i":"fa-people-group","t":"Student conduct, welfare and follow-up"},{"k":"counselling","l":"Guidance & Counselling Office","s":"Counsellor","f":"counselling.html","y":3,"i":"fa-hand-holding-heart","t":"Appointment administration"},{"k":"school_administration","l":"School Administration Office","s":"Administrator","f":"school-administration.html","y":4,"i":"fa-building","t":"Administrative tasks and coordination"},{"k":"human_resources","l":"Human Resources & Staff","s":"HR Officer","f":"human-resources.html","y":4,"i":"fa-id-badge","t":"Staff profiles, leave, attendance and performance"},{"k":"procurement","l":"Procurement Office","s":"Procurement Officer","f":"procurement.html","y":4,"i":"fa-cart-shopping","t":"Purchasing and supplier requests"},{"k":"library","l":"Library Management Office","s":"Librarian","f":"library.html","y":5,"i":"fa-book","t":"Catalogue and circulation"},{"k":"ict","l":"ICT Management Office","s":"ICT Officer","f":"ict.html","y":5,"i":"fa-laptop-code","t":"Assets and service requests"},{"k":"facilities","l":"Facilities & Inventory","s":"Facilities Officer","f":"facilities.html","y":5,"i":"fa-warehouse","t":"Assets, stock levels, repairs and responsible officers"},{"k":"health","l":"Health & Clinic","s":"Clinic Officer","f":"health.html","y":5,"i":"fa-kit-medical","t":"Clinic visit log and follow-ups"},{"k":"transport","l":"Transport Office","s":"Transport Officer","f":"transport.html","y":5,"i":"fa-bus","t":"Routes, vehicles and drivers"},{"k":"sports","l":"Sports & Activities","s":"Sports Coordinator","f":"sports.html","y":5,"i":"fa-futbol","t":"Clubs, teams, events and competitions"},{"k":"security","l":"Security Office","s":"Security Officer","f":"security.html","y":5,"i":"fa-shield-halved","t":"Visitors, gate passes and incidents"},{"k":"internal_audit","l":"Internal Audit","s":"Internal Auditor","f":"internal-audit.html","y":6,"i":"fa-magnifying-glass-chart","t":"Independent checks and accountability reports"}]};
  var PORTALS = [
    { l: 'Central Admin', f: 'school-admin.html', i: 'fa-user-gear', t: 'School settings, students, teachers, offices and billing' },
    { l: 'Teacher Portal', f: 'teacher.html', i: 'fa-chalkboard-user', t: 'Classes, attendance, scores and student results' },
    { l: 'Student Portal', f: 'student.html', i: 'fa-user-graduate', t: 'Results, timetable, notices and fees' },
    { l: 'Bursary', f: 'bursar.html', i: 'fa-coins', t: 'Fees, debts, pending payments and purchase obligations' }
  ];
  var GROUPS = [{ id: 'portals', title: 'Portals', sub: 'Admin, teachers, students & bursary', icon: 'fa-compass', items: PORTALS }];
  Object.keys(DATA.layers).sort().forEach(function (n) {
    var items = DATA.offices.filter(function (o) { return String(o.y) === n; }).map(function (o) { return { l: o.l, s: o.s, f: o.f, i: o.i, t: o.t }; });
    if (items.length) GROUPS.push({ id: 'layer' + n, title: DATA.layers[n], sub: items.length + (items.length === 1 ? ' office' : ' offices'), icon: ['', 'fa-landmark', 'fa-book-open', 'fa-users', 'fa-wallet', 'fa-screwdriver-wrench', 'fa-scale-balanced'][+n] || 'fa-building', items: items });
  });

  var ALIASES = { '': 'index.html', teacher: 'teacher.html', student: 'student.html', bursar: 'bursar.html' };
  function currentFile() {
    var seg = (location.pathname.split('/').pop() || '').split('?')[0];
    if (ALIASES.hasOwnProperty(seg)) return ALIASES[seg];
    return /\.html?$/i.test(seg) ? seg : seg + '.html';
  }
  var HERE = currentFile();

  var CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
  var SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.5" y2="16.5"/></svg>';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  var root, backdrop, panel, body, empty, input, launchers = [], lastFocus = null, isOpen = false, navTimer = null;

  function build() {
    root = document.createElement('div'); root.className = 'ofn-root';
    var html = '<div class="ofn-backdrop" data-ofn-close></div>' +
      '<aside class="ofn-panel" role="dialog" aria-modal="true" aria-labelledby="ofn-title" tabindex="-1" aria-hidden="true">' +
      '<div class="ofn-grab" aria-hidden="true"></div>' +
      '<header class="ofn-head"><div class="ofn-badge"><i class="fa-solid fa-building-columns" aria-hidden="true"></i></div>' +
      '<div class="ofn-ttl"><h2 id="ofn-title">School offices</h2><p>Jump to any office or portal</p></div>' +
      '<button type="button" class="ofn-x" data-ofn-close aria-label="Close offices menu">&times;</button></header>' +
      '<div class="ofn-search">' + SEARCH + '<input class="ofn-q" type="search" placeholder="Search offices…" aria-label="Search offices" autocomplete="off" autocapitalize="off" spellcheck="false"></div>' +
      '<div class="ofn-body">';
    GROUPS.forEach(function (g) {
      var has = g.items.some(function (it) { return it.f === HERE; });
      html += '<section class="ofn-group" data-group="' + g.id + '" data-here="' + (has ? 1 : 0) + '">' +
        '<button type="button" class="ofn-gh" aria-expanded="false" aria-controls="ofn-gl-' + g.id + '">' +
        '<span class="ofn-gi"><i class="fa-solid ' + g.icon + '" aria-hidden="true"></i></span>' +
        '<span class="ofn-gt"><b>' + esc(g.title) + '</b><small>' + esc(g.sub) + '</small></span>' +
        '<span class="ofn-count">' + g.items.length + '</span><span class="ofn-chev">' + CHEV + '</span></button>' +
        '<div class="ofn-gl" id="ofn-gl-' + g.id + '" role="region" aria-label="' + esc(g.title) + '"><div class="ofn-gl-in">';
      g.items.forEach(function (it) {
        var cur = it.f === HERE;
        html += '<a class="ofn-item" href="' + esc(it.f) + '"' + (cur ? ' aria-current="page"' : '') + ' data-q="' + esc((it.l + ' ' + (it.s || '') + ' ' + it.t + ' ' + g.title).toLowerCase()) + '">' +
          '<span class="ofn-ii"><i class="fa-solid ' + it.i + '" aria-hidden="true"></i></span>' +
          '<span class="ofn-it"><b>' + esc(it.l) + '</b><small>' + esc(it.t) + '</small></span>' +
          (cur ? '<span class="ofn-here">You are here</span>' : '<i class="fa-solid fa-chevron-right ofn-go" aria-hidden="true"></i>') + '</a>';
      });
      html += '</div></div></section>';
    });
    html += '<div class="ofn-empty">No office matches your search.</div></div>' +
      '<footer class="ofn-foot">Each office still requires its own sign-in.</footer></aside>';
    root.innerHTML = html;
    document.body.appendChild(root);
    backdrop = root.querySelector('.ofn-backdrop'); panel = root.querySelector('.ofn-panel'); body = root.querySelector('.ofn-body');
    empty = root.querySelector('.ofn-empty'); input = root.querySelector('.ofn-q');

    root.addEventListener('click', function (e) {
      if (e.target.closest('[data-ofn-close]')) { close(); return; }
      var gh = e.target.closest('.ofn-gh');
      if (gh) { toggleGroup(gh.parentNode); return; }
      var a = e.target.closest('a.ofn-item');
      if (a) {
        if (a.getAttribute('aria-current') === 'page') { e.preventDefault(); close(); return; }
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;   // let "open in new tab" work
        e.preventDefault(); var href = a.getAttribute('href'); close();      // close the menu, then open the page
        clearTimeout(navTimer); navTimer = setTimeout(function () { location.href = href; }, 230);
      }
    });
    input.addEventListener('input', filter);
    document.addEventListener('keydown', onKey);
    swipeToClose();
    openDefault();
  }

  function setGroup(sec, open) {
    sec.classList.toggle('ofn-open', open);
    sec.querySelector('.ofn-gh').setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  function toggleGroup(sec) {
    var willOpen = !sec.classList.contains('ofn-open');
    if (!input.value.trim()) root.querySelectorAll('.ofn-group.ofn-open').forEach(function (o) { if (o !== sec) setGroup(o, false); }); // one open at a time
    setGroup(sec, willOpen);
    if (willOpen) setTimeout(function () { sec.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, 60);
  }
  function openDefault() {
    var secs = root.querySelectorAll('.ofn-group');
    secs.forEach(function (s) { setGroup(s, false); });
    var here = root.querySelector('.ofn-group[data-here="1"]') || secs[0];
    if (here) setGroup(here, true);
  }
  function filter() {
    var q = input.value.trim().toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim(), any = false;
    root.querySelectorAll('.ofn-group').forEach(function (sec) {
      var shown = 0;
      sec.querySelectorAll('.ofn-item').forEach(function (a) { var hay = ' ' + a.getAttribute('data-q').replace(/[^a-z0-9 ]+/g, ' '); var m = !q || q.split(/\s+/).every(function (t) { return hay.indexOf(' ' + t) > -1; });   /* match from the start of a word */ a.style.display = m ? '' : 'none'; if (m) shown++; });
      sec.style.display = shown ? '' : 'none'; if (shown) any = true;
      if (q) setGroup(sec, shown > 0); 
    });
    if (!q) openDefault();
    empty.classList.toggle('ofn-on', !any);
  }

  function focusables() { return Array.prototype.filter.call(panel.querySelectorAll('button,a[href],input'), function (n) { return n.offsetParent !== null; }); }
  function onKey(e) {
    if (!isOpen) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key === 'Tab') {
      var f = focusables(); if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }
  function swipeToClose() {
    var y0 = null, dy = 0;
    var zone = panel.querySelectorAll('.ofn-grab,.ofn-head');
    zone.forEach(function (z) {
      z.addEventListener('touchstart', function (e) { if (window.innerWidth >= 760) return; y0 = e.touches[0].clientY; dy = 0; panel.style.transition = 'none'; }, { passive: true });
      z.addEventListener('touchmove', function (e) { if (y0 == null) return; dy = Math.max(0, e.touches[0].clientY - y0); panel.style.transform = 'translateY(' + dy + 'px)'; }, { passive: true });
      z.addEventListener('touchend', function () { if (y0 == null) return; panel.style.transition = ''; panel.style.transform = ''; var shouldClose = dy > 90; y0 = null; dy = 0; if (shouldClose) close(); });
    });
  }

  // Close whichever existing sidebar / drawer the host page has open so menus never stack.
  function closeHostMenus() {
    try { var s = document.getElementById('op-sidebar'), o = document.getElementById('op-overlay'); if (s) s.classList.remove('open'); if (o) o.classList.remove('open'); } catch (e) {}
    try { if (typeof window.closeDrawer === 'function') window.closeDrawer(); } catch (e) {}
    try { if (typeof window.toggleStudentDrawer === 'function') window.toggleStudentDrawer(false); } catch (e) {}
    try { var d = document.getElementById('mob-drawer'); if (d && d.classList.contains('open')) { d.classList.remove('open'); var b = document.getElementById('mob-backdrop'); if (b) b.classList.remove('open'); document.body.style.overflow = ''; } } catch (e) {}
  }

  function setLaunchState(on) { launchers.forEach(function (b) { b.setAttribute('aria-expanded', on ? 'true' : 'false'); }); }

  function open(trigger) {
    if (isOpen) return;
    if (!root) build();
    closeHostMenus(); clearTimeout(navTimer);
    lastFocus = trigger || document.activeElement; isOpen = true;
    input.value = ''; filter();
    panel.removeAttribute('aria-hidden');
    document.documentElement.classList.add('ofn-lock');
    requestAnimationFrame(function () { backdrop.classList.add('ofn-show'); panel.classList.add('ofn-show'); });
    setLaunchState(true);
    setTimeout(function () { try { panel.focus({ preventScroll: true }); } catch (e) { panel.focus(); } }, 50);
  }
  function close() {
    if (!isOpen) return; isOpen = false;
    backdrop.classList.remove('ofn-show'); panel.classList.remove('ofn-show'); panel.setAttribute('aria-hidden', 'true');
    document.documentElement.classList.remove('ofn-lock');
    setLaunchState(false);
    try { input.blur(); if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true }); } catch (e) {}
  }
  function toggle(e) { if (isOpen) close(); else open(e && e.currentTarget); }

  // The only entry point is the centre "Offices" button in the app shell's bottom navigation (app.html).
  function bind() {
    document.querySelectorAll('[data-offices-open]').forEach(function (b) {
      if (launchers.indexOf(b) < 0) launchers.push(b);
      b.addEventListener('click', toggle);
    });
  }

  window.OfficeNav = { open: function () { open(); }, close: close, toggle: toggle };

  function init() { bind(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
