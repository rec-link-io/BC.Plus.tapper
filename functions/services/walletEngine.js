'use strict';

/**
 * Wallet Engine (Financial Core — Phase 2)
 *
 * Controlled credit/debit for:
 *   school | student | teacher | platform
 *
 * Rules:
 * - Frontend must NEVER mutate balances directly.
 * - Every balance change writes an immutable financialLedger entry.
 * - School wallets continue to use existing schoolWallet/ + utils/transactions
 *   so Fee PIN / Result PIN flows keep working unchanged.
 *
 * New paths:
 *   studentWallets/{studentId}
 *   teacherWallets/{teacherId}
 *   platformWallet/main
 */

const { db } = require('../utils/firebase');
const {
  deductWallet: schoolDeduct,
  creditWallet: schoolCredit,
} = require('../utils/transactions');
const ledger = require('./ledger');

const ACCOUNT_TYPES = new Set(['school', 'student', 'teacher', 'platform']);

function now() {
  return Date.now();
}

function assertAccountType(accountType) {
  const t = String(accountType || '').toLowerCase();
  if (!ACCOUNT_TYPES.has(t)) {
    throw new Error(`Unsupported wallet accountType: ${accountType}`);
  }
  return t;
}

function assertAmount(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error('Amount must be a positive number.');
  }
  return n;
}

function walletPath(accountType, ownerId) {
  if (accountType === 'school') return `schoolWallet/${ownerId}`;
  if (accountType === 'student') return `studentWallets/${ownerId}`;
  if (accountType === 'teacher') return `teacherWallets/${ownerId}`;
  if (accountType === 'platform') return `platformWallet/main`;
  throw new Error('Unknown account type');
}

function lockPath(accountType, ownerId) {
  if (accountType === 'school') return `walletLocks/${ownerId}`;
  if (accountType === 'platform') return `walletLocks/PLATFORM`;
  return `walletLocks/${accountType}_${ownerId}`;
}

async function acquireLock(accountType, ownerId) {
  const ref = db.ref(lockPath(accountType, ownerId));
  const timeout = 10000;
  const started = now();

  while (true) {
    const result = await ref.transaction((lock) => {
      if (!lock || (lock.expiresAt || 0) < now()) {
        return { locked: true, createdAt: now(), expiresAt: now() + timeout };
      }
      return;
    });
    if (result.committed) return;
    if (now() - started >= timeout) {
      throw new Error('Wallet is busy. Please try again in a few seconds.');
    }
    await new Promise((r) => setTimeout(r, 80));
  }
}

async function releaseLock(accountType, ownerId) {
  try {
    await db.ref(lockPath(accountType, ownerId)).remove();
  } catch (e) {
    console.error('walletEngine lock release failed:', e.message);
  }
}

function emptyWallet() {
  return {
    balance: 0,
    totalCredited: 0,
    totalDebited: 0,
    currency: 'NGN',
    updatedAt: now(),
  };
}

/**
 * Read balance without lock (display only).
 */
async function getWalletBalance(accountType, ownerId) {
  const type = assertAccountType(accountType);
  const id = String(ownerId || '').trim() || (type === 'platform' ? 'PLATFORM' : '');
  if (type !== 'platform' && !id) throw new Error('ownerId is required.');

  if (type === 'school') {
    const snap = await db.ref(`schoolWallet/${id}`).once('value');
    const w = snap.exists() ? snap.val() : emptyWallet();
    return {
      accountType: type,
      ownerId: id,
      balance: Number(w.balance || 0),
      totalCredited: Number(w.totalDeposited || w.totalCredited || 0),
      totalDebited: Number(w.totalSpent || w.totalDebited || 0),
      currency: 'NGN',
      pendingDeposit: Number(w.pendingDeposit || 0),
    };
  }

  const path = walletPath(type, type === 'platform' ? 'main' : id);
  const snap = await db.ref(path).once('value');
  const w = snap.exists() ? snap.val() : emptyWallet();
  return {
    accountType: type,
    ownerId: type === 'platform' ? 'PLATFORM' : id,
    balance: Number(w.balance || 0),
    totalCredited: Number(w.totalCredited || 0),
    totalDebited: Number(w.totalDebited || 0),
    currency: (w.currency || 'NGN').toUpperCase(),
  };
}

/**
 * Reference-scoped idempotency for wallet ops.
 *
 * Critical ordering (prevents double-post after ledger failure):
 *   1) Claim in_progress
 *   2) Mutate wallet balance
 *   3) markBalanceApplied() → status=completed BEFORE ledger write
 *   4) Append ledger (best effort)
 *   5) If ledger fails → ledgerRecovery record; balance is NOT retried
 *
 * Retry of a completed reference returns the stored result (no second money move).
 * Failed (before balance applied) may be retried.
 *
 * execute(ctx) may call ctx.markBalanceApplied(partialResult) immediately after
 * the balance mutation succeeds.
 */
async function withReferenceIdempotency(opKey, execute) {
  const key = String(opKey || '').trim().slice(0, 200);
  if (!key || key.length < 4) {
    return execute({ markBalanceApplied: async () => {} });
  }

  const idemRef = db.ref(`walletOpIdempotency/${key}`);

  function isCompleted(existing) {
    return (
      existing &&
      (existing.status === 'completed' || existing.balanceApplied === true) &&
      existing.result
    );
  }

  async function tryClaim() {
    return idemRef.transaction((cur) => {
      if (cur == null || cur.status === 'failed') {
        return {
          status: 'in_progress',
          startedAt: now(),
          updatedAt: now(),
          balanceApplied: false,
        };
      }
      return; // abort — completed or in_progress
    });
  }

  let claim = await tryClaim();
  if (!claim.committed) {
    const existing = (await idemRef.once('value')).val();
    if (isCompleted(existing)) {
      return { ...existing.result, alreadyProcessed: true };
    }
    if (existing && existing.status === 'in_progress') {
      const age = now() - Number(existing.startedAt || existing.updatedAt || 0);
      if (age < 120000) {
        throw new Error('This wallet operation is already in progress. Please wait.');
      }
      // Only reclaim if balance was NOT already applied
      if (existing.balanceApplied) {
        if (existing.result) return { ...existing.result, alreadyProcessed: true };
        throw new Error('Wallet balance already applied for this reference; contact support.');
      }
      claim = await idemRef.transaction((cur) => {
        if (!cur || ((cur.status === 'in_progress' || cur.status === 'failed') && !cur.balanceApplied)) {
          return {
            status: 'in_progress',
            startedAt: now(),
            updatedAt: now(),
            balanceApplied: false,
            reclaimed: true,
          };
        }
        return;
      });
      if (!claim.committed) {
        const again = (await idemRef.once('value')).val();
        if (isCompleted(again)) return { ...again.result, alreadyProcessed: true };
        throw new Error('This wallet operation is already in progress. Please wait.');
      }
    } else {
      claim = await tryClaim();
      if (!claim.committed) {
        const again = (await idemRef.once('value')).val();
        if (isCompleted(again)) return { ...again.result, alreadyProcessed: true };
        throw new Error('This wallet operation could not be claimed for idempotency.');
      }
    }
  }

  let balanceApplied = false;

  const ctx = {
    /**
     * Call immediately after wallet balance mutation succeeds and BEFORE ledger.
     * Prevents retries from re-applying money if ledger write fails later.
     */
    async markBalanceApplied(partialResult) {
      balanceApplied = true;
      await idemRef.set({
        status: 'completed',
        balanceApplied: true,
        completedAt: now(),
        result: partialResult,
      });
    },
  };

  try {
    const result = await execute(ctx);
    // Ensure final result is stored (includes ledger if present)
    await idemRef.set({
      status: 'completed',
      balanceApplied: true,
      completedAt: now(),
      result,
    });
    return result;
  } catch (err) {
    if (balanceApplied) {
      // Money already moved — never mark failed (would allow dangerous retry).
      // Surface error; recovery records should already be written by execute.
      throw err;
    }
    try {
      await idemRef.set({
        status: 'failed',
        balanceApplied: false,
        failedAt: now(),
        error: String(err.message || err).slice(0, 400),
      });
    } catch (_) {}
    throw err;
  }
}

async function writeLedgerRecovery({ opKey, accountType, ownerId, direction, amount, reference, error, partialResult }) {
  const recoveryId = `LEDGER-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  try {
    await db.ref(`financialRecovery/${recoveryId}`).set({
      recoveryId,
      status: 'LEDGER_APPEND_FAILED_BALANCE_APPLIED',
      type: 'wallet_ledger_gap',
      opKey: opKey || null,
      accountType,
      ownerId,
      direction,
      amount,
      reference: reference || '',
      originalError: String(error || '').slice(0, 400),
      partialResult: partialResult || null,
      createdAt: now(),
      updatedAt: now(),
    });
  } catch (e) {
    console.error('[walletEngine] ledger recovery write failed:', e.message);
  }
  return recoveryId;
}

function buildOpKey(direction, accountType, ownerId, reference) {
  const ref = String(reference || '').trim();
  if (!ref) return '';
  const id = accountType === 'platform' ? 'PLATFORM' : String(ownerId || '').trim();
  return `${direction}_${accountType}_${id}_${ref}`.replace(/[.#$\[\]]/g, '_');
}

/**
 * Credit any supported wallet + ledger entry.
 *
 * For school accounts, uses existing creditWallet (schoolWallet + walletLedger)
 * then mirrors into financialLedger.
 *
 * When `reference` is set, the credit is idempotent: a second call with the
 * same reference + account returns the first result without double-crediting.
 */
async function creditWallet(params) {
  const {
    accountType,
    ownerId,
    amount,
    category,
    description,
    reference = '',
    relatedEntity = '',
    actor = '',
    source = 'walletEngine',
    currency = 'NGN',
  } = params;

  const type = assertAccountType(accountType);
  const id = type === 'platform' ? 'PLATFORM' : String(ownerId || '').trim();
  if (type !== 'platform' && !id) throw new Error('ownerId is required.');
  const value = assertAmount(amount);
  const opKey = buildOpKey('credit', type, id, reference);

  return withReferenceIdempotency(opKey, async (ctx) => {
    let balanceBefore = 0;
    let balanceAfter = 0;

    if (type === 'school') {
      balanceAfter = Number(
        await schoolCredit(id, value, description || category || 'Credit', reference)
      );
      balanceBefore = balanceAfter - value;
    } else {
      await acquireLock(type, id);
      try {
        const path = walletPath(type, type === 'platform' ? 'main' : id);
        const ref = db.ref(path);
        let failed = null;
        const tx = await ref.transaction((current) => {
          const w = current && typeof current === 'object' ? current : emptyWallet();
          balanceBefore = Number(w.balance || 0);
          balanceAfter = balanceBefore + value;
          return {
            ...w,
            balance: balanceAfter,
            totalCredited: Number(w.totalCredited || 0) + value,
            currency: (currency || w.currency || 'NGN').toUpperCase(),
            updatedAt: now(),
            lastActivity: now(),
          };
        });
        if (!tx.committed) {
          failed = 'TX';
        }
        if (failed) throw new Error('Wallet credit failed (transaction not committed).');
      } finally {
        await releaseLock(type, id);
      }
    }

    const partial = { balance: balanceAfter, balanceBefore, amount: value };
    // Mark COMPLETED before ledger so a ledger failure cannot authorize a retry credit
    await ctx.markBalanceApplied(partial);

    try {
      const entry = await ledger.appendEntry({
        accountType: type,
        ownerId: id,
        direction: 'credit',
        amount: value,
        currency: (currency || 'NGN').toUpperCase(),
        balanceBefore,
        balanceAfter,
        category: category || 'wallet_credit',
        description: description || (type === 'school' ? 'School wallet credit' : `${type} wallet credit`),
        reference,
        relatedEntity,
        actor,
        source,
      });
      return { balance: balanceAfter, ledger: entry };
    } catch (ledgerErr) {
      console.error('[walletEngine] ledger append failed after credit:', ledgerErr.message);
      await writeLedgerRecovery({
        opKey,
        accountType: type,
        ownerId: id,
        direction: 'credit',
        amount: value,
        reference,
        error: ledgerErr.message,
        partialResult: partial,
      });
      // Balance is correct; do not throw — caller must not treat this as needing money retry
      return { balance: balanceAfter, ledger: null, ledgerPending: true };
    }
  });
}

/**
 * Debit any supported wallet + ledger entry.
 * Rejects when balance is insufficient (no negative balances).
 * Idempotent when `reference` is set (same key returns first result).
 */
async function debitWallet(params) {
  const {
    accountType,
    ownerId,
    amount,
    category,
    description,
    reference = '',
    relatedEntity = '',
    actor = '',
    source = 'walletEngine',
    currency = 'NGN',
  } = params;

  const type = assertAccountType(accountType);
  const id = type === 'platform' ? 'PLATFORM' : String(ownerId || '').trim();
  if (type !== 'platform' && !id) throw new Error('ownerId is required.');
  const value = assertAmount(amount);
  const opKey = buildOpKey('debit', type, id, reference);

  return withReferenceIdempotency(opKey, async (ctx) => {
    let balanceBefore = 0;
    let balanceAfter = 0;

    if (type === 'school') {
      balanceAfter = Number(await schoolDeduct(id, value, description || category || 'Debit'));
      balanceBefore = balanceAfter + value;
    } else {
      await acquireLock(type, id);
      try {
        const path = walletPath(type, type === 'platform' ? 'main' : id);
        const ref = db.ref(path);
        let failed = null;
        const tx = await ref.transaction((current) => {
          // Firebase first calls with an empty cache: return null so it retries with the real wallet.
          failed = null;
          if (current === null) return null;
          const w = current;
          balanceBefore = Number(w.balance || 0);
          if (balanceBefore < value) {
            failed = 'INSUFFICIENT_FUNDS';
            return;
          }
          balanceAfter = balanceBefore - value;
          return {
            ...w,
            balance: balanceAfter,
            totalDebited: Number(w.totalDebited || 0) + value,
            currency: (currency || w.currency || 'NGN').toUpperCase(),
            updatedAt: now(),
            lastActivity: now(),
          };
        });
        if (failed === 'INSUFFICIENT_FUNDS' || !tx.committed || !tx.snapshot.exists()) {
          throw new Error('Insufficient wallet balance.');
        }
      } finally {
        await releaseLock(type, id);
      }
    }

    const partial = { balance: balanceAfter, balanceBefore, amount: value };
    await ctx.markBalanceApplied(partial);

    try {
      const entry = await ledger.appendEntry({
        accountType: type,
        ownerId: id,
        direction: 'debit',
        amount: value,
        currency: (currency || 'NGN').toUpperCase(),
        balanceBefore,
        balanceAfter,
        category: category || 'wallet_debit',
        description: description || (type === 'school' ? 'School wallet debit' : `${type} wallet debit`),
        reference,
        relatedEntity,
        actor,
        source,
      });
      return { balance: balanceAfter, ledger: entry };
    } catch (ledgerErr) {
      console.error('[walletEngine] ledger append failed after debit:', ledgerErr.message);
      await writeLedgerRecovery({
        opKey,
        accountType: type,
        ownerId: id,
        direction: 'debit',
        amount: value,
        reference,
        error: ledgerErr.message,
        partialResult: partial,
      });
      return { balance: balanceAfter, ledger: null, ledgerPending: true };
    }
  });
}

/**
 * Transfer between two wallets (debit then credit). Not fully atomic across
 * two RTDB nodes; on credit failure after debit, posts a compensating credit.
 * Prefer single-sided ops when possible.
 */
async function transferWallet({
  from,
  to,
  amount,
  category,
  description,
  reference = '',
  actor = '',
  source = 'walletEngine',
}) {
  const value = assertAmount(amount);
  const debitResult = await debitWallet({
    accountType: from.accountType,
    ownerId: from.ownerId,
    amount: value,
    category: category || 'transfer_out',
    description: description || 'Wallet transfer out',
    reference,
    actor,
    source,
  });

  try {
    const creditResult = await creditWallet({
      accountType: to.accountType,
      ownerId: to.ownerId,
      amount: value,
      category: category || 'transfer_in',
      description: description || 'Wallet transfer in',
      reference,
      actor,
      source,
    });
    return { debit: debitResult, credit: creditResult };
  } catch (err) {
    // Compensating credit back to source — distinct reference so it does not
    // collide with the original transfer debit/credit idempotency keys.
    const rbRef = reference
      ? `${String(reference).slice(0, 80)}-RB-${Date.now().toString(36)}`
      : `TRB-${Date.now().toString(36)}`;
    await creditWallet({
      accountType: from.accountType,
      ownerId: from.ownerId,
      amount: value,
      category: 'transfer_rollback',
      description: `Rollback after failed transfer: ${err.message}`,
      reference: rbRef,
      actor,
      source,
    });
    throw err;
  }
}

module.exports = {
  getWalletBalance,
  creditWallet,
  debitWallet,
  transferWallet,
  ACCOUNT_TYPES,
};
