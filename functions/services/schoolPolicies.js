'use strict';

/**
 * School Policies — school-controlled optional restrictions
 *
 * TrustRecord business-model change: result-checking PINs, the indebtedness
 * result restriction and the transfer debt-clearance requirement are NOT
 * compulsory. Each school decides, independently:
 *
 *   resultPinRequired        – students must buy a scratch PIN to view results
 *   indebtedRestriction      – students who owe fees are blocked from results
 *   transferDebtClearance    – the receiving school requires previous-school
 *                              debts to be cleared before enrolment
 *
 * Stored at schoolSettings/{schoolId}/policies.
 *
 * DEFAULTS (important):
 *   - Existing schools have no `policies` node → every flag resolves to TRUE,
 *     so deploying this update changes nothing for them.
 *   - New schools get an explicit all-false node written at registration
 *     (see services/school.js) → free participation by default.
 *
 * Switching a restriction off never deletes fee records, debtor reports,
 * pins, wallets or commissions. It only stops the check from being applied.
 */

const { db } = require('../utils/firebase');
const { logAudit } = require('./audit');

const FLAGS = ['resultPinRequired', 'indebtedRestriction', 'transferDebtClearance'];

/** Value written for brand-new schools (free-participation philosophy). */
const NEW_SCHOOL_POLICIES = {
  resultPinRequired: false,
  indebtedRestriction: false,
  transferDebtClearance: false,
};

function toBool(v, fallback) {
  if (v === true || v === 'true' || v === 1 || v === '1') return true;
  if (v === false || v === 'false' || v === 0 || v === '0') return false;
  return fallback;
}

/** Resolve policies for a school. Missing node/flag → legacy behaviour (true). */
async function getPolicies(schoolId) {
  const id = String(schoolId || '').trim();
  const out = { resultPinRequired: true, indebtedRestriction: true, transferDebtClearance: true, configured: false, updatedAt: null, updatedBy: null };
  if (!id) return out;
  const snap = await db.ref(`schoolSettings/${id}/policies`).once('value');
  if (!snap.exists()) return out;
  const v = snap.val() || {};
  FLAGS.forEach((f) => { out[f] = toBool(v[f], true); });
  out.configured = true;
  out.updatedAt = v.updatedAt || null;
  out.updatedBy = v.updatedBy || null;
  return out;
}

/** Admin route: read current policies. */
async function getSchoolPolicies(school) {
  const p = await getPolicies(school.id);
  return { success: true, policies: p };
}

/**
 * Admin route: save any subset of the three flags. Unspecified flags keep
 * their CURRENT effective value (so a legacy school toggling one switch does
 * not silently flip the other two).
 */
async function saveSchoolPolicies(school, data = {}, userEmail = '') {
  const email = String((userEmail && typeof userEmail === 'object' ? userEmail.email : userEmail) || '').trim();
  const current = await getPolicies(school.id);
  const next = {};
  const changes = [];
  FLAGS.forEach((f) => {
    const incoming = data[f] !== undefined ? toBool(data[f], null) : null;
    next[f] = incoming === null ? current[f] : incoming;
    if (next[f] !== current[f]) changes.push(`${f}: ${current[f] ? 'ON' : 'OFF'} → ${next[f] ? 'ON' : 'OFF'}`);
  });
  const ts = Date.now();
  await db.ref(`schoolSettings/${school.id}/policies`).set({
    ...next, updatedAt: ts, updatedBy: email || 'school-admin'
  });
  if (changes.length) {
    try { await logAudit(school.id, 'Result & fee policies changed', changes.join(' · '), email); } catch (_) {}
  }
  return { success: true, policies: { ...next, configured: true, updatedAt: ts, updatedBy: email || 'school-admin' }, changed: changes };
}

module.exports = { getPolicies, getSchoolPolicies, saveSchoolPolicies, NEW_SCHOOL_POLICIES, FLAGS };
