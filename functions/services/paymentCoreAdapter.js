'use strict';

/**
 * PaymentCore Adapter (Financial Core — Phase 3)
 *
 * PaymentCore remains a SEPARATE platform. This module is the only place
 * King of Kings talks to PaymentCore over HTTP.
 *
 * Configuration is loaded from server-only Netlify environment variables via functions/config/secrets.js.
 * See KEYS_README.md at project root for the full key inventory.
 *
 * Flow:
 *   createDeposit → PaymentCore create-payment → user pays
 *   processWebhook / resolvePayment → verify via payment-status → credit wallet once
 *
 * Idempotency: paymentCoreDeposits/{txRef}.status = pending|credited|failed
 */

const { db } = require('../utils/firebase');
const walletEngine = require('./walletEngine');
const ledger = require('./ledger');
const secrets = require('../config/secrets');

function now() {
  return Date.now();
}

function getConfig() {
  const baseUrl = String(secrets.PAYMENTCORE_BASE_URL || '').replace(/\/$/, '');
  const apiKey = String(secrets.PAYMENTCORE_API_KEY || '');
  const webhookSecret = String(secrets.PAYMENTCORE_WEBHOOK_SECRET || '');
  return { baseUrl, apiKey, webhookSecret };
}

function assertConfigured() {
  const { baseUrl, apiKey } = getConfig();
  const looksPlaceholder =
    !baseUrl ||
    !apiKey ||
    /YOUR-PAYMENTCORE|REPLACE_WITH_YOUR_KEY|REPLACE_ME/i.test(baseUrl + apiKey);
  if (looksPlaceholder) {
    throw new Error(
      'PaymentCore is not configured. Configure PAYMENTCORE_BASE_URL and PAYMENTCORE_API_KEY in Netlify environment variables.'
    );
  }
  return { baseUrl, apiKey };
}

async function pcFetch(path, options = {}) {
  const { baseUrl, apiKey } = assertConfigured();
  const url = path.startsWith('http') ? path : `${baseUrl}${path.startsWith('/') ? '' : '/'}${path}`;
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    'x-api-key': apiKey,
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers });
  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error(`PaymentCore returned non-JSON (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    throw new Error(json.error || json.message || `PaymentCore HTTP ${res.status}`);
  }
  return json;
}

function genTxRef(prefix) {
  const p = String(prefix || 'DEP').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return `${p}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

/**
 * Start an external deposit via PaymentCore.
 * Does NOT credit King wallets yet.
 *
 * @param {object} input
 * @param {'school'|'student'|'teacher'} input.accountType
 * @param {string} input.ownerId
 * @param {number} input.amount  NGN (or currency below)
 * @param {string} input.customerEmail
 * @param {string} [input.customerName]
 * @param {string} [input.customerPhone]
 * @param {string} [input.currency='NGN']
 * @param {string} [input.redirectUrl]
 * @param {string} [input.actor]
 * @param {object} [input.metadata]
 */
async function createDeposit(input) {
  const accountType = String(input.accountType || '').toLowerCase();
  const ownerId = String(input.ownerId || '').trim();
  const amount = Number(input.amount);
  const customerEmail = String(input.customerEmail || '').trim();
  const currency = String(input.currency || 'NGN').toUpperCase();

  if (!['school', 'student', 'teacher'].includes(accountType)) {
    throw new Error('accountType must be school, student, or teacher.');
  }
  if (!ownerId) throw new Error('ownerId is required.');
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('amount must be positive.');
  if (!customerEmail) throw new Error('customerEmail is required.');

  const txRef = input.txRef || genTxRef(accountType === 'school' ? 'SCH' : accountType === 'student' ? 'STU' : 'TCH');

  // Local pending record (idempotent if same txRef retried)
  const existing = await db.ref(`paymentCoreDeposits/${txRef}`).once('value');
  if (existing.exists()) {
    const row = existing.val();
    return {
      txRef,
      status: row.status,
      paymentLink: row.paymentLink || null,
      message: 'Deposit already registered for this tx_ref.',
      deposit: row,
    };
  }

  const metadata = {
    ...(input.metadata || {}),
    kingAccountType: accountType,
    kingOwnerId: ownerId,
    purpose: input.metadata?.purpose || 'wallet_fund',
    platform: 'king_of_kings',
  };

  const pc = await pcFetch('/.netlify/functions/create-payment', {
    method: 'POST',
    body: JSON.stringify({
      amount,
      currency,
      customerName: input.customerName || '',
      customerEmail,
      customerPhone: input.customerPhone || '',
      tx_ref: txRef,
      metadata,
      redirect_url: await require('./receipts').successUrl(txRef, input.redirectUrl),
    }),
  });

  // Some deploys expose /api/create-payment — try alternate if first path fails is handled by caller config.
  const deposit = {
    txRef,
    paymentId: pc.paymentId || pc.tx_ref || txRef,
    accountType,
    ownerId,
    amount,
    currency,
    customerEmail,
    feeIntent: input.feeIntent || null,
    status: 'pending',
    paymentLink: pc.paymentLink || null,
    paymentCoreStatus: pc.status || 'pending',
    actor: input.actor || '',
    createdAt: now(),
    updatedAt: now(),
    creditedAt: null,
    ledgerTransactionId: null,
  };

  await db.ref(`paymentCoreDeposits/${txRef}`).set(deposit);
  await require('./paymentSync').track(txRef, 'deposit').catch((e) => console.error('[PaymentCore] track failed:', e.message));

  return {
    txRef,
    paymentId: deposit.paymentId,
    paymentLink: deposit.paymentLink,
    status: 'pending',
    amount,
    currency,
    message: 'Complete payment on PaymentCore. Wallet will credit after verification.',
  };
}

/**
 * Query PaymentCore for current payment status (no wallet side effects).
 */
async function verifyDeposit(txRef) {
  const ref = String(txRef || '').trim();
  if (!ref) throw new Error('txRef is required.');

  let pc;
  try {
    pc = await pcFetch(`/.netlify/functions/payment-status?tx_ref=${encodeURIComponent(ref)}&verify=1`, {
      method: 'GET',
    });
  } catch (e) {
    // Alternate path used by some PaymentCore hosts
    pc = await pcFetch(`/api/payment-status?tx_ref=${encodeURIComponent(ref)}&verify=1`, { method: 'GET' });
  }

  return {
    txRef: ref,
    paymentCore: pc,
    verified: !!(pc.verified || pc.status === 'successful' || pc.status === 'wallet_credited'),
    status: pc.status,
    amount: pc.amount,
    currency: pc.currency,
    metadata: pc.metadata || {},
  };
}

/**
 * Credit King wallet exactly once after PaymentCore reports success.
 */
async function resolvePayment(txRef, opts = {}) {
  const ref = String(txRef || '').trim();
  if (!ref) throw new Error('txRef is required.');

  const depositRef = db.ref(`paymentCoreDeposits/${ref}`);
  const snap = await depositRef.once('value');
  if (!snap.exists()) {
    throw new Error('Unknown deposit txRef. Create the deposit from King of Kings first.');
  }
  const deposit = snap.val();

  // Idempotent success
  if (deposit.status === 'credited') {
    // Finish a fee update that failed earlier (safe to repeat).
    await require('./bursar').applyFeeDepositCredit(ref);
    return {
      alreadyProcessed: true,
      txRef: ref,
      status: 'credited',
      balance: null,
      ledgerTransactionId: deposit.ledgerTransactionId || null,
    };
  }

  const verification = await verifyDeposit(ref);
  if (!verification.verified) {
    await depositRef.update({
      paymentCoreStatus: verification.status || 'pending',
      updatedAt: now(),
    });
    return {
      alreadyProcessed: false,
      txRef: ref,
      status: 'pending',
      paymentCoreStatus: verification.status,
      message: 'Payment not successful yet.',
    };
  }

  // Amount safety: credit expected deposit amount (not more)
  const creditAmount = Number(deposit.amount);
  const paidAmount = Number(verification.amount);
  if (!Number.isFinite(paidAmount) || paidAmount < creditAmount) {
    throw new Error('Paid amount is less than expected deposit amount.');
  }

  // A school fee is the school's money; only wallet funding goes to the payer's wallet.
  const fee = deposit.feeIntent?.purpose === 'student_fee' ? deposit.feeIntent : null;
  const creditResult = await walletEngine.creditWallet({
    accountType: fee ? 'school' : deposit.accountType,
    ownerId: fee ? fee.schoolId : deposit.ownerId,
    amount: creditAmount,
    category: fee ? 'school_fee_income' : 'paymentcore_deposit',
    description: fee ? `School fee from ${fee.studentId} (${ref})` : `PaymentCore deposit ${ref}`,
    reference: ref,
    relatedEntity: verification.paymentCore?.paymentId || ref,
    actor: opts.actor || deposit.actor || 'paymentcore',
    source: 'paymentCoreAdapter',
    currency: deposit.currency || 'NGN',
  });

  await depositRef.update({
    status: 'credited',
    paymentCoreStatus: verification.status,
    creditedAt: now(),
    updatedAt: now(),
    ledgerTransactionId: creditResult.ledger?.transactionId || null,
    balanceAfter: creditResult.balance,
  });

  // If this deposit was a student school-fee payment, credit studentFees
  let feeCredit = null;
  try {
    const bursarService = require('./bursar');
    feeCredit = await bursarService.applyFeeDepositCredit(ref);
  } catch (feeErr) {
    console.error('[PaymentCore] fee credit side-effect failed:', feeErr.message);
    // Report failure so PaymentCore retries; the wallet credit will not repeat.
    throw new Error(`Payment received but the fee record was not updated: ${feeErr.message}`);
  }

  return {
    alreadyProcessed: false,
    txRef: ref,
    status: 'credited',
    balance: creditResult.balance,
    ledgerTransactionId: creditResult.ledger?.transactionId || null,
    feeCredit,
    message: 'Wallet credited successfully.',
  };
}

/**
 * Inbound notification from PaymentCore (or redirect return handler).
 * Verifies optional shared secret, then resolvePayment.
 *
 * @param {object} payload  { tx_ref | txRef, event? }
 * @param {object} headers
 */
async function processWebhook(payload, headers = {}) {
  const { webhookSecret } = getConfig();
  if (webhookSecret) {
    const incoming =
      headers['x-king-webhook-secret'] ||
      headers['X-King-Webhook-Secret'] ||
      headers['x-webhook-secret'] ||
      payload?.secret ||
      '';
    const a = Buffer.from(String(incoming)), b = Buffer.from(String(webhookSecret));
    if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) {
      const err = new Error('Invalid webhook secret.');
      err.code = 'UNAUTHORIZED';
      throw err;
    }
  }

  const txRef = payload?.tx_ref || payload?.txRef || payload?.paymentId || payload?.data?.tx_ref;
  if (!txRef) {
    return { ignored: true, message: 'No tx_ref in payload.' };
  }

  // Only act on success-like events when provided
  const eventName = payload?.event || payload?.status || '';
  if (eventName && /fail|cancel|abandon/i.test(String(eventName))) {
    await db.ref(`paymentCoreDeposits/${txRef}`).update({
      paymentCoreStatus: String(eventName),
      updatedAt: now(),
    });
    return { ignored: true, message: 'Failure event recorded.', txRef };
  }

  // Non-wallet checkouts (bulk verification, advert campaigns) have their own
  // handler — they never credit a King of Kings wallet.
  if (/^(VRF|ADV|RPN)-/i.test(String(txRef))) {
    return require('./checkoutPayments').resolveCheckout(String(txRef), { actor: 'paymentcore_webhook' });
  }

  return resolvePayment(txRef, { actor: 'paymentcore_webhook' });
}

/**
 * Try create-payment against both common path styles.
 */
async function createDepositResilient(input) {
  try {
    return await createDeposit(input);
  } catch (e1) {
    // Retry with /api/create-payment if function path failed
    const { baseUrl, apiKey } = assertConfigured();
    const accountType = String(input.accountType || '').toLowerCase();
    const ownerId = String(input.ownerId || '').trim();
    const amount = Number(input.amount);
    const customerEmail = String(input.customerEmail || '').trim();
    const currency = String(input.currency || 'NGN').toUpperCase();
    const txRef = input.txRef || genTxRef('DEP');

    const existing = await db.ref(`paymentCoreDeposits/${txRef}`).once('value');
    if (existing.exists()) {
      const row = existing.val();
      return { txRef, status: row.status, paymentLink: row.paymentLink, deposit: row };
    }

    const metadata = {
      ...(input.metadata || {}),
      kingAccountType: accountType,
      kingOwnerId: ownerId,
      purpose: input.metadata?.purpose || 'wallet_fund',
      platform: 'king_of_kings',
    };

    const res = await fetch(`${baseUrl}/api/create-payment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        amount,
        currency,
        customerName: input.customerName || '',
        customerEmail,
        customerPhone: input.customerPhone || '',
        tx_ref: txRef,
        metadata,
        redirect_url: await require('./receipts').successUrl(txRef, input.redirectUrl),
      }),
    });
    const pc = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(pc.error || e1.message || 'PaymentCore create-payment failed.');
    }

    const deposit = {
      txRef,
      paymentId: pc.paymentId || txRef,
      accountType,
      ownerId,
      amount,
      currency,
      customerEmail,
      feeIntent: input.feeIntent || null,
      status: 'pending',
      paymentLink: pc.paymentLink || null,
      paymentCoreStatus: pc.status || 'pending',
      actor: input.actor || '',
      createdAt: now(),
      updatedAt: now(),
      creditedAt: null,
      ledgerTransactionId: null,
    };
    await db.ref(`paymentCoreDeposits/${txRef}`).set(deposit);
    await require('./paymentSync').track(txRef, 'deposit').catch((e) => console.error('[PaymentCore] track failed:', e.message));
    return {
      txRef,
      paymentId: deposit.paymentId,
      paymentLink: deposit.paymentLink,
      status: 'pending',
      amount,
      currency,
      message: 'Complete payment on PaymentCore. Wallet will credit after verification.',
    };
  }
}

/**
 * Create a PaymentCore payment for a NON-wallet purpose (bulk verification,
 * advert campaign). Reuses the same PaymentCore integration/credentials as
 * wallet deposits; nothing is credited to any wallet.
 * Returns { paymentLink, paymentId }.
 */
async function createCheckoutPayment({ txRef, amount, currency = 'NGN', customerName = '', customerEmail, customerPhone = '', redirectUrl = '', metadata = {} }) {
  const body = JSON.stringify({
    amount: Number(amount),
    currency: String(currency || 'NGN').toUpperCase(),
    customerName,
    customerEmail,
    customerPhone,
    tx_ref: txRef,
    metadata: { ...metadata, platform: 'king_of_kings' },
    redirect_url: await require('./receipts').successUrl(txRef, redirectUrl),
  });
  let pc;
  try {
    pc = await pcFetch('/.netlify/functions/create-payment', { method: 'POST', body });
  } catch (e1) {
    try {
      pc = await pcFetch('/api/create-payment', { method: 'POST', body });
    } catch (e2) {
      throw new Error(e1.message || e2.message || 'PaymentCore create-payment failed.');
    }
  }
  await require('./paymentSync').track(txRef, 'checkout').catch((e) => console.error('[PaymentCore] track failed:', e.message));
  return { paymentLink: pc.paymentLink || pc.payment_link || pc.link || null, paymentId: pc.paymentId || pc.tx_ref || txRef, raw: pc };
}

module.exports = {
  createCheckoutPayment,
  genTxRef,
  createDeposit: createDepositResilient,
  verifyDeposit,
  resolvePayment,
  processWebhook,
  getConfig,
};
