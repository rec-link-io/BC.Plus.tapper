(function () {
  "use strict";
  function withSlug(url, slug) {
    if (!slug) return url;
    return url + (url.indexOf("?") >= 0 ? "&" : "?") + "school=" + encodeURIComponent(slug);
  }
  function setLogo(el, data) {
    if (!el || !data) return;
    if (data.logo && String(data.logo).startsWith("data:")) {
      el.style.backgroundImage = "url(" + data.logo + ")";
      el.style.backgroundSize = "cover";
      el.style.backgroundPosition = "center";
      el.textContent = "";
    } else {
      el.textContent = (data.shortName || data.name || "S")[0];
    }
  }
  async function run() {
    if (window.SCHOOL_SITE && window.SCHOOL_SITE.ready) {
      try { await window.SCHOOL_SITE.ready; } catch (e) {}
    }
    const slug = (window.SCHOOL_SITE && window.SCHOOL_SITE.slug) ||
      (new URLSearchParams(location.search).get("school") || "").trim().toLowerCase();
    ["brand-link", "nav-home"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.href = withSlug("/", slug);
    });
    var map = {
      "nav-student": "student.html",
      "nav-results": "check-result.html",
      "nav-teacher": "teacher.html"
    };
    Object.keys(map).forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.href = withSlug(map[id], slug);
    });

    if (!window.SCHOOL_SITE || !window.SCHOOL_SITE.load) return;
    var data = await window.SCHOOL_SITE.load();
    if (!data) return;
    if (window.SCHOOL_SITE.applyBranding) window.SCHOOL_SITE.applyBranding(data);

    var root = document.documentElement;
    if (data.colors) {
      if (data.colors.primary) {
        root.style.setProperty("--primary", data.colors.primary);
        root.style.setProperty("--P", data.colors.primary);
      }
      if (data.colors.primaryDark) root.style.setProperty("--primary-dark", data.colors.primaryDark);
      if (data.colors.secondary) root.style.setProperty("--secondary", data.colors.secondary);
      if (data.colors.accent) root.style.setProperty("--accent", data.colors.accent);
    }

    var nameEl = document.getElementById("hdr-name");
    var mottoEl = document.getElementById("hdr-motto");
    if (nameEl) nameEl.textContent = data.name || "School";
    if (mottoEl) mottoEl.textContent = data.motto || "";
    setLogo(document.getElementById("hdr-logo"), data);

    var page = (location.pathname || "").toLowerCase();
    var label = "Portal";
    if (page.indexOf("teacher") >= 0) label = "Teacher Portal";
    else if (page.indexOf("student") >= 0) label = "Student Portal";
    else if (page.indexOf("result") >= 0) label = "Result Checker";
    document.title = label + " — " + (data.name || "School");

    if (data.academicSession) {
      var s = document.getElementById("hdr-session");
      if (s) { s.style.display = ""; s.textContent = data.academicSession; }
    }

    // Prefill SchoolCore school ID on login fields (a-school / inp-school)
    var coreId = window.SCHOOL_SITE.schoolCoreId;
    if (coreId) {
      ["a-school", "inp-school"].forEach(function (id) {
        var el = document.getElementById(id);
        if (el && !el.value) {
          el.value = coreId;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
      });
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run);
  else run();
})();
