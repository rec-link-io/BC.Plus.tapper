'use strict';

/**
 * Billing Engine (Phase 5)
 * School-created charges independent of Fee PIN system.
 *
 * Path: billings/{schoolId}/{billingId}
 * Assignments index: billingAssignments/{studentId}/{billingId} = { schoolId, status }
 */

const { db } = require('../utils/firebase');
const { requireFields, validateAmount } = require('../utils/validators');
const walletEngine = require('./walletEngine');

function now() {
  return Date.now();
}

function genBillingId() {
  return `BIL-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

/**
 * Admin creates a bill.
 * target: { type: 'student'|'class'|'school', studentId?, classId? }
 */
async function createBilling(school, data, userEmail) {
  requireFields(data, ['title', 'amount', 'category']);
  const amount = validateAmount(data.amount);
  const schoolId = school.id;
  const billingId = genBillingId();

  const targetType = String(data.targetType || data.target?.type || 'student').toLowerCase();
  const record = {
    billingId,
    schoolId,
    title: String(data.title).trim().substring(0, 120),
    description: String(data.description || '').trim().substring(0, 500),
    amount,
    currency: 'NGN',
    category: String(data.category).trim().substring(0, 60),
    sessionId: data.sessionId || null,
    termId: data.termId || null,
    dueDate: data.dueDate || null,
    status: 'open',
    allowPartialPayment: !!data.allowPartialPayment,
    targetType,
    targetStudentId: data.studentId || data.target?.studentId || null,
    targetClassId: data.classId || data.target?.classId || null,
    amountPaid: 0,
    createdBy: userEmail || '',
    createdAt: now(),
    updatedAt: now(),
  };

  const updates = {};
  updates[`billings/${schoolId}/${billingId}`] = record;

  // Index for single student target
  if (targetType === 'student' && record.targetStudentId) {
    updates[`billingAssignments/${record.targetStudentId}/${billingId}`] = {
      schoolId,
      billingId,
      status: 'open',
      amount,
      amountPaid: 0,
      title: record.title,
      category: record.category,
      dueDate: record.dueDate,
      createdAt: record.createdAt,
    };
  }

  await db.ref().update(updates);
  return { success: true, billing: record };
}

async function listSchoolBillings(school, data = {}) {
  const snap = await db.ref(`billings/${school.id}`).once('value');
  if (!snap.exists()) return { billings: [] };
  let rows = Object.values(snap.val());
  if (data.status) {
    rows = rows.filter((b) => b.status === data.status);
  }
  rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { billings: rows };
}

async function listStudentBillings(studentId, schoolId) {
  const items = [];
  const seen = new Set();

  // 1) Explicit student assignments
  const assignSnap = await db.ref(`billingAssignments/${studentId}`).once('value');
  if (assignSnap.exists()) {
    const assigns = assignSnap.val();
    for (const billingId of Object.keys(assigns)) {
      const a = assigns[billingId];
      if (schoolId && a.schoolId !== schoolId) continue;
      seen.add(billingId);
      const full = await db.ref(`billings/${a.schoolId}/${billingId}`).once('value');
      if (full.exists()) {
        items.push({ ...full.val(), assignment: a });
      } else {
        items.push({ billingId, ...a });
      }
    }
  }

  // 2) Class-wide / school-wide bills (not pre-indexed per student)
  if (schoolId) {
    let studentClassId = null;
    const enrollSnap = await db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value');
    if (enrollSnap.exists()) {
      studentClassId = enrollSnap.val().classId || null;
    }

    const billsSnap = await db.ref(`billings/${schoolId}`).once('value');
    if (billsSnap.exists()) {
      billsSnap.forEach((c) => {
        const b = c.val();
        if (!b || seen.has(b.billingId || c.key)) return;
        if (b.status === 'cancelled' || b.status === 'paid') return;
        const t = String(b.targetType || '').toLowerCase();
        if (t === 'school') {
          items.push({ ...b, assignment: { schoolId, billingId: b.billingId || c.key, status: b.status } });
        } else if (t === 'class' && b.targetClassId && studentClassId && b.targetClassId === studentClassId) {
          items.push({ ...b, assignment: { schoolId, billingId: b.billingId || c.key, status: b.status } });
        }
      });
    }
  }

  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { billings: items };
}

/**
 * Pay bill from student wallet → credit school wallet + ledger both sides.
 * Does NOT use Fee PIN (separate from school-fee PIN flow).
 */
async function payBillingFromWallet({ studentId, schoolId, billingId, amount, actor, idempotencyKey }) {
  const billingSnap = await db.ref(`billings/${schoolId}/${billingId}`).once('value');
  if (!billingSnap.exists()) throw new Error('Billing not found.');
  const billing = billingSnap.val();

  if (billing.status === 'paid' || billing.status === 'cancelled') {
    throw new Error(`Billing is ${billing.status}.`);
  }

  // Per-student remaining for class/school bills; school-level amountPaid for student-targeted bills.
  const assignSnap = await db.ref(`billingAssignments/${studentId}/${billingId}`).once('value');
  const assignment = assignSnap.exists() ? assignSnap.val() : null;
  const isSharedTarget = ['class', 'school'].includes(String(billing.targetType || '').toLowerCase());

  let remaining;
  if (isSharedTarget && assignment) {
    remaining = Number(billing.amount) - Number(assignment.amountPaid || 0);
  } else if (isSharedTarget) {
    remaining = Number(billing.amount);
  } else {
    remaining = Number(billing.amount) - Number(billing.amountPaid || 0);
  }
  if (remaining <= 0) throw new Error('Billing already fully paid.');

  let payAmount = amount != null ? Number(amount) : remaining;
  if (!Number.isFinite(payAmount) || payAmount <= 0) throw new Error('Invalid payment amount.');
  if (payAmount > remaining) payAmount = remaining;
  if (!billing.allowPartialPayment && payAmount < remaining) {
    throw new Error('Partial payment is not allowed on this bill.');
  }

  // Optional idempotency — client may send a unique attempt key.
  const idemKey = String(idempotencyKey || '').trim().slice(0, 120);
  if (idemKey && idemKey.length >= 8) {
    const idemRef = db.ref(`billingPaymentIdempotency/${idemKey}`);
    const claim = await idemRef.transaction((cur) => {
      if (cur == null) {
        return {
          status: 'in_progress',
          studentId,
          schoolId,
          billingId,
          payAmount,
          startedAt: now(),
        };
      }
      return; // abort duplicate
    });
    if (!claim.committed) {
      const existing = (await idemRef.once('value')).val();
      if (existing && existing.status === 'completed' && existing.result) {
        return { ...existing.result, alreadyProcessed: true };
      }
      throw new Error('This bill payment is already being processed or was completed.');
    }
  }

  const refCode = `BILPAY-${billingId}-${Date.now().toString(36).toUpperCase()}`;

  await walletEngine.debitWallet({
    accountType: 'student',
    ownerId: studentId,
    amount: payAmount,
    category: 'billing_payment',
    description: `Pay bill: ${billing.title}`,
    reference: refCode,
    relatedEntity: billingId,
    actor: actor || studentId,
    source: 'billingEngine',
  });

  try {
    await walletEngine.creditWallet({
      accountType: 'school',
      ownerId: schoolId,
      amount: payAmount,
      category: 'billing_income',
      description: `Bill payment: ${billing.title} (${studentId})`,
      reference: refCode,
      relatedEntity: billingId,
      actor: actor || studentId,
      source: 'billingEngine',
    });
  } catch (err) {
    await walletEngine.creditWallet({
      accountType: 'student',
      ownerId: studentId,
      amount: payAmount,
      category: 'billing_payment_rollback',
      description: `Rollback bill payment: ${err.message}`,
      reference: refCode,
      relatedEntity: billingId,
      actor: 'system',
      source: 'billingEngine',
    });
    if (idemKey && idemKey.length >= 8) {
      await db.ref(`billingPaymentIdempotency/${idemKey}`).update({
        status: 'failed',
        error: err.message,
        failedAt: now(),
      });
    }
    throw err;
  }

  const studentPaid = Number((assignment && assignment.amountPaid) || 0) + payAmount;
  const studentStatus = studentPaid >= Number(billing.amount) ? 'paid' : 'partial';

  // For single-student bills, keep school-level counters in sync.
  // For class/school bills, track payments per student; bill stays open until cancelled by admin.
  const paymentId = `BP-${Date.now().toString(36).toUpperCase()}`;
  const updates = {};
  updates[`billings/${schoolId}/${billingId}/updatedAt`] = now();
  updates[`billings/${schoolId}/${billingId}/payments/${paymentId}`] = {
    paymentId,
    studentId,
    amount: payAmount,
    reference: refCode,
    paidAt: now(),
  };

  if (!isSharedTarget) {
    const newPaid = Number(billing.amountPaid || 0) + payAmount;
    const newStatus = newPaid >= Number(billing.amount) ? 'paid' : 'partial';
    updates[`billings/${schoolId}/${billingId}/amountPaid`] = newPaid;
    updates[`billings/${schoolId}/${billingId}/status`] = newStatus;
  }

  updates[`billingAssignments/${studentId}/${billingId}`] = {
    schoolId,
    billingId,
    status: studentStatus,
    amount: Number(billing.amount),
    amountPaid: studentPaid,
    title: billing.title,
    category: billing.category,
    dueDate: billing.dueDate || null,
    createdAt: (assignment && assignment.createdAt) || billing.createdAt || now(),
    updatedAt: now(),
  };

  await db.ref().update(updates);

  const result = {
    success: true,
    billingId,
    amountPaid: payAmount,
    totalPaid: studentPaid,
    status: studentStatus,
    reference: refCode,
  };

  if (idemKey && idemKey.length >= 8) {
    await db.ref(`billingPaymentIdempotency/${idemKey}`).set({
      status: 'completed',
      completedAt: now(),
      result,
    });
  }

  return result;
}

async function cancelBilling(school, data, userEmail) {
  requireFields(data, ['billingId']);
  const ref = db.ref(`billings/${school.id}/${data.billingId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Billing not found.');
  const b = snap.val();
  if (b.status === 'paid') throw new Error('Cannot cancel a paid billing.');
  await ref.update({ status: 'cancelled', updatedAt: now(), cancelledBy: userEmail || '' });
  if (b.targetStudentId) {
    await db.ref(`billingAssignments/${b.targetStudentId}/${data.billingId}/status`).set('cancelled');
  }
  return { success: true, billingId: data.billingId, status: 'cancelled' };
}

module.exports = {
  createBilling,
  listSchoolBillings,
  listStudentBillings,
  payBillingFromWallet,
  cancelBilling,
};
