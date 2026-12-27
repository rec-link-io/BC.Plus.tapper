'use strict';
// The one rule for what a student owes. Fees are set per class per term.
// Owed now = fees for every term up to the current (or the result's) term, less payments,
// so payments always clear the oldest term first.
const TERMS = ['First Term', 'Second Term', 'Third Term'];

function termNumber(name) {
  const n = String(name || '').toLowerCase();
  if (/first|1/.test(n)) return 1;
  if (/second|2/.test(n)) return 2;
  if (/third|3/.test(n)) return 3;
  return 0;
}

const amountsFor = (structure, classId) => {
  const c = (classId && structure.classTermFees && structure.classTermFees[classId]) || {};
  return [1, 2, 3].map((i) => Number(c[`term${i}`]) || 0);
};

function feeDue(structure, classId, record) {
  const s = structure || {};
  if (s.classTermFees) {
    return amountsFor(s, classId).slice(0, s.dueTerm || 3).reduce((a, b) => a + b, 0);
  }
  // Sessions saved before term fees keep their old amounts until the school saves them again.
  const cls = classId && s.classFees && s.classFees[classId] != null ? Number(s.classFees[classId]) : null;
  if (Number.isFinite(cls) && cls >= 0) return cls;
  const fallback = Number(s.totalAmount) || 0;
  return fallback > 0 ? fallback : Number(record && record.totalDue) || 0;
}

/** Adds dueTerm: the given term, else the school's current term if this is the current session. */
async function dueStructure(db, schoolId, sessionId, structure, termId) {
  if (!structure || !structure.classTermFees) return structure;
  let name = null;
  if (termId) name = (await db.ref(`terms/${schoolId}/${termId}/name`).once('value')).val();
  if (!name) {
    const ctx = (await db.ref(`context/${schoolId}`).once('value')).val();
    if (ctx && ctx.sessionId === sessionId) name = ctx.termName;
  }
  return { ...structure, dueTerm: termNumber(name) || 3 };
}

/** Per-term rows for display. Null for sessions that have no term fees yet. */
function termBreakdown(structure, classId, totalPaid) {
  if (!structure || !structure.classTermFees) return null;
  let left = Number(totalPaid) || 0;
  return amountsFor(structure, classId).map((fee, i) => {
    const paid = Math.min(fee, left);
    left -= paid;
    return { term: TERMS[i], fee, paid, balance: fee - paid, due: i < (structure.dueTerm || 3) };
  });
}

async function classIdFor(db, studentId, enrollment) {
  if (enrollment && enrollment.classId) return enrollment.classId;
  const snap = await db.ref(`students/${studentId}/classId`).once('value');
  return snap.exists() ? snap.val() : null;
}

module.exports = { feeDue, classIdFor, dueStructure, termBreakdown, termNumber };
