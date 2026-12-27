'use strict';

const { db } = require('../utils/firebase');
const { logAudit } = require('./audit');
const { sanitizeString } = require('../utils/validators');
const ledgerService = require('./ledger');

function assertBursar(actor) {
  if (!actor || actor.officeType !== 'bursar') throw new Error('Only the Bursar can access purchase payment records.');
}

async function listObligations(school, actor) {
  assertBursar(actor);
  const snap = await db.ref(`approvalRequests/${school.id}`).once('value');
  const rows = [];
  if (snap.exists()) snap.forEach(c => {
    const r = c.val() || {};
    if (r.type === 'purchase_request' && r.status === 'approved') {
      const p = r.purchase || {};
      const amount = Number(p.approvedAmount || p.estimatedAmount || 0);
      const paid = Number(p.totalPaid || 0);
      rows.push({ id: c.key, title: r.title || 'Purchase request', detail: r.detail || '', requestedBy: r.requestedBy || {}, approvedAt: r.decidedAt || 0, supplier: p.supplier || '', quantity: Number(p.quantity || 0), estimatedAmount: amount, totalPaid: paid, balance: Math.max(0, amount - paid), paymentStatus: paid >= amount && amount > 0 ? 'paid' : paid > 0 ? 'partially_paid' : 'pending_payment', purchase: p });
    }
  });
  rows.sort((a,b) => Number(b.approvedAt)-Number(a.approvedAt));
  return { success: true, obligations: rows };
}

async function recordPayment(school, actor, data = {}) {
  assertBursar(actor);
  const id = sanitizeString(data.requestId || '', 100);
  const amount = Number(data.amount);
  const reference = sanitizeString(data.paymentReference || '', 100).trim();
  const method = sanitizeString(data.paymentMethod || '', 40).trim();
  const date = sanitizeString(data.paymentDate || '', 20).trim();
  const note = sanitizeString(data.note || '', 300);
  if (!id || !Number.isFinite(amount) || amount <= 0 || !reference || !method || !date) throw new Error('Enter the payment amount, reference, method and date.');
  const ref = db.ref(`approvalRequests/${school.id}/${id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Purchase request not found.');
  const row = snap.val() || {};
  if (row.type !== 'purchase_request' || row.status !== 'approved') throw new Error('Only approved purchase requests can be paid.');
  const purchase = row.purchase || {};
  const approvedAmount = Number(purchase.approvedAmount || purchase.estimatedAmount || 0);
  if (!(approvedAmount > 0)) throw new Error('This approved request has no valid approved amount. Return it to the approving office to correct the amount.');
  const alreadyPaid = Number(purchase.totalPaid || 0);
  const outstanding = approvedAmount - alreadyPaid;
  if (outstanding <= 0.009) throw new Error('This purchase has already been paid in full.');
  if (amount > outstanding + 0.009) throw new Error(`Payment exceeds the outstanding balance of ₦${outstanding.toLocaleString('en-NG')}.`);
  const safeRef = reference.toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  const refLock = db.ref(`purchasePaymentReferences/${school.id}/${safeRef}`);
  const lock = await refLock.transaction(current => current ? undefined : { requestId: id, createdAt: Date.now() });
  if (!lock.committed) throw new Error('This payment reference has already been used.');
  const paymentId = db.ref(`purchasePayments/${school.id}`).push().key;
  const now = Date.now();
  let paymentRow;
  let committedToRequest = false;
  let ledgerEntry;
  try {
    const tx = await ref.transaction(current => {
      // Realtime Database may call this first with an empty local cache. Return it unchanged so the
      // server supplies the real value and the callback runs again; returning undefined would abort.
      if (current === null) return current;
      if (current.type !== 'purchase_request' || current.status !== 'approved') return;
      const p = current.purchase || {};
      const paid = Number(p.totalPaid || 0);
      const balance = approvedAmount - paid;
      if (amount > balance + 0.009) return;
      const payments = p.payments || {};
      if (Object.values(payments).some(x => String(x.paymentReference || '').toUpperCase() === reference.toUpperCase())) return;
      paymentRow = { id: paymentId, requestId: id, amount, paymentReference: reference, paymentMethod: method, paymentDate: date, note, recordedAt: now, recordedBy: actor.fullName || actor.name || 'Bursar', bursarId: actor.officeId || actor.id || '' };
      payments[paymentId] = paymentRow;
      const totalPaid = paid + amount;
      current.purchase = { ...p, payments, totalPaid, paymentStatus: totalPaid >= approvedAmount - 0.009 ? 'paid' : 'partially_paid', lastPaymentAt: now, lastPaymentBy: paymentRow.recordedBy };
      current.updatedAt = now;
      return current;
    });
    if (!tx.committed || !paymentRow) throw new Error('This purchase changed while you were paying (another payment may have been recorded). Refresh and try again.');
    committedToRequest = true;
    await db.ref(`purchasePayments/${school.id}/${paymentId}`).set(paymentRow);
    await db.ref(`schoolExpenses/${school.id}/${paymentId}`).set({ ...paymentRow, category: 'procurement', description: row.title || 'Approved purchase', source: 'purchase_request', sourceRequestId: id, recordedAt: now });
    // The immutable ledger is the record of truth. If it cannot be written, the whole payment is reversed below.
    ledgerEntry = await ledgerService.appendEntry({
      transactionId: `PUR-${school.id}-${paymentId}`,
      accountType: 'school', ownerId: school.id, direction: 'debit', amount,
      currency: 'NGN', category: 'procurement_purchase',
      description: row.title || 'Approved purchase', reference,
      relatedEntity: id, actor: paymentRow.recordedBy, source: 'procurementFinance'
    });
  } catch (err) {
    if (committedToRequest && paymentRow) await reversePayment(school.id, id, paymentId).catch(e => console.error('[ProcurementFinance] rollback failed:', e && e.message));
    await refLock.remove().catch(() => {});
    throw err;
  }
  // Payment is now fully recorded. Everything below is best-effort enrichment and must never undo it.
  const txId = ledgerEntry.transactionId;
  await db.ref(`purchasePayments/${school.id}/${paymentId}`).update({ ledgerTransactionId: txId }).catch(e => console.error('[ProcurementFinance] link failed:', e && e.message));
  await db.ref(`schoolExpenses/${school.id}/${paymentId}`).update({ ledgerTransactionId: txId }).catch(() => {});
  await refLock.update({ paymentId, requestId: id, createdAt: now }).catch(() => {});
  await logAudit(school.id, 'Procurement payment recorded', `${row.title || id} · ₦${amount.toLocaleString('en-NG')} · ${reference}`, paymentRow.recordedBy, { office: 'bursar', officeName: "Bursar's Office", actorName: paymentRow.recordedBy, actorRole: 'bursar', entityId: id, officeAccountId: paymentRow.bursarId, metadata: { paymentId, amount, paymentReference: reference } }).catch(() => {});
  return { success: true, payment: { ...paymentRow, ledgerTransactionId: txId }, message: 'Purchase payment recorded in the school expenditure records.' };
}

// Compensating action: remove one payment from the request and its mirror records, recomputing totals from what remains.
async function reversePayment(schoolId, requestId, paymentId) {
  const ref = db.ref(`approvalRequests/${schoolId}/${requestId}`);
  await ref.transaction(current => {
    if (current === null) return current;
    const p = current.purchase || {};
    const payments = { ...(p.payments || {}) };
    if (!payments[paymentId]) return current;
    delete payments[paymentId];
    const approved = Number(p.approvedAmount || p.estimatedAmount || 0);
    const totalPaid = Object.values(payments).reduce((n, x) => n + Number(x.amount || 0), 0);
    current.purchase = { ...p, payments, totalPaid, paymentStatus: totalPaid >= approved - 0.009 && approved > 0 ? 'paid' : totalPaid > 0 ? 'partially_paid' : 'pending_payment' };
    current.updatedAt = Date.now();
    return current;
  });
  await db.ref(`purchasePayments/${schoolId}/${paymentId}`).remove().catch(() => {});
  await db.ref(`schoolExpenses/${schoolId}/${paymentId}`).remove().catch(() => {});
}

module.exports = { listObligations, recordPayment };
