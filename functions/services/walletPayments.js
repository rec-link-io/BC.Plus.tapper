'use strict';

/**
 * Wallet payment orchestration — existing Fee/Result PIN services only.
 * Hardened: atomic idempotency, full compensation, persistent recovery records.
 */

const { feeDue, classIdFor, dueStructure } = require('./feeDue');
const { db } = require('../utils/firebase');
const walletEngine = require('./walletEngine');
const pricing = require('./pricing');
const pinsService = require('./pins');
const partnersService = require('./partners');

function now() {
  return Date.now();
}

function genId(prefix) {
  return `${prefix}${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

/**
 * Atomically claim an idempotency key.
 * Returns { claimed: true } or { claimed: false, existing }.
 */
async function claimIdempotency(key, meta = {}) {
  const ref = db.ref(`walletPaymentIdempotency/${key}`);
  let existing = null;
  const result = await ref.transaction((current) => {
    if (current == null) {
      return {
        status: 'in_progress',
        startedAt: now(),
        ...meta,
      };
    }
    existing = current;
    // Never auto-reclaim in_progress — even if old. Prevents duplicate money movement.
    if (current.status === 'in_progress') {
      return; // abort
    }
    if (current.status === 'completed') {
      return; // abort — replay completed result
    }
    if (current.status === 'requires_reconciliation') {
      return; // abort — must be resolved by ops, not a second charge
    }
    // Only failed attempts with no money moved may be retried under same key
    if (current.status === 'failed' && current.moneyMoved !== true) {
      return {
        status: 'in_progress',
        startedAt: now(),
        retriedAt: now(),
        previousStatus: 'failed',
        ...meta,
      };
    }
    return; // abort
  });

  if (result.committed) {
    return { claimed: true, key };
  }
  const snap = await ref.once('value');
  return { claimed: false, existing: snap.val() || existing };
}

async function completeIdempotency(key, resultPayload) {
  await db.ref(`walletPaymentIdempotency/${key}`).set({
    status: 'completed',
    completedAt: now(),
    result: resultPayload,
  });
}

async function failIdempotency(key, errorMessage) {
  await db.ref(`walletPaymentIdempotency/${key}`).update({
    status: 'failed',
    error: String(errorMessage || '').slice(0, 500),
    failedAt: now(),
  }).catch(() => {});
}

/**
 * Persistent recovery record when compensation cannot fully complete.
 * Never silently lose track of partial financial state.
 */
async function createFinancialRecovery(payload) {
  const recoveryId = genId('REC');
  const record = {
    recoveryId,
    status: 'REQUIRES_RECONCILIATION',
    createdAt: now(),
    updatedAt: now(),
    ...payload,
  };
  await db.ref(`financialRecovery/${recoveryId}`).set(record);
  console.error('[FINANCIAL_RECOVERY]', recoveryId, payload.failedStep, payload.reference);
  return recoveryId;
}

async function safeWalletOp(label, fn, recoveryCtx) {
  try {
    await fn();
    return { ok: true };
  } catch (err) {
    console.error(`[walletPayments] ${label} failed:`, err.message);
    if (recoveryCtx) {
      recoveryCtx.failedCompensationSteps = recoveryCtx.failedCompensationSteps || [];
      recoveryCtx.failedCompensationSteps.push({ step: label, error: err.message, at: now() });
    }
    return { ok: false, error: err.message };
  }
}

// ── School fee ───────────────────────────────────────────────────────────────

async function paySchoolFeeFromWallet({ schoolId, studentId, amount, actor, idempotencyKey }) {
  if (!schoolId || !studentId) throw new Error('schoolId and studentId required.');

  // Idempotency key MUST identify a payment ATTEMPT (UUID from client).
  // Never derive solely from student + amount + session (blocks legitimate partial pays).
  const idemKey = String(idempotencyKey || '').trim().slice(0, 120);
  if (!idemKey || idemKey.length < 8) {
    throw new Error(
      'idempotencyKey is required (unique payment-attempt ID). Generate a new UUID for each payment the student intentionally starts.'
    );
  }

  const ctxSnap = await db.ref(`context/${schoolId}`).once('value');
  const ctx = ctxSnap.exists() ? ctxSnap.val() : null;
  if (!ctx || !ctx.sessionId) throw new Error('No active academic session set by your school.');
  const sessionId = ctx.sessionId;

  const enrollSnap = await db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value');
  if (!enrollSnap.exists()) throw new Error('Student is not enrolled in this school.');

  const [structSnap, feeSnap] = await Promise.all([
    db.ref(`feeStructure/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentFees/${studentId}/${schoolId}/${sessionId}`).once('value'),
  ]);
  const struct = structSnap.exists() ? structSnap.val() : null;
  const feeRec = feeSnap.exists() ? feeSnap.val() : {};
  const totalDue = feeDue(await dueStructure(db, schoolId, sessionId, struct), await classIdFor(db, studentId, enrollSnap.val()), feeRec);
  const totalPaid = Number(feeRec.totalPaid || 0);
  const balance = Math.max(0, totalDue - totalPaid);
  if (balance <= 0) throw new Error('No outstanding school fee balance.');

  let payAmount = amount != null ? Number(amount) : balance;
  if (!Number.isFinite(payAmount) || payAmount <= 0) throw new Error('Invalid payment amount.');
  if (payAmount > balance) payAmount = balance;

  const claim = await claimIdempotency(idemKey, {
    type: 'school_fee_wallet',
    schoolId,
    studentId,
    payAmount,
    sessionId,
  });

  if (!claim.claimed) {
    const ex = claim.existing || {};
    if (ex.status === 'completed' && ex.result) {
      return { ...ex.result, alreadyProcessed: true };
    }
    if (ex.status === 'requires_reconciliation') {
      throw new Error(
        'A previous attempt for this payment key needs reconciliation. Use a new payment attempt ID or contact support.'
      );
    }
    if (ex.status === 'in_progress') {
      const age = now() - (ex.startedAt || 0);
      if (age > 120000) {
        // Do NOT reclaim / re-run money. Mark for ops if still stuck.
        await db.ref(`walletPaymentIdempotency/${idemKey}`).update({
          status: 'requires_reconciliation',
          reason: 'in_progress_timeout_no_auto_reclaim',
          updatedAt: now(),
        });
        await createFinancialRecovery({
          type: 'school_fee_wallet',
          failedStep: 'in_progress_timeout',
          reference: ex.reference || idemKey,
          schoolId,
          studentId,
          amount: payAmount,
          originalError: 'Payment lock still in_progress after 120s; auto-reclaim disabled',
        });
        throw new Error(
          'This payment appears stuck and was marked for reconciliation. Start a new payment with a new attempt ID, or contact support.'
        );
      }
      throw new Error('This payment is already being processed. Please wait a moment and refresh.');
    }
    throw new Error('This payment cannot be retried under the same attempt ID.');
  }

  const compensation = {
    pinCode: null,
    pinPrice: 0,
    studentDebited: 0,
    schoolCredited: 0,
    reference: null,
    moneyMoved: false,
    failedCompensationSteps: [],
  };

  try {
    const studentBal = await walletEngine.getWalletBalance('student', studentId);
    if (studentBal.balance < payAmount) {
      throw new Error('Insufficient student wallet balance.');
    }

    const pinPrice = (await pricing.getPinPrice()).pricePerPin;
    compensation.pinPrice = pinPrice;
    const schoolBal = await walletEngine.getWalletBalance('school', schoolId);
    if (schoolBal.balance < pinPrice) {
      throw new Error(
        `School wallet needs at least ₦${pinPrice.toLocaleString()} (Fee PIN platform cost) before this payment can complete.`
      );
    }

    const reference = genId('WFE');
    compensation.reference = reference;
    await db.ref(`walletPaymentIdempotency/${idemKey}`).update({ reference });

    // 1) Existing Fee PIN generation
    const pinResult = await pinsService.generateFeePins(
      { id: schoolId },
      { studentId, sessionId, amount: payAmount, note: 'Wallet school-fee payment' },
      actor || studentId
    );
    compensation.pinCode = pinResult.pin;

    // 2) Student → School (if this fails, clean up unused PIN)
    try {
      await walletEngine.debitWallet({
        accountType: 'student',
        ownerId: studentId,
        amount: payAmount,
        category: 'school_fee_payment',
        description: `School fee payment (${sessionId})`,
        reference,
        actor: actor || studentId,
        source: 'walletPayments',
      });
      compensation.studentDebited = payAmount;
      compensation.moneyMoved = true;

      await walletEngine.creditWallet({
        accountType: 'school',
        ownerId: schoolId,
        amount: payAmount,
        category: 'school_fee_income',
        description: `School fee from ${studentId}`,
        reference,
        actor: actor || studentId,
        source: 'walletPayments',
      });
      compensation.schoolCredited = payAmount;
    } catch (walletErr) {
      // PIN generated but money failed — refund pin cost + remove orphan pin
      await cleanupOrphanFeePin(compensation, schoolId, walletErr);
      if (compensation.studentDebited > 0 && compensation.schoolCredited === 0) {
        // debit succeeded, credit failed — refund student
        await safeWalletOp(
          'refund_student_after_credit_fail',
          () =>
            walletEngine.creditWallet({
              accountType: 'student',
              ownerId: studentId,
              amount: compensation.studentDebited,
              category: 'school_fee_payment_rollback',
              description: `Rollback after school credit failed: ${walletErr.message}`,
              reference,
              actor: 'system',
              source: 'walletPayments',
            }),
          compensation
        );
      }
      if (compensation.failedCompensationSteps.length) {
        await createFinancialRecovery({
          type: 'school_fee_wallet',
          failedStep: 'wallet_movement_after_pin',
          reference,
          schoolId,
          studentId,
          amount: payAmount,
          compensation,
          originalError: walletErr.message,
        });
        await db.ref(`walletPaymentIdempotency/${idemKey}`).update({
          status: 'requires_reconciliation',
          moneyMoved: compensation.moneyMoved,
          failedAt: now(),
        });
      }
      throw walletErr;
    }

    await db.ref(`walletPaymentIdempotency/${idemKey}`).update({ moneyMoved: true });

    // 3) Shared Fee PIN redemption
    let redeemed;
    try {
      redeemed = await pinsService.redeemFeePin({
        schoolId,
        studentId,
        pinCode: pinResult.pin,
        method: 'wallet',
      });
    } catch (redeemErr) {
      await compensateSchoolFeePayment(compensation, schoolId, studentId, redeemErr);
      if (compensation.failedCompensationSteps.length) {
        await createFinancialRecovery({
          type: 'school_fee_wallet',
          failedStep: 'redeemFeePin_then_compensation',
          reference,
          schoolId,
          studentId,
          amount: payAmount,
          pinCode: compensation.pinCode,
          pinPrice,
          compensation,
          originalError: redeemErr.message,
        });
        await db.ref(`walletPaymentIdempotency/${idemKey}`).update({
          status: 'requires_reconciliation',
          moneyMoved: true,
          failedAt: now(),
        });
      }
      throw new Error(
        `Payment could not be completed (fee record update failed): ${redeemErr.message}. ` +
          (compensation.failedCompensationSteps.length
            ? 'Some reversals need reconciliation.'
            : 'Wallet movements were reversed.')
      );
    }

    const result = {
      success: true,
      amountPaid: redeemed.amountPaid,
      totalPaid: redeemed.totalPaid,
      balance: redeemed.balance,
      reference,
      pinCost: pinPrice,
      message: 'School fee paid from wallet (existing Fee PIN flow).',
    };

    await completeIdempotency(idemKey, result);
    return result;
  } catch (err) {
    const snap = await db.ref(`walletPaymentIdempotency/${idemKey}`).once('value');
    const cur = snap.val() || {};
    if (cur.status !== 'requires_reconciliation' && cur.status !== 'completed') {
      await failIdempotency(idemKey, err.message);
      if (compensation.moneyMoved) {
        await db.ref(`walletPaymentIdempotency/${idemKey}`).update({ moneyMoved: true });
      }
    }
    throw err;
  }
}

/** PIN was generated but wallet steps failed — refund pin economics + delete orphan pin. */
async function cleanupOrphanFeePin(compensation, schoolId, causeErr) {
  const { pinCode, pinPrice, reference } = compensation;
  const ref = reference || genId('WFE-ORPHAN');

  if (pinPrice > 0) {
    await safeWalletOp(
      'refund_orphan_pin_cost',
      () =>
        walletEngine.creditWallet({
          accountType: 'school',
          ownerId: schoolId,
          amount: pinPrice,
          category: 'fee_pin_refund',
          description: `Refund pin cost (wallet step failed): ${causeErr.message}`,
          reference: ref,
          actor: 'system',
          source: 'walletPayments',
        }),
      compensation
    );
  }

  if (pinCode) {
    try {
      const pinsSnap = await db.ref(`feePins/${schoolId}`).once('value');
      const updates = {};
      pinsSnap.forEach((c) => {
        const v = c.val();
        if (v && String(v.pin || '').toUpperCase() === String(pinCode).toUpperCase() && !v.used) {
          updates[`feePins/${schoolId}/${c.key}`] = null;
        }
      });
      if (Object.keys(updates).length) await db.ref().update(updates);
    } catch (e) {
      compensation.failedCompensationSteps.push({
        step: 'remove_orphan_fee_pin',
        error: e.message,
        at: now(),
      });
    }
  }
}

async function compensateSchoolFeePayment(compensation, schoolId, studentId, causeErr) {
  const { pinCode, pinPrice, studentDebited, schoolCredited, reference } = compensation;
  const ref = reference || genId('WFE-RB');

  if (schoolCredited > 0) {
    await safeWalletOp(
      'reverse_school_fee_income',
      () =>
        walletEngine.debitWallet({
          accountType: 'school',
          ownerId: schoolId,
          amount: schoolCredited,
          category: 'school_fee_income_reversal',
          description: `Rollback fee income: ${causeErr.message}`,
          reference: ref,
          actor: 'system',
          source: 'walletPayments',
        }),
      compensation
    );
  }

  if (studentDebited > 0) {
    await safeWalletOp(
      'refund_student',
      () =>
        walletEngine.creditWallet({
          accountType: 'student',
          ownerId: studentId,
          amount: studentDebited,
          category: 'school_fee_payment_rollback',
          description: `Rollback fee payment: ${causeErr.message}`,
          reference: ref,
          actor: 'system',
          source: 'walletPayments',
        }),
      compensation
    );
  }

  if (pinPrice > 0) {
    await safeWalletOp(
      'refund_pin_cost',
      () =>
        walletEngine.creditWallet({
          accountType: 'school',
          ownerId: schoolId,
          amount: pinPrice,
          category: 'fee_pin_refund',
          description: `Refund pin cost after failed wallet fee: ${causeErr.message}`,
          reference: ref,
          actor: 'system',
          source: 'walletPayments',
        }),
      compensation
    );
  }

  if (pinCode) {
    try {
      const pinsSnap = await db.ref(`feePins/${schoolId}`).once('value');
      const updates = {};
      pinsSnap.forEach((c) => {
        const v = c.val();
        if (v && String(v.pin || '').toUpperCase() === String(pinCode).toUpperCase() && !v.used) {
          updates[`feePins/${schoolId}/${c.key}`] = null;
        }
      });
      if (Object.keys(updates).length) await db.ref().update(updates);
    } catch (e) {
      compensation.failedCompensationSteps.push({
        step: 'remove_unused_pin',
        error: e.message,
        at: now(),
      });
    }
  }
}

// ── Result PIN ───────────────────────────────────────────────────────────────

async function purchaseResultAccessFromWallet({
  schoolId,
  studentId,
  sessionId,
  termId,
  actor,
  idempotencyKey,
}) {
  if (!schoolId || !studentId || !sessionId || !termId) {
    throw new Error('schoolId, studentId, sessionId and termId are required.');
  }

  const unlockKey = `${sessionId}_${termId}`;
  const existingUnlock = await db.ref(`studentResults/${studentId}/${unlockKey}`).once('value');
  if (existingUnlock.exists()) {
    return {
      success: true,
      alreadyUnlocked: true,
      resultKey: existingUnlock.val().resultKey,
      message: 'Result already unlocked.',
    };
  }

  const enrollSnap = await db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value');
  if (!enrollSnap.exists()) throw new Error('Student is not enrolled in this school.');

  const resSnap = await db.ref(`processedResults/${schoolId}`).once('value');
  if (!resSnap.exists()) throw new Error('No published results found.');
  let targetResult = null;
  resSnap.forEach((c) => {
    const v = c.val();
    if (!targetResult && v.studentId === studentId && v.sessionId === sessionId &&
        v.termId === termId && v.status === 'published') targetResult = { key: c.key, ...v };
  });
  if (!targetResult) throw new Error('No published result for this session/term.');

  // Wallet purchases are only needed when THIS published result captured
  // PIN-required mode. The live admin switch is irrelevant to old terms.
  const resultAccess = require('./resultAccess');
  const policies = await require('./schoolPolicies').getPolicies(schoolId);
  if (!resultAccess.requiresPinForResult(targetResult, policies)) {
    const free = await resultAccess.getFreeResult({ schoolId, studentId, resultKey: targetResult.key });
    return { success: true, free: true, charged: 0, amountCharged: 0,
      resultKey: free.resultKey, message: 'This result was published with free access — no payment was taken.' };
  }

  // Platform generation fee (Super Admin) vs school selling price (school setting).
  // Student pays ONLY the school selling price — never generation + selling stacked.
  const platformGenFee = (await pricing.getPinPrice()).pricePerPin;
  const sellingPrice = await getSchoolResultSellingPrice(schoolId, platformGenFee);
  if (sellingPrice < platformGenFee) {
    throw new Error(
      `School Result PIN selling price (₦${sellingPrice.toLocaleString()}) cannot be below platform generation fee (₦${platformGenFee.toLocaleString()}).`
    );
  }
  const schoolMargin = sellingPrice - platformGenFee;

  // Prefer client attempt ID; if absent, generate unique server attempt (never reuse student+session+term alone)
  const idemKey = String(
    idempotencyKey || genId(`rpin-${schoolId}-${studentId}`)
  ).slice(0, 120);

  const claim = await claimIdempotency(idemKey, {
    type: 'result_pin_wallet',
    schoolId,
    studentId,
    sessionId,
    termId,
  });
  if (!claim.claimed) {
    const ex = claim.existing || {};
    if (ex.status === 'completed' && ex.result) {
      return { ...ex.result, alreadyProcessed: true };
    }
    throw new Error('This result purchase is already being processed. Please wait.');
  }

  const compensation = {
    studentDebited: 0,
    platformCredited: 0,
    schoolCredited: 0,
    pinCode: null,
    pinId: null,
    reference: null,
    failedCompensationSteps: [],
  };

  try {
    const reference = genId('WRP');
    compensation.reference = reference;

    // Student pays school selling price only
    await walletEngine.debitWallet({
      accountType: 'student',
      ownerId: studentId,
      amount: sellingPrice,
      category: 'result_pin_purchase',
      description: `Result access ${sessionId}/${termId} (sell ₦${sellingPrice})`,
      reference,
      actor: actor || studentId,
      source: 'walletPayments',
    });
    compensation.studentDebited = sellingPrice;

    // Platform generation revenue
    await walletEngine.creditWallet({
      accountType: 'platform',
      ownerId: 'PLATFORM',
      amount: platformGenFee,
      category: 'result_pin_revenue',
      description: `Result PIN generation fee ${schoolId} ${studentId}`,
      reference,
      actor: 'system',
      source: 'walletPayments',
    });
    compensation.platformCredited = platformGenFee;

    // School margin (selling price − platform generation fee)
    if (schoolMargin > 0) {
      await walletEngine.creditWallet({
        accountType: 'school',
        ownerId: schoolId,
        amount: schoolMargin,
        category: 'result_pin_margin',
        description: `Result PIN margin ${studentId} ${sessionId}/${termId}`,
        reference,
        actor: actor || studentId,
        source: 'walletPayments',
      });
      compensation.schoolCredited = schoolMargin;
    }

    let created;
    try {
      // Existing Result PIN record (no second school debit — economics settled above)
      created = await pinsService.createResultPinRecord(
        { id: schoolId },
        { sessionId, termId, source: 'wallet' }
      );
      compensation.pinCode = created.pin;
      compensation.pinId = created.pinId;
    } catch (createErr) {
      await compensateResultPinPurchase(compensation, schoolId, studentId, createErr);
      if (compensation.failedCompensationSteps.length) {
        await createFinancialRecovery({
          type: 'result_pin_wallet',
          failedStep: 'createResultPinRecord_then_compensation',
          reference,
          schoolId,
          studentId,
          sessionId,
          termId,
          amount: sellingPrice,
          compensation,
          originalError: createErr.message,
        });
      }
      throw createErr;
    }

    let redeemed;
    try {
      redeemed = await pinsService.redeemResultPin({
        schoolId,
        studentId,
        pinCode: created.pin,
      });
    } catch (redeemErr) {
      await compensateResultPinPurchase(compensation, schoolId, studentId, redeemErr);
      if (compensation.failedCompensationSteps.length) {
        await createFinancialRecovery({
          type: 'result_pin_wallet',
          failedStep: 'redeemResultPin_then_compensation',
          reference,
          schoolId,
          studentId,
          sessionId,
          termId,
          amount: sellingPrice,
          pinCode: compensation.pinCode,
          pinId: compensation.pinId,
          compensation,
          originalError: redeemErr.message,
        });
      }
      throw new Error(
        `Result unlock failed after payment: ${redeemErr.message}. ` +
          (compensation.failedCompensationSteps.length
            ? 'Reconciliation required.'
            : 'Wallet movement was reversed.')
      );
    }

    // Partner commission from PLATFORM generation fee only (not school margin).
    // Payment + result unlock MUST remain successful even if commission write fails.
    // On failure: durable commissionRecovery for same-reference retry (no second ref).
    const commissionReference = `COMM-${reference}`;
    let commissionStatus = 'written';
    let commissionRecoveryId = null;
    try {
      const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
      const schoolRec = schoolSnap.exists()
        ? { id: schoolId, ...schoolSnap.val() }
        : { id: schoolId };
      const commResult = await partnersService.writeCommission(schoolRec, 1, 'result', {
        reference: commissionReference,
        pinPrice: platformGenFee,
      });
      if (commResult && commResult.alreadyProcessed) {
        commissionStatus = 'already_processed';
      } else if (commResult && commResult.written === false) {
        commissionStatus = commResult.reason || 'skipped';
      }
    } catch (commErr) {
      console.error('[walletPayments] Result PIN commission failed — queuing recovery:', commErr.message);
      commissionStatus = 'recovery_pending';
      try {
        const recovery = await createCommissionRecovery({
          commissionReference,
          schoolId,
          pinType: 'result',
          platformGenerationFee: platformGenFee,
          paymentReference: reference,
          studentId,
          sessionId,
          termId,
          originalError: commErr.message,
        });
        commissionRecoveryId = recovery.recoveryId;
      } catch (recErr) {
        console.error('[walletPayments] commissionRecovery write failed:', recErr.message);
      }
    }

    const result = {
      success: true,
      alreadyUnlocked: false,
      resultKey: redeemed.resultKey,
      amountCharged: sellingPrice,
      platformGenerationFee: platformGenFee,
      schoolMargin,
      reference,
      commissionReference,
      commissionStatus,
      commissionRecoveryId,
      message: 'Result unlocked via existing Result PIN flow.',
    };
    await completeIdempotency(idemKey, result);
    return result;
  } catch (err) {
    await failIdempotency(idemKey, err.message);
    throw err;
  }
}

/**
 * School Result PIN selling price (what the student pays).
 * Path: schoolSettings/{schoolId}/resultPinSellingPrice
 * Must be >= platform generation fee. Defaults to platform fee (zero school margin).
 */
async function getSchoolResultSellingPrice(schoolId, platformGenFee) {
  const snap = await db.ref(`schoolSettings/${schoolId}/resultPinSellingPrice`).once('value');
  if (snap.exists()) {
    const n = Number(snap.val());
    if (Number.isFinite(n) && n > 0) return n;
  }
  return Number(platformGenFee) || 850;
}

async function setSchoolResultSellingPrice(schoolId, sellingPrice, actor) {
  const platformGenFee = (await pricing.getPinPrice()).pricePerPin;
  const price = Number(sellingPrice);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error('Result PIN selling price must be a positive number.');
  }
  if (price < platformGenFee) {
    throw new Error(
      `Selling price cannot be below platform generation fee (₦${platformGenFee.toLocaleString()}).`
    );
  }
  await db.ref(`schoolSettings/${schoolId}/resultPinSellingPrice`).set(price);
  await db.ref(`schoolSettings/${schoolId}/resultPinSellingPriceUpdatedAt`).set(now());
  await db.ref(`schoolSettings/${schoolId}/resultPinSellingPriceUpdatedBy`).set(actor || '');
  return {
    success: true,
    resultPinSellingPrice: price,
    platformGenerationFee: platformGenFee,
    schoolMargin: price - platformGenFee,
  };
}

async function compensateResultPinPurchase(compensation, schoolId, studentId, causeErr) {
  const { studentDebited, platformCredited, schoolCredited, pinId, reference } = compensation;
  const ref = reference || genId('WRP-RB');

  if (schoolCredited > 0) {
    await safeWalletOp(
      'reverse_school_margin',
      () =>
        walletEngine.debitWallet({
          accountType: 'school',
          ownerId: schoolId,
          amount: schoolCredited,
          category: 'result_pin_margin_reversal',
          description: `Rollback school margin: ${causeErr.message}`,
          reference: ref,
          actor: 'system',
          source: 'walletPayments',
        }),
      compensation
    );
  }

  if (platformCredited > 0) {
    await safeWalletOp(
      'reverse_platform_revenue',
      () =>
        walletEngine.debitWallet({
          accountType: 'platform',
          ownerId: 'PLATFORM',
          amount: platformCredited,
          category: 'result_pin_revenue_reversal',
          description: `Rollback platform revenue: ${causeErr.message}`,
          reference: ref,
          actor: 'system',
          source: 'walletPayments',
        }),
      compensation
    );
  }

  if (studentDebited > 0) {
    await safeWalletOp(
      'refund_student_result',
      () =>
        walletEngine.creditWallet({
          accountType: 'student',
          ownerId: studentId,
          amount: studentDebited,
          category: 'result_pin_purchase_rollback',
          description: `Rollback result purchase: ${causeErr.message}`,
          reference: ref,
          actor: 'system',
          source: 'walletPayments',
        }),
      compensation
    );
  }

  if (pinId) {
    try {
      const pinSnap = await db.ref(`pins/${schoolId}/${pinId}`).once('value');
      if (pinSnap.exists() && !pinSnap.val().used) {
        await db.ref(`pins/${schoolId}/${pinId}`).remove();
      }
    } catch (e) {
      compensation.failedCompensationSteps.push({
        step: 'remove_unused_result_pin',
        error: e.message,
        at: now(),
      });
    }
  }
}

// ── Helpers for UI ───────────────────────────────────────────────────────────

async function listEligibleResults({ schoolId, studentId }) {
  if (!schoolId || !studentId) throw new Error('schoolId and studentId required.');
  const resSnap = await db.ref(`processedResults/${schoolId}`).once('value');
  if (!resSnap.exists()) return { results: [], resultPinSellingPrice: null };
  const unlockedSnap = await db.ref(`studentResults/${studentId}`).once('value');
  const unlocked = unlockedSnap.exists() ? unlockedSnap.val() : {};
  const platformGenFee = (await pricing.getPinPrice()).pricePerPin;
  const sellingPrice = await getSchoolResultSellingPrice(schoolId, platformGenFee);
  const policies = await require('./schoolPolicies').getPolicies(schoolId);
  const resultAccess = require('./resultAccess');
  const results = [];
  resSnap.forEach((c) => {
    const v = c.val();
    if (v.studentId !== studentId || v.status !== 'published') return;
    if (!resultAccess.requiresPinForResult(v, policies)) return;
    const key = `${v.sessionId}_${v.termId}`;
    const marker = unlocked[key] || {};
    const isUnlocked = String(marker.resultKey || '') === String(c.key) ||
      (v.access === 'pin' && Number(v.pinRedeemedAt || 0) > 0);
    if (isUnlocked) return;
    results.push({
      resultKey: c.key,
      sessionId: v.sessionId,
      termId: v.termId,
      classId: v.classId || null,
      resultPinSellingPrice: sellingPrice,
      platformGenerationFee: platformGenFee,
    });
  });
  return {
    results,
    resultPinSellingPrice: sellingPrice,
    platformGenerationFee: platformGenFee,
    schoolMargin: Math.max(0, sellingPrice - platformGenFee),
  };
}

async function getOutstandingFee({ schoolId, studentId }) {
  if (!schoolId || !studentId) throw new Error('schoolId and studentId required.');
  const ctxSnap = await db.ref(`context/${schoolId}`).once('value');
  const ctx = ctxSnap.exists() ? ctxSnap.val() : null;
  if (!ctx || !ctx.sessionId) return { hasOutstanding: false, balance: 0 };
  const sessionId = ctx.sessionId;
  const [structSnap, feeSnap, enrollSnap] = await Promise.all([
    db.ref(`feeStructure/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentFees/${studentId}/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value'),
  ]);
  const struct = structSnap.exists() ? structSnap.val() : null;
  const feeRec = feeSnap.exists() ? feeSnap.val() : {};
  const totalDue = feeDue(await dueStructure(db, schoolId, sessionId, struct), await classIdFor(db, studentId, enrollSnap.val()), feeRec);
  const totalPaid = Number(feeRec.totalPaid || 0);
  const balance = Math.max(0, totalDue - totalPaid);
  return { hasOutstanding: balance > 0, balance, totalDue, totalPaid, sessionId };
}


/**
 * Durable commission recovery when partner commission fails AFTER a successful
 * Result PIN (or other) payment. Does NOT reverse student payment or unlock.
 * Retries MUST reuse the same commissionReference so commissionIdempotency wins.
 */
async function createCommissionRecovery({
  commissionReference,
  schoolId,
  pinType,
  platformGenerationFee,
  paymentReference,
  studentId,
  sessionId,
  termId,
  originalError,
}) {
  const fee = Number(platformGenerationFee) || 0;
  const recoveryId = genId('CREC');

  let marketerId = null;
  let uplineId = null;

  try {
    const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
    if (schoolSnap.exists()) {
      marketerId = schoolSnap.val().marketerId || null;
    }

    if (marketerId) {
      const partnerSnap = await db.ref(`partners/${marketerId}`).once('value');
      if (partnerSnap.exists()) {
        uplineId = partnerSnap.val().uplineId || null;
      }
    }
  } catch (resolveErr) {
    console.error(
      '[walletPayments] Unable to resolve commission referral chain:',
      resolveErr.message
    );
  }

  const expectedDirect = marketerId ? Math.round(fee * 0.30) : 0;
  const expectedNetwork = uplineId ? Math.round(fee * 0.20) : 0;

  const record = {
    recoveryId,
    status: 'PENDING',

    commissionReference: String(commissionReference || '').trim(),
    schoolId,
    marketerId,
    partnerId: marketerId,
    uplineId,

    pinType: pinType || 'result',
    platformGenerationFee: fee,

    expectedDirectCommission: expectedDirect,
    expectedNetworkCommission: expectedNetwork,
    expectedPlatformRetained:
      fee - expectedDirect - expectedNetwork,

    paymentReference: paymentReference || null,
    studentId: studentId || null,
    sessionId: sessionId || null,
    termId: termId || null,

    originalError: String(originalError || '').slice(0, 400),
    lastError: String(originalError || '').slice(0, 400),
    retryCount: 0,

    createdAt: now(),
    updatedAt: now(),
  };

  if (!record.commissionReference) {
    throw new Error('commissionReference is required for recovery.');
  }

  await db.ref(`commissionRecovery/${recoveryId}`).set(record);
  return record;
}

/**
 * Retry a PENDING commission recovery using the SAME commission reference.
 *
 * No student refund is performed here. The original payment and result unlock
 * are already successful. commissionIdempotency/{reference} remains the
 * authority preventing a second commission.
 */
async function retryCommissionRecovery(recoveryId) {
  if (!recoveryId) throw new Error('recoveryId required.');

  const ref = db.ref(`commissionRecovery/${recoveryId}`);
  const snap = await ref.once('value');

  if (!snap.exists()) {
    throw new Error('Commission recovery record not found.');
  }

  const rec = snap.val();

  if (rec.status === 'COMPLETED') {
    return {
      success: true,
      alreadyCompleted: true,
      recoveryId,
      result: rec.result || null,
    };
  }

  if (rec.status !== 'PENDING') {
    throw new Error(
      `Recovery status is ${rec.status}; only PENDING can be retried.`
    );
  }

  const commissionReference = String(
    rec.commissionReference || ''
  ).trim();

  if (!commissionReference) {
    throw new Error('Recovery record missing commissionReference.');
  }

  const schoolSnap = await db
    .ref(`schools/${rec.schoolId}`)
    .once('value');

  const schoolRec = schoolSnap.exists()
    ? { id: rec.schoolId, ...schoolSnap.val() }
    : { id: rec.schoolId };

  const nextRetryCount = Number(rec.retryCount || 0) + 1;

  try {
    const result = await partnersService.writeCommission(
      schoolRec,
      1,
      rec.pinType || 'result',
      {
        reference: commissionReference,
        pinPrice: Number(rec.platformGenerationFee) || undefined,
      }
    );

    // A successful idempotent replay is safe to close.
    if (result && result.alreadyProcessed) {
      await ref.update({
        status: 'COMPLETED',
        completedAt: now(),
        updatedAt: now(),
        retryCount: nextRetryCount,
        result: result.result || null,
        lastError: null,
      });

      return {
        success: true,
        recoveryId,
        alreadyProcessed: true,
        result: result.result || null,
      };
    }

    // A recovery must never be marked completed merely because the service
    // returned a non-throwing "skipped/in-progress" result.
    if (!result || result.written !== true) {
      const reason = String(
        result?.reason || 'Commission was not written.'
      );

      await ref.update({
        status: 'PENDING',
        retryCount: nextRetryCount,
        lastError: reason,
        updatedAt: now(),
      });

      throw new Error(reason);
    }

    await ref.update({
      status: 'COMPLETED',
      completedAt: now(),
      updatedAt: now(),
      retryCount: nextRetryCount,
      result,
      lastError: null,
    });

    return {
      success: true,
      recoveryId,
      result,
    };
  } catch (err) {
    // Preserve PENDING so Super Admin can safely retry the SAME reference.
    await ref.update({
      status: 'PENDING',
      retryCount: nextRetryCount,
      lastError: String(err.message || err).slice(0, 400),
      updatedAt: now(),
    }).catch(() => {});

    throw err;
  }
}

async function listCommissionRecoveries(filters = {}) {
  const snap = await db.ref('commissionRecovery').once('value');

  if (!snap.exists()) {
    return { recoveries: [] };
  }

  let rows = Object.values(snap.val());

  if (filters.status) {
    rows = rows.filter((r) => r.status === filters.status);
  }

  if (filters.schoolId) {
    rows = rows.filter((r) => r.schoolId === filters.schoolId);
  }

  if (filters.marketerId) {
    rows = rows.filter(
      (r) =>
        r.marketerId === filters.marketerId ||
        r.partnerId === filters.marketerId
    );
  }

  rows.sort(
    (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
  );

  return { recoveries: rows };
}


module.exports = {
  paySchoolFeeFromWallet,
  purchaseResultAccessFromWallet,
  listEligibleResults,
  getOutstandingFee,
  getSchoolResultSellingPrice,
  setSchoolResultSellingPrice,
  createCommissionRecovery,
  retryCommissionRecovery,
  listCommissionRecoveries,
  claimIdempotency,
  createFinancialRecovery,
};
