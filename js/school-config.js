/*
 * ╔══════════════════════════════════════════════════════════════╗
 * ║ SchoolCore — GENERAL PORTAL SCHOOL CONTEXT                    ║
 * ╠══════════════════════════════════════════════════════════════╣
 * ║ Nothing here is tied to one school. The school comes from:    ║
 * ║   1) ?school=<slug or SCH-ID>   (remembered for the tab)      ║
 * ║   2) a branded domain mapped in Firebase  domains/<key>       ║
 * ║ and its name, short code, logo and SCH- ID are loaded from    ║
 * ║ the school's public website record (getPublicWebsite).        ║
 * ║                                                               ║
 * ║ Page text uses two tokens, filled in automatically:           ║
 * ║   {{SCHOOL_SHORT}}  -> short code   (e.g. CHFS)               ║
 * ║   {{SCHOOL_NAME}}   -> full name                              ║
 * ║ Images marked data-school-logo get the school's logo (or a    ║
 * ║ short-code badge when the school has no logo).                ║
 * ║ In scripts use schoolShort(), schoolName(), schoolLogo().     ║
 * ╚══════════════════════════════════════════════════════════════╝
 */
(function () {
  "use strict";

  var APP = window.APP_CONFIG || {};
  var DB_URL = (APP.firebase && APP.firebase.databaseURL) ||
    "https://trustrecord-7ebd5-default-rtdb.europe-west1.firebasedatabase.app";
  var FN_URL = APP.schoolFunctionUrl || "/.netlify/functions/school";

  var PLATFORM_NAME = "My School";            // neutral platform identity when no school is selected
  var KEY_REF = "sc_school_ref";
  var KEY_CTX = "sc_school_ctx:";
  var IS_HOME = /^\/(index\.html)?$/.test(location.pathname);

  // ---------- safe storage ----------
  function sGet(store, k) { try { return window[store].getItem(k); } catch (e) { return null; } }
  function sSet(store, k, v) { try { window[store].setItem(k, v); } catch (e) {} }
  function sDel(store, k) { try { window[store].removeItem(k); } catch (e) {} }

  // ---------- state ----------
  var state = {
    ref: "", source: "", resolving: false, notFound: false, ready: false, cached: false,
    schoolId: "", slug: "", name: "", shortCode: "", logo: ""
  };

  var cfg = window.SCHOOLCORE_CONFIG = {
    defaultSchoolId: "", shortCode: "", schoolName: "", appName: PLATFORM_NAME,
    appFullName: PLATFORM_NAME, slug: "", logo: ""
  };

  function acronym(name) {
    var skip = { of: 1, the: 1, and: 1, "&": 1, for: 1, in: 1, at: 1 };
    var out = "";
    String(name || "").split(/\s+/).forEach(function (w) {
      if (w && !skip[w.toLowerCase()]) out += w.charAt(0).toUpperCase();
    });
    return out.slice(0, 6);
  }

  function shortText() {
    if (state.shortCode) return state.shortCode;
    if (state.resolving) return "";
    return PLATFORM_NAME;
  }
  function nameText() {
    if (state.name) return state.name;
    if (state.resolving) return "";
    return PLATFORM_NAME;
  }

  window.schoolShort = shortText;
  window.schoolName = nameText;
  window.schoolLogo = function () { return state.logo || (state.ref ? badge(shortText()) : "/icons/logo.png"); };
  window.getConfiguredSchoolId = function () {
    if (state.schoolId) return state.schoolId;
    return /^SCH-/i.test(state.ref) ? state.ref.toUpperCase() : "";
  };
  window.getConfiguredSchoolSlug = function () { return state.slug || (/^SCH-/i.test(state.ref) ? "" : state.ref); };

  function syncConfig() {
    cfg.defaultSchoolId = window.getConfiguredSchoolId();
    cfg.shortCode = state.shortCode;
    cfg.schoolName = state.name;
    cfg.appName = shortText() || PLATFORM_NAME;
    cfg.appFullName = nameText() || PLATFORM_NAME;
    cfg.slug = state.slug;
    cfg.logo = state.logo;
  }

  // ---------- logo badge (used when a school has no logo yet) ----------
  function badge(text) {
    var t = String(text || "SC").slice(0, 6).replace(/[<>&"']/g, "");
    var size = t.length <= 2 ? 120 : t.length === 3 ? 92 : t.length === 4 ? 74 : 60;
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#6a6cf5"/><stop offset="1" stop-color="#4638d6"/></linearGradient></defs>' +
      '<rect width="200" height="200" rx="44" fill="url(#g)"/>' +
      '<text x="100" y="100" text-anchor="middle" dominant-baseline="central" ' +
      'font-family="Syne,Arial,sans-serif" font-weight="800" font-size="' + size + '" fill="#fff">' + t + '</text></svg>';
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  // ---------- token rendering ----------
  var TOKEN = /\{\{SCHOOL_(SHORT|NAME)\}\}/g;
  var HAS_TOKEN = /\{\{SCHOOL_(SHORT|NAME)\}\}/;
  var ATTRS = ["title", "placeholder", "alt", "content", "value", "aria-label", "label"];
  var bound = [];               // { node, attr|null, tpl }
  var logoImgs = [];

  function fill(tpl) {
    return tpl.replace(TOKEN, function (m, k) { return k === "SHORT" ? shortText() : nameText(); });
  }

  function paint(b) {
    var out = fill(b.tpl);
    if (b.attr) {
      b.node.setAttribute(b.attr, out);
      if (b.attr === "value" && "value" in b.node) { try { b.node.value = out; } catch (e) {} }
    } else if (b.node.nodeValue !== out) {
      b.node.nodeValue = out;
    }
  }

  function bindNode(node) {
    if (node.nodeType === 3) {
      var p = node.parentNode && node.parentNode.nodeName;
      if (p === "SCRIPT" || p === "STYLE") return;
      if (HAS_TOKEN.test(node.nodeValue)) { var b = { node: node, attr: null, tpl: node.nodeValue }; bound.push(b); paint(b); }
      return;
    }
    if (node.nodeType !== 1) return;
    if (node.nodeName === "SCRIPT" || node.nodeName === "STYLE") return;
    bindElement(node);
    for (var c = node.firstChild; c; c = c.nextSibling) bindNode(c);
  }

  function bindElement(el) {
    for (var i = 0; i < ATTRS.length; i++) {
      var v = el.getAttribute && el.getAttribute(ATTRS[i]);
      if (v && HAS_TOKEN.test(v)) { var b = { node: el, attr: ATTRS[i], tpl: v }; bound.push(b); paint(b); }
    }
    if (el.nodeName === "IMG" && el.hasAttribute("data-school-logo") && logoImgs.indexOf(el) < 0) {
      logoImgs.push(el); paintLogo(el);
    }
  }

  function paintLogo(img) {
    var src = window.schoolLogo();
    if (img.getAttribute("src") !== src) img.setAttribute("src", src);
  }

  function repaintAll() {
    bound = bound.filter(function (b) { return b.node.isConnected !== false; });
    bound.forEach(paint);
    logoImgs = logoImgs.filter(function (i) { return i.isConnected !== false; });
    logoImgs.forEach(paintLogo);
    document.documentElement.setAttribute("data-school", state.slug || state.ref || "");
    paintChrome();
  }

  // Favicon + splash-mark text size follow the school (short codes vary in length)
  function paintChrome() {
    if (!state.resolving) {
      var src = window.schoolLogo();
      document.querySelectorAll('link[rel~="icon"],link[rel="apple-touch-icon"]').forEach(function (l) {
        if (l.getAttribute("href") !== src) l.setAttribute("href", src);
        if (/^data:image\/svg/.test(src)) l.setAttribute("type", "image/svg+xml"); else l.removeAttribute("type");
      });
    }
    var n = shortText().length, px = n <= 3 ? 22 : n === 4 ? 18 : n === 5 ? 15 : 13;
    var st = document.getElementById("sc-splash-fit");
    if (!st) { st = document.createElement("style"); st.id = "sc-splash-fit"; (document.head || document.documentElement).appendChild(st); }
    var css = ".splash-mark span{font-size:" + px + "px!important;letter-spacing:0!important}";
    if (st.textContent !== css) st.textContent = css;
  }

  function startRendering() {
    bindNode(document.documentElement);
    try {
      new MutationObserver(function (muts) {
        muts.forEach(function (m) { for (var i = 0; i < m.addedNodes.length; i++) bindNode(m.addedNodes[i]); });
      }).observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) {}
    repaintAll();
  }

  // ---------- resolving the school ----------
  var BASE_HOSTS = { "trustrecord.school": 1, "www.trustrecord.school": 1, "school.trustrecord.school": 1,
    "myschool.trustrecord.school": 1, "localhost": 1, "127.0.0.1": 1 };

  function normalizeHost(v) {
    var h = String(v || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^\/\//, "");
    return h.split("/")[0].split("?")[0].split("#")[0].replace(/\.$/, "");
  }
  function isBrandedHost() {
    if (window.SCHOOL_DOMAIN && window.SCHOOL_DOMAIN.isBrandedHost) return window.SCHOOL_DOMAIN.isBrandedHost();
    var h = normalizeHost(location.hostname);
    return !!h && !BASE_HOSTS[h] && !/\.netlify\.app$/.test(h);
  }
  function domainKey(host) {
    var n = normalizeHost(host);
    try {
      var bytes = new TextEncoder().encode(n), bin = "";
      bytes.forEach(function (b) { bin += String.fromCharCode(b); });
      return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    } catch (e) { return encodeURIComponent(n).replace(/\./g, "%2E").replace(/%/g, "_"); }
  }
  function lookupDomain() {
    if (window.SCHOOL_DOMAIN && window.SCHOOL_DOMAIN.lookup && window.firebase) {
      return window.SCHOOL_DOMAIN.lookup(location.hostname);
    }
    return fetch(DB_URL + "/domains/" + encodeURIComponent(domainKey(location.hostname)) + ".json")
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (v) {
        if (typeof v === "string") return v.trim().toLowerCase() || null;
        if (v && typeof v === "object") return String(v.schoolId || "").trim().toLowerCase() || null;
        return null;
      }).catch(function () { return null; });
  }

  function applyCtx(c) {
    state.schoolId = c.schoolId || "";
    state.slug = c.slug || "";
    state.name = c.name || "";
    state.shortCode = c.shortCode || "";
    state.logo = c.logo || "";
    syncConfig();
  }

  function fetchSchool(ref) {
    var payload = /^SCH-/i.test(ref) ? { schoolId: ref.toUpperCase() } : { slug: ref.toLowerCase() };
    return fetch(FN_URL, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "getPublicWebsite", data: payload })
    }).then(function (r) { return r.json(); }).then(function (json) {
      var w = json && json.success && json.data && json.data.website;
      if (!w) return null;
      var name = w.name || w.schoolName || "";
      return {
        schoolId: String(w.schoolCoreId || (/^SCH-/i.test(ref) ? ref : "") || "").toUpperCase(),
        slug: String(w.id || (/^SCH-/i.test(ref) ? "" : ref) || "").toLowerCase(),
        name: name,
        shortCode: String(w.shortName || w.shortCode || acronym(name) || "").trim(),
        logo: typeof w.logo === "string" ? w.logo : ""
      };
    });
  }

  function emit() {
    syncConfig();
    repaintAll();
    try { document.dispatchEvent(new CustomEvent("schoolcontext", { detail: state })); } catch (e) {}
  }

  var readyResolve;
  window.SCHOOL_CONTEXT = {
    ready: new Promise(function (r) { readyResolve = r; }),
    get: function () { return state; }
  };

  // Work out what we can know instantly (query string / remembered school /
  // cached details) so the very first paint already shows the right name.
  function primeSync() {
    var q = (new URLSearchParams(location.search).get("school") || "").trim();
    var branded = isBrandedHost();
    if (q) { state.ref = q; state.source = "query"; sSet("sessionStorage", KEY_REF, q); }
    else if (!IS_HOME && !branded) {
      var s = sGet("sessionStorage", KEY_REF);
      if (s) { state.ref = s; state.source = "session"; }
    }
    if (state.ref) loadCache();
    state.resolving = state.ref ? !state.shortCode : branded;
  }

  function loadCache() {
    var cached = sGet("localStorage", KEY_CTX + state.ref.toLowerCase());
    if (cached) { try { applyCtx(JSON.parse(cached)); state.cached = true; } catch (e) {} }
  }

  function resolve() {
    var p = Promise.resolve();
    if (!state.ref && isBrandedHost()) {
      p = lookupDomain().then(function (id) {
        if (id) { state.ref = id; state.source = "domain"; loadCache(); emit(); }
      });
    }
    return p.then(function () {
      if (!state.ref) return;
      return fetchSchool(state.ref).then(function (c) {
        if (c) {
          applyCtx(c);
          sSet("localStorage", KEY_CTX + state.ref.toLowerCase(), JSON.stringify(c));
        } else if (!state.cached) {
          state.notFound = true;
          sDel("sessionStorage", KEY_REF);
        }
      }).catch(function () { /* offline: keep cached values if any */ });
    });
  }

  // ---------- adopting the school a person has just signed in to ----------
  // Every portal (office, teacher, student, bursar, school admin) calls this after sign-in with the school it received,
  // so the name, short code and logo brand the whole portal even when the page was opened without ?school= or a
  // branded domain. It also remembers the school for the pages opened next. A domain-branded site keeps its own school.
  window.SCHOOL_CONTEXT.adopt = function (schoolId, hint) {
    var id = String(schoolId || "").trim().toUpperCase();
    if (!/^SCH-/.test(id)) return Promise.resolve(state);
    if (state.source === "domain" && state.schoolId && state.schoolId !== id) return Promise.resolve(state);
    var h = hint || {};
    var hName = String(h.name || h.schoolName || "").trim();
    var hShort = String(h.shortName || h.shortCode || "").trim();
    var hLogo = [h.logo, h.logoBase64, h.logoUrl].filter(function (v) { return typeof v === "string" && v; })[0] || "";
    if (state.schoolId === id && state.ready && state.shortCode && (state.logo || !hLogo)) return Promise.resolve(state);
    if (state.ref.toUpperCase() !== id) {
      state.ref = id; state.source = "login"; state.notFound = false;
      state.schoolId = id; state.slug = ""; state.name = ""; state.shortCode = ""; state.logo = "";
      sSet("sessionStorage", KEY_REF, id); loadCache();
    }
    // show something right away from what the portal already knows, then refine from the school's public record
    if (!state.name && hName) state.name = hName;
    if (!state.shortCode) state.shortCode = hShort || (hName ? acronym(hName) : "");
    if (!state.logo && hLogo) state.logo = hLogo;
    state.resolving = false; emit();
    return fetchSchool(id).then(function (c) {
      if (c) {
        if (!c.logo && state.logo) c.logo = state.logo;     // keep the logo the portal supplied if the public record has none
        applyCtx(c); sSet("localStorage", KEY_CTX + id.toLowerCase(), JSON.stringify(c));
      }
    }).catch(function () {}).then(function () { state.ready = true; emit(); return state; });
  };

  // ---------- keep the school when moving between pages ----------
  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a || !state.ref || state.notFound || state.source === "domain") return;
    try {
      var u = new URL(a.getAttribute("href"), location.href);
      if (u.origin !== location.origin || u.searchParams.has("school")) return;
      if (!/\.html$/.test(u.pathname) && u.pathname !== "/") return;
      u.searchParams.set("school", state.slug || state.ref);
      a.setAttribute("href", u.pathname + u.search + u.hash);
    } catch (err) {}
  }, true);

  // ---------- go ----------
  function boot() {
    primeSync();
    startRendering();
    if (state.schoolId) emit();
    resolve().catch(function () {}).then(function () {
      state.resolving = false; state.ready = true;
      emit();
      readyResolve(state);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
