'use strict';
// Every online checkout returns to payment-success.html, which reads the receipt from here.
const crypto = require('crypto');
const { db } = require('../utils/firebase');
const SITE = 'https://trustrecord.school';

/** Returns the success-page URL to give the payment gateway. Falls back to the original URL. */
async function successUrl(txRef, originalUrl) {
  try {
    const token = crypto.randomBytes(18).toString('hex');
    let origin = SITE, back = '';
    if (/^https:\/\//.test(String(originalUrl || ''))) { origin = new URL(originalUrl).origin; back = originalUrl; }
    await db.ref(`paymentReceipts/${txRef}`).set({ token, createdAt: Date.now() });
    return `${origin}/payment-success.html?ref=${encodeURIComponent(txRef)}&t=${token}&back=${encodeURIComponent(back || origin + '/')}`;
  } catch (e) {
    console.error('[receipts] could not prepare success page:', e.message);
    return originalUrl || '';
  }
}

const TITLES = { result_pin: 'Result PIN', verification_batch: 'Result verification', ad_campaign: 'Advert campaign' };
const read = async (path) => (await db.ref(path).once('value')).val();

async function getReceipt(txRef, token) {
  const saved = await read(`paymentReceipts/${txRef}`);
  if (!saved || saved.token !== token) return null;
  const adapter = require('./paymentCoreAdapter');
  const deposit = await read(`paymentCoreDeposits/${txRef}`);
  const checkout = deposit ? null : await read(`paymentCoreCheckouts/${txRef}`);
  const row = deposit || checkout;
  if (!row) return null;

  let approved = ['credited', 'settled'].includes(row.status);
  let applied = approved;
  if (!approved) {
    const v = await adapter.verifyDeposit(txRef);
    approved = !!v.verified;
  }
  if (approved) {
    // Safe to repeat: fulfilment is applied only once.
    try {
      const r = deposit
        ? await adapter.resolvePayment(txRef, { actor: 'success_page' })
        : await require('./checkoutPayments').resolveCheckout(txRef, { actor: 'success_page' });
      applied = !['pending', 'processing', 'amount_mismatch'].includes(r && r.status);
    } catch (e) {
      console.error(`[receipts] ${txRef} not yet applied: ${e.message}`);
      applied = false;
    }
  }
  if (!approved) return { approved: false };

  const fee = deposit && deposit.feeIntent;
  const schoolId = fee ? fee.schoolId : checkout ? checkout.schoolId : deposit.accountType === 'school' ? deposit.ownerId : null;
  const studentId = fee ? fee.studentId : checkout ? checkout.studentId : deposit.accountType === 'student' ? deposit.ownerId : null;
  return {
    approved: true,
    receipt: {
      reference: txRef,
      amount: row.amount,
      title: fee ? 'School fees' : deposit ? 'Wallet funding' : TITLES[checkout.purpose] || 'TrustRecord service',
      schoolName: schoolId ? (await read(`schools/${schoolId}/schoolName`)) || schoolId : null,
      studentId: studentId || null,
      studentName: studentId ? await read(`students/${studentId}/name`) : null,
      paidAt: row.creditedAt || row.settledAt || row.updatedAt || row.createdAt,
      note: applied ? '' : 'Your payment is approved. It is still being added to your account; do not pay again.',
    },
  };
}

module.exports = { successUrl, getReceipt };
