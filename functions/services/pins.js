'use strict';

/**
 * Pins Service
 *
 * Generates result and fee scratch pins.
 * Every pin generation:
 *   1. Atomically deducts wallet (fails safely if insufficient)
 *   2. Creates pin records in Firebase
 *   3. Triggers commission calculation for partners
 *   4. Writes an audit log entry
 *
 * Pin price: ₦850 per pin (both result and fee pins)
 */

const { feeDue, classIdFor, dueStructure } = require('./feeDue');
const { db }                             = require('../utils/firebase');
const { deductWallet }                   = require('../utils/transactions');
const { writeCommission }                = require('./partners');
const { requireFields, validateQuantity } = require('../utils/validators');
const { logAudit }                       = require('./audit');
const walletEngine                       = require('./walletEngine');
const pricing                            = require('./pricing');

const PIN_PRICE_FALLBACK = 850;

/**
 * Resolve configurable pin price (Super Admin pricing), fallback ₦850.
 */
async function resolvePinPrice() {
  try {
    const p = await pricing.getPinPrice();
    const n = Number(p && p.pricePerPin);
    if (Number.isFinite(n) && n > 0) return n;
  } catch (_) {}
  return PIN_PRICE_FALLBACK;
}

/**
 * After school pin-cost debit (deductWallet), credit platform the same amount.
 *
 * Recovery rules:
 *  1) Try platform credit (one automatic retry).
 *  2) On failure, refund school wallet (best effort) so the ₦850 is not lost.
 *  3) Always write financialRecovery if refund fails or platform stays uncredited.
 *  4) Throw so callers do not create PIN records after an unbalanced money move.
 *
 * Successful path:
 *   School Wallet   -pinPrice
 *   Platform Wallet +pinPrice
 */
async function creditPlatformPinRevenue({ schoolId, amount, quantity, pinType, reference, actor }) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return { credited: false, skipped: true };

  const ref = reference || `PINREV-${schoolId}-${Date.now().toString(36).toUpperCase()}`;
  const category = pinType === 'fee' ? 'fee_pin_platform_revenue' : 'result_pin_platform_revenue';
  const description =
    pinType === 'fee'
      ? `Fee PIN platform revenue (${quantity || 1} pin) from school ${schoolId}`
      : `Result PIN platform revenue (${quantity || 1} pins) from school ${schoolId}`;

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await walletEngine.creditWallet({
        accountType: 'platform',
        ownerId: 'PLATFORM',
        amount: value,
        category,
        description,
        reference: ref,
        relatedEntity: schoolId,
        actor: actor || 'pins',
        source: 'pins',
      });
      return { credited: true, reference: ref, attempts: attempt };
    } catch (err) {
      lastErr = err;
      console.error(`[Pins] Platform revenue credit attempt ${attempt} failed:`, err.message);
    }
  }

  // Platform credit failed twice — refund school so balances stay consistent.
  let refunded = false;
  let refundError = null;
  try {
    await walletEngine.creditWallet({
      accountType: 'school',
      ownerId: schoolId,
      amount: value,
      category: 'pin_generation_refund',
      description: `Refund after platform pin revenue credit failed: ${(lastErr && lastErr.message) || 'unknown'}`,
      reference: ref,
      relatedEntity: schoolId,
      actor: 'system',
      source: 'pins',
    });
    refunded = true;
  } catch (refErr) {
    refundError = refErr.message;
    console.error(`[Pins] School refund after platform failure also failed:`, refErr.message);
  }

  const recoveryId = genId('REC');
  try {
    await db.ref(`financialRecovery/${recoveryId}`).set({
      recoveryId,
      status: refunded ? 'REFUNDED_SCHOOL_PLATFORM_CREDIT_FAILED' : 'REQUIRES_RECONCILIATION',
      type: pinType === 'fee' ? 'fee_pin_platform_revenue' : 'result_pin_platform_revenue',
      failedStep: 'platform_credit_after_school_debit',
      schoolId,
      amount: value,
      quantity: quantity || 1,
      reference: ref,
      originalError: (lastErr && lastErr.message) || 'platform credit failed',
      refunded,
      refundError: refundError || null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  } catch (recErr) {
    console.error('[Pins] financialRecovery write failed:', recErr.message);
  }

  if (refunded) {
    throw new Error(
      `Platform revenue credit failed after school debit. School was refunded ₦${value.toLocaleString()}. Please retry PIN generation.`
    );
  }

  throw new Error(
    `Platform revenue credit failed and school refund also failed (₦${value.toLocaleString()}). Recovery ${recoveryId} — contact support.`
  );
}

/** Generate a random scratch pin: XXXX-XXXXXX-XXXX */
function genPin() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No I/O/0/1 (ambiguous)
  let pin = '';
  for (let i = 0; i < 12; i++) {
    if (i === 4 || i === 8) pin += '-';
    pin += chars[Math.floor(Math.random() * chars.length)];
  }
  return pin;
}

function genId(prefix) {
  return `${prefix}${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
}

// ── RESULT PINS ──────────────────────────────────────────────────────────────

/**
 * Generate a batch of result scratch pins for a school.
 *
 * Validates session + term exist, deducts wallet atomically,
 * generates pins as a single batch write, then triggers commission.
 */
async function generateResultPins(school, data, userEmail) {
  requireFields(data, ['sessionId', 'termId', 'quantity']);

  const quantity  = validateQuantity(data.quantity, 1, 500);
  const pinPrice  = await resolvePinPrice();
  const totalCost = quantity * pinPrice;

  // Verify session and term belong to this school
  const [sessSnap, termSnap] = await Promise.all([
    db.ref(`sessions/${school.id}/${data.sessionId}`).once('value'),
    db.ref(`terms/${school.id}/${data.termId}`).once('value'),
  ]);
  if (!sessSnap.exists()) throw new Error('Selected session not found. Please refresh and try again.');
  if (!termSnap.exists()) throw new Error('Selected term not found. Please refresh and try again.');

  const sessName = sessSnap.val().name || data.sessionId;
  const termName = termSnap.val().name || data.termId;

  // Atomically deduct — throws if insufficient balance
  const newBalance = await deductWallet(
    school.id,
    totalCost,
    `${quantity} result pins · ${sessName} ${termName}`
  );

  // Platform revenue: school debit above must land as platform income
  const revRef = genId('PREV');
  await creditPlatformPinRevenue({
    schoolId: school.id,
    amount: totalCost,
    quantity,
    pinType: 'result',
    reference: revRef,
    actor: userEmail,
  });

  // Build pin batch (single multi-path update is faster than individual sets)
  const pinsUpdate = {};
  const now = Date.now();

  for (let i = 0; i < quantity; i++) {
    const id = genId('PIN');
    pinsUpdate[id] = {
      pin:       genPin(),
      schoolId:  school.id,
      sessionId: data.sessionId,
      termId:    data.termId,
      used:      false,
      usedBy:    null,
      type:      'result',
      createdAt: now,
    };
  }

  await db.ref(`pins/${school.id}`).update(pinsUpdate);

  // Write commission asynchronously — failure should not roll back pins
  writeCommission(school, quantity, 'result', {
    reference: revRef,
    pinPrice: pinPrice,
  }).catch(e =>
    console.error(`[Pins] Commission write failed for school ${school.id}:`, e.message)
  );

  await logAudit(
    school.id,
    'Result pins generated',
    `${quantity} pins · ₦${totalCost.toLocaleString()} deducted · ${sessName} ${termName}`,
    userEmail
  );

  return {
    success:        true,
    pinsGenerated:  quantity,
    totalCost,
    newBalance,
    session:        sessName,
    term:           termName,
    message:        `${quantity} result pins generated successfully. ₦${totalCost.toLocaleString()} deducted from wallet.`,
  };
}

// ── FEE PINS ─────────────────────────────────────────────────────────────────

/**
 * Generate a single fee payment pin for a specific student.
 *
 * Validates student enrollment, deducts one pin cost (₦850) from wallet,
 * creates the fee pin record, triggers commission.
 */
async function generateFeePins(school, data, userEmail) {
  requireFields(data, ['studentId', 'sessionId', 'amount']);

  const feeAmount = parseInt(data.amount, 10);
  if (isNaN(feeAmount) || feeAmount < 1) {
    throw new Error('Fee amount must be a positive number.');
  }

  // Verify student is enrolled in this school
  const enrollSnap = await db.ref(`studentEnrollments/${data.studentId}/${school.id}`).once('value');
  if (!enrollSnap.exists()) {
    throw new Error('Student is not enrolled in your school. Please check the Student ID.');
  }

  const enroll = enrollSnap.val();
  if (enroll.status === 'alumni') {
    throw new Error('This student is marked as an alumni and cannot receive fee pins.');
  }

  // Load student name
  const studentSnap = await db.ref(`students/${data.studentId}`).once('value');
  const student     = studentSnap.exists() ? studentSnap.val() : {};
  const studentName = student.name || data.studentId;

  // Verify session belongs to school
  const sessSnap = await db.ref(`sessions/${school.id}/${data.sessionId}`).once('value');
  if (!sessSnap.exists()) throw new Error('Selected session not found.');
  const sessName = sessSnap.val().name || data.sessionId;

  const pinPrice = await resolvePinPrice();

  // Atomically deduct one pin cost from school wallet
  const newBalance = await deductWallet(
    school.id,
    pinPrice,
    `Fee pin · ${studentName} · ${sessName}`
  );

  // Platform revenue: matching credit so ₦pinPrice does not vanish
  const revRef = genId('PREV');
  await creditPlatformPinRevenue({
    schoolId: school.id,
    amount: pinPrice,
    quantity: 1,
    pinType: 'fee',
    reference: revRef,
    actor: userEmail,
  });

  const pin = genPin();
  const id  = genId('FPAY');
  const now = Date.now();

  await db.ref(`feePins/${school.id}/${id}`).set({
    pin,
    amount:      feeAmount,
    studentId:   data.studentId,
    studentName,
    sessionId:   data.sessionId,
    schoolId:    school.id,
    type:        'fee',
    note:        data.note ? String(data.note).trim().substring(0, 200) : '',
    used:        false,
    createdAt:   now,
    pinCost:     pinPrice,
    platformRevenueRef: revRef,
  });

  writeCommission(school, 1, 'fee', {
    reference: revRef,
    pinPrice: pinPrice,
  }).catch(e =>
    console.error(`[Pins] Fee pin commission failed for school ${school.id}:`, e.message)
  );

  await logAudit(
    school.id,
    'Fee pin generated',
    `${studentName} · ₦${feeAmount.toLocaleString()} fee · Pin cost ₦${pinPrice} · Platform +₦${pinPrice}`,
    userEmail
  );

  return {
    success:     true,
    pin,
    studentName,
    feeAmount,
    pinCost:     pinPrice,
    newBalance,
    session:     sessName,
    message:     `Fee pin generated for ${studentName}. ₦${pinPrice} deducted from school wallet and credited to platform revenue.`,
  };
}

// ── LISTING (read-only) ──────────────────────────────────────────────────────

/**
 * List a school's result pins. Read-only — used by the admin panel's pins
 * table. Previously the frontend read `pins/{schoolId}` directly from
 * Firebase; this brings that read behind the API like every other module.
 */
async function getResultPins(school) {
  // Canonical school inventory.
  const snap = await db.ref(`pins/${school.id}`).once('value');
  const byPin = new Map();
  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val() || {};
      const pin = String(v.pin || '').trim().toUpperCase();
      if (!pin) return;
      byPin.set(pin, { key: c.key, ...v, pin });
    });
  }

  // Legacy/manual result-pin records used by older deployments are keyed
  // directly under platformPins. Include only records explicitly belonging
  // to this school and only result-style records, so unrelated platform
  // publishing pins never leak into the school inventory.
  const legacySnap = await db.ref('platformPins').once('value');
  if (legacySnap.exists()) {
    legacySnap.forEach(c => {
      const v = c.val() || {};
      const schoolId = String(v.schoolId || v.school || '').trim();
      const type = String(v.type || '').toLowerCase();
      const pin = String(v.pin || c.key || '').trim().toUpperCase();
      if (!pin || schoolId !== String(school.id) || (type && !['result','school-result','manual-result'].includes(type))) return;
      if (!byPin.has(pin)) byPin.set(pin, { key: c.key, ...v, pin, sourcePath: 'platformPins' });
    });
  }

  const pins = Array.from(byPin.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { pins };
}

/**
 * List a school's fee pins. Read-only — same rationale as getResultPins.
 */
async function getFeePins(school) {
  const snap = await db.ref(`feePins/${school.id}`).once('value');
  const pins = [];
  if (snap.exists()) snap.forEach(c => {
    const v = c.val() || {};
    if (!v.pin) return;
    pins.push({ key: c.key, ...v, pin: String(v.pin).trim().toUpperCase() });
  });
  pins.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { pins };
}


/**
 * Create one result pin record with the SAME shape as generateResultPins,
 * without debiting the school wallet. Used when the caller already settled
 * platform pin economics (e.g. student wallet paid ₦850 to platform).
 */
async function createResultPinRecord(school, data) {
  requireFields(data, ['sessionId', 'termId']);
  const [sessSnap, termSnap] = await Promise.all([
    db.ref(`sessions/${school.id}/${data.sessionId}`).once('value'),
    db.ref(`terms/${school.id}/${data.termId}`).once('value'),
  ]);
  if (!sessSnap.exists()) throw new Error('Selected session not found.');
  if (!termSnap.exists()) throw new Error('Selected term not found.');

  const id = genId('PIN');
  const pin = genPin();
  const now = Date.now();
  const record = {
    pin,
    schoolId: school.id,
    sessionId: data.sessionId,
    termId: data.termId,
    used: false,
    usedBy: null,
    type: 'result',
    createdAt: now,
    source: data.source || 'wallet',
  };
  await db.ref(`pins/${school.id}/${id}`).set(record);
  return { pinId: id, pin, record };
}

/**
 * Shared Fee PIN redemption — single source of truth for studentFees updates.
 * Used by student-portal apply-fee-pin and wallet pay-school-fee.
 */
async function redeemFeePin({ schoolId, studentId, pinCode, method = 'pin' }) {
  const pinVal = String(pinCode || '').trim().toUpperCase();
  if (!pinVal) throw new Error('Enter a payment pin.');

  // Resolve the PIN first. A fee PIN is bound to the session it was generated
  // for; only legacy pins without sessionId fall back to the active context.
  const pinsSnap = await db.ref(`feePins/${schoolId}`).once('value');
  if (!pinsSnap.exists()) throw new Error('Invalid pin.');
  let pinKey = null, pinData = null;
  pinsSnap.forEach((c) => {
    const v = c.val();
    if (v && String(v.pin || '').toUpperCase() === pinVal) {
      pinKey = c.key;
      pinData = v;
    }
  });
  if (!pinKey) throw new Error('This pin does not exist. Contact your school admin.');
  if (pinData.used) throw new Error('Pin already used.');
  if (pinData.studentId && pinData.studentId !== studentId) throw new Error('This pin is not assigned to you.');

  let sessionId = pinData.sessionId || null;
  if (!sessionId) {
    const ctxSnap = await db.ref(`context/${schoolId}`).once('value');
    const ctx = ctxSnap.exists() ? ctxSnap.val() : null;
    sessionId = ctx && ctx.sessionId;
  }
  if (!sessionId) throw new Error('This fee pin has no academic session and the school has no active session.');

  const [structSnap, feeSnap, enrollmentSnap] = await Promise.all([
    db.ref(`feeStructure/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentFees/${studentId}/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value')
  ]);
  const amount = Number(pinData.amount) || 0;
  if (amount <= 0) throw new Error('This fee pin has an invalid amount.');
  const struct = structSnap.exists() ? structSnap.val() : null;
  const feeRec = feeSnap.exists() ? feeSnap.val() : {};
  const classId = enrollmentSnap.exists() ? enrollmentSnap.val()?.classId : null;
  const totalDue = feeDue(await dueStructure(db, schoolId, sessionId, struct), classId, feeRec);
  const totalPaid = Number(feeRec.totalPaid || 0);
  const newTotalPaid = totalPaid + amount;
  const newBalance = Math.max(0, totalDue - newTotalPaid);
  const paymentId = genId('PAY');
  const now = Date.now();

  // Claim the pin atomically so two concurrent redemption requests cannot
  // both spend the same PIN.
  const claimRef = db.ref(`feePins/${schoolId}/${pinKey}`);
  const claim = await claimRef.transaction(current => {
    if (!current || current.used) return;
    return { ...current, used: true, usedBy: studentId, usedAt: now, paymentId };
  });
  if (!claim.committed) throw new Error('This pin has already been used.');

  const updates = {};
  updates[`studentFees/${studentId}/${schoolId}/${sessionId}/totalDue`] = totalDue;
  updates[`studentFees/${studentId}/${schoolId}/${sessionId}/totalPaid`] = newTotalPaid;
  updates[`studentFees/${studentId}/${schoolId}/${sessionId}/balance`] = newBalance;
  updates[`studentFees/${studentId}/${schoolId}/${sessionId}/status`] = newBalance <= 0 ? 'paid' : 'partial';
  updates[`studentFees/${studentId}/${schoolId}/${sessionId}/payments/${paymentId}`] = {
    pinId: pinKey, amount, paidAt: now, method, sessionId
  };
  try {
    await db.ref().update(updates);
  } catch (err) {
    // RTDB multi-location update is atomic. If it fails, release the PIN only
    // when it is still claimed by this exact redemption attempt.
    try {
      await claimRef.transaction(current => {
        if (!current || current.paymentId !== paymentId || current.usedBy !== studentId) return;
        const restored = { ...current };
        delete restored.used;
        delete restored.usedBy;
        delete restored.usedAt;
        delete restored.paymentId;
        return restored;
      });
    } catch (rollbackErr) {
      console.error('[redeemFeePin] pin rollback failed:', rollbackErr.message);
    }
    throw err;
  }

  if (newBalance <= 0) {
    try {
      const settingsService = require('./settings');
      await settingsService.clearDebtorReportIfPaid(studentId, schoolId, newBalance);
    } catch (e) { console.error('[redeemFeePin] clearDebtorReportIfPaid failed:', e.message); }
  }

  return { success: true, amountPaid: amount, totalPaid: newTotalPaid, balance: newBalance, paymentId, pinKey, sessionId };
}

/**
 * Shared Result PIN consumption + unlock (same rules as student-result check-result).
 */
/**
 * Redeem a result scratch PIN for a student.
 * `unlockedBy` is optional: { role: 'admin', id: '<admin email>' } when a school
 * admin does it on the student's behalf. Without it the student is recorded.
 */
async function redeemResultPin({ schoolId, studentId, pinCode, unlockedBy = null }) {
  const actorRole = unlockedBy && unlockedBy.role ? String(unlockedBy.role) : 'student';
  const actorId = unlockedBy && unlockedBy.id ? String(unlockedBy.id) : studentId;
  const pin = String(pinCode || '').trim().toUpperCase();
  if (!pin || pin.replace(/-/g, '').length < 8) {
    throw new Error('Please enter a valid scratch pin.');
  }

  const [stuSnap, enrollSnap] = await Promise.all([
    db.ref(`students/${studentId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value'),
  ]);
  if (!stuSnap.exists()) throw new Error('Student ID not found.');
  if (!enrollSnap.exists()) throw new Error('This student is not enrolled in this school.');

  const pinsSnap = await db.ref(`pins/${schoolId}`).once('value');
  if (!pinsSnap.exists()) throw new Error('This scratch pin does not exist.');

  let pinKey = null;
  let pinData = null;
  pinsSnap.forEach((c) => {
    const v = c.val();
    if (v && String(v.pin || '').toUpperCase() === pin) {
      pinKey = c.key;
      pinData = v;
    }
  });
  if (!pinKey) throw new Error('This scratch pin does not exist.');
  if (pinData.used) throw new Error('This pin has already been used.');

  // Result access is fee-gated. The PIN is deliberately NOT consumed when
  // the student has an outstanding balance, so the student can use the same
  // purchased PIN after clearing the debt. The PIN's own sessionId is the
  // authoritative fee period, matching the result it unlocks.
  const [feeStructSnap, feeSnap, enrollmentSnap] = await Promise.all([
    db.ref(`feeStructure/${schoolId}/${pinData.sessionId}`).once('value'),
    db.ref(`studentFees/${studentId}/${schoolId}/${pinData.sessionId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value')
  ]);
  const feeStruct = feeStructSnap.exists() ? (feeStructSnap.val() || {}) : {};
  const feeRecord = feeSnap.exists() ? (feeSnap.val() || {}) : {};
  const classId = enrollmentSnap.exists() ? enrollmentSnap.val()?.classId : null;
  const totalDue = feeDue(await dueStructure(db, schoolId, pinData.sessionId, feeStruct, pinData.termId), classId, feeRecord);
  const totalPaid = Number(feeRecord.totalPaid || 0) || 0;
  const outstanding = Math.max(0, totalDue - totalPaid);
  // School-controlled: the indebtedness restriction only applies when the
  // school has it switched ON (legacy schools default to ON, new schools OFF).
  const { indebtedRestriction } = await require('./schoolPolicies').getPolicies(schoolId);
  if (indebtedRestriction && outstanding > 0) {
    const amount = `₦${outstanding.toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
    const debtError = new Error(`INDEBTED: You are indebted to the school. Please clear your outstanding school fee of ${amount} before checking your result.`);
    debtError.code = 'INDEBTED';
    debtError.outstanding = outstanding;
    debtError.totalDue = totalDue;
    debtError.totalPaid = totalPaid;
    throw debtError;
  }

  const resSnap = await db.ref(`processedResults/${schoolId}`).once('value');
  if (!resSnap.exists()) throw new Error('No published results found yet.');

  let result = null;
  resSnap.forEach((c) => {
    const v = c.val();
    if (
      v.studentId === studentId &&
      v.sessionId === pinData.sessionId &&
      v.termId === pinData.termId &&
      v.status === 'published' &&
      !result
    ) {
      result = { key: c.key, ...v };
    }
  });
  if (!result) {
    throw new Error(
      'Your result for this session/term has not been published yet, or this pin is for a different term.'
    );
  }
  const currentPolicies = await require('./schoolPolicies').getPolicies(schoolId);
  if (!require('./resultAccess').requiresPinForResult(result, currentPolicies)) {
    throw new Error('This result was published with free access and does not require a scratch PIN.');
  }

  await db.ref(`pins/${schoolId}/${pinKey}`).update({
    used: true,
    usedBy: studentId,
    usedAt: Date.now(),
    redeemedBy: actorId,
    redeemedByRole: actorRole,
  });

  const unlockKey = `${pinData.sessionId}_${pinData.termId}`;
  const unlockedAt = Date.now();
  await db.ref(`studentResults/${studentId}/${unlockKey}`).set({
    schoolId,
    resultKey: result.key,
    sessionId: pinData.sessionId,
    termId: pinData.termId,
    viewedAt: unlockedAt,
    access: 'pin',
    pinRedeemedAt: unlockedAt,
  });

  // Flag the published result so admin lists can hide scores until unlocked.
  try {
    await db.ref(`processedResults/${schoolId}/${result.key}`).update({
      unlocked: true,
      unlockedAt,
      unlockedBy: actorId,
      unlockedByRole: actorRole,
      access: 'pin',
      pinRedeemedAt: unlockedAt,
    });
  } catch (e) {
    console.warn('[redeemResultPin] could not flag processedResult unlocked:', e.message);
  }

  return {
    success: true,
    pinKey,
    resultKey: result.key,
    sessionId: pinData.sessionId,
    termId: pinData.termId,
    result: { ...result, unlocked: true, unlockedAt, unlockedBy: actorId, unlockedByRole: actorRole },
  };
}

module.exports = {
  generateResultPins,
  generateFeePins,
  getResultPins,
  getFeePins,
  createResultPinRecord,
  redeemFeePin,
  redeemResultPin,
  genPin,
  genId,
};

