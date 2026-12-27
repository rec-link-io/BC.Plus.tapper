/**
 * SchoolCore — multi-child (multi-student) sessions.
 *
 * A parent can stay signed in to several children at once. Every child's
 * session is kept in `sc_student_accounts`; the child that is currently open
 * is ALSO mirrored into the legacy `sc_student_session` key, so everything that
 * already reads that key (student portal restore, chat, AI widget, settings,
 * app shell auth) keeps working unchanged.
 *
 * Loaded as a classic script on student.html and app.html.
 */
(function () {
  "use strict";
  var KEY = "sc_student_accounts";
  var ACTIVE = "sc_student_session";
  var LEGACY = "sc_student";

  function parse(raw) { try { return JSON.parse(raw); } catch (_) { return null; } }
  function keyOf(a) { return ((a && a.schoolId) || "") + "::" + ((a && a.studentId) || ""); }

  function read() {
    var s = parse(localStorage.getItem(KEY));
    if (s && Array.isArray(s.accounts)) return s;
    return { v: 1, activeKey: null, accounts: [] };
  }
  function write(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (_) {} }

  /** Pull an already-signed-in single session (from before this feature) into the store. */
  function migrate() {
    var s = read();
    var a = parse(localStorage.getItem(ACTIVE));
    if (a && a.token && a.schoolId && a.studentId) {
      var k = keyOf(a);
      var i = s.accounts.findIndex(function (x) { return keyOf(x) === k; });
      if (i < 0) { s.accounts.push(a); write(s); }
      if (s.activeKey !== k) { s.activeKey = k; write(s); }
    }
    return s;
  }

  function list() { return migrate().accounts.slice(); }
  function count() { return list().length; }
  function activeKey() {
    var a = parse(localStorage.getItem(ACTIVE));
    if (a && a.schoolId && a.studentId) return keyOf(a);
    return read().activeKey;
  }

  /** Save/refresh a child's session and make it the active one. */
  function upsert(session) {
    if (!session || !session.schoolId || !session.studentId) return;
    var s = read();
    var k = keyOf(session);
    var i = s.accounts.findIndex(function (x) { return keyOf(x) === k; });
    if (i >= 0) s.accounts[i] = session; else s.accounts.push(session);
    s.activeKey = k;
    write(s);
    try { localStorage.setItem(ACTIVE, JSON.stringify(session)); } catch (_) {}
  }

  /** Make another stored child the active one (does not reload anything). */
  function setActive(key) {
    var s = read();
    var acc = s.accounts.find(function (x) { return keyOf(x) === key; });
    if (!acc) return false;
    s.activeKey = key;
    write(s);
    try { localStorage.setItem(ACTIVE, JSON.stringify(acc)); } catch (_) {}
    return true;
  }

  /** Sign one child out. Returns the child that became active, or null if none are left. */
  function remove(key) {
    var s = read();
    var wasActive = (activeKey() === key);
    s.accounts = s.accounts.filter(function (x) { return keyOf(x) !== key; });
    var next = null;
    if (wasActive) {
      next = s.accounts[0] || null;
      s.activeKey = next ? keyOf(next) : null;
      try {
        if (next) localStorage.setItem(ACTIVE, JSON.stringify(next));
        else { localStorage.removeItem(ACTIVE); localStorage.removeItem(LEGACY); }
      } catch (_) {}
    }
    write(s);
    return next;
  }

  function clear() {
    try { localStorage.removeItem(KEY); localStorage.removeItem(ACTIVE); localStorage.removeItem(LEGACY); } catch (_) {}
  }

  function info(a) {
    a = a || {};
    var st = a.student || {};
    var name = st.name || st.fullName || st.studentName
      || [st.firstName, st.lastName].filter(Boolean).join(" ").trim()
      || a.displayName || a.studentName || a.name || "Student";
    return {
      key: keyOf(a),
      name: String(name),
      school: a.schoolName || (a.school && (a.school.schoolName || a.school.name)) || "",
      photo: st.photoUrl || st.photo || a.photoUrl || "",
      studentId: a.studentId || ""
    };
  }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ── Switcher modal (student portal) ────────────────────────────────────
  function injectStyle() {
    if (document.getElementById("scsa-style")) return;
    var st = document.createElement("style");
    st.id = "scsa-style";
    st.textContent =
      ".scsa-back{position:fixed;inset:0;z-index:100000;background:rgba(2,3,12,.66);display:flex;align-items:center;justify-content:center;padding:16px}" +
      ".scsa-box{width:min(440px,100%);max-height:calc(100dvh - 32px);overflow:auto;background:var(--bg2,#151826);color:var(--text,#f1f2f8);border:1px solid var(--border2,rgba(255,255,255,.14));border-radius:20px;padding:20px;box-shadow:0 30px 90px rgba(0,0,0,.45);font-family:'DM Sans',system-ui,sans-serif}" +
      ".scsa-box h3{margin:0 0 4px;font-size:17px;font-weight:800}" +
      ".scsa-sub{margin:0 0 14px;font-size:12.5px;color:var(--text2,#9aa0b8);line-height:1.45}" +
      ".scsa-row{display:flex;align-items:center;gap:11px;padding:10px;border-radius:14px;border:1px solid var(--border,rgba(255,255,255,.1));margin-bottom:8px;background:var(--bg3,rgba(255,255,255,.03))}" +
      ".scsa-row.on{border-color:var(--P,#5B6EF5);box-shadow:0 0 0 1px var(--P,#5B6EF5) inset}" +
      ".scsa-row.tap{cursor:pointer}" +
      ".scsa-av{width:40px;height:40px;border-radius:50%;background:var(--P,#5B6EF5);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;overflow:hidden;flex-shrink:0}" +
      ".scsa-av img{width:100%;height:100%;object-fit:cover}" +
      ".scsa-meta{flex:1;min-width:0}" +
      ".scsa-name{font-weight:700;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      ".scsa-school{font-size:11.5px;color:var(--text2,#9aa0b8);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      ".scsa-tag{font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:var(--P,#5B6EF5)}" +
      ".scsa-x{border:0;background:transparent;color:var(--text2,#9aa0b8);font-size:12px;cursor:pointer;padding:6px 8px;border-radius:8px}" +
      ".scsa-x:hover{background:rgba(255,80,80,.12);color:#ff6b6b}" +
      ".scsa-add{width:100%;margin-top:4px;padding:12px;border-radius:14px;border:1.5px dashed var(--border2,rgba(255,255,255,.25));background:transparent;color:var(--text,#fff);font:700 13px 'DM Sans',sans-serif;cursor:pointer}" +
      ".scsa-add:hover{border-color:var(--P,#5B6EF5);color:var(--P,#5B6EF5)}" +
      ".scsa-foot{display:flex;justify-content:space-between;gap:10px;margin-top:14px}" +
      ".scsa-foot button{border:0;background:transparent;font:600 12px 'DM Sans',sans-serif;cursor:pointer;color:var(--text2,#9aa0b8);padding:6px 4px}" +
      ".scsa-foot .danger{color:#ff6b6b}";
    document.head.appendChild(st);
  }

  function openSwitcher(opts) {
    opts = opts || {};
    injectStyle();
    var old = document.getElementById("scsa-modal");
    if (old) old.remove();
    var back = document.createElement("div");
    back.className = "scsa-back";
    back.id = "scsa-modal";

    function close() { back.remove(); }

    function render() {
      var accounts = list();
      var act = activeKey();
      var rows = accounts.map(function (a) {
        var i = info(a);
        var on = i.key === act;
        var initial = (i.name.trim()[0] || "S").toUpperCase();
        var av = i.photo
          ? '<img src="' + esc(i.photo) + '" alt="" referrerpolicy="no-referrer">'
          : esc(initial);
        return '<div class="scsa-row ' + (on ? "on" : "tap") + '" data-k="' + esc(i.key) + '">' +
          '<div class="scsa-av">' + av + '</div>' +
          '<div class="scsa-meta"><div class="scsa-name">' + esc(i.name) + '</div>' +
          '<div class="scsa-school">' + esc(i.school || i.studentId) + '</div></div>' +
          (on ? '<span class="scsa-tag">Viewing</span>' : "") +
          '<button type="button" class="scsa-x" data-rm="' + esc(i.key) + '" title="Sign out this child" aria-label="Sign out ' + esc(i.name) + '">Sign out</button>' +
          '</div>';
      }).join("");
      back.innerHTML =
        '<div class="scsa-box" role="dialog" aria-modal="true" aria-label="My children">' +
        '<h3>My children</h3>' +
        '<p class="scsa-sub">' + accounts.length + ' signed in. Tap a child to switch to their portal.</p>' +
        rows +
        '<button type="button" class="scsa-add" id="scsa-add">+ Add another child</button>' +
        '<div class="scsa-foot"><button type="button" id="scsa-close">Close</button>' +
        (accounts.length > 1 ? '<button type="button" class="danger" id="scsa-all">Sign out all</button>' : "") +
        '</div></div>';

      back.querySelectorAll(".scsa-row.tap").forEach(function (row) {
        row.addEventListener("click", function (e) {
          if (e.target.closest("[data-rm]")) return;
          if (setActive(row.getAttribute("data-k"))) location.reload();
        });
      });
      back.querySelectorAll("[data-rm]").forEach(function (btn) {
        btn.addEventListener("click", function (e) {
          e.stopPropagation();
          var k = btn.getAttribute("data-rm");
          var wasActive = (k === activeKey());
          remove(k);
          if (wasActive) { location.reload(); return; }
          render();
        });
      });
      var addBtn = back.querySelector("#scsa-add");
      if (addBtn) addBtn.addEventListener("click", function () { close(); if (opts.onAdd) opts.onAdd(); });
      var closeBtn = back.querySelector("#scsa-close");
      if (closeBtn) closeBtn.addEventListener("click", close);
      var allBtn = back.querySelector("#scsa-all");
      if (allBtn) allBtn.addEventListener("click", function () { clear(); location.reload(); });
    }

    back.addEventListener("click", function (e) { if (e.target === back) close(); });
    document.addEventListener("keydown", function esc1(e) {
      if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc1); }
    });
    document.body.appendChild(back);
    render();
  }

  window.SCStudentAccounts = {
    key: KEY, keyOf: keyOf, list: list, count: count, activeKey: activeKey,
    upsert: upsert, setActive: setActive, remove: remove, clear: clear,
    info: info, openSwitcher: openSwitcher
  };
})();
