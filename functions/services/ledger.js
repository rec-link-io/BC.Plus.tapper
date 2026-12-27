'use strict';

/**
 * Ledger Engine (Financial Core — Phase 2)
 *
 * Append-only universal ledger. Immutable after write.
 * Does NOT replace walletLedger/{schoolId} used by the existing school wallet engine.
 * New financial events should also write here for cross-account audit.
 *
 * Path: financialLedger/{transactionId}
 * Index: financialLedgerByOwner/{accountType}/{ownerId}/{transactionId} = true
 */

const { db } = require('../utils/firebase');

const ACCOUNT_TYPES = new Set(['school', 'student', 'teacher', 'platform', 'partner']);
const DIRECTIONS = new Set(['debit', 'credit']);

function now() {
  return Date.now();
}

/**
 * Generate unique transaction reference.
 * Format example: LED-2026-000123
 */
async function nextLedgerSerial() {
  const counterRef = db.ref('systemCounters/financialLedger');
  const result = await counterRef.transaction((current) => Number(current || 0) + 1);
  if (!result.committed) {
    throw new Error('Unable to allocate ledger transaction number.');
  }
  const n = result.snapshot.val();
  const year = new Date().getFullYear();
  return { serial: n, transactionId: `LED-${year}-${String(n).padStart(6, '0')}` };
}

/**
 * Append an immutable ledger entry.
 *
 * @param {object} entry
 * @param {string} entry.accountType  school|student|teacher|platform|partner
 * @param {string} entry.ownerId      schoolId / studentId / teacherId / "PLATFORM" / partnerId
 * @param {string} entry.direction    debit|credit
 * @param {number} entry.amount       positive number
 * @param {string} entry.currency     e.g. NGN
 * @param {number} [entry.balanceBefore]
 * @param {number} [entry.balanceAfter]
 * @param {string} entry.category     e.g. wallet_deposit, pin_fee, website_subscription
 * @param {string} entry.description
 * @param {string} [entry.reference]
 * @param {string} [entry.relatedEntity]  e.g. feePinId, billId
 * @param {string} [entry.actor]          who initiated (email/uid)
 * @param {string} [entry.source]         e.g. walletEngine, paymentCore, pins
 * @param {string} [entry.transactionId]  optional pre-allocated id
 */
async function appendEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    throw new Error('Ledger entry is required.');
  }

  const accountType = String(entry.accountType || '').toLowerCase();
  const direction = String(entry.direction || '').toLowerCase();
  const ownerId = String(entry.ownerId || '').trim();
  const amount = Number(entry.amount);
  const currency = String(entry.currency || 'NGN').toUpperCase();

  if (!ACCOUNT_TYPES.has(accountType)) {
    throw new Error(`Invalid ledger accountType: ${accountType}`);
  }
  if (!DIRECTIONS.has(direction)) {
    throw new Error(`Invalid ledger direction: ${direction}`);
  }
  if (!ownerId) {
    throw new Error('Ledger ownerId is required.');
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Ledger amount must be a positive number.');
  }
  if (!entry.category || !String(entry.category).trim()) {
    throw new Error('Ledger category is required.');
  }
  if (!entry.description || !String(entry.description).trim()) {
    throw new Error('Ledger description is required.');
  }

  let transactionId = entry.transactionId;
  if (!transactionId) {
    const allocated = await nextLedgerSerial();
    transactionId = allocated.transactionId;
  }

  const record = {
    transactionId,
    accountType,
    ownerId,
    direction,
    amount,
    currency,
    balanceBefore: Number.isFinite(Number(entry.balanceBefore)) ? Number(entry.balanceBefore) : null,
    balanceAfter: Number.isFinite(Number(entry.balanceAfter)) ? Number(entry.balanceAfter) : null,
    category: String(entry.category).trim(),
    description: String(entry.description).trim().substring(0, 500),
    reference: entry.reference ? String(entry.reference).trim().substring(0, 120) : '',
    relatedEntity: entry.relatedEntity ? String(entry.relatedEntity).trim() : '',
    actor: entry.actor ? String(entry.actor).trim() : '',
    source: entry.source ? String(entry.source).trim() : 'financialCore',
    timestamp: now(),
    // Immutable marker — never update this node in normal flows
    immutable: true,
  };

  const ledgerRef = db.ref(`financialLedger/${transactionId}`);
  const existing = await ledgerRef.once('value');
  if (existing.exists()) {
    throw new Error(`Ledger transaction ${transactionId} already exists (immutable).`);
  }

  const updates = {};
  updates[`financialLedger/${transactionId}`] = record;
  updates[`financialLedgerByOwner/${accountType}/${ownerId}/${transactionId}`] = true;

  await db.ref().update(updates);

  return record;
}

/**
 * Read ledger entries for an owner (newest first, limited).
 */
async function getEntriesForOwner(accountType, ownerId, limit = 50) {
  const type = String(accountType || '').toLowerCase();
  const id = String(ownerId || '').trim();
  if (!ACCOUNT_TYPES.has(type) || !id) {
    throw new Error('accountType and ownerId are required.');
  }

  const indexSnap = await db
    .ref(`financialLedgerByOwner/${type}/${id}`)
    .orderByKey()
    .limitToLast(Math.min(Math.max(Number(limit) || 50, 1), 200))
    .once('value');

  if (!indexSnap.exists()) return [];

  const ids = Object.keys(indexSnap.val());
  const rows = await Promise.all(
    ids.map(async (txId) => {
      const snap = await db.ref(`financialLedger/${txId}`).once('value');
      return snap.exists() ? snap.val() : null;
    })
  );

  return rows
    .filter(Boolean)
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
}

/**
 * Fetch a single ledger entry by id.
 */
async function getEntry(transactionId) {
  const snap = await db.ref(`financialLedger/${transactionId}`).once('value');
  if (!snap.exists()) return null;
  return snap.val();
}

module.exports = {
  appendEntry,
  getEntriesForOwner,
  getEntry,
  ACCOUNT_TYPES,
};
