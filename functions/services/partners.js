'use strict';

/**
 * Platform Service (Super Admin)
 *
 * Everything the platform super-admin panel (admin/index.html) used to do
 * with the Firebase client SDK directly against /schools, /platformAuditLog,
 * and /platformSettings. Moved here so those writes go through the Admin
 * SDK with a real isSuperAdmin(uid) check (enforced in api.js before any
 * of these run) instead of a client-side "if (uid === SUPER_ADMIN_UID)"
 * check that never actually stopped anyone with the client SDK.
 */

const { db } = require('../utils/firebase');
const { requireFields } = require('../utils/validators');
const { logPlatformAudit } = require('./audit');
const { incrementPartnerEarnings }  = require('../utils/transactions');
const pricing = require('./pricing');

const PIN_PRICE_FALLBACK = 850;
const DIRECT_RATE   = 0.30; // 30%
const INDIRECT_RATE = 0.20; // 20%

async function resolvePlatformPinPrice() {
  try {
    const p = await pricing.getPinPrice();
    const n = Number(p && p.pricePerPin);
    if (Number.isFinite(n) && n > 0) return n;
  } catch (_) {}
  return PIN_PRICE_FALLBACK;
}

const PLAN_LIMITS = {
  trial:   { studentLimit: 100,    teacherLimit: 10,     pinLimitPerTerm: 100 },
  basic:   { studentLimit: 500,    teacherLimit: 30,     pinLimitPerTerm: 600 },
  premium: { studentLimit: 999999, teacherLimit: 999999, pinLimitPerTerm: 999999 },
  free:    { studentLimit: 100,    teacherLimit: 10,     pinLimitPerTerm: 100 },
};

// ── READ ─────────────────────────────────────────────────────────────────

/**
 * All schools, for the dashboard / schools table / subscriptions / revenue
 * tabs. Replaces the old direct get(ref(db,"schools")) + onValue() live
 * listener — the frontend now polls this on an interval instead (Netlify
 * Functions can't push).
 */
async function getAllSchools() {
  const snap = await db.ref('schools').once('value');
  return { schools: snap.exists() ? snap.val() : {} };
}

/**
 * Platform audit log — used by both the dashboard's recent-activity widget
 * and the full audit log tab. `limit` keeps the dashboard widget cheap;
 * the audit tab itself still filters/slices client-side same as before.
 */
async function getPlatformAuditLog() {
  const snap = await db.ref('platformAuditLog').once('value');
  if (!snap.exists()) return { entries: [] };
  const entries = [];
  snap.forEach(c => entries.unshift({ key: c.key, ...c.val() }));
  return { entries };
}

/**
 * Current platform settings (pin pricing, trial defaults) — for the
 * settings tab to show what's currently configured.
 */
async function getPlatformSettings() {
  const [pricingSnap, trialSnap] = await Promise.all([
    db.ref('platformSettings/pinPricing').once('value'),
    db.ref('platformSettings/trial').once('value'),
  ]);
  return {
    pinPricing: pricingSnap.exists() ? pricingSnap.val() : null,
    trial: trialSnap.exists() ? trialSnap.val() : null,
  };
}

/**
 * Full payment/bank account details for the super admin's Payment Details
 * page — includes bankCode, unlike walletService.getPaymentDetails() which
 * is the redacted school-facing read used on the Fund Wallet screen.
 */
async function getPaymentDetails() {
  const snap = await db.ref('platformSettings/paymentDetails').once('value');
  if (!snap.exists()) {
    return { bankName: '', accountNumber: '', accountName: '', bankCode: '' };
  }
  const d = snap.val();
  return {
    bankName: d.bankName || '',
    accountNumber: d.accountNumber || '',
    accountName: d.accountName || '',
    bankCode: d.bankCode || '',
  };
}

// ── SCHOOL MANAGEMENT ────────────────────────────────────────────────────

async function suspendSchool(data, userEmail) {
  requireFields(data, ['schoolId']);
  const { schoolId } = data;
  const reason = (data.reason || '').trim() || 'Suspended by platform admin';

  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
  if (!schoolSnap.exists()) throw new Error('School not found.');
  const schoolName = schoolSnap.val().schoolName;

  await db.ref(`schools/${schoolId}`).update({
    status: 'suspended',
    suspendedAt: Date.now(),
    suspendedReason: reason,
  });

  await logPlatformAudit('school_suspended', { schoolId, schoolName, reason, approvedBy: userEmail });
  return { schoolId, status: 'suspended' };
}

async function activateSchool(data, userEmail) {
  requireFields(data, ['schoolId']);
  const { schoolId } = data;

  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
  if (!schoolSnap.exists()) throw new Error('School not found.');
  const schoolName = schoolSnap.val().schoolName;

  await db.ref(`schools/${schoolId}`).update({
    status: 'active',
    suspendedAt: null,
    suspendedReason: null,
  });

  await logPlatformAudit('school_activated', { schoolId, schoolName, approvedBy: userEmail });
  return { schoolId, status: 'active' };
}

async function changeSchoolPlan(data, userEmail) {
  requireFields(data, ['schoolId', 'plan']);
  const { schoolId, plan } = data;

  const limits = PLAN_LIMITS[plan] || PLAN_LIMITS.free;

  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
  if (!schoolSnap.exists()) throw new Error('School not found.');
  const schoolName = schoolSnap.val().schoolName;

  const updates = {
    plan,
    status: 'active',
    studentLimit: data.studentLimit ? parseInt(data.studentLimit, 10) : limits.studentLimit,
    teacherLimit: limits.teacherLimit,
    pinLimitPerTerm: limits.pinLimitPerTerm,
  };
  if (data.expiry) updates.expiryDate = new Date(data.expiry).getTime();

  await db.ref(`schools/${schoolId}`).update(updates);

  await logPlatformAudit('plan_changed', { schoolId, schoolName, plan, approvedBy: userEmail });
  return { schoolId, plan };
}

// ── PLATFORM SETTINGS ────────────────────────────────────────────────────

async function savePinPricing(data, userEmail) {
  requireFields(data, ['pricePerPin', 'minBatch']);
  const pricePerPin = parseInt(data.pricePerPin, 10);
  const minBatch = parseInt(data.minBatch, 10);
  if (!Number.isFinite(pricePerPin) || pricePerPin <= 0) throw new Error('Invalid pin price.');
  if (!Number.isFinite(minBatch) || minBatch <= 0) throw new Error('Invalid minimum batch.');

  await db.ref('platformSettings/pinPricing').set({
    pricePerPin,
    minBatch,
    updatedAt: Date.now(),
    updatedBy: userEmail,
  });

  await logPlatformAudit('pin_pricing_updated', { pricePerPin, minBatch, approvedBy: userEmail });
  return { pricePerPin, minBatch };
}

async function saveTrialSettings(data, userEmail) {
  requireFields(data, ['durationDays', 'studentLimit', 'pinLimit']);
  const durationDays = parseInt(data.durationDays, 10);
  const studentLimit = parseInt(data.studentLimit, 10);
  const pinLimit = parseInt(data.pinLimit, 10);
  if (!Number.isFinite(durationDays) || durationDays <= 0) throw new Error('Invalid trial duration.');
  if (!Number.isFinite(studentLimit) || studentLimit <= 0) throw new Error('Invalid student limit.');
  if (!Number.isFinite(pinLimit) || pinLimit <= 0) throw new Error('Invalid pin limit.');

  await db.ref('platformSettings/trial').set({
    durationDays,
    studentLimit,
    pinLimit,
    updatedAt: Date.now(),
    updatedBy: userEmail,
  });

  await logPlatformAudit('trial_settings_updated', { durationDays, studentLimit, pinLimit, approvedBy: userEmail });
  return { durationDays, studentLimit, pinLimit };
}

/**
 * Save the platform's bank account details. This is what schools see on
 * their Fund Wallet screen (via walletService.getPaymentDetails), and what
 * fundWallet() checks exists before accepting a deposit request.
 */
async function savePaymentDetails(data, userEmail) {
  requireFields(data, ['bankName', 'accountNumber', 'accountName']);
  const bankName = String(data.bankName).trim();
  const accountName = String(data.accountName).trim();
  const bankCode = data.bankCode ? String(data.bankCode).trim() : '';

  const accountNumber = String(data.accountNumber).trim();
  if (!/^\d{10}$/.test(accountNumber)) {
    throw new Error('Account number must be exactly 10 digits.');
  }

  await db.ref('platformSettings/paymentDetails').set({
    bankName,
    accountNumber,
    accountName,
    bankCode,
    updatedAt: Date.now(),
    updatedBy: userEmail,
  });

  await logPlatformAudit('payment_details_updated', { bankName, accountNumber, accountName, approvedBy: userEmail });
  return { bankName, accountNumber, accountName, bankCode };
}


async function verifyReferralCode(code) {
  const normalizedCode = String(code || '').trim().toUpperCase();
  if (!normalizedCode) return { valid: false, marketerId: null };

  const partnerSnap = await db.ref(`partners/${normalizedCode}`).once('value');
  if (!partnerSnap.exists()) return { valid: false, marketerId: null };

  const partner = partnerSnap.val();
  if (partner.status && partner.status !== 'active') {
    return { valid: false, marketerId: null };
  }

  return {
    valid: true,
    marketerId: normalizedCode,
    partner: {
      name: partner.name || partner.fullName || normalizedCode,
    },
  };
}

/**
 * Calculate and write commission to partner accounts.
 * Called after every successful pin generation (Fee PIN, Result PIN batch,
 * and wallet Result PIN purchase).
 *
 * Commission base = platform PIN generation fee only (NOT school selling price).
 * Uses Super Admin configurable price from pricing.getPinPrice().
 *
 * Idempotent when options.reference is provided:
 *   commissionIdempotency/{reference} prevents double partner credits on retry.
 *
 * Non-critical for callers that use .catch() — commission failure must not
 * roll back pin generation / student payment.
 *
 * Internal only — never expose via SCHOOL_ROUTES / client action.
 *
 * @param {object} school
 * @param {number} pinCount
 * @param {string} pinType  'fee' | 'result'
 * @param {object} [options]
 * @param {string} [options.reference]  business reference for idempotency
 * @param {number} [options.pinPrice]   override (defaults to platform config)
 */
async function writeCommission(school, pinCount, pinType, options = {}) {
  const marketerId = school.marketerId || null;
  if (!marketerId) return { written: false, reason: 'no_marketer' };

  const count = Number(pinCount) || 0;
  if (count <= 0) return { written: false, reason: 'zero_pins' };

  const reference = String(options.reference || '').trim().slice(0, 120);
  if (!reference) {
    throw new Error('Commission reference is required for idempotent commission processing.');
  }

  const idemRef = db.ref(`commissionIdempotency/${reference}`);

  // One authoritative claim for the whole commission. A FAILED commission
  // may be reclaimed with the SAME reference; IN_PROGRESS is never reclaimed
  // here because a concurrent writer may still be moving partner balances.
  const claim = await idemRef.transaction((cur) => {
    if (cur == null) {
      return {
        status: 'in_progress',
        schoolId: school.id,
        pinCount: count,
        pinType,
        startedAt: Date.now(),
        retryCount: 0,
      };
    }

    if (cur.status === 'failed') {
      return {
        ...cur,
        status: 'in_progress',
        retryCount: Number(cur.retryCount || 0) + 1,
        retriedAt: Date.now(),
        updatedAt: Date.now(),
      };
    }

    return;
  });

  if (!claim.committed) {
    const existing = (await idemRef.once('value')).val();
    if (existing && existing.status === 'completed') {
      return {
        written: false,
        alreadyProcessed: true,
        result: existing.result || null,
      };
    }
    return { written: false, reason: 'in_progress_or_done' };
  }

  try {
    const pinPrice =
      Number(options.pinPrice) > 0
        ? Number(options.pinPrice)
        : await resolvePlatformPinPrice();

    const partnerSnap = await db.ref(`partners/${marketerId}`).once('value');
    if (!partnerSnap.exists()) {
      // This is deliberately NOT marked completed. A later reconciliation
      // can retry the same reference after the partner record is restored.
      throw new Error(`Partner ${marketerId} not found for school ${school.id}.`);
    }

    const partner = partnerSnap.val();
    const uplineId = partner.uplineId || null;
    const totalValue = count * pinPrice;
    const directAmt = Math.round(totalValue * DIRECT_RATE);
    let uplineAmt = 0;

    if (uplineId) {
      const uplineSnap = await db.ref(`partners/${uplineId}`).once('value');
      if (uplineSnap.exists()) {
        uplineAmt = Math.round(totalValue * INDIRECT_RATE);
      } else {
        console.warn(
          `[Partners] Upline ${uplineId} not found. Indirect commission skipped.`
        );
      }
    }

    // IMPORTANT:
    // partnerEarnings is the existing commission balance. Each leg is checked
    // by the SAME commission reference before incrementing so a retry after a
    // partial failure does not intentionally pay a leg twice.
    async function hasExistingLeg(partnerId) {
      if (!partnerId) return false;
      const snap = await db
        .ref(`partnerTransactions/${partnerId}`)
        .orderByChild('reference')
        .equalTo(reference)
        .once('value');
      return snap.exists();
    }

    let directWritten = false;
    if (!(await hasExistingLeg(marketerId))) {
      await incrementPartnerEarnings(marketerId, directAmt, {
        type: 'commission_direct',
        schoolId: school.id,
        schoolName: school.schoolName || '',
        pinCount: count,
        pinType,
        pinPrice,
        rate: `${DIRECT_RATE * 100}%`,
        reference,
      });
      directWritten = true;
    }

    let uplineWritten = false;
    if (uplineId && uplineAmt > 0) {
      if (!(await hasExistingLeg(uplineId))) {
        await incrementPartnerEarnings(uplineId, uplineAmt, {
          type: 'commission_network',
          schoolId: school.id,
          schoolName: school.schoolName || '',
          pinCount: count,
          pinType,
          pinPrice,
          rate: `${INDIRECT_RATE * 100}%`,
          referredPartnerId: marketerId,
          reference,
        });
        uplineWritten = true;
      }
    }

    const result = {
      written: true,
      pinPrice,
      totalValue,
      directAmount: directAmt,
      uplineAmount: uplineAmt,
      platformRetained: totalValue - directAmt - uplineAmt,
      directWritten,
      uplineWritten,
    };

    await idemRef.set({
      status: 'completed',
      completedAt: Date.now(),
      result,
    });

    return result;
  } catch (err) {
    try {
      await idemRef.set({
        status: 'failed',
        failedAt: Date.now(),
        error: String(err.message || err).slice(0, 300),
        retryCount: Number((await idemRef.once('value')).val()?.retryCount || 0),
      });
    } catch (_) {}

    throw err;
  }
}

/**
 * Calculate what the commission split would be for a given number of pins.
 * Uses configured platform pin price (async). Sync fallback kept for callers
 * that still pass a pinPrice override.
 */
async function calculateCommissionPreview(pinCount, hasPartner, hasUpline, pinPriceOverride) {
  const pinPrice =
    Number(pinPriceOverride) > 0
      ? Number(pinPriceOverride)
      : await resolvePlatformPinPrice();
  const total = pinCount * pinPrice;
  const directAmt = hasPartner ? Math.round(total * DIRECT_RATE) : 0;
  const uplineAmt = hasUpline ? Math.round(total * INDIRECT_RATE) : 0;
  const scAmt = total - directAmt - uplineAmt;
  return {
    total,
    pinPrice,
    schoolcoreAmount: scAmt,
    directAmount: directAmt,
    uplineAmount: uplineAmt,
  };
}

module.exports = {
  getAllSchools,
  getPlatformAuditLog,
  getPlatformSettings,
  getPaymentDetails,
  savePaymentDetails,
  suspendSchool,
  activateSchool,
  changeSchoolPlan,
  savePinPricing,
  saveTrialSettings,
  verifyReferralCode, writeCommission, calculateCommissionPreview };
