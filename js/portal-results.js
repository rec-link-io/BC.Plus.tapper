(function () {
  "use strict";
  const API_URL = (window.APP_CONFIG && window.APP_CONFIG.resultApiUrl) || "/.netlify/functions/student-result";
  const $ = (id) => document.getElementById(id);
  let SCHOOL_ID = null, SCHOOL = null;
  let STATE = { sessions: {}, terms: {}, classes: {}, arms: {}, subjects: {} };
  let RESULT_DATA = null;
  let detectTimer = null;
  let siteSlug = "";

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
    try { json = await res.json(); } catch (e) { throw new Error("Invalid response from server."); }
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
    document.title = "Result Checker — " + (data.name || "School");
    const letter = (data.shortName || data.name || "S")[0];
    const logo = $("hdr-logo");
    if (data.logo && String(data.logo).startsWith("data:")) {
      logo.style.backgroundImage = "url(" + data.logo + ")";
      logo.style.backgroundSize = "cover";
      logo.textContent = "";
    } else {
      logo.textContent = letter;
    }
    if (data.academicSession) {
      $("hdr-session").style.display = "";
      $("hdr-session").textContent = data.academicSession;
    }
    $("portal-footer").textContent =
      "© " + (data.copyrightYear || new Date().getFullYear()) + " " + (data.name || "") + ". All rights reserved.";
    $("hero-sub").textContent =
      "Enter your details to view your result at " + (data.name || "your school") + ".";
  }

  function applyApiSchool(school) {
    SCHOOL = school;
    const P = school.primaryColor;
    if (P) document.documentElement.style.setProperty("--primary", P);
    if (school.secondaryColor) document.documentElement.style.setProperty("--secondary", school.secondaryColor);
    if (!$("hdr-name").textContent || $("hdr-name").textContent === "School") {
      $("hdr-name").textContent = school.schoolName || "School";
      $("hdr-motto").textContent = school.motto || "";
    }
  }

  function showErr(msg) {
    const b = $("err-box");
    b.textContent = msg;
    b.classList.add("show");
  }
  function hideErr() { $("err-box").classList.remove("show"); }

  $("inp-school").addEventListener("input", function () {
    const val = this.value.trim().toUpperCase();
    this.value = val;
    clearTimeout(detectTimer);
    $("school-found-bar").classList.remove("show");
    this.style.borderColor = "";
    SCHOOL_ID = null;
    if (val.length >= 8) detectTimer = setTimeout(() => detectSchool(val), 600);
  });

  async function detectSchool(schoolId) {
    try {
      const json = await callApi({ type: "detect-school", schoolId });
      if (!json.success) {
        $("inp-school").style.borderColor = "#ef4444";
        return;
      }
      SCHOOL_ID = schoolId;
      SCHOOL = json.school;
      STATE.sessions = json.sessions || {};
      STATE.terms = json.terms || {};
      STATE.classes = json.classes || {};
      STATE.arms = json.arms || {};
      STATE.subjects = json.subjects || {};
      $("inp-school").style.borderColor = "#22c55e";
      const init = (SCHOOL.schoolName || "SC").split(" ").map((w) => w[0]).join("").substring(0, 3).toUpperCase();
      $("sfb-logo").textContent = init;
      $("sfb-logo").style.background = SCHOOL.primaryColor || "var(--primary)";
      $("sfb-name").textContent = SCHOOL.schoolName;
      $("sfb-type").textContent = (SCHOOL.schoolType || "School") + (SCHOOL.state ? " · " + SCHOOL.state : "");
      $("school-found-bar").classList.add("show");
      applyApiSchool(SCHOOL);
    } catch (e) {
      console.error(e);
    }
  }

  $("inp-pin").addEventListener("input", function () {
    let v = this.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    if (v.length > 4) v = v.slice(0, 4) + "-" + v.slice(4);
    if (v.length > 9) v = v.slice(0, 9) + "-" + v.slice(9);
    this.value = v.slice(0, 14);
  });
  $("pin-eye").addEventListener("click", function () {
    const i = $("inp-pin");
    i.type = i.type === "password" ? "text" : "password";
    this.textContent = i.type === "password" ? "Show" : "Hide";
  });
  ["inp-school", "inp-student", "inp-pin"].forEach((id) => {
    $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") checkResult(); });
  });
  $("check-btn").addEventListener("click", checkResult);

  async function checkResult() {
    hideErr();
    const schoolIdVal = $("inp-school").value.trim().toUpperCase();
    const studentId = $("inp-student").value.trim().toUpperCase();
    const pin = $("inp-pin").value.trim().toUpperCase();
    if (!schoolIdVal) { showErr("Please enter your School ID."); return; }
    if (!SCHOOL_ID) { showErr("School not found. Check your School ID."); return; }
    if (!studentId) { showErr("Please enter your Student ID."); return; }
    if (!pin || pin.replace(/-/g, "").length < 8) { showErr("Please enter a valid scratch pin."); return; }
    $("check-btn").disabled = true;
    $("loading-state").classList.remove("hidden");
    try {
      const json = await callApi({ type: "check-result", schoolId: SCHOOL_ID, studentId, pin });
      $("loading-state").classList.add("hidden");
      if (!json.success) {
        showErr(json.error || "Something went wrong.");
        $("check-btn").disabled = false;
        return;
      }
      SCHOOL = json.school || SCHOOL;
      STATE.sessions = json.sessions || STATE.sessions;
      STATE.terms = json.terms || STATE.terms;
      STATE.classes = json.classes || STATE.classes;
      STATE.arms = json.arms || STATE.arms;
      STATE.subjects = json.subjects || STATE.subjects;
      RESULT_DATA = { student: json.student, result: json.result, termRecord: json.termRecord };
      renderResult();
      $("state-entry").classList.add("hidden");
      $("state-result").classList.remove("hidden");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e) {
      $("loading-state").classList.add("hidden");
      showErr("Error: " + e.message);
    }
    $("check-btn").disabled = false;
  }

  function posSuffix(n) {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  function renderResult() {
    const { student, result } = RESULT_DATA;
    const cls = STATE.classes[result.classId]?.name || "—";
    const arm = result.armId ? STATE.arms[result.armId]?.name || "" : "";
    const sess = STATE.sessions[result.sessionId]?.name || "—";
    const term = STATE.terms[result.termId]?.name || "—";
    const init = (student.name || "?").split(" ").map((w) => w[0]).join("").substring(0, 2).toUpperCase();
    $("res-av").textContent = init;
    $("res-av").style.background = "var(--primary)";
    $("res-name").textContent = student.name;
    $("res-meta").textContent = cls + arm + " · " + sess + " · " + term + " · ID: " + (student.studentId || "");
    $("rs-total").textContent = result.total;
    $("rs-avg").textContent = result.average;
    $("rs-pos").textContent = posSuffix(result.position);
    $("rs-grade").textContent = result.overallGrade;
    $("rs-remark").textContent = result.overallRemark || "—";
    const entries = Object.entries(result.scoreDetails || {});
    $("subj-count").textContent = "(" + entries.length + ")";
    $("scores-tbody").innerHTML = entries.map(([sid, sc], i) => {
      const sname = STATE.subjects[sid]?.name || sc.subjectName || sid;
      const total = sc.total || sc.ca + sc.exam;
      return "<tr><td>" + (i + 1) + "</td><td><strong>" + sname + "</strong></td><td>" + sc.ca + "</td><td>" + sc.exam +
        "</td><td><strong>" + total + "</strong></td><td>" + (sc.grade || "—") + "</td><td>" + (sc.remark || "—") + "</td></tr>";
    }).join("");
  }

  $("check-again-btn").addEventListener("click", () => {
    $("state-result").classList.add("hidden");
    $("state-entry").classList.remove("hidden");
    $("inp-student").value = "";
    $("inp-pin").value = "";
    hideErr();
    RESULT_DATA = null;
  });

  $("download-btn").addEventListener("click", async () => {
    if (!RESULT_DATA) return;
    const { student, result } = RESULT_DATA;
    const entries = Object.entries(result.scoreDetails || {});
    const name = SCHOOL?.schoolName || $("hdr-name").textContent;
    $("the-slip").innerHTML =
      "<div style='padding:32px;font-family:system-ui;width:700px'>" +
      "<h1 style='color:var(--primary)'>" + name + "</h1>" +
      "<p>" + (SCHOOL?.motto || $("hdr-motto").textContent || "") + "</p>" +
      "<h2>" + student.name + "</h2>" +
      "<p>Total: " + result.total + " · Avg: " + result.average + " · Grade: " + result.overallGrade + "</p>" +
      "<table border='1' cellpadding='6' style='border-collapse:collapse;width:100%'>" +
      "<tr><th>#</th><th>Subject</th><th>CA</th><th>Exam</th><th>Total</th><th>Grade</th></tr>" +
      entries.map(([sid, sc], i) =>
        "<tr><td>" + (i + 1) + "</td><td>" + (STATE.subjects[sid]?.name || sc.subjectName || sid) + "</td><td>" + sc.ca +
        "</td><td>" + sc.exam + "</td><td>" + (sc.total || sc.ca + sc.exam) + "</td><td>" + (sc.grade || "") + "</td></tr>"
      ).join("") + "</table></div>";
    $("slip-wrap").style.display = "block";
    try {
      await new Promise((r) => setTimeout(r, 200));
      const canvas = await html2canvas($("the-slip"), { scale: 2, backgroundColor: "#fff" });
      const a = document.createElement("a");
      a.download = (student.name || "result").replace(/\s+/g, "_") + "_result.png";
      a.href = canvas.toDataURL("image/png");
      a.click();
    } catch (e) { showErr(e.message); }
    $("slip-wrap").style.display = "none";
  });

  async function init() {
    if (window.SCHOOL_SITE && window.SCHOOL_SITE.ready) {
      try { await window.SCHOOL_SITE.ready; } catch (e) {}
    }
    siteSlug = (window.SCHOOL_SITE && window.SCHOOL_SITE.slug) ||
      (new URLSearchParams(location.search).get("school") || "").trim().toLowerCase();
    ["brand-link", "nav-home"].forEach((id) => { $(id).href = withSlug("/"); });
    $("nav-apply").href = withSlug("/admissions.html");
    $("nav-student").href = withSlug("student.html");
    $("nav-results").href = withSlug("check-result.html");
    $("link-student").href = withSlug("student.html");

    if (window.SCHOOL_SITE && window.SCHOOL_SITE.load) {
      const data = await window.SCHOOL_SITE.load();
      applySiteBranding(data);
      if (window.SCHOOL_SITE.schoolCoreId) {
        $("inp-school").value = window.SCHOOL_SITE.schoolCoreId;
        $("inp-school").dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    $("loading").classList.add("hidden");
    $("app").classList.remove("hidden");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
