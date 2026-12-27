/* TrustRecord / SchoolCore unified PWA engine. One install prompt listener and one reminder system. */
(function () {
  "use strict";
  if (window.SchoolCorePWA) return;
  let deferredPrompt = null;
  let manifestObjectUrl = null;
  const isStandalone = () => {
    try { return !!((window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true || document.referrer.includes("android-app://")); }
    catch (_) { return false; }
  };
  const byId = id => document.getElementById(id);
  const portalToast = () => byId("install-toast");
  const KEY_INSTALLED = "sc_pwa_installed", KEY_DISMISSED = "sc_pwa_install_dismissed";
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }
  };
  const DAY = 86400000;
  const markInstalled = () => store.set(KEY_INSTALLED, "1");
  const recentlyDismissed = () => { const t = Number(store.get(KEY_DISMISSED) || 0); return t && Date.now() - t < 7 * DAY; };
  const rememberDismiss = () => store.set(KEY_DISMISSED, String(Date.now()));
  let autoHideTimer = null;
  const hideToast = () => { clearTimeout(autoHideTimer); portalToast()?.classList.remove("open"); };
  const dismissToast = () => { rememberDismiss(); hideToast(); };
  const showToast = () => {
    const t = portalToast();
    if (!t || isStandalone() || store.get(KEY_INSTALLED) === "1" || recentlyDismissed()) return;
    t.classList.add("open");
    // Never leave the card sitting over the bottom navigation: tuck it away after 15s.
    clearTimeout(autoHideTimer);
    autoHideTimer = setTimeout(() => { store.set(KEY_DISMISSED, String(Date.now() - 6 * DAY)); hideToast(); }, 15000);
  };
  const syncStandaloneState = () => {
    if (isStandalone()) { markInstalled(); document.body && document.body.classList.add("pwa-standalone"); hideToast(); }
  };
  function schoolIdentity(school, schoolId) {
    if (!school) return;
    const name = school.name || school.schoolName || school.SCHOOL_NAME || "School";
    const shortName = school.shortName || school.schoolShortName || name.split(/\s+/).slice(0, 2).join(" ") || "School";
    const color = school.primaryColor || (school.colors && school.colors.primary) || "#5B6EF5";
    const id = schoolId || school.id || school.schoolId || new URLSearchParams(location.search).get("school") || new URLSearchParams(location.search).get("schoolId") || "";
    const start = "/?school=" + encodeURIComponent(id) + "&source=pwa";
    const manifest = {
      id: start, name, short_name: shortName,
      description: (school.motto || "Official school portal") + " — " + name,
      start_url: start, scope: "/", display: "standalone", orientation: "portrait-primary",
      background_color: color, theme_color: color,
      icons: [
        { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
        { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" }
      ]
    };
    const installTitle = document.querySelector(".install-title");
    if (installTitle) installTitle.textContent = "Install " + name;
    const installBody = document.querySelector(".install-body");
    if (installBody) installBody.textContent = "Add " + name + " to your home screen for full-screen, app-like access and one-tap entry to your school portal.";
    try {
      if (manifestObjectUrl) URL.revokeObjectURL(manifestObjectUrl);
      manifestObjectUrl = URL.createObjectURL(new Blob([JSON.stringify(manifest)], { type: "application/manifest+json" }));
      let link = document.querySelector('link[rel="manifest"]');
      if (!link) { link = document.createElement("link"); link.rel = "manifest"; document.head.appendChild(link); }
      link.href = manifestObjectUrl;
      const meta = document.querySelector('meta[name="theme-color"]'); if (meta) meta.content = color;
    } catch (e) { console.warn("Could not apply school-specific PWA manifest", e); }
  }
  function ensureGuidance() {
    if (byId("sc-pwa-guidance")) return;
    const box = document.createElement("div"); box.id = "sc-pwa-guidance";
    box.style.cssText = "position:fixed;inset:0;z-index:2147482000;display:none;align-items:center;justify-content:center;padding:18px;background:rgba(4,8,18,.72);backdrop-filter:blur(7px)";
    box.innerHTML = '<section style="width:min(420px,100%);padding:24px;border-radius:20px;background:var(--card,#111827);color:var(--text,#fff);border:1px solid rgba(255,255,255,.14);box-shadow:0 20px 70px #0008"><h2 style="margin:0 0 10px">Install this school app</h2><p id="sc-pwa-guidance-text" style="line-height:1.55;margin:0 0 18px">Use your browser menu to add this school portal to your home screen.</p><button id="sc-pwa-guidance-close" type="button" style="border:0;border-radius:11px;padding:11px 18px;background:var(--primary,#5b6ef5);color:#fff;font-weight:800">Got it</button></section>';
    document.body.appendChild(box);
    byId("sc-pwa-guidance-close").addEventListener("click", () => { box.style.display = "none"; });
  }
  function guidance() {
    ensureGuidance();
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent || "");
    byId("sc-pwa-guidance-text").textContent = ios
      ? "On iPhone or iPad: tap Share, choose Add to Home Screen, then tap Add. The installed app will use this school's name."
      : "Open your browser menu (⋮ or Share), then choose Install app or Add to Home Screen. If the option is not visible, check that you are using a supported browser.";
    byId("sc-pwa-guidance").style.display = "flex";
  }
  async function install() {
    if (isStandalone()) return { outcome: "installed" };
    if (!deferredPrompt) { guidance(); return { outcome: "guidance" }; }
    const promptEvent = deferredPrompt; deferredPrompt = null;
    hideToast();
    try { promptEvent.prompt(); const choice = await promptEvent.userChoice; if (choice && choice.outcome === "accepted") markInstalled(); else rememberDismiss(); return choice || { outcome: "dismissed" }; }
    catch (_) { guidance(); return { outcome: "guidance" }; }
  }
  function bindReminder() {
    const toast = portalToast(); if (!toast || toast.dataset.pwaBound === "1") return;
    toast.dataset.pwaBound = "1";
    ["install-toast-go", "install-go-btn"].forEach(id => byId(id)?.addEventListener("click", install));
    ["install-toast-close", "install-later-btn", "install-close-btn"].forEach(id => byId(id)?.addEventListener("click", dismissToast));
    if (!isStandalone()) setTimeout(showToast, 2200);
  }
  function bindHomepageButton() {
    const btn = byId("pwa-install-btn"); if (!btn || btn.dataset.pwaBound === "1") return;
    btn.dataset.pwaBound = "1";
    if (isStandalone()) btn.classList.add("hidden");
    btn.addEventListener("click", install);
  }
  window.addEventListener("beforeinstallprompt", e => {
    e.preventDefault(); deferredPrompt = e;
    if (!isStandalone()) { const b = byId("pwa-install-btn"); if (b) b.classList.remove("hidden"); }
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null; markInstalled(); byId("pwa-install-btn")?.classList.add("hidden"); hideToast();
    document.body && document.body.classList.add("pwa-standalone");
  });
  try { window.matchMedia("(display-mode: standalone)").addEventListener("change", syncStandaloneState); } catch (_) {}
  function registerSW() { if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {}); }
  function init() {
    bindHomepageButton(); bindReminder(); registerSW(); syncStandaloneState();
    if (isStandalone()) { byId("pwa-install-btn")?.classList.add("hidden"); hideToast(); }
    // If school data was made available before this script, apply it now.
    const school = window.SCHOOL || window.school;
    if (school) schoolIdentity(school, window.SCHOOL_ID || window.schoolId);
  }
  window.SchoolCorePWA = { install, isInstalled: isStandalone, applySchoolManifest: schoolIdentity, refresh: bindReminder };
  // Backwards-compatible name used by the public homepage's existing code.
  window.pwaApplySchoolManifest = schoolIdentity;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
