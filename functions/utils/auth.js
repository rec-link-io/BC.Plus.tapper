'use strict';

/**
 * Auth Utilities
 *
 * Provides token verification, school lookup, and role checking.
 * Every protected API request passes through verifyToken() first.
 */
const crypto = require("crypto");
const { auth, db } = require('./firebase');

/**
 * Verify a Firebase ID Token and return the decoded payload.
 * Throws if the token is missing, expired, or invalid.
 */
async function verifyToken(token) {
  if (!token || typeof token !== 'string' || token.length < 10) {
    const err = new Error('Authorization token is missing or malformed.');
    err.code = 'auth/missing-token';
    throw err;
  }
  // forceRefresh=false: use cached public keys (fast, valid for 1 hour)
  return auth.verifyIdToken(token, false);
}

/**
 * Given a Firebase UID, find the matching school admin account.
 * Returns { schoolId, ... } from /adminAccounts/{uid}
 */
async function getSchoolFromUid(uid) {
  const snap = await db.ref(`adminAccounts/${uid}`).once('value');
  if (!snap.exists()) {
    const err = new Error('No school account linked to this user.');
    err.code = 'auth/account-not-found';
    throw err;
  }
  return snap.val(); // { schoolId, createdAt, ... }
}

/**
 * Load a full school record by schoolId.
 * Returns { id, schoolName, status, marketerId, ... }
 */
async function getSchool(schoolId) {
  const snap = await db.ref(`schools/${schoolId}`).once('value');
  if (!snap.exists()) {
    const err = new Error('School record not found.');
    err.code = 'auth/school-not-found';
    throw err;
  }
  return { id: schoolId, ...snap.val() };
}

/**
 * Check if a UID belongs to a super admin.
 *
 * No Netlify environment variables.
 *   1. HARDCODED_SUPER_ADMIN_UIDS below (edit this list)
 *   2. /superAdmins/{uid} = true in Firebase RTDB
 */
const HARDCODED_SUPER_ADMIN_UIDS = [
  // ← PUT YOUR FIREBASE AUTH UID(S) HERE
  "wuvKhsYZJgayE9QZBfRZedw8BOd2",
  // "another-uid-here",
];

async function isSuperAdmin(uid) {
  if (!uid) return false;

  if (HARDCODED_SUPER_ADMIN_UIDS.includes(uid)) return true;

  // Database allow-list (optional; add superAdmins/{uid}: true in RTDB)
  const snap = await db.ref(`superAdmins/${uid}`).once('value');
  const val = snap.val();
  return snap.exists() && (val === true || val === 'true' || val === 1);
}
/**
 * Given a Firebase UID, find the linked teacher account.
 * Returns { schoolId, teacherId } from /teacherAccounts/{uid}
 */
async function getTeacherFromUid(uid) {
  const snap = await db.ref(`teacherSessions/${uid}`).once('value');

  if (!snap.exists()) {
    const err = new Error('Teacher session not found.');
    err.code = 'auth/teacher-session-not-found';
    throw err;
  }

  return snap.val(); // { uid, schoolId, teacherId, role, loginAt }
}

async function getOfficeFromUid(uid) {
  const snap = await db.ref(`officeSessions/${uid}`).once('value');
  if (!snap.exists()) { const err = new Error('Office session not found.'); err.code = 'auth/office-session-not-found'; throw err; }
  return snap.val();
}

async function getBursarFromUid(uid) {
  const snap = await db.ref(`bursarSessions/${uid}`).once('value');

  if (!snap.exists()) {
    const err = new Error('Bursar session not found.');
    err.code = 'auth/bursar-session-not-found';
    throw err;
  }

  return snap.val(); // { uid, schoolId, bursarId, role, loginAt }
}

// Session validity (7 days)
const SESSION_DURATION = 7 * 24 * 60 * 60 * 1000;

// ======================================================
// CREATE FIREBASE AUTH USER
// ======================================================

async function registerAdmin({ email, password, displayName }) {
  const user = await auth.createUser({
    email,
    password,
    displayName
  });

  return {
    uid: user.uid,
    email: user.email
  };
}

// ======================================================
// CREATE SESSION
// ======================================================

async function createSession(sessionData) {

  const token = crypto.randomUUID();

  const expiresAt = Date.now() + SESSION_DURATION;

  const session = {
    ...sessionData,
    token,
    createdAt: Date.now(),
    expiresAt
  };

  await db.ref(`sessions/${token}`).set(session);

  return {
    sessionToken: token,
    expiresAt
  };
}

// ======================================================
// VERIFY SESSION
// ======================================================

async function verifySession(token) {

  if (!token) return null;

  const snap = await db.ref(`sessions/${token}`).get();

  if (!snap.exists()) return null;

  const session = snap.val();

  if (session.expiresAt < Date.now()) {

    await db.ref(`sessions/${token}`).remove();

    return null;
  }

  return session;
}

// ======================================================
// REQUIRE AUTH
// ======================================================

async function requireAuth(token) {

  const session = await verifySession(token);

  if (!session) {
    throw new Error("Unauthorized");
  }

  return session;
}

// ======================================================
// LOGOUT
// ======================================================

async function destroySession(token) {

  if (!token) return;

  await db.ref(`sessions/${token}`).remove();
}

module.exports = {
  verifyToken,
  getSchoolFromUid,
  getTeacherFromUid,
  getBursarFromUid,
  getOfficeFromUid,
  getSchool,
  isSuperAdmin,
  registerAdmin,
  createSession,
  verifySession,
  requireAuth,
  destroySession
};
