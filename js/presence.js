/**
 * SchoolCore — live presence heartbeat.
 *
 * Sends a small anonymous-by-default ping while a page is open so the Super
 * Admin "Live Activity" screen can show who is online and where. It sends
 * nothing about page content, only: a random device id, the page name, and the
 * credentials the platform already holds for the signed-in role (so the server
 * can verify who it is). Pages can call SCPresence.identify() for School Admin.
 */
(function () {
  "use strict";
  if (window.SCPresence) return;
  var ENDPOINT = "/.netlify/functions/presence";
  var BEAT_MS = 45000;

  function lsGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }
  function parse(raw) { try { return JSON.parse(raw); } catch (_) { return null; } }
  function cookieGet(name) {
    try {
      var match = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)'));
      return match ? decodeURIComponent(match[1]) : null;
    } catch (_) { return null; }
  }
  function persistVisitorId(value) {
    lsSet("sc_presence_id", value);
    // Share the same anonymous browser ID across the platform's TrustRecord subdomains.
    if (/(^|\.)trustrecord\.school$/i.test(location.hostname || "")) {
      try { document.cookie = "sc_presence_id=" + encodeURIComponent(value) + "; Domain=.trustrecord.school; Path=/; Max-Age=31536000; SameSite=Lax; Secure"; } catch (_) {}
    }
  }

  function randomId() {
    var a = new Uint8Array(12);
    (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }
  var id = cookieGet("sc_presence_id") || lsGet("sc_presence_id");
  if (!id || !/^[A-Za-z0-9_-]{8,48}$/.test(id)) id = randomId();
  persistVisitorId(id);
  var since = Number((function () { try { return sessionStorage.getItem("sc_presence_since"); } catch (_) { return 0; } })()) || Date.now();
  try { sessionStorage.setItem("sc_presence_since", String(since)); } catch (_) {}
  var visitId = (function () {
    try { var v = sessionStorage.getItem("sc_presence_visit"); if (v && /^[A-Za-z0-9_-]{8,64}$/.test(v)) return v; } catch (_) {}
    var v = randomId() + String(Math.floor(Date.now() / 1000));
    try { sessionStorage.setItem("sc_presence_visit", v); } catch (_) {}
    return v;
  })();

  var PAGES = [
    ["/student", "Student Portal"], ["/teacher-network", "Teacher Network"], ["/teacher", "Teacher Portal"],
    ["/school-admin", "School Admin"], ["/bursar", "Bursar Portal"], ["/check-result", "Result Checking"],
    ["/manual-publish", "Manual Publish"], ["/verify-certificate", "Verify Certificate"],
    ["/verify-result", "Verify Result"], ["/verify", "Verify Result"], ["/education-hub", "Education Hub"],
    ["/school-fees", "School Fees"], ["/find-school", "Find School"], ["/partner", "Partner Portal"],
    ["/admissions", "Admissions"], ["/feedback", "Feedback"], ["/support", "Support"], ["/about", "About"],
    ["/settings", "Settings"], ["/register", "Register School"], ["/app", "App Home"], ["/website", "School Website"]
  ];
  function pageName() {
    var host = (location.hostname || "").toLowerCase();
    if ((location.pathname || "/") === "/" || (location.pathname || "/") === "/index.html") {
      if (host === "admin.trustrecord.school") return "School Admin Landing";
      if (host === "myschool.trustrecord.school") return "MySchool Landing";
      if (host === "schoolcore.trustrecord.school") return "SchoolCore Landing";
      if (host === "superadmin.trustrecord.school") return "Super Admin";
      if (host === "school.trustrecord.school" || host === "trustrecord.school" || host.indexOf(".trustrecord.school") > 0) return "School Website";
    }
    var p = (location.pathname || "/").toLowerCase().replace(/\.html$/, "");
    if (p === "/" || p === "" || p === "/index") return "App Home";
    for (var i = 0; i < PAGES.length; i++) if (p === PAGES[i][0] || p.indexOf(PAGES[i][0] + "/") === 0) return PAGES[i][1];
    return p.slice(1, 40) || "App Home";
  }

  var adminTokenGetter = null;
  function credentials() {
    // Strongest identity first. The server only believes what it can verify.
    var out = {};
    var getter = adminTokenGetter || window.__SC_ADMIN_TOKEN_GETTER;
    if (getter) return Promise.resolve(getter()).then(function (tok) {
      if (tok) { out.role = "school_admin"; out.idToken = tok; out.userId = "admin"; }
      return out;
    }).catch(function () { return out; });
    var st = parse(lsGet("sc_student_session"));
    if (st && st.token) { out.role = "student"; out.token = st.token; out.userId = st.studentId || "student"; return Promise.resolve(out); }
    var t = parse(lsGet("kok-teacher-session")) || parse(lsGet("sc_teacher_session"));
    if (t && t.schoolId && t.teacherId && t.accessKey) {
      out.role = "teacher"; out.schoolId = t.schoolId; out.userId = t.teacherId; out.accessKey = t.accessKey; return Promise.resolve(out);
    }
    var b = parse(lsGet("sc_bursar_session"));
    if (b && b.schoolId && b.bursarId && b.accessKey) {
      out.role = "bursar"; out.schoolId = b.schoolId; out.userId = b.bursarId; out.accessKey = b.accessKey; return Promise.resolve(out);
    }
    return Promise.resolve(out);
  }

  var timer = null, inflight = false;
  function send(payload, useBeacon) {
    var body = JSON.stringify(payload);
    try {
      if (useBeacon && navigator.sendBeacon) { navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "text/plain" })); return; }
      fetch(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: body, keepalive: true }).catch(function () {});
    } catch (_) {}
  }
  function beat(state) {
    if (inflight) return;
    inflight = true;
    credentials().then(function (c) {
      var payload = {
        type: "ping", id: id, state: state || (document.visibilityState === "hidden" ? "idle" : "active"),
        page: pageName(), path: location.pathname, since: since, visitId: visitId, host: location.hostname,
        device: /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? "mobile" : "desktop"
      };
      for (var k in c) payload[k] = c[k];
      send(payload, false);
    }).then(function () { inflight = false; }, function () { inflight = false; });
  }
  function start() { if (timer) return; beat("active"); timer = setInterval(function () { beat("active"); }, BEAT_MS); }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") { stop(); beat("idle"); } else start();
  });
  window.addEventListener("pagehide", function () { send({ type: "leave", id: id }, true); });
  window.addEventListener("pageshow", function (e) { if (e.persisted && document.visibilityState === "visible") start(); });

  window.SCPresence = {
    /** School Admin pages pass a function that resolves a Firebase ID token (or null when signed out). */
    setAdminTokenGetter: function (fn) { adminTokenGetter = typeof fn === "function" ? fn : null; beat(); },
    ping: beat
  };
  if (document.visibilityState !== "hidden") start(); else beat("idle");
})();
