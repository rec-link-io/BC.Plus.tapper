'use strict';

/**
 * Wallet Service (LEGACY manual deposit path)
 *
 * Preferred funding path: PaymentCore via paymentCoreAdapter
 * (createWalletDeposit → webhook/auto resolve). Keep fundWallet/approveDeposit
 * for emergency/manual reconciliation only — not the default UI path.
 *
 * Handles all school wallet operations:
 *   fundWallet         — School admin submits a deposit request
 *   getWallet          — Fetch wallet balance + transaction history
 *   getWalletRequests  — Super admin: list all deposit requests
 *   approveDeposit     — Super admin approves and credits wallet (atomic)
 *   rejectDeposit      — Super admin rejects a pending deposit
 */

const { db }                           = require('../utils/firebase');
const { creditWallet }                 = require('../utils/transactions');
const { requireFields, validateAmount } = require('../utils/validators');
const { logAudit, logPlatformAudit }   = require('./audit');

const PIN_PRICE = 850; // ₦850 per pin

// ── SCHOOL ADMIN ─────────────────────────────────────────────────────────────

/**
 * Submit a wallet funding request.
 * The school admin has made a bank transfer and is reporting it here.
 * Balance is NOT credited yet — super admin must approve first.
 */
async function fundWallet(school, data, userEmail) {
  requireFields(data, ['amount']);
  const amount = validateAmount(data.amount);

  // Verify payment details exist (super admin must have configured them)
  const settingsSnap = await db.ref('platformSettings/paymentDetails').once('value');
  if (!settingsSnap.exists()) {
    throw new Error('Payment details are not configured yet. Please contact My School support.');
  }

  const reqId = `WR${Date.now().toString(36).toUpperCase()}`;

const reference =
  data.reference ||
  `PAY-${school.id}-${Date.now()}`;

  // Save the request
  await db.ref(`walletRequests/${reqId}`).set({
    schoolId:    school.id,
    schoolName:  school.schoolName || '',
    amount,
    reference,
    screenshot:  data.screenshot  || null,
    note:        data.note        || '',
    status:      'pending',
    submittedAt: Date.now(),
    submittedBy: userEmail,
  });

  // Optimistically increase pendingDeposit so the school sees their request is registered
  const walletRef = db.ref(`schoolWallet/${school.id}`);
  await walletRef.transaction(wallet => {
  if (!wallet) {
    wallet = {
      balance: 0,
      totalDeposited: 0,
      totalSpent: 0,
      pendingDeposit: 0,
    };
  }

  return {
    ...wallet,
    pendingDeposit: safeNum(wallet.pendingDeposit) + amount,
    lastActivity: Date.now(),
  };
});

  // Record the pending transaction for display in the school's history
  await db.ref(`walletTransactions/${school.id}`).push({
    type:        'pending',
    amount,
    description: `Deposit pending approval · Ref: ${reference}`,
    reference,
    requestId:   reqId,
    balanceAfter: null,
    timestamp:   Date.now(),
  });

  await logAudit(school.id, 'Wallet funding submitted',
    `₦${amount.toLocaleString()} · Ref: ${reference}`, userEmail);

  return {
    success:   true,
    requestId: reqId,
    reference,
    amount,
    pinsAffordable: Math.floor(amount / PIN_PRICE),
    message:   'Payment request submitted. Your balance will be credited once we confirm your transfer.',
  };
}

/**
 * Retrieve the current wallet balance and recent transactions.
 */
async function getWallet(school) {
  const walletSnap = await db.ref(`schoolWallet/${school.id}`).once('value');
  const wallet = walletSnap.exists()
    ? walletSnap.val()
    : { balance: 0, totalDeposited: 0, totalSpent: 0, pendingDeposit: 0 };

  // Complete wallet transaction history, newest first. The database remains
  // the source of truth so PIN generation/spending records are never lost from
  // the School Admin history view just because they are older than 30 entries.
  const txSnap = await db.ref(`walletTransactions/${school.id}`).once('value');
  const transactions = [];
  if (txSnap.exists()) txSnap.forEach(c => transactions.unshift({ key: c.key, ...c.val() }));

  // Pending requests
  const reqSnap = await db.ref('walletRequests')
    .orderByChild('schoolId').equalTo(school.id).once('value');
  const requests = [];
  if (reqSnap.exists()) reqSnap.forEach(c => requests.push({ key: c.key, ...c.val() }));

  return {
    success: true,
    wallet,
    transactions,
    depositRequests: requests.sort((a, b) => Number(b.submittedAt || 0) - Number(a.submittedAt || 0)),
    pendingRequests: requests.filter(r => r.status === 'pending'),
    pinPrice: PIN_PRICE,
  };
}

/**
 * Fetch the platform's bank/payment details for display before a school
 * admin submits a funding request. Read-only — separate from fundWallet
 * so the frontend can show bank details without submitting anything yet.
 */
async function getPaymentDetails(school) {
  const settingsSnap = await db.ref('platformSettings/paymentDetails').once('value');
  if (!settingsSnap.exists() || !settingsSnap.val().accountNumber) {
    return { configured: false };
  }
  const d = settingsSnap.val();
  return {
    configured: true,
    bankName: d.bankName || '',
    accountNumber: d.accountNumber || '',
    accountName: d.accountName || ''
  };
}

// ── SUPER ADMIN ───────────────────────────────────────────────────────────────

/**
 * All wallet deposit requests, for the super admin's Wallet Requests page.
 * Same pattern as platformService.getAllSchools() — full list back to the
 * frontend, which filters by status (pending/approved/rejected/all) and
 * computes the stat-card totals client-side.
 */
async function getWalletRequests() {
  const snap = await db.ref('walletRequests').once('value');
  if (!snap.exists()) return { requests: [] };
  const requests = [];
  snap.forEach(c => {
    const value = c.val() || {};
    requests.push({ ...value, key: c.key, requestId: c.key, status: String(value.status || 'pending').trim().toLowerCase() });
  });
  requests.sort((a, b) => Number(b.submittedAt || 0) - Number(a.submittedAt || 0));
  return { requests };
}

/**
 * Approve a deposit request.
 * Credits the school wallet atomically using a Firebase Transaction.
 * Marks the request as approved with timestamp and admin email.
 */
const STALE_CLAIM_MS = 2 * 60 * 1000;
const safeNum = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

async function claimWalletRequest(requestId, action) {
  const ref = db.ref(`walletRequests/${requestId}`);
  let reason = 'not_found';
  let resumed = false;
  const result = await ref.transaction(current => {
    // First pass is called with null (empty local cache): return it unchanged so
    // Firebase retries with the real server value instead of aborting.
    if (current === null || current === undefined) { reason = 'not_found'; return current; }
    const status = String(current.status || 'pending').trim().toLowerCase();
    const isProcessing = status.startsWith('processing_');
    const stale = isProcessing && (Date.now() - Number(current.processingAt || 0)) >= STALE_CLAIM_MS;
    if (status === 'pending') {
      resumed = false;
    } else if (stale && status === action) {
      resumed = true; // an earlier attempt died part-way: safely resume it
    } else if (isProcessing) {
      reason = stale ? `stuck_${status}` : 'busy';
      return;
    } else {
      reason = status || 'not_pending';
      return;
    }
    reason = 'claimed';
    return { ...current, status: action, processingAt: Date.now() };
  });
  if (!result.committed) {
    if (reason === 'not_found') throw new Error('Wallet request not found. Refresh the request list and try again.');
    if (reason === 'busy') throw new Error('This request is still being processed. Wait two minutes, refresh, and try again.');
    if (reason.startsWith('stuck_')) throw new Error(`This request is stuck in ${reason.slice(6)}. Retry that same action (Approve or Reject) to finish it.`);
    throw new Error(`This request is already ${reason}. Only pending requests can be processed.`);
  }
  return { ...(result.snapshot.val() || {}), __resumed: resumed };
}

async function releaseWalletRequest(requestId, processingStatus) {
  await db.ref(`walletRequests/${requestId}`).transaction(current => {
    if (current === null || current === undefined) return current;
    if (String(current.status || '').toLowerCase() !== processingStatus) return;
    return { ...current, status: 'pending', processingAt: null };
  });
}

async function approveDeposit(data, adminEmail) {
  requireFields(data, ['requestId']);
  const requestId = String(data.requestId || '').trim();
  if (!requestId) throw new Error('Missing wallet request ID.');
  const req = await claimWalletRequest(requestId, 'processing_approval');
  const amount = safeNum(req.amount);
  if (amount <= 0) {
    await releaseWalletRequest(requestId, 'processing_approval').catch(() => {});
    throw new Error('This request has an invalid amount.');
  }
  let walletCredited = false;
  try {
    let newBalance = null;
    if (req.__resumed && req.reference) {
      // The earlier attempt may already have credited the wallet: never credit twice.
      const snap = await db.ref(`walletTransactions/${req.schoolId}`)
        .orderByChild('reference').equalTo(req.reference).once('value');
      snap.forEach(c => {
        const t = c.val() || {};
        if (t.type === 'credit' && newBalance === null) newBalance = safeNum(t.balanceAfter);
      });
    }
    if (newBalance === null) {
      newBalance = await creditWallet(
        req.schoolId,
        amount,
        `Deposit approved · Ref: ${req.reference}`,
        req.reference
      );
    }
    walletCredited = true;
    await db.ref(`walletRequests/${requestId}`).update({
      status: 'approved', approvedAt: Date.now(), approvedBy: adminEmail,
      processingAt: null
    });
    await logPlatformAudit('wallet_approved', {
      schoolId: req.schoolId, schoolName: req.schoolName || '', amount,
      reference: req.reference || '', approvedBy: adminEmail, newBalance,
    });
    return {
      success: true, schoolId: req.schoolId, schoolName: req.schoolName,
      amount, newBalance,
      message: `₦${amount.toLocaleString()} credited to ${req.schoolName || req.schoolId} wallet.`,
    };
  } catch (err) {
    if (!walletCredited) await releaseWalletRequest(requestId, 'processing_approval').catch(() => {});
    throw err;
  }
}

async function rejectDeposit(data, adminEmail) {
  requireFields(data, ['requestId']);
  const requestId = String(data.requestId || '').trim();
  if (!requestId) throw new Error('Missing wallet request ID.');
  const req = await claimWalletRequest(requestId, 'processing_rejection');
  const amount = safeNum(req.amount);
  const reason = data.reason
    ? String(data.reason).trim().substring(0, 500)
    : 'Request rejected by My School admin.';
  const alreadyAdjusted = req.pendingReleased === true;
  let pendingAdjusted = alreadyAdjusted;
  try {
    let currentBalance = 0;
    if (!alreadyAdjusted) {
      const walletRef = db.ref(`schoolWallet/${req.schoolId}`);
      await walletRef.transaction(wallet => {
        if (wallet === null || wallet === undefined) return wallet;
        currentBalance = safeNum(wallet.balance);
        return {
          ...wallet,
          balance: currentBalance,
          totalDeposited: safeNum(wallet.totalDeposited),
          totalSpent: safeNum(wallet.totalSpent),
          pendingDeposit: Math.max(0, safeNum(wallet.pendingDeposit) - amount),
          lastActivity: Date.now()
        };
      });
      pendingAdjusted = true;
      await db.ref(`walletRequests/${requestId}`).update({ pendingReleased: true });
    } else {
      const w = await db.ref(`schoolWallet/${req.schoolId}/balance`).once('value');
      currentBalance = safeNum(w.val());
    }
    await db.ref(`walletTransactions/${req.schoolId}`).push({
      type: 'rejected', amount,
      description: `Deposit rejected · ${reason}`,
      balanceAfter: currentBalance, reference: req.reference || '',
      requestId, timestamp: Date.now(),
    });
    await db.ref(`walletRequests/${requestId}`).update({
      status: 'rejected', rejectedAt: Date.now(), rejectedBy: adminEmail,
      rejectionReason: reason, processingAt: null,
    });
    await logPlatformAudit('wallet_rejected', {
      schoolId: req.schoolId, schoolName: req.schoolName || '',
      amount, reason, rejectedBy: adminEmail,
    });
    return { success: true, message: `Deposit request from ${req.schoolName || req.schoolId} has been rejected.` };
  } catch (err) {
    if (!pendingAdjusted) await releaseWalletRequest(requestId, 'processing_rejection').catch(() => {});
    throw err;
  }
}

module.exports = { fundWallet, getWallet, getPaymentDetails, getWalletRequests, approveDeposit, rejectDeposit };


