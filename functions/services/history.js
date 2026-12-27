'use strict';

/**
 * History Service
 *
 * Aggregates every important school activity into one unified feed:
 *   - Wallet transactions (funding, pin purchases, commission, refunds...)
 *   - Deposit requests (pending / approved / rejected)
 *   - Result pins (used / unused)
 *   - Fee pins (used / unused)
 *
 * Each record is normalized to the same shape so the frontend can filter,
 * search, and sort a single flat list instead of stitching together
 * multiple data sources itself.
 */

const { db } = require('../utils/firebase');

async function getHistoryData(school, data, userEmail) {

  const [txSnap, reqSnap, pinsSnap, feePinsSnap] = await Promise.all([
    db.ref(`walletTransactions/${school.id}`).once('value'),
    db.ref('walletRequests').orderByChild('schoolId').equalTo(school.id).once('value'),
    db.ref(`pins/${school.id}`).once('value'),
    db.ref(`feePins/${school.id}`).once('value')
  ]);

  const records = [];

  // ── Wallet transactions ────────────────────────────────────────────────
  if (txSnap.exists()) {
    txSnap.forEach(child => {
      const t = child.val();

      let subtype = t.type || 'transaction';
      if (subtype === 'pending') subtype = 'pending';
      else if (subtype === 'rejected') subtype = 'rejected';
      else if (t.amount < 0 || subtype === 'debit') subtype = 'debit';
      else subtype = 'credit';

      records.push({
        id: `tx_${child.key}`,
        category: 'wallet',
        subtype,
        title: t.description || 'Wallet Transaction',
        activity: t.activity || (subtype === 'debit' ? 'wallet_spend' : subtype === 'credit' ? 'wallet_credit' : subtype),
        amount: t.amount ?? null,
        timestamp: t.timestamp || 0,
        reference: t.reference || '',
        balanceAfter: t.balanceAfter ?? null,
        raw: t
      });
    });
  }

  // ── Deposit requests (pending / approved / rejected) ───────────────────
  if (reqSnap.exists()) {
    reqSnap.forEach(child => {
      const r = child.val();

      records.push({
        id: `dep_${child.key}`,
        category: 'deposit',
        subtype: r.status || 'pending', // pending | approved | rejected
        title: `Deposit Request \u2022 ${r.reference || child.key}`,
        amount: r.amount ?? null,
        timestamp: r.submittedAt || 0,
        reference: r.reference || '',
        raw: r
      });
    });
  }

  // ── Result pins ─────────────────────────────────────────────────────────
  if (pinsSnap.exists()) {
    pinsSnap.forEach(child => {
      const p = child.val();
      if (p.type && p.type !== 'result') return; // this path is result-only, but be safe

      records.push({
        id: `rp_${child.key}`,
        category: 'resultpin',
        subtype: p.used ? 'used' : 'unused',
        title: `Result Pin \u2022 ${p.pin || child.key}`,
        pin: p.pin || '',
        studentId: p.usedBy || null,
        studentName: p.usedByName || null,
        timestamp: p.createdAt || 0,
        raw: p
      });
    });
  }

  // ── Fee pins ────────────────────────────────────────────────────────────
  if (feePinsSnap.exists()) {
    feePinsSnap.forEach(child => {
      const p = child.val();

      records.push({
        id: `fp_${child.key}`,
        category: 'feepin',
        subtype: p.used ? 'used' : 'unused',
        title: `Fee Pin \u2022 ${p.pin || child.key}`,
        pin: p.pin || '',
        studentId: p.studentId || null,
        studentName: p.studentName || null,
        amount: p.amount ?? null,
        timestamp: p.createdAt || 0,
        raw: p
      });
    });
  }

  records.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

  return {
    success: true,
    records,
    count: records.length
  };
}

module.exports = { getHistoryData };
