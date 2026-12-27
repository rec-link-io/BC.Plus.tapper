/**
 * White-label school website
 * Loads school config from Firebase Realtime Database and paints the page.
 */

(function () {
  "use strict";

  const cfg = window.APP_CONFIG;
  if (!cfg) {
    showError("Missing APP_CONFIG. Check js/config.js");
    return;
  }

  // ---------- Resolve school ID ----------
  async function resolveSchoolContext() {
    const params = new URLSearchParams(window.location.search);
    const path = window.location.pathname;

    // Backwards compatibility: explicit ?school= always wins.
    const fromQuery = (params.get("school") || "").trim().toLowerCase();
    if (fromQuery) return { id: fromQuery, source: "query" };

    if (cfg.schoolLookup === "path") {
      const m = path.match(/^\/s\/([a-z0-9_-]+)/i);
      if (m) return { id: m[1].toLowerCase(), source: "path" };
    }

    // Branded domains are mapped in Firebase domains/<safe-domain-key>.
    if (window.SCHOOL_DOMAIN && window.SCHOOL_DOMAIN.isBrandedHost()) {
      const id = await window.SCHOOL_DOMAIN.lookup(window.location.hostname);
      if (id) return { id, source: "domain" };
    }

    return { id: (cfg.defaultSchoolId || "").trim().toLowerCase(), source: "default" };
  }

  let currentSchoolId = "";
  let currentSchoolSource = "default";

  /** Keep school id on internal links so admissions/portals load the right school */
  function withSchool(url) {
    if (!url) url = "/";
    if (!currentSchoolId) return url;
    // On a branded school domain, keep navigation on that domain. The hostname
    // itself identifies the school, so adding ?school= is unnecessary.
    if (currentSchoolSource === "domain") return url;
    // external absolute URL without our host — leave alone if different origin path only
    if (/^https?:\/\//i.test(url) && url.indexOf(location.host) === -1) return url;
    const hasQuery = url.indexOf("?") !== -1;
    const hasSchool = /[?&]school=/.test(url);
    if (hasSchool) return url;
    return url + (hasQuery ? "&" : "?") + "school=" + encodeURIComponent(currentSchoolId);
  }

  // ---------- Load school data ----------
  async function loadSchool(schoolId) {
    // Option A: Netlify Function (recommended if you want domain→school mapping)
    if (cfg.schoolLookup === "function") {
      const host = encodeURIComponent(window.location.hostname);
      const url = `${cfg.schoolFunctionUrl}?host=${host}&schoolId=${encodeURIComponent(schoolId || "")}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error("School not found");
      return res.json();
    }

    // Option B: Direct Firebase Realtime Database read (public website data)
    if (
      !cfg.firebase.apiKey ||
      cfg.firebase.apiKey === "YOUR_API_KEY"
    ) {
      // Demo mode — no Firebase configured yet
      console.warn("Firebase not configured. Using demo data.");
      return getDemoSchool(schoolId);
    }

    if (!firebase.apps.length) {
        firebase.initializeApp(cfg.firebase);
    }
    const db = firebase.database();
    const path = (cfg.websiteSchoolsPath || "websiteSchools") + "/" + schoolId;
    const snap = await db.ref(path).once("value");
    const data = snap.val();
    if (!data) throw new Error(`No school data for "${schoolId}"`);
    return data;
  }

  // ---------- Apply theme ----------
  function applyTheme(colors) {
    if (!colors) return;
    const root = document.documentElement;
    if (colors.primary) root.style.setProperty("--primary", colors.primary);
    if (colors.primaryDark) root.style.setProperty("--primary-dark", colors.primaryDark);
    if (colors.secondary) root.style.setProperty("--secondary", colors.secondary);
    if (colors.accent) root.style.setProperty("--accent", colors.accent);
    if (colors.background) root.style.setProperty("--bg", colors.background);
    if (colors.surface) root.style.setProperty("--surface", colors.surface);
    if (colors.text) root.style.setProperty("--text", colors.text);
    if (colors.textMuted) root.style.setProperty("--muted", colors.textMuted);
  }

  // ---------- Render helpers ----------
  function $(id) {
    return document.getElementById(id);
  }

  function setText(id, text) {
    const el = $(id);
    if (el && text != null) el.textContent = text;
  }

  function setHref(id, href) {
    const el = $(id);
    if (el && href) el.href = href;
  }

  function initials(name) {
    if (!name) return "?";
    return name
      .split(/\s+/)
      .map((w) => w[0])
      .slice(0, 2)
      .join("")
      .toUpperCase();
  }

  function formatDate(iso) {
    try {
      return new Date(iso).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
      });
    } catch {
      return iso;
    }
  }

  // ---------- Render page ----------
  function render(school) {
    applyTheme(school.colors);

    document.title = school.name || "School";
    if (school.favicon) {
      const fav = $("favicon");
      if (fav) fav.href = school.favicon;
    }

    // Header / logo (base64 data URL or letter fallback)
    setText("header-name", school.name);
    setText("header-motto", school.motto);
    setText("footer-name", school.name);
    setText("footer-motto", school.motto);
    const letter = (school.shortName || school.name || "S")[0];
    ["header-logo", "footer-logo"].forEach((lid) => {
      const el = $(lid);
      if (!el) return;
      if (school.logo && String(school.logo).startsWith("data:")) {
        el.innerHTML = "";
        el.style.backgroundImage = "url(" + school.logo + ")";
        el.style.backgroundSize = "cover";
        el.style.backgroundPosition = "center";
        el.textContent = "";
      } else {
        el.style.backgroundImage = "";
        el.textContent = letter;
      }
    });

    const portals = school.portals || {};
    setHref("btn-apply-header", withSchool(portals.admissions || "/admissions.html"));
    setHref("btn-apply-mobile", withSchool(portals.admissions || "/admissions.html"));
    // "Explore School" always points at the dedicated app subdomain — not per-school portal config.

    // Hero
    setText("hero-name", school.name);
    setText("hero-motto", school.motto);
    // The public badge is sourced only from the central TrustRecord verification record.
    (async function(){
      const coreId=String(school.schoolCoreId||school.schoolId||"").trim();
      if(!/^SCH-[A-Z0-9]{4,20}$/i.test(coreId))return;
      try{
        const response=await fetch("/.netlify/functions/school",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"getPublicSchoolVerifications",data:{schoolIds:[coreId]}})});
        const result=await response.json();
        if(!result.verifications?.[coreId]?.verified)return;
        [$("header-name"),$("hero-name")].filter(Boolean).forEach(function(target){
          const parent=target.parentNode;if(!parent||parent.querySelector("[data-trustrecord-verified-badge]"))return;
          const badge=document.createElement("span");badge.dataset.trustrecordVerifiedBadge="1";badge.innerHTML='<i class="fa-solid fa-circle-check"></i> TrustRecord Verified';
          badge.style.cssText="display:inline-flex;align-items:center;gap:5px;margin:6px 0;padding:4px 9px;border-radius:999px;background:rgba(34,197,94,.13);border:1px solid rgba(34,197,94,.35);color:#15803d;font-size:10px;font-weight:800;vertical-align:middle";
          parent.appendChild(badge);
        });
      }catch(error){console.warn("Public school verification badge unavailable",error);}
    })();

    // The white-label index is rendered by this loader on the normal school
    // host as well as on branded domains. Keep the hero wired directly to the
    // exact websiteSchools record that was just loaded by this function.
    // Prefer the dedicated hero images; fall back to the saved Cover image.
    if (window.CHFSHero) {
      const heroImages = Array.isArray(school.heroBackgroundImages)
        ? school.heroBackgroundImages.map(i => i && i.src ? i.src : i).filter(Boolean)
        : [];
      if (heroImages.length) {
        window.CHFSHero.setBackgrounds(heroImages);
      } else if (school.coverImage) {
        window.CHFSHero.setBackgrounds([school.coverImage]);
      }
    }
    setHref("btn-apply", withSchool(portals.admissions || "/admissions.html"));
    setHref("btn-student", withSchool(portals.studentPortal || "/student.html"));
    setHref("btn-teacher", withSchool(portals.teacherPortal || "/teacher.html"));
    setHref("btn-result", withSchool(portals.resultChecker || "/check-result.html"));

    // Quick links
    const ql = $("quick-links-grid");
    if (ql) {
      const items = [
        { href: withSchool(portals.studentPortal || "/student.html"), label: "Student Portal", desc: "Access learning resources", color: "var(--primary)", icon: "→" },
        { href: withSchool(portals.teacherPortal || "/teacher.html"), label: "Teacher Portal", desc: "Manage classes & grades", color: "var(--secondary)", icon: "→" },
        { href: withSchool(portals.resultChecker || portals.checkResult || "/check-result.html"), label: "Result Checker", desc: "View exam results", color: "var(--accent)", icon: "→" },
        { href: withSchool(portals.admissions || "/admissions.html"), label: "Admissions", desc: "Apply for next session", color: "#4f46e5", icon: "→" },
      ];
      ql.innerHTML = items
        .map(
          (i) => `
        <a class="ql-card" href="${i.href}">
          <div class="ql-icon" style="background:${i.color}">${i.icon}</div>
          <div>
            <h3>${i.label}</h3>
            <p>${i.desc}</p>
          </div>
        </a>`
        )
        .join("");
    }

    // Principal
    const p = school.principal || {};
    setText("principal-title", p.title || "Principal");
    setText("principal-heading", p.name ? `A Message from ${p.name}` : "Principal’s Welcome");
    setText("principal-message", p.welcomeMessage || "");
    setText("principal-sign", p.name ? `— ${p.name}, ${p.title || "Principal"}` : "");
    const photoEl = $("principal-photo");
    if (photoEl) {
      if (p.photo && String(p.photo).startsWith("data:")) {
        photoEl.innerHTML =
          '<img src="' + p.photo + '" alt="' + (p.name || "Principal") + '" style="width:100%;height:100%;object-fit:cover;border-radius:12px;" />';
      } else {
        photoEl.innerHTML = '<span id="principal-initials">' + initials(p.name) + "</span>";
      }
    }

    // About
    const about = school.about || {};
    setText("about-history", about.history || "");
    const aboutCards = $("about-cards");
    if (aboutCards) {
      const values = (about.coreValues || [])
        .map((v) => `<span>${v}</span>`)
        .join("");
      aboutCards.innerHTML = `
        <div class="about-card">
          <h3>Mission</h3>
          <p>${about.mission || ""}</p>
        </div>
        <div class="about-card">
          <h3>Vision</h3>
          <p>${about.vision || ""}</p>
        </div>
        <div class="about-card">
          <h3>Core Values</h3>
          <div class="values-list">${values}</div>
        </div>`;
    }

    // Why choose us
    setText("why-sub", `Key strengths that make ${school.shortName || school.name} the right choice.`);
    const strengths = school.strengths || [];
    const sg = $("strengths-grid");
    if (sg) {
      sg.innerHTML = strengths
        .map(
          (s) => `
        <div class="strength-card">
          <div class="strength-icon">${s.icon || "★"}</div>
          <h3>${s.title}</h3>
          <p>${s.description || ""}</p>
        </div>`
        )
        .join("");
    }

    // Programmes
    const progs = school.programmes || [];
    const colors = ["var(--primary)", "var(--accent)", "var(--secondary)", "#6366f1"];
    const pg = $("programmes-grid");
    if (pg) {
      pg.innerHTML = progs
        .map(
          (pr, i) => `
        <div class="prog-card">
          <div class="prog-bar" style="background:${colors[i % colors.length]}"></div>
          <div class="prog-card-body">
            <h3>${pr.name}</h3>
            ${pr.ageRange ? `<div class="prog-age">${pr.ageRange}</div>` : ""}
            <p>${pr.description || ""}</p>
          </div>
        </div>`
        )
        .join("");
    }

    // Stats
    const stats = school.statistics || [];
    const stg = $("stats-grid");
    if (stg) {
      stg.innerHTML = stats
        .map(
          (s) => `
        <div>
          <div class="stat-value">${s.value}${s.suffix ? `<span>${s.suffix}</span>` : ""}</div>
          <div class="stat-label">${s.label}</div>
        </div>`
        )
        .join("");
    }

    // News
    const news = school.news || [];
    const ng = $("news-grid");
    if (ng) {
      ng.innerHTML = news
        .map(
          (n) => `
        <article class="news-card">
          <div class="news-img">📰</div>
          <div class="news-body">
            <div class="news-date">${formatDate(n.date)}</div>
            <h3>${n.title}</h3>
            <p>${n.excerpt || ""}</p>
          </div>
        </article>`
        )
        .join("");
    }

    // Gallery (base64 images from Firebase)
    setText("gallery-title", `Life at ${school.shortName || school.name}`);
    const gallery = school.gallery || [];
    const gg = $("gallery-grid");
    if (gg) {
      gg.innerHTML = gallery
        .map((g) => {
          if (g.src && String(g.src).startsWith("data:")) {
            return (
              '<div class="gallery-item" style="padding:0;overflow:hidden;">' +
              '<img src="' +
              g.src +
              '" alt="' +
              (g.alt || "") +
              '" style="width:100%;height:100%;object-fit:cover;" />' +
              "</div>"
            );
          }
          return (
            '<div class="gallery-item"><span class="emoji">📷</span><span>' +
            (g.caption || g.alt || "") +
            "</span></div>"
          );
        })
        .join("");
    }

    // Testimonials
    const testimonials = school.testimonials || [];
    const tg = $("testimonials-grid");
    if (tg) {
      tg.innerHTML = testimonials
        .map(
          (t) => `
        <div class="testimonial-card">
          <div class="quote">“</div>
          <p>${t.quote}</p>
          <div class="testimonial-author">
            <div class="author-avatar">${initials(t.name)}</div>
            <div>
              <div class="author-name">${t.name}</div>
              <div class="author-role">${t.role || ""}</div>
            </div>
          </div>
        </div>`
        )
        .join("");
    }

    // Contact
    const c = school.contact || {};
    const ci = $("contact-info");
    if (ci) {
      ci.innerHTML = `
        <div class="contact-item">
          <div class="contact-icon">📍</div>
          <div><h3>Address</h3><p>${c.address || ""}</p></div>
        </div>
        <div class="contact-item">
          <div class="contact-icon">📞</div>
          <div><h3>Phone</h3><p><a href="tel:${c.phone || ""}">${c.phone || ""}</a></p></div>
        </div>
        <div class="contact-item">
          <div class="contact-icon">✉️</div>
          <div><h3>Email</h3><p><a href="mailto:${c.email || ""}">${c.email || ""}</a></p></div>
        </div>`;
    }

    // Footer
    const fl = $("footer-links");
    if (fl) {
      fl.innerHTML = `
        <li><a href="${withSchool(portals.studentPortal || "/student.html")}">Student Portal</a></li>
        <li><a href="${withSchool(portals.teacherPortal || "/teacher.html")}">Teacher Portal</a></li>
        <li><a href="${withSchool(portals.resultChecker || "/check-result.html")}">Result Checker</a></li>
        <li><a href="${withSchool(portals.admissions || "/admissions.html")}">Admissions</a></li>
        <li><a href="#contact">Contact</a></li>`;
    }
    const fc = $("footer-contact");
    if (fc) {
      fc.innerHTML = `
        <li>${c.address || ""}</li>
        <li><a href="tel:${c.phone || ""}">${c.phone || ""}</a></li>
        <li><a href="mailto:${c.email || ""}">${c.email || ""}</a></li>`;
    }
    const social = school.social || {};
    const fs = $("footer-social");
    if (fs) {
      const links = [];
      if (social.facebook) links.push(`<a href="${social.facebook}" target="_blank" rel="noopener">Facebook</a>`);
      if (social.twitter) links.push(`<a href="${social.twitter}" target="_blank" rel="noopener">Twitter</a>`);
      if (social.instagram) links.push(`<a href="${social.instagram}" target="_blank" rel="noopener">Instagram</a>`);
      if (social.youtube) links.push(`<a href="${social.youtube}" target="_blank" rel="noopener">YouTube</a>`);
      fs.innerHTML = links.join("");
    }
    setText(
      "copyright",
      `© ${school.copyrightYear || new Date().getFullYear()} ${school.name || "School"}. All rights reserved.`
    );

    // Academic session badge
    if (school.academicSession) {
      const hero = document.querySelector(".hero-label");
      if (hero) {
        const badge = document.createElement("span");
        badge.className = "session-badge";
        badge.style.marginLeft = "0.5rem";
        badge.textContent = school.academicSession;
        hero.appendChild(badge);
      }
    }

    // WhatsApp help chip
    const waNum = school.whatsapp || (school.contact && school.contact.phone);
    const chip = $("whatsapp-chip");
    if (chip && waNum) {
      const num = String(waNum).replace(/\D/g, "");
      chip.href = "https://wa.me/" + num + "?text=" + encodeURIComponent("Hello, I need help regarding " + (school.name || "the school"));
      chip.classList.remove("hidden");
    }

    // Top notification (from school admin / super admin)
    const note = school.notification || school.announcement || "";
    const noteEl = $("site-notification");
    const noteText = $("site-notification-text");
    if (noteEl && noteText && note && String(note).trim()) {
      noteText.textContent = String(note).trim();
      noteEl.classList.remove("hidden");
      const closeBtn = $("site-notification-close");
      if (closeBtn) {
        closeBtn.onclick = () => noteEl.classList.add("hidden");
      }
    } else if (noteEl) {
      noteEl.classList.add("hidden");
    }

    // Splash: show school logo, then reveal site
    const splashLetter = $("splash-logo");
    const splashImg = $("splash-logo-img");
    const splashText = $("splash-text");
    if (splashText) splashText.textContent = school.shortName || school.name || "Loading…";
    if (school.logo && String(school.logo).startsWith("data:") && splashImg) {
      splashImg.src = school.logo;
      splashImg.classList.remove("hidden");
      if (splashLetter) splashLetter.classList.add("hidden");
    } else if (splashLetter) {
      splashLetter.textContent = (school.shortName || school.name || "S")[0];
      splashLetter.classList.remove("hidden");
      if (splashImg) splashImg.classList.add("hidden");
    }

    const finish = () => {
      const loading = $("loading");
      if (loading) {
        loading.classList.add("hidden");
        loading.style.display = "none";
      }
      const app = $("app");
      if (app) {
        app.classList.remove("hidden");
        app.style.display = "";
      }
      const err = $("error");
      if (err) {
        err.classList.add("hidden");
        err.style.display = "none";
      }
    };
    setTimeout(finish, school.logo ? 900 : 400);
  }

  function showError(msg) {
    const loading = $("loading");
    if (loading) {
      loading.classList.add("hidden");
      loading.style.display = "none";
    }
    const land = $("sc-landing");
    if (land) {
      land.classList.add("hidden");
      land.style.display = "none";
    }
    const app = $("app");
    if (app) {
      app.classList.add("hidden");
      app.style.display = "none";
    }
    const err = $("error");
    if (err) {
      err.classList.remove("hidden");
      err.style.display = "flex";
    }
    if (msg) setText("error-msg", msg);
  }

  function showLanding() {
    const loading = $("loading");
    if (loading) {
      loading.classList.add("hidden");
      loading.style.display = "none";
    }
    const err = $("error");
    if (err) {
      err.classList.add("hidden");
      err.style.display = "none";
    }
    const app = $("app");
    if (app) {
      app.classList.add("hidden");
      app.style.display = "none";
    }
    const land = $("sc-landing");
    if (land) {
      land.classList.remove("hidden");
      land.style.display = "";
    }
    document.title = "SchoolCore by TrustRecord — The digital OS for modern schools";
    // Platform branding only — never school theme
    document.documentElement.style.removeProperty("--primary");
    setupSchoolSearch();
  }

  function ensureFirebase() {
    if (
      !cfg.firebase ||
      !cfg.firebase.apiKey ||
      cfg.firebase.apiKey === "YOUR_API_KEY"
    ) {
      throw new Error("Firebase is not configured.");
    }
    if (!firebase.apps.length) firebase.initializeApp(cfg.firebase);
    return firebase.database();
  }

  function websitePath() {
    return cfg.websiteSchoolsPath || "websiteSchools";
  }

  let cachedWebsiteSchools = null, cachedWebsiteSchoolsAt = 0;
  async function fetchCachedWebsiteSchools() {
    try {
      if (websitePath() !== "websiteSchools") return {};
      if (cachedWebsiteSchools && Date.now() - cachedWebsiteSchoolsAt < 5 * 60 * 1000) return cachedWebsiteSchools;
      const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), 6000) : null;
      const r = await fetch("/.netlify/functions/website-schools", ctl ? { signal: ctl.signal } : undefined);
      if (timer) clearTimeout(timer);
      const j = await r.json();
      if (j && j.success && j.records && typeof j.records === "object" && Object.keys(j.records).length) {
        cachedWebsiteSchools = j.records; cachedWebsiteSchoolsAt = Date.now(); return j.records;
      }
    } catch (_) { /* fall back to Firebase */ }
    return {};
  }
  /** Search website school records (same Firebase as white-label sites). */
  async function searchSchools(query) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return [];
    const db = ensureFirebase();
    // Prefer websiteSchools (white-label sites); fall back to schools/ if empty
    // Phase 23: use the cached server list first (same records, one Firebase read per cache window instead of one
    // full download per visitor). Any problem falls straight through to the original Firebase read below.
    let all = await fetchCachedWebsiteSchools();
    let snap;
    if (!Object.keys(all).length) {
      snap = await db.ref(websitePath()).once("value");
      all = snap.val() || {};
    }
    if (!Object.keys(all).length) {
      snap = await db.ref("schools").once("value");
      all = snap.val() || {};
    }
    const results = [];
    Object.keys(all).forEach((id) => {
      const s = all[id];
      if (!s || typeof s !== "object") return;
      // Skip SchoolCore academic accounts (SCH-…) without website fields
      if (String(id).toUpperCase().startsWith("SCH-") && !s.name && !s.logo) return;
      if (s.accessKey || s.ownerUid) return;
      if (s.platform && s.platform !== "school-site") return;
      const name = String(s.name || s.schoolName || "").toLowerCase();
      const shortName = String(s.shortName || "").toLowerCase();
      const slug = String(id || "").toLowerCase();
      if (name.includes(q) || shortName.includes(q) || slug.includes(q)) {
        results.push({
          id: slug,
          name: s.name || s.schoolName || id,
          shortName: s.shortName || "",
          motto: s.motto || "",
          schoolId: s.schoolCoreId || s.schoolId || "",
        });
      }
    });
    results.sort((a, b) => a.name.localeCompare(b.name));
    return results;
  }

  async function renderSearchResults(list, query) {
    const box = $("sc-search-results");
    if (!box) return;
    if (!query) {
      box.innerHTML = "";
      return;
    }
    if (!list.length) {
      box.innerHTML =
        '<div class="sc-empty"><i class="fa-regular fa-circle-xmark"></i><p>No school found matching your search.</p><p style="margin-top:8px">Try another name or school ID.</p></div>';
      return;
    }
    let verificationMap = {};
    const schoolIds = list.map(s => s.schoolId).filter(id => /^SCH-[A-Z0-9]{4,20}$/i.test(String(id || "")));
    if (schoolIds.length) {
      try { const vr = await fetch("/.netlify/functions/school", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"getPublicSchoolVerifications",data:{schoolIds}})}); const vj=await vr.json(); verificationMap=vj.verifications||{}; } catch (_) {}
    }
    box.innerHTML = list
      .map((s) => {
        const href = "/?school=" + encodeURIComponent(s.id);
        const verified = verificationMap[String(s.schoolId || "").toUpperCase()]?.verified === true;
        const badge = verified ? '<span class="sc-verified-badge" style="display:inline-flex;align-items:center;gap:5px;margin:5px 0;padding:3px 8px;border-radius:999px;background:#123b2a;color:#86efac;font-size:10px;font-weight:800"><i class="fa-solid fa-circle-check"></i> TrustRecord Verified</span>' : '';
        return (
          '<div class="sc-school-card">' +
          "<div><strong>" +
          escapeHtml(s.name) + badge +
          '</strong><span>School ID: ' +
          escapeHtml(s.id) +
          "</span></div>" +
          '<a class="sc-btn sc-btn-primary" href="' +
          href +
          '"><i class="fa-solid fa-arrow-right"></i> Visit School</a>' +
          "</div>"
        );
      })
      .join("");
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function setupSchoolSearch() {
    const input = $("sc-search-input");
    const btn = $("sc-search-btn");
    if (!input || !btn || btn.dataset.bound) return;
    btn.dataset.bound = "1";

    async function run() {
      const q = input.value;
      btn.disabled = true;
      const box = $("sc-search-results");
      if (box) box.innerHTML = '<div class="sc-empty">Searching…</div>';
      try {
        const list = await searchSchools(q);
        renderSearchResults(list, q.trim());
      } catch (e) {
        if (box) {
          box.innerHTML =
            '<div class="sc-empty">Search unavailable. ' +
            escapeHtml(e.message) +
            "</div>";
        }
      } finally {
        btn.disabled = false;
      }
    }

    btn.addEventListener("click", run);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        run();
      }
    });
  }

  // ---------- Mobile menu ----------

function setupMenu() {
  // Individual white-label school menu. The SchoolCore landing menu
  // intentionally uses different IDs and is handled in index.html.
  const btn = $("menu-btn");
  const nav = $("school-mobile-nav");

  if (!btn || !nav || btn.dataset.menuBound === "1") return;

  btn.dataset.menuBound = "1";

  // Main school-site hamburger button
  btn.addEventListener("click", function (e) {
    e.preventDefault();
    e.stopPropagation();

    const isHidden = nav.classList.toggle("hidden");
    btn.setAttribute("aria-expanded", isHidden ? "false" : "true");
  });

  // Normal school-site navigation links close the menu.
  nav.addEventListener("click", function (e) {
    const link = e.target.closest("a");
    if (!link) return;

    nav.classList.add("hidden");
    btn.setAttribute("aria-expanded", "false");
  });

  // Close when tapping outside the school menu.
  document.addEventListener("click", function (e) {
    if (nav.classList.contains("hidden")) return;

    if (!nav.contains(e.target) && !btn.contains(e.target)) {
      nav.classList.add("hidden");
      btn.setAttribute("aria-expanded", "false");
    }
  });
}
  // ---------- Demo data (when Firebase not configured) ----------
  function getDemoSchool(id) {
    return {
      name: "Greenfield Academy",
      shortName: "Greenfield",
      motto: "Excellence, Integrity, Service",
      colors: {
        primary: "#0F766E",
        primaryDark: "#0D5C56",
        secondary: "#1E3A5F",
        accent: "#F59E0B",
        background: "#F8FAFC",
        surface: "#FFFFFF",
        text: "#0F172A",
        textMuted: "#64748B",
      },
      principal: {
        name: "Dr. Amina Okonkwo",
        title: "Principal",
        welcomeMessage:
          "Welcome to Greenfield Academy. We are committed to nurturing young minds with academic excellence, strong moral values, and the skills needed for a rapidly changing world.",
      },
      about: {
        history:
          "Founded in 2005, Greenfield Academy began as a small community school with a vision to provide quality education accessible to all.",
        mission:
          "To provide holistic education that develops intellectual, moral and physical capacities of every learner.",
        vision:
          "To be a leading centre of educational excellence that produces confident, ethical and globally competitive graduates.",
        coreValues: ["Excellence", "Integrity", "Respect", "Innovation", "Service", "Discipline"],
      },
      strengths: [
        { title: "Qualified Teachers", description: "Certified professionals committed to student success.", icon: "👩‍🏫" },
        { title: "Modern Classrooms", description: "Bright, well-equipped spaces for interactive learning.", icon: "🏫" },
        { title: "ICT Facilities", description: "Computer labs preparing students for a digital future.", icon: "💻" },
        { title: "Science Laboratories", description: "Fully equipped labs for hands-on experiments.", icon: "🔬" },
        { title: "Library", description: "Well-stocked library fostering a love of reading.", icon: "📚" },
        { title: "Sports", description: "Activities promoting fitness, teamwork and healthy competition.", icon: "🏆" },
        { title: "Moral Instruction", description: "Character education that shapes responsible citizens.", icon: "❤️" },
        { title: "Safe Environment", description: "Secure campus ensuring wellbeing of every child.", icon: "🛡️" },
      ],
      programmes: [
        { name: "Nursery", description: "Play-based learning and early literacy.", ageRange: "Ages 2–5" },
        { name: "Primary", description: "Solid grounding in core subjects.", ageRange: "Ages 6–11" },
        { name: "Junior Secondary", description: "Broad curriculum and critical thinking.", ageRange: "Ages 12–14" },
        { name: "Senior Secondary", description: "Sciences, Arts and Commercial pathways.", ageRange: "Ages 15–18" },
      ],
      statistics: [
        { label: "Students", value: "850", suffix: "+" },
        { label: "Teachers", value: "62" },
        { label: "Graduates", value: "2,400", suffix: "+" },
        { label: "Years of Excellence", value: "20" },
      ],
      news: [
        { id: "1", title: "2026 Academic Session Begins", excerpt: "Orientation week starts Monday.", date: "2026-08-01" },
        { id: "2", title: "Inter-House Sports Competition", excerpt: "Congratulations to all houses and athletes.", date: "2026-07-15" },
        { id: "3", title: "Science Fair Winners Announced", excerpt: "Top teams will represent the school at state level.", date: "2026-06-28" },
      ],
      gallery: [
        { alt: "Classroom", caption: "Interactive learning" },
        { alt: "Science lab", caption: "Hands-on science" },
        { alt: "Sports", caption: "Sports & teamwork" },
        { alt: "Library", caption: "Study spaces" },
        { alt: "Assembly", caption: "Morning assembly" },
        { alt: "ICT", caption: "Digital skills" },
      ],
      testimonials: [
        { name: "Mrs. Chioma Eze", role: "Parent", quote: "Greenfield has given my children both academic excellence and strong character." },
        { name: "Tunde Adebayo", role: "Alumni", quote: "The foundation I received here prepared me for university and beyond." },
        { name: "Amara Nwosu", role: "Student", quote: "I love the science labs and the supportive teachers." },
      ],
      contact: {
        address: "12 Education Avenue, Lekki Phase 1, Lagos, Nigeria",
        phone: "+234 801 234 5678",
        email: "info@greenfieldacademy.edu.ng",
      },
      social: {
        facebook: "https://facebook.com/",
        twitter: "https://twitter.com/",
        instagram: "https://instagram.com/",
      },
      portals: {
        studentPortal: "/student.html",
        teacherPortal: "/teacher.html",
        resultChecker: "/check-result.html",
        admissions: "/admissions.html",
      },
      copyrightYear: 2026,
    };
  }

  // Lets index.html's own boot hand over the school record it already fetched,
  // so the full site (principal message, about, programmes, news, gallery,
  // testimonials...) is built by this file's render() without a second fetch.
  window.SchoolCoreRender = function (school, schoolId) {
    if (!school) return;
    currentSchoolId = schoolId || school.id || currentSchoolId;
    render(school);
    if (typeof window.pwaApplySchoolManifest === "function") {
      window.pwaApplySchoolManifest(school, currentSchoolId);
    }
  };

  // ---------- Boot ----------
  async function init() {
    setupMenu();
    // index.html has its own primary boot for the public website (avoids dual
    // race that left the "School not found" screen permanently visible).
    // Still wire the marketing-page school search when present.
    if (window.__SC_INDEX_BOOT) {
      setupSchoolSearch();
      return;
    }
    try {
      const schoolContext = await resolveSchoolContext();
      const schoolId = schoolContext.id;
      currentSchoolId = schoolId || "";
      currentSchoolSource = schoolContext.source;

      // Root / apex → SchoolCore landing (never "School not found")
      if (!schoolId) {
        showLanding();
        return;
      }

      const school = await loadSchool(schoolId);
      const land = $("sc-landing");
      if (land) {
        land.classList.add("hidden");
        land.style.display = "none";
      }
      const err = $("error");
      if (err) {
        err.classList.add("hidden");
        err.style.display = "none";
      }
      render(school);
      if (typeof window.pwaApplySchoolManifest === "function") {
        window.pwaApplySchoolManifest(school, schoolId);
      }
    } catch (err) {
      console.error(err);
      // Only show not-found when a school was actually requested
      if (currentSchoolId) {
        showError(
          err.message ||
            "We could not find a school matching this link. Check the school ID and try again."
        );
      } else {
        showLanding();
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();


// ════ CONFIG ════
// Same backend as the Public Hub and Admin Panel — this widget lives inside
// the main SchoolCore project, so it uses the site's own functions path.
const API_BASE = '/.netlify/functions';
// Where a tap should take the visitor. Change to your deployed Hub URL.
const HUB_URL = 'education_hub/index.html';
const SLIDE_INTERVAL = 3000; // ms — per spec: auto-advance every 3 seconds

// Fallback so the widget isn't blank while previewing before the backend/admin
// content exists. Once /education-featured returns real articles this is unused.
const PREVIEW_SLIDES = [
  { title: 'WAEC Releases 2026 WASSCE Registration Guidelines', summary: 'Updated deadlines and required documentation for candidates.', category: 'waec', imageUrl: '' },
  { title: 'JAMB Announces UTME Registration Timeline', summary: 'Official registration calendar for the upcoming UTME cycle.', category: 'jamb', imageUrl: '' },
  { title: 'Federal Government Opens New Scholarship Window', summary: 'A new round of federal scholarships is now open for applicants.', category: 'scholarships', imageUrl: '' }
];

const CAT_LABELS = { waec: 'WAEC', neco: 'NECO', jamb: 'JAMB / UTME', nabteb: 'NABTEB', entrance: 'Common Entrance', admissions: 'Admissions', scholarships: 'Scholarships', calendar: 'School Calendar', ministry: 'Ministry', general: 'Education' };
const CAT_EMOJI = { waec: '📝', neco: '📋', jamb: '🎯', nabteb: '📊', entrance: '🏫', admissions: '🎓', scholarships: '💰', calendar: '📅', ministry: '🏛', general: '📰' };

const Widget = (() => {
  let slides = [];
  let current = 0;
  let timer = null;
  let urls = [];
  
  function escHtml(str) { if (!str) return ''; return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  
  async function load() {
    try {
      const res = await fetch(`${API_BASE}/education-featured?limit=6`);
      if (!res.ok) throw new Error('bad response');
      const data = await res.json();
      slides = data.articles || [];
      urls = slides.map(s => s.url || HUB_URL);
      if (!slides.length) return showEmpty();
      render();
      start();
    } catch (e) {
      console.error('Widget load error:', e);
      // Backend unreachable (e.g. previewing before Netlify Functions are deployed) — use preview content.
      slides = PREVIEW_SLIDES;
      urls = slides.map(() => HUB_URL);
      render();
      start();
    }
  }
  
  function render() {
    document.getElementById('sc-skeleton').style.display = 'none';
    const track = document.getElementById('sc-track');
    track.style.display = 'block';
    track.innerHTML = slides.map((s, i) => `
      <div class="sc-slide ${i === 0 ? 'current' : ''}" data-i="${i}">
        <div class="sc-thumb" ${s.imageUrl ? `style="background-image:url('${escHtml(s.imageUrl)}')"` : ''}>${s.imageUrl ? '' : (CAT_EMOJI[s.category] || '📰')}</div>
        <div class="sc-body">
          <div class="sc-cat">${CAT_EMOJI[s.category] || '📰'} ${CAT_LABELS[s.category] || 'Education'}</div>
          <div class="sc-headline">${escHtml(s.title)}</div>
          <div class="sc-summary">${escHtml(s.summary)}</div>
        </div>
      </div>`).join('');
    
    document.getElementById('sc-dots').innerHTML = slides.map((_, i) =>
      `<div class="sc-dot ${i === 0 ? 'active' : ''}" data-i="${i}"></div>`
    ).join('');
  }
  
  function showEmpty() {
    document.getElementById('sc-skeleton').style.display = 'none';
    document.getElementById('sc-widget').innerHTML = `
      <div class="sc-empty"><div class="sc-empty-icon">📰</div>No education news right now — check back soon.</div>`;
  }
  
  function goTo(index) {
    const track = document.getElementById('sc-track');
    const total = slides.length;
    const next = (index + total) % total;
    
    track.querySelectorAll('.sc-slide').forEach((el) => {
      const i = parseInt(el.dataset.i, 10);
      el.classList.remove('current', 'prev');
      if (i === next) el.classList.add('current');
      else if (i === current) el.classList.add('prev');
    });
    document.querySelectorAll('.sc-dot').forEach((d, i) => d.classList.toggle('active', i === next));
    current = next;
  }
  
  function start() {
    if (slides.length < 2) return; // nothing to auto-advance between
    stop();
    timer = setInterval(() => goTo(current + 1), SLIDE_INTERVAL);
  }
  
  function stop() { if (timer) clearInterval(timer);
    timer = null; }
  
  function openHub() {
    const url = urls[current] || HUB_URL;
    // If embedded in an iframe on another SchoolCore page, navigate the
    // parent tab rather than trying (and failing) to navigate inside the frame.
    try {
      if (window.top && window.top !== window.self) {
        window.top.location.href = url;
        return;
      }
    } catch (e) { /* cross-origin iframe — fall through to same-window nav */ }
    window.location.href = url;
  }
  
  // Pause on hover/focus so a reader can actually finish reading a slide.
  document.getElementById('sc-widget').addEventListener('mouseenter', stop);
  document.getElementById('sc-widget').addEventListener('mouseleave', start);
  
  return { load, openHub };
})();

Widget.load();

document.getElementById("sc-widget").addEventListener("click", () => {
    Widget.openHub();
});

  
