'use strict';

/**
 * Result PIN checkout via PaymentCore (student pays directly — no wallet top-up first).
 *
 * Used by:
 *   - Student portal  (authenticated): pay → result unlocks automatically
 *   - check-result.html (public)      : pay → a scratch PIN is issued and auto-filled
 *
 * Money rules are IDENTICAL to purchaseResultAccessFromWallet:
 *   student pays ONLY the school's selling price
 *   platform gets the generation fee (Super Admin pin price)
 *   school gets the margin (selling price − generation fee)
 *   partner commission is written from the platform generation fee
 * The payment is verified server-side with PaymentCore (a browser "I paid" is never trusted),
 * and settlement is idempotent (webhook + browser race safe).
 */

const crypto = require('crypto');
const { db } = require('../utils/firebase');
const walletEngine = require('./walletEngine');
const pricing = require('./pricing');
const pinsService = require('./pins');
const resultAccess = require('./resultAccess');
const paymentCoreAdapter = require('./paymentCoreAdapter');

const now = () => Date.now();
const sha = (v) => crypto.createHash('sha256').update(String(v || '')).digest('hex');
const clean = (v, max = 200) => String(v == null ? '' : v).trim().slice(0, max);
const SETTLING_LOCK_MS = 2 * 60 * 1000;

function isEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v || '')); }

async function loadSchool(schoolId) {
  const snap = await db.ref(`schools/${schoolId}`).once('value');
  if (!snap.exists()) throw new Error('School not found. Check your School ID and try again.');
  const school = snap.val() || {};
  if (school.status === 'suspended' || school.status === 'expired') throw new Error("This school's portal is currently unavailable.");
  return school;
}

/** Price breakdown for a school (what the student pays + who gets what). */
async function getQuote(schoolId) {
  const walletPayments = require('./walletPayments');
  const platformGenFee = (await pricing.getPinPrice()).pricePerPin;
  const sellingPrice = await walletPayments.getSchoolResultSellingPrice(schoolId, platformGenFee);
  if (sellingPrice < platformGenFee) {
    throw new Error(`School Result PIN selling price (₦${sellingPrice.toLocaleString()}) cannot be below the platform generation fee (₦${platformGenFee.toLocaleString()}).`);
  }
  return { price: sellingPrice, platformGenFee, schoolMargin: sellingPrice - platformGenFee, currency: 'NGN' };
}

/** Find the published result this student needs a PIN for. */
async function findTarget({ schoolId, studentId, resultKey, sessionId, termId }) {
  const enroll = await db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value');
  if (!enroll.exists()) throw new Error('This student is not enrolled in this school.');
  const policies = await require('./schoolPolicies').getPolicies(schoolId);
  const published = await resultAccess.listPublished(schoolId, studentId);
  let target = null;
  if (resultKey) target = published.find((r) => r.key === resultKey);
  if (!target && sessionId && termId) target = published.find((r) => r.sessionId === sessionId && r.termId === termId);
  if (!target && !resultKey && !sessionId) target = published[0];
  if (!target) throw new Error('No published result was found for this student yet.');
  if (!resultAccess.requiresPinForResult(target, policies)) throw new Error('This result is free to view — no PIN is needed.');
  if (target.access === 'pin' && Number(target.pinRedeemedAt || 0) > 0) throw new Error('This result has already been unlocked. Open it from your results page.');
  if (!target.sessionId || !target.termId) throw new Error('This result is missing its session/term and cannot be purchased online. Contact your school.');
  return target;
}

/**
 * Start a PaymentCore payment for one result PIN.
 * Returns { txRef, paymentLink, accessToken, price, ... }
 */
async function createCheckout({ schoolId, studentId, resultKey, sessionId, termId, email, name, returnUrl, source }) {
  schoolId = clean(schoolId, 40).toUpperCase();
  studentId = clean(studentId, 60).toUpperCase();
  if (!schoolId) throw new Error('Please enter your School ID first.');
  if (!studentId) throw new Error('Please enter your Student ID.');
  const school = await loadSchool(schoolId);
  const stuSnap = await db.ref(`students/${studentId}`).once('value');
  if (!stuSnap.exists()) throw new Error('Student ID not found. Check and try again.');
  const target = await findTarget({ schoolId, studentId, resultKey: clean(resultKey, 120), sessionId: clean(sessionId, 80), termId: clean(termId, 80) });
  const quote = await getQuote(schoolId);

  const customerEmail = isEmail(email) ? clean(email, 160) : `${studentId.toLowerCase()}@students.trustrecord.school`;
  const txRef = paymentCoreAdapter.genTxRef('RPN');
  const accessToken = crypto.randomBytes(18).toString('hex');
  const base = String(returnUrl || '').trim();
  const redirectUrl = /^https:\/\/[^\s]+$/.test(base)
    ? `${base.split('?')[0]}?rpn=${encodeURIComponent(txRef)}&rpt=${accessToken}&school=${encodeURIComponent(schoolId)}&sid=${encodeURIComponent(studentId)}`
    : '';

  const row = {
    txRef, purpose: 'result_pin', refId: txRef, status: 'pending', source: clean(source, 30) || 'check_result',
    schoolId, studentId, resultKey: target.key, sessionId: target.sessionId, termId: target.termId,
    amount: quote.price, platformGenFee: quote.platformGenFee, schoolMargin: quote.schoolMargin, currency: 'NGN',
    accessTokenHash: sha(accessToken), createdAt: now(), updatedAt: now(),
  };
  await db.ref(`paymentCoreCheckouts/${txRef}`).set(row);

  let pay;
  try {
    pay = await paymentCoreAdapter.createCheckoutPayment({
      txRef, amount: quote.price, currency: 'NGN',
      customerName: clean(name, 120) || clean(stuSnap.val().fullName || stuSnap.val().name, 120) || 'Student',
      customerEmail, redirectUrl,
      metadata: { purpose: 'result_pin', schoolId, studentId, sessionId: target.sessionId, termId: target.termId },
    });
  } catch (err) {
    await db.ref(`paymentCoreCheckouts/${txRef}`).update({ status: 'payment_init_failed', error: String(err.message || err).slice(0, 300), updatedAt: now() });
    throw new Error(`Could not start payment: ${err.message}`);
  }
  if (!pay.paymentLink) {
    await db.ref(`paymentCoreCheckouts/${txRef}`).update({ status: 'payment_init_failed', error: 'No payment link returned', updatedAt: now() });
    throw new Error('Could not start payment: PaymentCore did not return a payment link.');
  }
  await db.ref(`paymentCoreCheckouts/${txRef}`).update({ paymentLink: pay.paymentLink, paymentId: pay.paymentId || null, updatedAt: now() });
  return {
    success: true, txRef, accessToken, paymentLink: pay.paymentLink,
    price: quote.price, schoolName: school.schoolName || school.name || '',
    sessionId: target.sessionId, termId: target.termId,
  };
}

async function step(txRef, patch) { await db.ref(`paymentCoreCheckouts/${txRef}`).update({ ...patch, updatedAt: now() }); }

/**
 * Verify payment with PaymentCore and settle exactly once.
 * Safe to call repeatedly (browser poll + webhook). Returns { status, pinCode? }.
 */
async function settle(txRef, opts = {}) {
  const ref = db.ref(`paymentCoreCheckouts/${txRef}`);
  let snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Payment reference not found.');
  let row = snap.val();
  if (row.purpose !== 'result_pin') throw new Error('Not a result PIN payment.');
  if (row.status === 'settled') return { status: 'settled', pinCode: row.pinCode, sessionId: row.sessionId, termId: row.termId, resultKey: row.resultKey, alreadyProcessed: true };

  if (['pending', 'payment_init_failed', 'cancelled'].includes(row.status)) {
    const ver = await paymentCoreAdapter.verifyDeposit(txRef);
    if (!ver.verified) return { status: 'pending', paymentCoreStatus: ver.status || 'pending', message: 'Payment not confirmed yet.' };
    const paid = Number(ver.amount), cur = String(ver.currency || 'NGN').toUpperCase();
    if (!Number.isFinite(paid) || paid + 0.0001 < Number(row.amount) || cur !== 'NGN') {
      await step(txRef, { status: 'amount_mismatch', paidAmount: ver.amount || null });
      throw new Error('The amount paid does not match the PIN price. Contact your school with reference ' + txRef + '.');
    }
    await step(txRef, { status: 'paid', paidAt: now(), paymentCoreStatus: ver.status || 'successful' });
  }

  // Claim the settlement (only one caller wins; a crashed claim older than 2 min can be retaken —
  // every step below records progress so a retry never double-credits).
  const claim = await ref.transaction((cur) => {
    if (!cur) return cur;
    if (cur.status === 'paid') return { ...cur, status: 'settling', settlingAt: now() };
    if (cur.status === 'settling' && now() - Number(cur.settlingAt || 0) > SETTLING_LOCK_MS) return { ...cur, settlingAt: now() };
    return;
  });
  if (!claim.committed) {
    snap = await ref.once('value'); row = snap.val() || {};
    if (row.status === 'settled') return { status: 'settled', pinCode: row.pinCode, sessionId: row.sessionId, termId: row.termId, resultKey: row.resultKey, alreadyProcessed: true };
    return { status: 'processing', message: 'Payment received — finishing up…' };
  }
  row = claim.snapshot.val();

  const actor = opts.actor || 'paymentcore';
  const { schoolId, studentId, sessionId, termId } = row;
  try {
    if (!row.platformCredited) {
      await walletEngine.creditWallet({
        accountType: 'platform', ownerId: 'PLATFORM', amount: Number(row.platformGenFee),
        category: 'result_pin_revenue', description: `Result PIN generation fee ${schoolId} ${studentId}`,
        reference: txRef, actor: 'system', source: 'resultPinCheckout',
      });
      await step(txRef, { platformCredited: true }); row.platformCredited = true;
    }
    if (!row.schoolCredited) {
      if (Number(row.schoolMargin) > 0) {
        await walletEngine.creditWallet({
          accountType: 'school', ownerId: schoolId, amount: Number(row.schoolMargin),
          category: 'result_pin_margin', description: `Result PIN margin ${studentId} ${sessionId}/${termId}`,
          reference: txRef, actor, source: 'resultPinCheckout',
        });
      }
      await step(txRef, { schoolCredited: true }); row.schoolCredited = true;
    }
    if (!row.pinCode) {
      const created = await pinsService.createResultPinRecord({ id: schoolId }, { sessionId, termId, source: 'paymentcore' });
      await step(txRef, { pinCode: created.pin, pinId: created.pinId }); row.pinCode = created.pin; row.pinId = created.pinId;
    }
    if (!row.commissionDone) {
      const commissionReference = `COMM-${txRef}`;
      try {
        const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
        const schoolRec = schoolSnap.exists() ? { id: schoolId, ...schoolSnap.val() } : { id: schoolId };
        await require('./partners').writeCommission(schoolRec, 1, 'result', { reference: commissionReference, pinPrice: Number(row.platformGenFee) });
      } catch (commErr) {
        console.error('[resultPinCheckout] commission failed — queuing recovery:', commErr.message);
        try {
          await require('./walletPayments').createCommissionRecovery({
            commissionReference, schoolId, pinType: 'result', platformGenerationFee: Number(row.platformGenFee),
            paymentReference: txRef, studentId, sessionId, termId, originalError: commErr.message,
          });
        } catch (_) { /* never block a paid PIN */ }
      }
      await step(txRef, { commissionDone: true });
    }
    await step(txRef, { status: 'settled', settledAt: now() });
    return { status: 'settled', pinCode: row.pinCode, sessionId, termId, resultKey: row.resultKey };
  } catch (err) {
    // Leave status 'settling'; the stale-lock retake lets a retry resume exactly where it stopped.
    console.error('[resultPinCheckout] settle step failed:', txRef, err.message);
    throw new Error('Payment received but the PIN could not be issued yet. Please wait a moment and refresh — you will not be charged again. Reference: ' + txRef);
  }
}

/** Public verify: needs the txRef + the access token that was issued at checkout. */
async function verifyPublic({ txRef, accessToken, studentId }) {
  txRef = clean(txRef, 80);
  const snap = await db.ref(`paymentCoreCheckouts/${txRef}`).once('value');
  if (!snap.exists() || snap.val().purpose !== 'result_pin') throw new Error('Payment reference not found.');
  const row = snap.val();
  const a = Buffer.from(sha(accessToken)), b = Buffer.from(String(row.accessTokenHash || ''));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('Access denied for this payment.');
  if (studentId && clean(studentId, 60).toUpperCase() !== row.studentId) throw new Error('Access denied for this payment.');
  const r = await settle(txRef, { actor: 'student_checkout' });
  return { ...r, schoolId: row.schoolId, studentId: row.studentId, price: row.amount };
}

/** Student portal: verify + unlock the result straight away. */
async function resolveForStudent({ txRef, schoolId, studentId }) {
  txRef = clean(txRef, 80);
  const snap = await db.ref(`paymentCoreCheckouts/${txRef}`).once('value');
  if (!snap.exists() || snap.val().purpose !== 'result_pin') throw new Error('Payment reference not found.');
  const row = snap.val();
  if (row.studentId !== studentId || row.schoolId !== schoolId) throw new Error('This payment does not belong to your account.');
  const r = await settle(txRef, { actor: studentId });
  if (r.status !== 'settled') return r;
  if (!row.redeemed) {
    try {
      const red = await pinsService.redeemResultPin({ schoolId, studentId, pinCode: r.pinCode });
      await step(txRef, { redeemed: true, redeemedAt: now() });
      return { ...r, unlocked: true, resultKey: red.resultKey, message: 'Payment confirmed — your result is unlocked.' };
    } catch (e) {
      return { ...r, unlocked: false, message: 'Payment confirmed. Your PIN is ' + r.pinCode + ' — enter it on the Check Result page. (' + e.message + ')' };
    }
  }
  return { ...r, unlocked: true, message: 'Your result is unlocked.' };
}

module.exports = { getQuote, createCheckout, settle, verifyPublic, resolveForStudent };
