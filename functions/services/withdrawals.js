'use strict';

/**
 * Manual withdrawal requests (Phase 4)
 * Teacher and School withdrawals remain manual — no PaymentCore payouts.
 *
 * Path: withdrawalRequests/{requestId}
 */

const { db } = require('../utils/firebase');
const { requireFields, validateAmount } = require('../utils/validators');
const walletEngine = require('./walletEngine');
const { logPlatformAudit } = require('./audit');

function now() {
  return Date.now();
}

function genId() {
  return `WDR-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

/**
 * Create pending withdrawal. Does NOT debit until super-admin/school approves
 * (hold optional — we debit on approve to avoid frozen funds complexity in v1).
 * For teacher: accountType teacher. For school admin: school.
 */
async function requestWithdrawal({ accountType, ownerId, amount, bankName, accountNumber, accountName, note, actor }) {
  const type = String(accountType || '').toLowerCase();
  if (!['teacher', 'school'].includes(type)) {
    throw new Error('Withdrawals only supported for teacher or school wallets.');
  }
  requireFields({ ownerId, bankName, accountNumber, accountName }, ['ownerId', 'bankName', 'accountNumber', 'accountName']);
  const value = validateAmount(amount);

  const bal = await walletEngine.getWalletBalance(type, ownerId);
  if (bal.balance < value) {
    throw new Error('Insufficient wallet balance for this withdrawal request.');
  }

  const requestId = genId();
  const record = {
    requestId,
    accountType: type,
    ownerId,
    amount: value,
    currency: 'NGN',
    bankName: String(bankName).trim(),
    accountNumber: String(accountNumber).trim(),
    accountName: String(accountName).trim(),
    note: String(note || '').trim().substring(0, 300),
    status: 'pending',
    actor: actor || '',
    createdAt: now(),
    updatedAt: now(),
    processedAt: null,
    processedBy: null,
  };

  await db.ref(`withdrawalRequests/${requestId}`).set(record);
  await db.ref(`withdrawalRequestsByOwner/${type}/${ownerId}/${requestId}`).set(true);

  return { success: true, request: record };
}

async function listWithdrawals(data = {}) {
  const snap = await db.ref('withdrawalRequests').once('value');
  if (!snap.exists()) return { requests: [] };
  let rows = Object.values(snap.val());
  if (data.status) rows = rows.filter((r) => r.status === data.status);
  if (data.accountType) rows = rows.filter((r) => r.accountType === data.accountType);
  if (data.ownerId) rows = rows.filter((r) => r.ownerId === data.ownerId);
  rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { requests: rows };
}

/**
 * Approve: debit wallet + mark paid (manual bank transfer assumed done offline).
 * Uses a status transaction to claim the request so concurrent approves cannot double-debit.
 */
async function approveWithdrawal(data, adminEmail) {
  requireFields(data, ['requestId']);
  const ref = db.ref(`withdrawalRequests/${data.requestId}`);

  // Atomically claim pending → processing before any money movement.
  // A stale processing claim can be resumed after two minutes: debitWallet
  // uses requestId-scoped idempotency, so a retry cannot debit twice.
  const claim = await ref.transaction((current) => {
    if (!current) return current;
    const state = String(current.status || '').toLowerCase();
    const processingAge = now() - Number(current.processingAt || current.updatedAt || 0);
    if (state !== 'pending' && !(state === 'processing' && processingAge >= 120000)) return;
    return {
      ...current,
      status: 'processing',
      processingAt: now(),
      processingBy: adminEmail || '',
      processingRetry: state === 'processing' ? true : Boolean(current.processingRetry),
      updatedAt: now(),
    };
  });

  if (!claim.committed) {
    const latest = await ref.once('value');
    if (!latest.exists()) throw new Error('Withdrawal request not found.');
    throw new Error(`Request already ${latest.val().status}.`);
  }

  const req = claim.snapshot.val();

  try {
    await walletEngine.debitWallet({
      accountType: req.accountType,
      ownerId: req.ownerId,
      amount: req.amount,
      category: 'withdrawal',
      description: `Withdrawal ${req.requestId} → ${req.bankName} ${req.accountNumber}`,
      reference: req.requestId,
      relatedEntity: req.requestId,
      actor: adminEmail || '',
      source: 'withdrawalEngine',
    });
  } catch (err) {
    // Release claim so the request can be retried or rejected later.
    await ref.update({
      status: 'pending',
      lastApproveError: String(err.message || '').slice(0, 300),
      updatedAt: now(),
    });
    throw err;
  }

  await ref.update({
    status: 'approved',
    processedAt: now(),
    processedBy: adminEmail || '',
    updatedAt: now(),
  });

  await logPlatformAudit('withdrawal_approved', {
    requestId: req.requestId,
    accountType: req.accountType,
    ownerId: req.ownerId,
    amount: req.amount,
    approvedBy: adminEmail,
  });

  return { success: true, requestId: req.requestId, status: 'approved' };
}

async function rejectWithdrawal(data, adminEmail) {
  requireFields(data, ['requestId']);
  const ref = db.ref(`withdrawalRequests/${data.requestId}`);
  const reason = String(data.reason || '').trim().substring(0, 300);
  const claim = await ref.transaction((current) => {
    if (current === null || current === undefined) return current;
    if (current.status !== 'pending') return;
    return {
      ...current,
      status: 'rejected',
      rejectionReason: reason,
      processedAt: now(),
      processedBy: adminEmail || '',
      updatedAt: now(),
    };
  });
  if (!claim.committed) {
    const latest = await ref.once('value');
    if (!latest.exists()) throw new Error('Withdrawal request not found.');
    throw new Error(`Request already ${latest.val().status}.`);
  }
  const req = claim.snapshot.val();

  await logPlatformAudit('withdrawal_rejected', {
    requestId: req.requestId,
    reason,
    rejectedBy: adminEmail,
  });

  return { success: true, requestId: req.requestId, status: 'rejected' };
}

module.exports = {
  requestWithdrawal,
  listWithdrawals,
  approveWithdrawal,
  rejectWithdrawal,
};
