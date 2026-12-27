/**
 * My School global theme — dark / light across ALL pages
 * Storage: sc_theme ("dark"|"light") + kok-theme ("night"|"day")
 * Toggle UI lives only in app.html; other pages only APPLY the stored theme.
 */
(function () {
  if (window.__SC_THEME__) return;
  window.__SC_THEME__ = true;

  const KEY = "sc_theme";
  const KOK_KEY = "kok-theme";

  function current() {
    try {
      const s = localStorage.getItem(KEY);
      if (s === "light" || s === "dark") return s;
      const k = localStorage.getItem(KOK_KEY);
      if (k === "day") return "light";
      if (k === "night") return "dark";
    } catch (_) {}
    return "dark";
  }

  function apply(theme, persist) {
    const t = theme === "light" ? "light" : "dark";
    const legacy = document.documentElement.getAttribute("data-theme-legacy") === "daynight";
    const attr = legacy ? (t === "light" ? "day" : "night") : t;
    document.documentElement.setAttribute("data-theme", attr);
    document.documentElement.setAttribute("data-kok-theme", t === "light" ? "day" : "night");
    if (persist !== false) {
      try {
        localStorage.setItem(KEY, t);
        localStorage.setItem(KOK_KEY, t === "light" ? "day" : "night");
      } catch (_) {}
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "light" ? "#F4F5FA" : "#06060F");
    document.querySelectorAll("[data-theme-icon], #theme-icon-header, #theme-toggle-icon, .sc-theme-fab").forEach((el) => {
      if (el.classList && el.classList.contains("sc-theme-fab")) {
        el.textContent = t === "light" ? "☀" : "🌙";
      } else if (el.classList && (el.classList.contains("fa-moon") || el.classList.contains("fa-sun") || el.classList.contains("fa-solid"))) {
        el.className = t === "light" ? "fa-solid fa-sun" : "fa-solid fa-moon";
      } else {
        el.textContent = t === "light" ? "☀" : "🌙";
      }
    });
    document.querySelectorAll(".theme-switch").forEach((el) => {
      el.classList.toggle("on", t === "light");
    });
    window.dispatchEvent(new CustomEvent("sc-theme-change", { detail: { theme: t } }));
  }

  function toggle() {
    apply(current() === "dark" ? "light" : "dark", true);
  }

  apply(current(), false);

  window.addEventListener("storage", (e) => {
    if (e.key === KEY || e.key === KOK_KEY) apply(current(), false);
  });

  // Only respond to existing toggle controls (app.html) — do not create any
  document.addEventListener("click", (e) => {
    const btn = e.target.closest(
      "[data-theme-toggle], #theme-toggle-header, #theme-switch, #theme-toggle, .sc-theme-fab"
    );
    if (!btn) return;
    e.preventDefault();
    toggle();
  });

  window.SchoolCoreTheme = { apply, toggle, current };
})();
