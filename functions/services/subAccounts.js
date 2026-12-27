'use strict';

/**
 * Sub-accounts
 * ────────────────────────────────────────────────────────────────
 * A main school admin can create sub-accounts (e.g. Primary vs Secondary
 * under the same brand). Each sub-account has:
 *   - Own schoolId-like id (SUB…)
 *   - Own teachers, students, classes, balance
 *   - Own login (subAccountId + password)
 *   - Limited portal: everything except website management
 *
 * Storage:
 *   schools/{parentId}/subAccounts/{subId}  — metadata on parent
 *   schools/{subId}                        — full school record (isSubAccount: true)
 *   subAccountCredentials/{subId}          — password hash
 *   schoolAdmins/{uid}                     — for sub login sessions
 */

const crypto = require('crypto');
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);
const { db } = require('../utils/firebase');
const { requireFields, sanitizeString, validatePassword } = require('../utils/validators');
const { logAudit } = require('./audit');

const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, SCRYPT_KEYLEN = 64;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(String(password), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 32 * 1024 * 1024
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${Buffer.from(derived).toString('base64')}`;
}

async function verifyPassword(password, encoded) {
  try {
    const parts = String(encoded || '').split('$');
    if (parts.length < 6) return false;
    const [, n, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = await scryptAsync(String(password), Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(n) || SCRYPT_N, r: Number(r) || SCRYPT_R, p: Number(p) || SCRYPT_P,
      maxmem: 32 * 1024 * 1024
    });
    return crypto.timingSafeEqual(Buffer.from(actual), expected);
  } catch {
    return false;
  }
}

function genSubId() {
  return `SUB${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
}

function genPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 10; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

/**
 * Main admin creates a sub-account.
 */
async function createSubAccount(school, data, userEmail) {
  if (school.isSubAccount) {
    throw new Error('A sub-account cannot create further sub-accounts.');
  }
  requireFields(data, ['label']);
  const label = sanitizeString(data.label, 80); // e.g. "Primary" / "Secondary"
  const principalName = sanitizeString(data.principalName || '', 120);
  const password = data.password ? String(data.password) : genPassword();
  if (password.length < 6) throw new Error('Password must be at least 6 characters.');

  const subId = genSubId();
  const now = Date.now();
  const parentName = school.name || school.schoolName || school.id;

  const subRecord = {
    id: subId,
    schoolName: `${parentName} — ${label}`,
    name: `${parentName} — ${label}`,
    schoolNameLower: `${parentName} — ${label}`.toLowerCase(),
    isSubAccount: true,
    parentSchoolId: school.id,
    subLabel: label,
    principalName,
    schoolType: data.schoolType || school.schoolType || 'Primary',
    state: school.state || '',
    address: school.address || '',
    phone: school.phone || '',
    email: school.email || school.adminEmail || '',
    plan: school.plan || 'trial',
    status: 'active',
    createdAt: now,
    activatedAt: now,
    studentsCount: 0,
    teachersCount: 0,
    // Website locked for sub-accounts
    publicPortalEnabled: false,
    customDomainEnabled: false,
    modules: {
      results: true,
      attendance: true,
      fees: true,
      cbt: false,
      timetable: true,
      sms: false,
      parentPortal: true,
      website: false
    },
    restrictions: {
      website: true // cannot manage website
    }
  };

  const passwordHash = await hashPassword(password);

  const updates = {};
  updates[`schools/${subId}`] = subRecord;
  updates[`schools/${school.id}/subAccounts/${subId}`] = {
    subId,
    label,
    principalName,
    createdAt: now,
    status: 'active'
  };
  updates[`subAccountCredentials/${subId}`] = {
    passwordHash,
    createdAt: now,
    updatedAt: now
  };

  await db.ref().update(updates);
  await logAudit(school.id, 'Sub-account created', `${label} (${subId})`, userEmail);

  return {
    success: true,
    subAccountId: subId,
    label,
    password, // shown once to admin to share with branch principal
    loginHint: 'Use Sub-account login on the admin login page with this ID and password.',
    message: `Sub-account "${label}" created.`
  };
}

async function listSubAccounts(school) {
  const snap = await db.ref(`schools/${school.id}/subAccounts`).once('value');
  const list = [];
  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val();
      if (v.status !== 'deleted') {
        list.push({
          subId: c.key,
          label: v.label,
          principalName: v.principalName || '',
          status: v.status || 'active',
          createdAt: v.createdAt
        });
      }
    });
  }
  return { success: true, subAccounts: list, isSubAccount: !!school.isSubAccount };
}

async function resetSubAccountPassword(school, data, userEmail) {
  requireFields(data, ['subId']);
  if (school.isSubAccount) throw new Error('Not allowed.');
  const meta = await db.ref(`schools/${school.id}/subAccounts/${data.subId}`).once('value');
  if (!meta.exists()) throw new Error('Sub-account not found under this school.');

  const password = data.password ? String(data.password) : genPassword();
  const passwordHash = await hashPassword(password);
  await db.ref(`subAccountCredentials/${data.subId}`).update({
    passwordHash,
    updatedAt: Date.now()
  });
  await logAudit(school.id, 'Sub-account password reset', data.subId, userEmail);
  return { success: true, subAccountId: data.subId, password, message: 'Password reset.' };
}

/**
 * Sub-account login (ID + password). Creates a Firebase-linked session
 * similar to school admin so existing SCHOOL_ROUTES can be reused with
 * restrictions applied in the portal UI.
 */
async function subAccountLogin(uid, data) {
  requireFields(data, ['subAccountId', 'password']);
  const subId = sanitizeString(data.subAccountId, 40).toUpperCase();
  const password = String(data.password || '');

  const schoolSnap = await db.ref(`schools/${subId}`).once('value');
  if (!schoolSnap.exists()) throw new Error('Sub-account not found.');
  const school = schoolSnap.val();
  if (!school.isSubAccount) throw new Error('Not a sub-account. Use main admin login.');
  if ((school.status || '').toLowerCase() !== 'active') throw new Error('Sub-account is inactive.');

  const credSnap = await db.ref(`subAccountCredentials/${subId}`).once('value');
  if (!credSnap.exists()) throw new Error('Credentials not configured.');
  const ok = await verifyPassword(password, credSnap.val().passwordHash);
  if (!ok) throw new Error('Invalid password.');

  // Map this Firebase uid so getSchoolFromUid (adminAccounts) resolves the sub-school
  await db.ref(`adminAccounts/${uid}`).set({
    uid,
    schoolId: subId,
    role: 'sub_admin',
    parentSchoolId: school.parentSchoolId || null,
    isSubAccount: true,
    loginAt: Date.now()
  });

  return {
    success: true,
    schoolId: subId,
    parentSchoolId: school.parentSchoolId || null,
    label: school.subLabel || '',
    schoolName: school.schoolName || school.name,
    isSubAccount: true,
    restrictions: school.restrictions || { website: true },
    message: 'Login successful.'
  };
}


async function deleteSubAccount(school, data, userEmail) {
  requireFields(data, ['subId']);
  if (school.isSubAccount) throw new Error('Not allowed.');
  const subId = sanitizeString(data.subId, 40).toUpperCase();
  const meta = await db.ref(`schools/${school.id}/subAccounts/${subId}`).once('value');
  if (!meta.exists()) throw new Error('Sub-account not found under this school.');

  await db.ref(`schools/${school.id}/subAccounts/${subId}`).update({ status: 'deleted', deletedAt: Date.now() });
  await db.ref(`schools/${subId}`).update({ status: 'deleted', deletedAt: Date.now() });
  await logAudit(school.id, 'Sub-account deleted', subId, userEmail);
  return { success: true, message: 'Sub-account deleted.' };
}

module.exports = {
  createSubAccount,
  listSubAccounts,
  resetSubAccountPassword,
  deleteSubAccount,
  subAccountLogin
};
