/**
 * Online admission form
 */
(function () {
  "use strict";
  const cfg = window.APP_CONFIG;
  const $ = (id) => document.getElementById(id);
  let school = null, schoolId = null, db = null;

  async function resolveSchoolId() {
    const params = new URLSearchParams(location.search);
    const fromQuery = (params.get("school") || "").trim().toLowerCase();
    if (fromQuery) return fromQuery;
    if (window.SCHOOL_DOMAIN && window.SCHOOL_DOMAIN.isBrandedHost()) {
      const mapped = await window.SCHOOL_DOMAIN.lookup(location.hostname);
      if (mapped) return mapped;
    }
    return (cfg && cfg.defaultSchoolId) || "greenfield";
  }

  function applyTheme(colors) {
    if (!colors) return;
    const r = document.documentElement;
    if (colors.primary) r.style.setProperty("--primary", colors.primary);
    if (colors.primaryDark) r.style.setProperty("--primary-dark", colors.primaryDark);
    if (colors.secondary) r.style.setProperty("--secondary", colors.secondary);
    if (colors.accent) r.style.setProperty("--accent", colors.accent);
  }

  function toPlus234(num) {
    if (!num) return "";
    let n = String(num).replace(/\D/g, "");
    if (n.startsWith("234")) return "+" + n;
    if (n.startsWith("0")) return "+234" + n.slice(1);
    if (n.length === 10) return "+234" + n;
    return num;
  }

  function clean(obj) {
    const out = {};
    Object.keys(obj).forEach((k) => {
      const v = obj[k];
      if (v === undefined || v === null || v === "") return;
      out[k] = v;
    });
    return out;
  }

  function demoSchool() {
    return {
      name: "Greenfield Academy", shortName: "Greenfield", motto: "Excellence, Integrity, Service",
      colors: { primary: "#0F766E", secondary: "#1E3A5F", accent: "#F59E0B" },
      academicSession: "2025/2026 • Third Term", whatsapp: "2348012345678",
      branches: ["Main Campus"],
      classes: ["Creche","Nursery 1","Nursery 2","Primary 1","Primary 2","Primary 3","Primary 4","Primary 5","Primary 6","JSS 1","JSS 2","JSS 3","SSS 1","SSS 2","SSS 3"]
    };
  }

  async function loadSchool() {
    schoolId = await resolveSchoolId();
    if (!cfg || !cfg.firebase || cfg.firebase.apiKey === "YOUR_API_KEY") { school = demoSchool(); return; }
    if (!firebase.apps.length) firebase.initializeApp(cfg.firebase);
    db = firebase.database();
    const wpath = ((cfg && cfg.websiteSchoolsPath) || "websiteSchools") + "/" + schoolId;
    const snap = await db.ref(wpath).once("value");
    school = snap.val();
    if (!school) throw new Error('School "' + schoolId + '" not found');
  }

  function renderBranding() {
    applyTheme(school.colors);
    document.title = (school.name || "School") + " | Admission Form";
    $("adm-school-name").textContent = school.name || "School";
    $("adm-motto").textContent = school.motto || "";
    const letter = (school.shortName || school.name || "S")[0];
    const logoEl = $("adm-logo");
    if (school.logo && String(school.logo).startsWith("data:")) {
      logoEl.style.backgroundImage = "url(" + school.logo + ")";
      logoEl.style.backgroundSize = "cover";
      logoEl.textContent = "";
    } else logoEl.textContent = letter;
    const session = school.academicSession || school.session || "";
    $("adm-session").textContent = session ? "📅 " + session : "";
    $("adm-footer-copy").textContent = "© " + (school.copyrightYear || new Date().getFullYear()) + " " + (school.name || "") + ". All rights reserved.";
    (school.branches || ["Main Campus"]).forEach((b) => {
      const o = document.createElement("option"); o.value = b; o.textContent = b; $("branch").appendChild(o);
    });
    let classes = school.classes;
    if (!classes || !classes.length) classes = (school.programmes || []).map((p) => typeof p === "string" ? p : p.name);
    if (!classes || !classes.length) classes = ["Nursery","Primary","JSS 1","JSS 2","JSS 3","SSS 1","SSS 2","SSS 3"];
    classes.forEach((c) => {
      const o = document.createElement("option"); o.value = typeof c === "string" ? c : c.name; o.textContent = o.value; $("classApplying").appendChild(o);
    });
    const wa = school.whatsapp || (school.contact && school.contact.phone);
    if (wa) {
      const num = String(wa).replace(/\D/g, "");
      const chip = $("whatsapp-chip");
      chip.href = "https://wa.me/" + num + "?text=" + encodeURIComponent("Hello, I need help with admission at " + (school.name || "the school"));
      chip.classList.remove("hidden");
    }
  }

  function setupStates() {
    const locs = window.NIGERIA_LOCATIONS || {};
    const stateSel = $("state");
    Object.keys(locs).sort().forEach((s) => { const o = document.createElement("option"); o.value = s; o.textContent = s; stateSel.appendChild(o); });
    stateSel.addEventListener("change", () => {
      const lgaSel = $("lga");
      lgaSel.innerHTML = '<option value="">-- Select LGA --</option>';
      (locs[stateSel.value] || []).forEach((l) => { const o = document.createElement("option"); o.value = l; o.textContent = l; lgaSel.appendChild(o); });
    });
  }

  function setupCopyButtons() {
    $("copy-wa").addEventListener("click", () => { $("whatsapp").value = toPlus234($("defaultPhone").value); });
    $("copy-father").addEventListener("click", () => { $("fatherPhone").value = $("defaultPhone").value; });
  }

  function compressImage(file, maxSide, quality, maxBytes) {
    return new Promise((resolve, reject) => {
      if (!file.type.startsWith("image/")) { reject(new Error("Please choose an image")); return; }
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        let w = img.width, h = img.height;
        const scale = Math.min(1, maxSide / Math.max(w, h));
        w = Math.round(w * scale); h = Math.round(h * scale);
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        let q = quality, dataUrl = canvas.toDataURL("image/jpeg", q);
        while (dataUrl.length > maxBytes * 1.37 && q > 0.35) { q -= 0.1; dataUrl = canvas.toDataURL("image/jpeg", q); }
        resolve(dataUrl);
      };
      img.onerror = () => reject(new Error("Could not read image"));
      img.src = url;
    });
  }

  function setupPassport() {
    $("passport-file").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const dataUrl = await compressImage(file, 150, 0.7, 50 * 1024);
        $("passportPhoto").value = dataUrl;
        $("passport-preview").innerHTML = '<img src="' + dataUrl + '" alt="Passport" />';
      } catch (err) { showStatus(err.message, "err"); }
    });
  }

  function showStatus(msg, type) {
    const el = $("form-status");
    el.textContent = msg;
    el.className = "form-status " + (type || "info");
    el.classList.remove("hidden");
  }

  function collectForm() {
    const data = {};
    new FormData($("admission-form")).forEach((v, k) => { data[k] = typeof v === "string" ? v.trim() : v; });
    data.passportPhoto = $("passportPhoto").value || "";
    data.whatsapp = toPlus234(data.whatsapp || "");
    data.submittedAt = new Date().toISOString();
    data.schoolId = schoolId;
    data.status = "pending";
    return clean(data);
  }

  async function onSubmit(e) {
    e.preventDefault();
    const required = ["surname","firstName","gender","dob","dayBoarding","nationality","state","lga","branch","classApplying","defaultPhone"];
    for (const id of required) {
      const el = $(id);
      if (!el || !String(el.value).trim()) { showStatus("Please fill all required fields (*).", "err"); if (el) el.focus(); return; }
    }
    const payload = collectForm();
    $("btn-submit").disabled = true;
    showStatus("Submitting application…", "info");
    try {
      if (db) await db.ref("admissions/" + schoolId).push(payload);
      else { console.log("Demo application:", payload); await new Promise((r) => setTimeout(r, 500)); }
      showStatus("Application submitted successfully. The school will contact you.", "ok");
      $("admission-form").reset();
      $("passportPhoto").value = "";
      $("passport-preview").innerHTML = "";
    } catch (err) { showStatus("Submit failed: " + err.message, "err"); }
    finally { $("btn-submit").disabled = false; }
  }

  function downloadPdf() {
    const w = window.open("", "_blank");
    if (!w) { showStatus("Allow pop-ups to download the form.", "err"); return; }
    const name = school.name || "School";
    const motto = school.motto || "";
    const session = school.academicSession || school.session || "";
    const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

    function field(label) {
      return (
        '<div class="f">' +
        '<div class="lbl">' + esc(label) + "</div>" +
        '<div class="line"></div></div>'
      );
    }
    function section(title, body) {
      return (
        '<div class="sec"><h2>' + esc(title) + "</h2>" +
        '<div class="grid">' + body + "</div></div>"
      );
    }

    const html =
      "<!DOCTYPE html><html><head><meta charset='utf-8'/><title>" +
      esc(name) +
      " — Admission Form</title><style>" +
      "*{box-sizing:border-box}body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#111;padding:28px 32px;max-width:900px;margin:0 auto;line-height:1.4}" +
      "header{text-align:center;border-bottom:2px solid #111;padding-bottom:14px;margin-bottom:18px}" +
      "h1{font-size:20px;margin:0 0 4px}h2{font-size:13px;margin:0 0 10px;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid #ccc;padding-bottom:4px}" +
      ".meta{font-size:12px;color:#444}.sec{margin:16px 0 8px;page-break-inside:avoid}" +
      ".grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 16px}" +
      ".f{margin:0}.lbl{font-size:11px;font-weight:600;color:#333;margin-bottom:2px}" +
      ".line{border-bottom:1px solid #555;min-height:22px;margin-top:2px}" +
      ".photo{width:100px;height:120px;border:1px solid #555;float:right;margin:0 0 10px 12px;display:flex;align-items:center;justify-content:center;font-size:10px;color:#666;text-align:center}" +
      ".foot{margin-top:22px;font-size:11px;color:#555;border-top:1px solid #ccc;padding-top:10px}" +
      ".sign{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:20px}" +
      ".sign .line{margin-top:28px}" +
      "@media print{body{padding:12px}.sec{page-break-inside:avoid}}" +
      "</style></head><body>" +
      "<header><h1>" +
      esc(name) +
      " — Admission Form</h1>" +
      (motto || session
        ? '<div class="meta">' +
          esc(motto) +
          (motto && session ? " · " : "") +
          esc(session) +
          "</div>"
        : "") +
      "</header>" +
      '<div class="photo">Passport<br/>Photo</div>' +
      section(
        "Student Information",
        field("Surname *") +
          field("First Name *") +
          field("Other Names") +
          field("Gender * (Male / Female)") +
          field("Date of Birth *") +
          field("Blood Group") +
          field("Religion") +
          field("National Identification Number (NIN)") +
          field("Day / Boarding *")
      ) +
      section(
        "Nationality & Location",
        field("Nationality *") +
          field("State *") +
          field("LGA *") +
          field("Hometown")
      ) +
      section(
        "Admission Details",
        field("Branch / Campus *") +
          field("Class Applying For *") +
          field("Previous School (if any)") +
          field("Reason for Transfer / Admission")
      ) +
      section(
        "Default Contact Details",
        field("Default Email (parent)") +
          field("Default Phone *") +
          field("WhatsApp Number") +
          field("Residential Address")
      ) +
      section(
        "Father's Details",
        field("Father's Name") +
          field("Father's Phone (main)") +
          field("Father's Phone 2") +
          field("Father's WhatsApp") +
          field("Father's Email") +
          field("Father's Occupation") +
          field("Father's Contact Address")
      ) +
      section(
        "Mother's Details",
        field("Mother's Name") +
          field("Mother's Phone (main)") +
          field("Mother's Phone 2") +
          field("Mother's WhatsApp") +
          field("Mother's Email") +
          field("Mother's Occupation") +
          field("Mother's Contact Address")
      ) +
      section(
        "Health Status",
        field("General Health Status (Excellent / Good / Fair / Needs attention)") +
          field("Known allergies") +
          field("Chronic illness / medical condition") +
          field("Disability / special needs") +
          field("Regular medication") +
          field("Doctor / clinic contact") +
          field("Additional health notes")
      ) +
      section("Other Information", field("Anything else we should know?")) +
      '<div class="sign"><div><div class="lbl">Parent / Guardian Name</div><div class="line"></div></div>' +
      '<div><div class="lbl">Signature &amp; Date</div><div class="line"></div></div></div>' +
      '<div class="foot">Fields marked * are required. You may fill this form by hand and return it to the school, or submit online on the school website for faster processing.</div>' +
      "<script>window.onload=function(){window.print()}<\/script></body></html>";

    w.document.write(html);
    w.document.close();
  }

  async function init() {
    try {
      await loadSchool();
      renderBranding();
      setupStates();
      setupCopyButtons();
      setupPassport();
      $("admission-form").addEventListener("submit", onSubmit);
      $("btn-download-pdf").addEventListener("click", downloadPdf);
      $("loading").classList.add("hidden");
      $("app").classList.remove("hidden");
    } catch (err) {
      $("loading").innerHTML = "<p style='color:#991b1b;padding:2rem;text-align:center'>" + (err.message || "Failed to load") + "</p>";
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
