'use strict';

/**
 * Router for NON-wallet Payment Core checkouts (tx_ref prefixes VRF-, ADV-, RPN-).
 * Used by the Payment Core webhook. Each purpose verifies the payment with
 * Payment Core on the backend and is idempotent.
 */

const { db } = require('../utils/firebase');

async function resolveCheckout(txRef, opts = {}) {
  const snap = await db.ref(`paymentCoreCheckouts/${txRef}`).once('value');
  if (!snap.exists()) return { ignored: true, message: 'Unknown checkout reference.', txRef };
  const row = snap.val() || {};
  if (row.purpose === 'bulk_verification') {
    const r = await require('./verification').settleBatchPayment(row.refId, { actor: opts.actor || 'webhook' });
    return { txRef, purpose: row.purpose, ...r };
  }
  if (row.purpose === 'ad_campaign') {
    const r = await require('./adCampaigns').settleOrderPayment(row.refId);
    return { txRef, purpose: row.purpose, ...r };
  }
  if (row.purpose === 'result_pin') {
    const checkout = require('./resultPinCheckout');
    // Student-portal purchases also unlock here, so no open browser is needed.
    const r = row.source === 'student_portal'
      ? await checkout.resolveForStudent({ txRef, schoolId: row.schoolId, studentId: row.studentId })
      : await checkout.settle(txRef, { actor: opts.actor || 'webhook' });
    return { txRef, purpose: row.purpose, ...r };
  }
  return { ignored: true, message: 'Unsupported checkout purpose.', txRef };
}

module.exports = { resolveCheckout };
