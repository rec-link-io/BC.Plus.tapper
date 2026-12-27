'use strict';

/**
 * Result Access (free mode) — used when a school has switched the
 * "Result PIN Requirement" OFF.
 *
 * No scratch PIN, no wallet debit, no commission. The existing PIN flow in
 * services/pins.js (redeemResultPin) is untouched and keeps working for
 * schools that have the requirement ON.
 *
 * The indebtedness restriction is a SEPARATE switch. When it is ON, a student
 * who owes fees for the result's session is still blocked (same message and
 * same 402/INDEBTED code as before). When it is OFF, outstanding fees never
 * block result access. Fee records are never modified here.
 */

const { feeDue, classIdFor, dueStructure } = require('./feeDue');
const { db } = require('../utils/firebase');
const { getPolicies } = require('./schoolPolicies');

function pinRequiredError() {
  const e = new Error('This school requires a scratch PIN to view results.');
  e.code = 'PIN_REQUIRED';
  return e;
}

/** Outstanding school-fee balance for a student in one session (same maths as pins.js). */
async function outstandingFor(schoolId, studentId, sessionId, termId) {
  const [feeStructSnap, feeSnap, enrollSnap] = await Promise.all([
    db.ref(`feeStructure/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentFees/${studentId}/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value'),
  ]);
  const feeStruct = feeStructSnap.exists() ? (feeStructSnap.val() || {}) : {};
  const feeRecord = feeSnap.exists() ? (feeSnap.val() || {}) : {};
  const classId = enrollSnap.exists() ? enrollSnap.val()?.classId : null;
  const totalDue = feeDue(await dueStructure(db, schoolId, sessionId, feeStruct, termId), classId, feeRecord);
  const totalPaid = Number(feeRecord.totalPaid || 0) || 0;
  return { outstanding: Math.max(0, totalDue - totalPaid), totalDue, totalPaid };
}

function indebtedError(o) {
  const amount = `₦${o.outstanding.toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
  const e = new Error(`INDEBTED: You are indebted to the school. Please clear your outstanding school fee of ${amount} before checking your result.`);
  e.code = 'INDEBTED';
  Object.assign(e, o);
  return e;
}

/** All published results of one student at one school, newest first. */
async function listPublished(schoolId, studentId) {
  const snap = await db.ref(`processedResults/${schoolId}`).once('value');
  const out = [];
  if (snap.exists()) {
    snap.forEach((c) => {
      const v = c.val() || {};
      if (v.studentId === studentId && v.status === 'published') out.push({ key: c.key, ...v });
    });
  }
  out.sort((a, b) => (b.publishedAt || b.processedAt || 0) - (a.publishedAt || a.processedAt || 0));
  return out;
}

function requiresPinForResult(result, currentPolicies = {}) {
  if (result && result.accessPolicy && typeof result.accessPolicy.pinRequired === 'boolean') {
    return result.accessPolicy.pinRequired;
  }
  // Keep legacy result-level access decisions stable.
  if (result && result.access === 'free') return false;
  if (result && result.access === 'pin') return true;
  return !!currentPolicies.resultPinRequired;
}

async function markUnlocked(schoolId, studentId, r) {
  const unlockKey = `${r.sessionId}_${r.termId}`;
  const ts = Date.now();
  const unlockRef = db.ref(`studentResults/${studentId}/${unlockKey}`);
  const existingSnap = await unlockRef.once('value');
  const existing = existingSnap.exists() ? (existingSnap.val() || {}) : {};
  if (existing.access !== 'free' || String(existing.resultKey || '') !== String(r.key)) {
    await unlockRef.set({
      schoolId, resultKey: r.key, sessionId: r.sessionId, termId: r.termId,
      viewedAt: ts, access: 'free', freeAccessAt: ts,
    });
  }
  if (r.access !== 'free' || r.unlocked !== true) {
    await db.ref(`processedResults/${schoolId}/${r.key}`).update({
      unlocked: true, unlockedAt: ts, unlockedBy: studentId,
      unlockedByRole: 'free_access', access: 'free', freeAccessAt: ts,
    });
  }
}

/** Public no-PIN access is evaluated only against the selected result's
 * publication-time policy. It never changes another term's access state. */
async function getFreeResult({ schoolId, studentId, resultKey = null }) {
  const policies = await getPolicies(schoolId);
  const published = await listPublished(schoolId, studentId);
  if (!published.length) {
    const e = new Error('No published result was found for this student yet.');
    e.code = 'NOT_PUBLISHED';
    throw e;
  }
  const chosen = (resultKey && published.find((p) => p.key === resultKey)) || published[0];
  const requiresPin = requiresPinForResult(chosen, policies);
  const alreadyUnlockedByPin = chosen.access === 'pin' && Number(chosen.pinRedeemedAt || 0) > 0;
  if (requiresPin && !alreadyUnlockedByPin) throw pinRequiredError();

  if (!alreadyUnlockedByPin && policies.indebtedRestriction) {
    const o = await outstandingFor(schoolId, studentId, chosen.sessionId, chosen.termId);
    if (o.outstanding > 0) throw indebtedError(o);
  }
  if (!alreadyUnlockedByPin) await markUnlocked(schoolId, studentId, chosen);
  return {
    success: true, resultKey: chosen.key, sessionId: chosen.sessionId,
    termId: chosen.termId,
    result: alreadyUnlockedByPin
      ? { ...chosen, unlocked: true }
      : { ...chosen, unlocked: true, access: 'free' },
    available: published.filter(r => !requiresPinForResult(r, policies) || (r.access === 'pin' && Number(r.pinRedeemedAt || 0) > 0))
      .map((p) => ({ key: p.key, sessionId: p.sessionId, termId: p.termId, classId: p.classId || null })),
  };
}

/** Kept as a compatibility hook for portal callers. It no longer performs
 * global free unlocks; each result is evaluated from its own snapshot. */
async function ensureFreeUnlocks(schoolId, studentId) {
  const policies = await getPolicies(schoolId);
  const status = { policies, unlocked: 0, blockedByDebt: false, outstanding: 0, freeResultKeys: [] };
  const published = await listPublished(schoolId, studentId);
  const debtCache = {};
  for (const r of published) {
    if (requiresPinForResult(r, policies)) continue;
    if (policies.indebtedRestriction) {
      const k = `${r.sessionId}_${r.termId}`;
      if (!debtCache[k]) debtCache[k] = await outstandingFor(schoolId, studentId, r.sessionId, r.termId);
      if (debtCache[k].outstanding > 0) {
        status.blockedByDebt = true;
        status.outstanding = Math.max(status.outstanding, debtCache[k].outstanding);
        continue;
      }
    }
    status.freeResultKeys.push(r.key);
  }
  status.unlocked = status.freeResultKeys.length;
  return status;
}

module.exports = { getFreeResult, ensureFreeUnlocks, listPublished, outstandingFor, requiresPinForResult };
