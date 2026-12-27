'use strict';
// Backup for a missing PaymentCore webhook: ask PaymentCore about pending payments.
// TrustRecord never cancels on its own. It cancels only when PaymentCore says "cancelled".
const { db } = require('../utils/firebase');

const MIN = 60000;
const DAY = 1440 * MIN;

async function track(txRef, kind, createdAt = Date.now()) {
  await db.ref(`paymentPendingQueue/${txRef}`).set({ kind, createdAt, nextCheckAt: createdAt + 2 * MIN });
}

async function backfill(now) {
  if ((await db.ref('paymentSyncState/backfilled').once('value')).val()) return;
  for (const [node, kind] of [['paymentCoreDeposits', 'deposit'], ['paymentCoreCheckouts', 'checkout']]) {
    const all = (await db.ref(node).once('value')).val() || {};
    for (const [txRef, row] of Object.entries(all)) {
      if (['pending', 'paid', 'settling'].includes(row.status)) await track(txRef, kind, row.createdAt || now);
    }
  }
  await db.ref('paymentSyncState/backfilled').set(now);
}

async function syncOne(txRef, item, now) {
  const adapter = require('./paymentCoreAdapter');
  const queue = db.ref(`paymentPendingQueue/${txRef}`);
  const row = db.ref(`${item.kind === 'deposit' ? 'paymentCoreDeposits' : 'paymentCoreCheckouts'}/${txRef}`);
  const age = now - item.createdAt;
  const later = () => queue.update({ nextCheckAt: now + (age < 60 * MIN ? 5 * MIN : age < DAY ? 30 * MIN : 360 * MIN) });
  try {
    const current = (await row.once('value')).val();
    if (!current || ['credited', 'settled'].includes(current.status)) {
      // A credited school fee may still need its fee record; resolvePayment repeats that safely.
      if (current && item.kind === 'deposit') await adapter.resolvePayment(txRef, { actor: 'payment_sync' });
      await queue.remove();
      return 'done';
    }
    const v = await adapter.verifyDeposit(txRef);
    if (v.verified) {
      const result = item.kind === 'deposit'
        ? await adapter.resolvePayment(txRef, { actor: 'payment_sync' })
        : await require('./checkoutPayments').resolveCheckout(txRef, { actor: 'payment_sync' });
      if (['pending', 'processing'].includes(result && result.status)) { await later(); return 'waiting'; }
      await queue.remove();
      return 'fulfilled';
    }
    if (v.status === 'cancelled') {
      if (current.status === 'pending') await row.update({ status: 'cancelled', paymentCoreStatus: 'cancelled', updatedAt: now });
      // Look again later in case a late payment is confirmed; the webhook also still works.
      if (age >= DAY) await queue.remove(); else await queue.update({ nextCheckAt: now + 360 * MIN });
      return 'cancelled';
    }
    await later();
    return 'waiting';
  } catch (err) {
    console.error(`[payment-sync] ${txRef}: ${err.message}`);
    await later();
    return 'error';
  }
}

async function runSync(now = Date.now(), limit = 5) {
  await backfill(now);
  const queue = (await db.ref('paymentPendingQueue').once('value')).val() || {};
  const due = Object.entries(queue).filter(([, q]) => q.nextCheckAt <= now)
    .sort((a, b) => a[1].nextCheckAt - b[1].nextCheckAt).slice(0, limit);
  const started = Date.now();
  const results = {};
  for (const [txRef, item] of due) {
    if (Date.now() - started > 20000) break;
    results[txRef] = await syncOne(txRef, item, now);
  }
  return results;
}

module.exports = { track, runSync };
