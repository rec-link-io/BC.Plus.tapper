/**
 * Firebase + app configuration
 * Uses the same TrustRecord project as Teacher / Student / Result portals.
 * White-label website schools live at: schools/{slug}  e.g. schools/your-school-slug
 * SchoolCore login IDs (SCH-...) live under the same project.
 */
window.APP_CONFIG = {
  firebase: {
    apiKey: "AIzaSyDWX7qSxZ54gZEXy3rZoBtSEXcG_YGS_pU",
    authDomain: "trustrecord-7ebd5.firebaseapp.com",
    databaseURL: "https://trustrecord-7ebd5-default-rtdb.europe-west1.firebasedatabase.app",
    projectId: "trustrecord-7ebd5",
    storageBucket: "trustrecord-7ebd5.firebasestorage.app",
    messagingSenderId: "487982905386",
    appId: "1:487982905386:web:7ccfaacb6d7b321fa8ab53",
  },

  // Netlify / shared links: always use ?school=slug
  schoolLookup: "domain",
  // "domain" supports branded school subdomains via domains/{safeKey} mapping.
  // Query links remain supported for backwards compatibility.
  // Single deployment for all schools: no fixed default. The school comes from
  // ?school=, or from the branded domain mapping. With neither, the SchoolCore
  // marketing page is shown.
  defaultSchoolId: "",

  schoolFunctionUrl: "/.netlify/functions/school",

  // Same backend as King of Kings / SchoolCore
  resultApiUrl: "/.netlify/functions/student-result",
  studentApiUrl: "/.netlify/functions/student-portal",
  teacherApiUrl: "/.netlify/functions/api",
};

// ================================================================
// Branded school-domain resolver
// ================================================================
// Firebase Realtime Database does not allow "." in child keys, so the
// admin stores domain mappings under domains/<Base64URL(domain)>.
window.SCHOOL_DOMAIN = window.SCHOOL_DOMAIN || (function () {
  "use strict";

  function normalizeHost(value) {
    if (!value) return "";
    let host = String(value).trim().toLowerCase();
    host = host.replace(/^https?:\/\//i, "").replace(/^\/\//, "");
    host = host.split("/")[0].split("?")[0].split("#")[0];
    return host.replace(/\.$/, "");
  }

  function encodeDomainKey(domain) {
    const normalized = normalizeHost(domain);
    if (!normalized) return "";
    try {
      const bytes = new TextEncoder().encode(normalized);
      let binary = "";
      bytes.forEach(byte => { binary += String.fromCharCode(byte); });
      return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    } catch (e) {
      return encodeURIComponent(normalized).replace(/\./g, "%2E").replace(/%/g, "_");
    }
  }

  async function lookup(host) {
    const cfg = window.APP_CONFIG || {};
    if (!window.firebase || !cfg.firebase || !cfg.firebase.databaseURL) return null;
    const normalized = normalizeHost(host);
    if (!normalized) return null;
    try {
      if (!firebase.apps.length) firebase.initializeApp(cfg.firebase);
      const snap = await firebase.database().ref("domains/" + encodeDomainKey(normalized)).once("value");
      const value = snap.val();
      if (typeof value === "string") return value.trim().toLowerCase() || null;
      if (value && typeof value === "object") return String(value.schoolId || "").trim().toLowerCase() || null;
    } catch (e) {
      console.warn("School domain lookup failed:", e);
    }
    return null;
  }

  function querySchoolId() {
    return (new URLSearchParams(location.search).get("school") || "").trim().toLowerCase();
  }

  return {
    normalizeHost,
    encodeDomainKey,
    lookup,
    querySchoolId,
    isBrandedHost() {
      const host = normalizeHost(location.hostname);
      return !!host && host !== "trustrecord.school" && host !== "www.trustrecord.school" &&
        host !== "school.trustrecord.school" && !host.endsWith(".netlify.app") &&
        host !== "localhost" && host !== "127.0.0.1";
    }
  };
})();
