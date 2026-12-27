(function () {
  "use strict";
  const API_URL = (window.APP_CONFIG && window.APP_CONFIG.studentApiUrl) || "/.netlify/functions/student-portal";
  const $ = (id) => document.getElementById(id);
  let siteSlug = "", SCHOOL_ID = null, SCHOOL = null, STUDENT = null, STUDENT_ID = null, SESSION_TOKEN = null, DATA = {};

  function withSlug(url) {
    if (!siteSlug) return url;
    return url + (url.indexOf("?") >= 0 ? "&" : "?") + "school=" + encodeURIComponent(siteSlug);
  }

  async function callApi(payload) {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    let json;
    try { json = await res.json(); } catch (e) { throw new Error("Invalid server response"); }
    return json;
  }

  function applySiteBranding(data) {
    if (!data) return;
    const root = document.documentElement;
    if (data.colors) {
      if (data.colors.primary) root.style.setProperty("--primary", data.colors.primary);
      if (data.colors.primaryDark) root.style.setProperty("--primary-dark", data.colors.primaryDark);
      if (data.colors.secondary) root.style.setProperty("--secondary", data.colors.secondary);
      if (data.colors.accent) root.style.setProperty("--accent", data.colors.accent);
    }
    $("hdr-name").textContent = data.name || "School";
    $("hdr-motto").textContent = data.motto || "";
    document.title = "Student Portal — " + (data.name || "School");
    const letter = (data.shortName || data.name || "S")[0];
    const logo = $("hdr-logo");
    if (data.logo && String(data.logo).startsWith("data:")) {
      logo.style.backgroundImage = "url(" + data.logo + ")";
      logo.style.backgroundSize = "cover";
      logo.textContent = "";
    } else logo.textContent = letter;
    if (data.academicSession) {
      $("hdr-session").style.display = "";
      $("hdr-session").textContent = data.academicSession;
    }
    $("portal-footer").textContent =
      "© " + (data.copyrightYear || new Date().getFullYear()) + " " + (data.name || "") + ". All rights reserved.";
  }

  $("inp-school").addEventListener("blur", async function () {
    const id = this.value.trim().toUpperCase();
    if (id.length < 6) return;
    try {
      const json = await callApi({ type: "detect-school", schoolId: id });
      if (json.success && json.school) {
        SCHOOL_ID = id;
        SCHOOL = json.school;
        $("sfb-name").textContent = json.school.schoolName || id;
        $("school-found-bar").classList.add("show");
        if (json.school.primaryColor) document.documentElement.style.setProperty("--primary", json.school.primaryColor);
      }
    } catch (e) {}
  });

  $("login-btn").addEventListener("click", async () => {
    const schoolId = $("inp-school").value.trim().toUpperCase();
    const studentId = $("inp-student").value.trim();
    const password = $("inp-password").value;
    const err = $("login-err");
    err.classList.remove("show");
    if (!schoolId || !studentId || !password) {
      err.textContent = "Fill all fields";
      err.classList.add("show");
      return;
    }
    $("login-btn").disabled = true;
    $("login-btn").textContent = "Signing in…";
    try {
      const json = await callApi({ type: "login", schoolId, studentId, password });
      if (!json.success) {
        err.textContent = json.error || "Login failed";
        err.classList.add("show");
      } else {
        SCHOOL_ID = schoolId;
        SCHOOL = json.school || SCHOOL;
        STUDENT = json.student;
        STUDENT_ID = studentId;
        SESSION_TOKEN = json.token;
        DATA = json.data || {};
        enterApp();
      }
    } catch (e) {
      err.textContent = e.message;
      err.classList.add("show");
    }
    $("login-btn").disabled = false;
    $("login-btn").textContent = "Sign in";
  });

  function enterApp() {
    $("login-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    $("sp-name").textContent = STUDENT?.name || STUDENT_ID;
    $("sp-id").textContent = STUDENT_ID;
    const e = STUDENT?._enrollment || {};
    const cls = (DATA.classes && DATA.classes[e.classId]?.name) || "";
    $("sp-class").textContent = cls || "—";
    $("dash-hello").textContent = "Hello, " + (STUDENT?.name || "Student");
    $("dash-sub").textContent = "Signed in to " + (SCHOOL?.schoolName || $("hdr-name").textContent);
    const results = Object.values(DATA.results || STUDENT?.results || {});
    $("dash-stats").innerHTML =
      '<div class="stat-item"><div class="sv">' + results.length + '</div><div class="sl">Results</div></div>';
    if (!results.length) {
      $("results-list").innerHTML = "<p style='color:var(--muted)'>No unlocked results yet.</p>";
    } else {
      $("results-list").innerHTML = results.map((r) =>
        "<div style='padding:0.65rem 0;border-bottom:1px solid #f1f5f9'><strong>" +
        (r.overallGrade || "—") + "</strong> · Total " + (r.total || "—") + " · Avg " + (r.average || "—") + "</div>"
      ).join("");
    }
    const rows = [["Name", STUDENT?.name], ["Student ID", STUDENT_ID], ["Gender", STUDENT?.gender], ["School", SCHOOL?.schoolName || $("hdr-name").textContent]];
    $("profile-grid").innerHTML = rows.map(([l, v]) =>
      "<div style='padding:0.65rem 0;border-bottom:1px solid #f1f5f9'><div style='font-size:0.7rem;color:var(--muted);text-transform:uppercase'>" +
      l + "</div><div style='font-weight:500'>" + (v || "—") + "</div></div>"
    ).join("");
  }

  document.querySelectorAll(".ni").forEach((el) => {
    el.addEventListener("click", () => {
      document.querySelectorAll(".ni").forEach((n) => n.classList.remove("active"));
      el.classList.add("active");
      document.querySelectorAll(".page").forEach((p) => p.classList.add("hidden"));
      const page = $("page-" + el.getAttribute("data-page"));
      if (page) { page.classList.remove("hidden"); page.classList.add("active"); }
    });
  });

  $("logout-btn").addEventListener("click", () => {
    SESSION_TOKEN = null;
    STUDENT = null;
    $("app-view").classList.add("hidden");
    $("login-view").classList.remove("hidden");
  });

  async function init() {
    if (window.SCHOOL_SITE && window.SCHOOL_SITE.ready) {
      try { await window.SCHOOL_SITE.ready; } catch (e) {}
    }
    siteSlug = (window.SCHOOL_SITE && window.SCHOOL_SITE.slug) ||
      (new URLSearchParams(location.search).get("school") || "").trim().toLowerCase();
    $("brand-link").href = withSlug("/");
    $("nav-home").href = withSlug("/");
    $("nav-results").href = withSlug("results.html");
    $("nav-student").href = withSlug("student.html");
    $("nav-teacher").href = withSlug("teacher.html");
    $("link-results").href = withSlug("check-result.html");
    if (window.SCHOOL_SITE && window.SCHOOL_SITE.load) {
      const data = await window.SCHOOL_SITE.load();
      applySiteBranding(data);
      if (window.SCHOOL_SITE.schoolCoreId) $("inp-school").value = window.SCHOOL_SITE.schoolCoreId;
    }
    $("loading").classList.add("hidden");
    $("app").classList.remove("hidden");
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
