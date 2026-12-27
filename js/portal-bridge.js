/**
 * Shared white-label bridge: school website -> dedicated SchoolCore portals.
 *
 * This file is intentionally presentation-only. It does not change portal
 * authentication, API calls, payments, results, or any business logic.
 * It loads the school selected by ?school=SLUG and applies that school's
 * identity to every portal surface.
 */
(function () {
  "use strict";

  const cfg = window.APP_CONFIG || {};
  const params = new URLSearchParams(location.search);
  const querySchoolSlug = (params.get("school") || "").trim().toLowerCase();
  let schoolSlug = querySchoolSlug;

  window.SCHOOL_SITE = {
    slug: schoolSlug,
    data: null,
    schoolCoreId: null,
    ready: null,
  };

  function validColor(value) {
    if (!value) return false;
    const s = String(value).trim();
    return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(s) || /^(rgb|hsl)a?\(/i.test(s);
  }

  function hexToRgb(hex) {
    if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex || "")) return null;
    let h = hex.slice(1);
    if (h.length === 3) h = h.split("").map(c => c + c).join("");
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }

  function rgba(color, alpha) {
    const rgb = hexToRgb(color);
    if (rgb) return `rgba(${rgb.r},${rgb.g},${rgb.b},${alpha})`;
    return color;
  }

  function mixWithWhite(color, amount) {
    const rgb = hexToRgb(color);
    if (!rgb) return color;
    const a = Math.max(0, Math.min(1, amount));
    const r = Math.round(rgb.r + (255 - rgb.r) * a);
    const g = Math.round(rgb.g + (255 - rgb.g) * a);
    const b = Math.round(rgb.b + (255 - rgb.b) * a);
    return `rgb(${r}, ${g}, ${b})`;
  }

  function mixWithBlack(color, amount) {
    const rgb = hexToRgb(color);
    if (!rgb) return color;
    const a = Math.max(0, Math.min(1, amount));
    const r = Math.round(rgb.r * (1 - a));
    const g = Math.round(rgb.g * (1 - a));
    const b = Math.round(rgb.b * (1 - a));
    return `rgb(${r}, ${g}, ${b})`;
  }

  function luminance(color) {
    const rgb = hexToRgb(color);
    if (!rgb) return 0.2;
    const channels = [rgb.r, rgb.g, rgb.b].map(v => {
      const n = v / 255;
      return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  function contrastText(color) {
    return luminance(color) > 0.58 ? "#0f172a" : "#ffffff";
  }

  function setVar(root, name, value) {
    if (value !== undefined && value !== null && value !== "") {
      root.style.setProperty(name, value);
    }
  }

  function setLogo(el, data) {
    if (!el || !data) return;
    const source = data.logo || data.logoUrl || data.logoURL || data.schoolLogo || "";
    const fallback = (data.shortName || data.name || "S")
      .split(/\s+/)
      .filter(Boolean)
      .map(w => w[0])
      .join("")
      .substring(0, 3)
      .toUpperCase();

    el.style.backgroundImage = "none";
    el.style.backgroundColor = data.colors?.primary || "var(--P)";
    el.style.backgroundSize = "cover";
    el.style.backgroundPosition = "center";

    if (source) {
      el.style.backgroundImage = `url("${String(source).replace(/"/g, '%22')}")`;
      el.textContent = "";
    } else {
      el.textContent = fallback;
    }
  }

  function setImageLogo(id, data) {
    const el = document.getElementById(id);
    if (!el) return;
    const source = data && (data.logo || data.logoUrl || data.logoURL || data.schoolLogo);
    if (!source) return;
    if (el.tagName === "IMG") {
      el.src = source;
      el.alt = data.name || "School logo";
    } else {
      setLogo(el, data);
    }
  }

  function updateFavicon(data) {
    const source = data && (data.favicon || data.faviconUrl || data.faviconURL || data.logo || data.logoUrl);
    if (!source) return;
    let link = document.querySelector('link[rel="icon"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.href = source;
  }

  function applyColors(colors) {
    if (!colors) return;
    const root = document.documentElement;
    const primary = validColor(colors.primary) ? colors.primary : null;
    const primaryDark = validColor(colors.primaryDark) ? colors.primaryDark : null;
    const secondary = validColor(colors.secondary) ? colors.secondary : null;
    const accent = validColor(colors.accent) ? colors.accent : null;
    const background = validColor(colors.background) ? colors.background : null;
    const surface = validColor(colors.surface) ? colors.surface : null;
    const text = validColor(colors.text) ? colors.text : null;
    const muted = validColor(colors.textMuted) ? colors.textMuted : null;

    if (primary) {
      setVar(root, "--P", primary);
      setVar(root, "--primary", primary);
      setVar(root, "--P2", luminance(primary) > 0.55 ? mixWithBlack(primary, 0.25) : mixWithWhite(primary, 0.28));
      setVar(root, "--primary-dark", primaryDark || mixWithBlack(primary, 0.22));
      setVar(root, "--Pglow", rgba(primary, 0.14));
      setVar(root, "--primary-soft", mixWithWhite(primary, 0.88));
      setVar(root, "--on-primary", contrastText(primary));
    }
    if (secondary) {
      setVar(root, "--S", secondary);
      setVar(root, "--secondary", secondary);
      setVar(root, "--Sglow", rgba(secondary, 0.12));
      setVar(root, "--on-secondary", contrastText(secondary));
    }
    if (accent) {
      setVar(root, "--accent", accent);
      setVar(root, "--accent-glow", rgba(accent, 0.12));
    }
    if (background) {
      setVar(root, "--bg", background);
      setVar(root, "--portal-bg", background);
      setVar(root, "--portal-bg-2", mixWithWhite(background, luminance(background) > 0.55 ? 0.035 : 0.04));
      setVar(root, "--portal-bg-3", mixWithWhite(background, luminance(background) > 0.55 ? 0.07 : 0.08));
    }
    if (surface) {
      setVar(root, "--surface", surface);
      setVar(root, "--bg2", surface);
      setVar(root, "--bg3", surface);
      setVar(root, "--portal-surface", surface);
      setVar(root, "--portal-surface-2", mixWithWhite(surface, luminance(surface) > 0.55 ? 0.035 : 0.08));
    }
    if (text) {
      setVar(root, "--text", text);
      setVar(root, "--portal-text", text);
    }
    if (muted) {
      setVar(root, "--text2", muted);
      setVar(root, "--text3", mixWithWhite(muted, luminance(muted) > 0.55 ? 0.18 : 0.08));
      setVar(root, "--muted", muted);
      setVar(root, "--portal-muted", muted);
    }

    const isLight = background ? luminance(background) > 0.55 : false;
    setVar(root, "--portal-border", isLight ? "rgba(15,23,42,.10)" : "rgba(255,255,255,.09)");
    setVar(root, "--portal-border-strong", isLight ? "rgba(15,23,42,.16)" : "rgba(255,255,255,.15)");
    setVar(root, "--portal-shadow", isLight ? "0 12px 32px rgba(15,23,42,.08)" : "0 18px 44px rgba(0,0,0,.28)");
    setVar(root, "--portal-is-light", isLight ? "1" : "0");
    root.classList.toggle("school-light-theme", isLight);
  }

  function applyIdentity(data) {
    if (!data) return;
    const name = data.name || data.schoolName || "School";
    const motto = data.motto || data.tagline || "";
    const short = data.shortName || name;
    const session = data.academicSession || data.session || "";
    const root = document.documentElement;

    applyColors(data.colors || {});
    setLogo(document.getElementById("hdr-logo"), data);
    setLogo(document.getElementById("sb-sl"), data);
    setLogo(document.getElementById("tb-sl"), data);
    setLogo(document.getElementById("sfb-logo"), data);
    setLogo(document.getElementById("sb-det-av"), data);

    const textTargets = [
      ["hdr-name", name], ["hdr-school-name", name], ["sb-sn", name], ["tb-sn", name],
      ["sb-det-name", name], ["sfb-name", name], ["hdr-motto", motto], ["hdr-school-motto", motto],
      ["portal-school-name", name], ["portal-school-motto", motto]
    ];
    textTargets.forEach(([id, value]) => {
      const el = document.getElementById(id);
      if (el && value !== undefined) el.textContent = value;
    });

    ["hdr-session", "portal-session"].forEach(id => {
      const el = document.getElementById(id);
      if (el && session) {
        el.textContent = session;
        el.style.display = "";
      }
    });

    // Make the school name the visible identity wherever the old platform label
    // was used. The portal remains powered by the same backend; this is only UI.
    document.querySelectorAll(".lb-brand, .login-brand, .sb-brand").forEach(el => {
      const icon = el.querySelector("i");
      el.textContent = "";
      if (icon) el.appendChild(icon);
      const span = document.createElement("span");
      span.textContent = name;
      span.style.color = "var(--P2)";
      el.appendChild(span);
    });

    document.querySelectorAll(".platform-brand").forEach(el => {
      el.textContent = name;
      el.style.color = "var(--text2)";
    });

    const badge = document.getElementById("lb-school-badge");
    if (badge) badge.textContent = name;
    const footer = document.querySelector(".lb-footer");
    if (footer) footer.textContent = `${name} · Official School Portal`;

    document.title = `${portalLabel()} — ${name}`;
    updateFavicon(data);
    setImageLogo("school-logo", data);

    root.dataset.schoolSlug = schoolSlug;
    root.dataset.schoolName = name;
    root.dataset.schoolShortName = short;
    root.dataset.schoolSession = session;

    // Re-run the small visual pass after pages finish rendering dynamic content.
    setTimeout(() => applyDynamicSchoolIdentity(data), 0);
  }

  function portalLabel() {
    const p = (location.pathname || "").toLowerCase();
    if (p.includes("teacher")) return "Teacher Portal";
    if (p.includes("result")) return "Result Checker";
    if (p.includes("student")) return "Student Portal";
    return "School Portal";
  }

  function applyDynamicSchoolIdentity(data) {
    if (!data) return;
    const name = data.name || data.schoolName || "School";
    const source = data.logo || data.logoUrl || data.logoURL || data.schoolLogo || "";
    const primary = data.colors?.primary || data.primaryColor || "var(--P)";

    document.querySelectorAll(".sb-sn, .tb-sn, .sbn, .school-name-hdr").forEach(el => {
      if (!el.dataset.studentName && !el.dataset.teacherName) el.textContent = name;
    });

    if (source) {
      document.querySelectorAll(".sb-sl, .tb-sl, .school-logo-wrap, .sfb-logo, .sb-av, #hdr-logo, #school-logo").forEach(el => {
        if (el && !el.querySelector("img") && el.children.length === 0) {
          el.style.backgroundImage = `url("${String(source).replace(/"/g, '%22')}")`;
          el.style.backgroundSize = "cover";
          el.style.backgroundPosition = "center";
          el.textContent = "";
        }
      });
    }

    document.querySelectorAll(".login-btn, #check-btn, .bp, .btn-primary").forEach(el => {
      if (el.dataset.schoolThemeLocked === "true") return;
      el.style.setProperty("--school-primary", primary);
    });
  }

  async function loadSchool() {
    if (!schoolSlug && window.SCHOOL_DOMAIN && window.SCHOOL_DOMAIN.isBrandedHost()) {
      schoolSlug = await window.SCHOOL_DOMAIN.lookup(location.hostname) || "";
      window.SCHOOL_SITE.slug = schoolSlug;
    }
    if (!schoolSlug) return null;
    if (!cfg.firebase || cfg.firebase.apiKey === "YOUR_API_KEY") return null;

    try {
      if (typeof firebase === "undefined") return null;
      if (!firebase.apps.length) firebase.initializeApp(cfg.firebase);
      const path = (cfg.websiteSchoolsPath || "websiteSchools") + "/" + schoolSlug;
      const snap = await firebase.database().ref(path).once("value");
      const data = snap.val();
      if (!data) return null;

      window.SCHOOL_SITE.data = data;
      window.SCHOOL_SITE.schoolCoreId =
        data.schoolCoreId || data.trustRecordSchoolId || data.schoolId || null;

      applyIdentity(data);
      window.dispatchEvent(new CustomEvent("school-site-ready", { detail: data }));
      return data;
    } catch (e) {
      console.warn("portal-bridge school load failed", e);
      return null;
    }
  }

  function prefillSchoolId(inputId) {
    const id = window.SCHOOL_SITE.schoolCoreId;
    if (!id) return;
    const el = document.getElementById(inputId);
    if (el && !el.value) {
      el.value = id;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  window.SCHOOL_SITE.load = loadSchool;
  window.SCHOOL_SITE.prefillSchoolId = prefillSchoolId;
  window.SCHOOL_SITE.applyBranding = applyIdentity;

  function init() {
    // Always create the ready promise. On a branded domain the school ID may
    // need one Firebase lookup before the portal can render its identity.
    window.SCHOOL_SITE.ready = loadSchool().then(data => {
      prefillSchoolId("inp-school");
      prefillSchoolId("a-school");
      prefillSchoolId("detect-school");
      prefillSchoolId("school-id");
      return data;
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
