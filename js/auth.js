/**
 * Unified App Auth — Teacher / Student / Public only.
 * School Admin is a SEPARATE platform and is never resolved here.
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signOut, onAuthStateChanged, setPersistence, browserLocalPersistence } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { firebaseConfig, API_BASE } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);
window.__SC_FIREBASE_AUTH__ = auth;
window.__SC_FIREBASE_DB__ = db;

let currentUser = null, role = "guest", schoolId = null, schoolName = null, displayName = null, ready = false;
const listeners = [];

function getSnapshot() {
  return {
    ready, user: currentUser, role, schoolId, schoolName, displayName,
    isAuthenticated: role !== "guest",
    isTeacher: role === "teacher",
    isStudent: role === "student",
    isPartner: role === "partner",
    isGuest: role === "guest",
    getIdToken: async (force) => (auth.currentUser ? auth.currentUser.getIdToken(!!force) : null)
  };
}
function notify() {
  const snap = getSnapshot();
  listeners.forEach(fn => { try { fn(snap); } catch (e) { console.error(e); } });
}
function onChange(fn) {
  listeners.push(fn);
  if (ready) fn(getSnapshot());
  return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
}
function restoreTeacherSession() {
  try {
    const s = JSON.parse(localStorage.getItem("sc_teacher_session") || "null");
    if (!s || !s.schoolId || !s.teacherId) return null;
    return { role: "teacher", schoolId: s.schoolId, schoolName: s.schoolName || null, displayName: s.displayName || s.teacherName || "Teacher" };
  } catch (_) { return null; }
}
function restoreStudentSession() {
  try {
    const raw = localStorage.getItem("sc_student_session") || localStorage.getItem("sc_student");
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s.schoolId && !s.studentId) return null;
    const st = s.student || {};
    const name = s.displayName || s.studentName || s.name
      || st.name || st.fullName || st.studentName
      || [st.firstName, st.lastName].filter(Boolean).join(" ").trim()
      || null;
    const schoolName = s.schoolName || s.school?.schoolName || s.school?.name || null;
    return {
      role: "student",
      schoolId: s.schoolId || null,
      schoolName,
      displayName: name || "Student"
    };
  } catch (_) { return null; }
}
function restorePartnerSession() {
  try {
    const s = JSON.parse(localStorage.getItem("sc_partner_session") || "null");
    if (!s || (!s.partnerId && !s.uid)) return null;
    return { role: "partner", schoolId: null, schoolName: null, displayName: s.displayName || s.name || "Partner" };
  } catch (_) { return null; }
}
function applySessions() {
  // Prefer portal sessions — Admin is intentionally never resolved in this app
  const t = restoreTeacherSession();
  if (t) { role = t.role; schoolId = t.schoolId; schoolName = t.schoolName; displayName = t.displayName; ready = true; notify(); return; }
  const st = restoreStudentSession();
  if (st) { role = st.role; schoolId = st.schoolId; schoolName = st.schoolName; displayName = st.displayName; ready = true; notify(); return; }
  const p = restorePartnerSession();
  if (p) { role = p.role; schoolId = null; schoolName = null; displayName = p.displayName; ready = true; notify(); return; }
  role = "guest"; schoolId = null; schoolName = null; displayName = null;
  ready = true; notify();
}
async function init() {
  try { await setPersistence(auth, browserLocalPersistence); } catch (_) {}
  onAuthStateChanged(auth, () => applySessions());
  setTimeout(() => { if (!ready) applySessions(); }, 1500);
}
async function logout() {
  try { await signOut(auth); } catch (_) {}
  try {
    localStorage.removeItem("sc_teacher_session");
    localStorage.removeItem("sc_student_session");
    localStorage.removeItem("sc_student");
    localStorage.removeItem("sc_student_accounts");
    localStorage.removeItem("sc_partner_session");
  } catch (_) {}
  currentUser = null; role = "guest"; schoolId = null; schoolName = null; displayName = null;
  notify();
}
function allowedModules() {
  const publicMods = ["check-result", "verify-result", "find-school", "register-school", "partner", "education-hub", "about"];
  const map = {
    teacher: ["teacher", "settings"],
    student: ["student", "settings"],
    partner: ["partner", "settings"]
  };
  const extras = map[role] || [];
  if (role === "guest") return [...publicMods, "api"];
  return [...new Set([...publicMods, ...extras])];
}
async function callAPI(action, data = {}) {
  const token = auth.currentUser ? await auth.currentUser.getIdToken(false) : null;
  const headers = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(API_BASE, { method: "POST", headers, body: JSON.stringify({ action, data }) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    const err = new Error(json.error || json.message || `Request failed (${res.status})`);
    err.code = json.code || res.status;
    throw err;
  }
  return json;
}

const Auth = { init, onChange, getSnapshot, logout, allowedModules, callAPI, auth, db };
Auth.init();
window.MYSCHOOLAuth = Auth;
export default Auth;
