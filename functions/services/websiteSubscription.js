'use strict';

/**
 * Website Subscription Engine (Phase 8)
 *
 * Lifecycle: NOT_SUBSCRIBED → ACTIVE → EXPIRING → EXPIRED → (renew) ACTIVE
 * Website data is NEVER deleted on expiry — only status becomes inactive.
 *
 * Paths:
 *   websiteSubscriptions/{schoolId}
 *   websiteSchools/{slug}   (branding — merged school-site data)
 */

const { db } = require('../utils/firebase');
const { requireFields } = require('../utils/validators');
const pricing = require('./pricing');
const walletEngine = require('./walletEngine');

function now() {
  return Date.now();
}

function addMonths(ts, months) {
  const d = new Date(ts);
  d.setMonth(d.getMonth() + months);
  return d.getTime();
}

function genSubId() {
  return `WEB-SUB-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

async function getSubscription(schoolId) {
  const snap = await db.ref(`websiteSubscriptions/${schoolId}`).once('value');
  if (!snap.exists()) {
    return { schoolId, status: 'NOT_SUBSCRIBED', active: false };
  }
  const sub = snap.val();
  const active = isActiveStatus(sub);
  return { ...sub, active };
}

/**
 * Load the single website record belonging to a school.
 * The website slug is owned by the subscription record, so a school can
 * never accidentally load/edit a second website through this API.
 */
async function getWebsiteSchool(schoolId) {
  const sub = await getSubscription(schoolId);
  if (!sub.websiteSlug) return { website: null, subscription: sub };
  const snap = await db.ref(`websiteSchools/${sub.websiteSlug}`).once('value');
  return {
    website: snap.exists() ? snap.val() : null,
    subscription: sub,
  };
}

const GRACE_MS = 3 * 24 * 60 * 60 * 1000; // 3 days after expiryDate

function isActiveStatus(sub) {
  if (!sub) return false;
  if (['CANCELLED', 'SUSPENDED', 'EXPIRED'].includes(sub.status)) return false;
  if (!['ACTIVE', 'EXPIRING'].includes(sub.status)) return false;
  if (!sub.expiryDate) return true;
  // Usable until end of post-expiry grace
  return now() <= sub.expiryDate + GRACE_MS;
}

/**
 * Whether public website should serve content for this school.
 */
async function isWebsiteActive(schoolId) {
  const sub = await getSubscription(schoolId);
  return !!sub.active;
}

/**
 * Activate or renew website by debiting school wallet.
 * plan: 'monthly' | 'annual'
 * Converts USD → NGN via Super Admin FX (throws if FX not configured).
 */
async function activateSubscription({ schoolId, plan, autoRenew, actor, websiteSlug }) {
  if (!schoolId) throw new Error('schoolId required.');
  const planInfo = await pricing.getWebsitePlanPriceUsd(plan);
  const conversion = await pricing.convertUsdToNgn(planInfo.amountUsd);
  const debitNgn = conversion.ngn;
  const reference = genSubId();

  const existing = await getSubscription(schoolId);
  const requestedSlug = websiteSlug
    ? String(websiteSlug).trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
    : '';
  const resolvedSlug = existing.websiteSlug || requestedSlug || null;

  // A school owns exactly one website slug. Once created, renewals cannot
  // silently move the subscription to another slug.
  if (resolvedSlug) {
    const siteSnap = await db.ref(`websiteSchools/${resolvedSlug}`).once('value');
    if (siteSnap.exists()) {
      const site = siteSnap.val() || {};
      if (site.schoolCoreId && site.schoolCoreId !== schoolId) {
        throw new Error('That website ID already belongs to another school. Choose a different website ID.');
      }
    }
  }

  const startDate = now();
  const months = planInfo.plan === 'monthly' ? 1 : 12;
  // If renewing while still active, extend from current expiry
  const base =
    existing.active && existing.expiryDate && existing.expiryDate > startDate
      ? existing.expiryDate
      : startDate;
  const expiryDate = addMonths(base, months);

  // School → Platform with compensating rollback if platform credit fails.
  await walletEngine.transferWallet({
    from: { accountType: 'school', ownerId: schoolId },
    to: { accountType: 'platform', ownerId: 'PLATFORM' },
    amount: debitNgn,
    category: 'website_subscription',
    description: `School website subscription (${planInfo.plan})`,
    reference,
    actor: actor || '',
    source: 'websiteSubscription',
  });

  const record = {
    subscriptionId: existing.subscriptionId || reference,
    schoolId,
    websiteSlug: resolvedSlug,
    plan: planInfo.plan,
    currency: 'USD',
    amountUsd: planInfo.amountUsd,
    amountNgn: debitNgn,
    fxRate: conversion.rate,
    startDate: existing.active ? existing.startDate || startDate : startDate,
    expiryDate,
    status: 'ACTIVE',
    autoRenew: !!autoRenew,
    lastPaymentReference: reference,
    nextBillingDate: expiryDate,
    createdAt: existing.createdAt || startDate,
    updatedAt: startDate,
  };

  await db.ref(`websiteSubscriptions/${schoolId}`).set(record);

  // Ensure website school flag
  if (record.websiteSlug) {
    await db.ref(`websiteSchools/${record.websiteSlug}/subscriptionStatus`).set('ACTIVE');
    await db.ref(`websiteSchools/${record.websiteSlug}/schoolCoreId`).set(schoolId);
  }

  return {
    success: true,
    subscription: record,
    message: `Website subscription active until ${new Date(expiryDate).toISOString().slice(0, 10)}.`,
  };
}

async function setAutoRenew(schoolId, autoRenew, actor) {
  const snap = await db.ref(`websiteSubscriptions/${schoolId}`).once('value');
  if (!snap.exists()) throw new Error('No subscription found.');
  await db.ref(`websiteSubscriptions/${schoolId}`).update({
    autoRenew: !!autoRenew,
    updatedAt: now(),
    updatedBy: actor || '',
  });
  return { success: true, autoRenew: !!autoRenew };
}

async function cancelSubscription(schoolId, actor) {
  const snap = await db.ref(`websiteSubscriptions/${schoolId}`).once('value');
  if (!snap.exists()) throw new Error('No subscription found.');
  await db.ref(`websiteSubscriptions/${schoolId}`).update({
    status: 'CANCELLED',
    autoRenew: false,
    updatedAt: now(),
    cancelledBy: actor || '',
  });
  return { success: true, status: 'CANCELLED' };
}

/**
 * Mark expired subscriptions inactive. Does NOT delete websiteSchools data.
 * Safe to run on a schedule (call from a Netlify scheduled function later).
 */
async function processExpirations() {
  const snap = await db.ref('websiteSubscriptions').once('value');
  if (!snap.exists()) return { expired: 0, expiring: 0 };

  const updates = {};
  let expired = 0;
  let expiring = 0;
  const t = now();

  snap.forEach((c) => {
    const sub = c.val();
    const schoolId = c.key;
    if (!sub || !sub.expiryDate) return;
    if (['CANCELLED', 'EXPIRED', 'SUSPENDED'].includes(sub.status)) return;

    // Before expiry but within 3 days → EXPIRING (warning)
    if (sub.expiryDate > t && sub.expiryDate - t <= GRACE_MS && sub.status === 'ACTIVE') {
      updates[`websiteSubscriptions/${schoolId}/status`] = 'EXPIRING';
      updates[`websiteSubscriptions/${schoolId}/updatedAt`] = t;
      expiring++;
      return;
    }

    // Past expiry but inside grace → stay EXPIRING (still usable)
    if (t > sub.expiryDate && t <= sub.expiryDate + GRACE_MS) {
      if (sub.status !== 'EXPIRING') {
        updates[`websiteSubscriptions/${schoolId}/status`] = 'EXPIRING';
        updates[`websiteSubscriptions/${schoolId}/updatedAt`] = t;
        expiring++;
      }
      return;
    }

    // Past expiry + grace → EXPIRED (inactive; data kept)
    if (t > sub.expiryDate + GRACE_MS) {
      updates[`websiteSubscriptions/${schoolId}/status`] = 'EXPIRED';
      updates[`websiteSubscriptions/${schoolId}/updatedAt`] = t;
      if (sub.websiteSlug) {
        updates[`websiteSchools/${sub.websiteSlug}/subscriptionStatus`] = 'EXPIRED';
      }
      expired++;
    }
  });

  if (Object.keys(updates).length) await db.ref().update(updates);
  return { expired, expiring };
}

/**
 * Auto-renew subscriptions due within the next day when autoRenew is on.
 */
async function acquireRenewalLock(schoolId) {
  const ref = db.ref(`websiteRenewalLocks/${schoolId}`);
  const timeout = 60000;
  const result = await ref.transaction((lock) => {
    if (!lock || (lock.expiresAt || 0) < now()) {
      return { locked: true, createdAt: now(), expiresAt: now() + timeout };
    }
    return; // abort
  });
  return !!result.committed;
}

async function releaseRenewalLock(schoolId) {
  try {
    await db.ref(`websiteRenewalLocks/${schoolId}`).remove();
  } catch (e) {
    console.error('renewal lock release', e.message);
  }
}

async function processAutoRenewals() {
  const snap = await db.ref('websiteSubscriptions').once('value');
  if (!snap.exists()) return { renewed: 0, failed: 0, skipped: 0 };

  const t = now();
  const windowMs = 24 * 60 * 60 * 1000;
  let renewed = 0;
  let failed = 0;
  let skipped = 0;
  const failures = [];

  const entries = [];
  snap.forEach((c) => entries.push({ schoolId: c.key, sub: c.val() }));

  for (const { schoolId, sub } of entries) {
    if (!sub || !sub.autoRenew) continue;
    if (!['ACTIVE', 'EXPIRING'].includes(sub.status)) continue;
    if (!sub.expiryDate || sub.expiryDate - t > windowMs) continue;

    // Idempotency: skip if already renewed for this expiry window
    if (sub.lastRenewalForExpiry && sub.lastRenewalForExpiry === sub.expiryDate) {
      skipped++;
      continue;
    }

    const locked = await acquireRenewalLock(schoolId);
    if (!locked) {
      skipped++;
      continue;
    }

    try {
      // Re-read under lock
      const freshSnap = await db.ref(`websiteSubscriptions/${schoolId}`).once('value');
      const fresh = freshSnap.val();
      if (!fresh || !fresh.autoRenew) {
        skipped++;
        continue;
      }
      if (fresh.lastRenewalForExpiry && fresh.lastRenewalForExpiry === fresh.expiryDate) {
        skipped++;
        continue;
      }

      const priorExpiry = fresh.expiryDate;
      await activateSubscription({
        schoolId,
        plan: fresh.plan || 'annual',
        autoRenew: true,
        actor: 'auto_renew',
        websiteSlug: fresh.websiteSlug,
      });
      await db.ref(`websiteSubscriptions/${schoolId}`).update({
        lastRenewalForExpiry: priorExpiry,
        lastRenewalAt: now(),
        lastRenewalError: null,
      });
      renewed++;
    } catch (err) {
      failed++;
      failures.push({ schoolId, error: err.message });
      await db.ref(`websiteSubscriptions/${schoolId}`).update({
        lastRenewalError: err.message,
        updatedAt: now(),
      });
    } finally {
      await releaseRenewalLock(schoolId);
    }
  }

  return { renewed, failed, skipped, failures };
}

/**
 * Create website branding record (school-site shape) only if subscription allows
 * OR as draft until paid. Brief: pay first then activate.
 * This helper assumes payment already succeeded via activateSubscription.
 */
async function upsertWebsiteSchool(schoolId, websiteData, userEmail) {
  requireFields(websiteData, ['id', 'name']);

  const sub = await getSubscription(schoolId);
  if (!sub.active) {
    throw new Error('Active website subscription required. Choose a plan and pay from school wallet first.');
  }

  const requestedSlug = String(websiteData.id)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  if (!requestedSlug) throw new Error('A valid website ID is required.');

  // One-school/one-site rule: once the subscription has a slug, that slug
  // is authoritative and cannot be changed by the editor.
  const slug = sub.websiteSlug || requestedSlug;
  if (sub.websiteSlug && requestedSlug !== sub.websiteSlug) {
    throw new Error(`This school already owns website "${sub.websiteSlug}". A school can have only one website.`);
  }

  const existingSnap = await db.ref(`websiteSchools/${slug}`).once('value');
  const existing = existingSnap.exists() ? existingSnap.val() : {};

  // Never let one school's editor overwrite another school's website.
  if (existing.schoolCoreId && existing.schoolCoreId !== schoolId) {
    throw new Error('That website ID already belongs to another school.');
  }

  const record = {
    ...existing,
    ...websiteData,
    id: slug,
    schoolCoreId: schoolId,
    platform: 'school-site',
    subscriptionStatus: 'ACTIVE',
    updatedAt: now(),
    updatedBy: userEmail || '',
    createdAt: existing.createdAt || now(),
  };

  await db.ref(`websiteSchools/${slug}`).set(record);
  await db.ref(`websiteSubscriptions/${schoolId}/websiteSlug`).set(slug);

  return { success: true, website: record };
}

/**
 * PUBLIC read for the live school website (index.html). No auth — this is
 * meant to be shown to anonymous visitors. Only serves content while the
 * website subscription is active, otherwise returns { website: null }.
 * Accepts either a schoolId (SchoolCore ID, e.g. "SCH-XXXXXX") or a slug
 * directly (e.g. from a branded domain lookup / ?school= query param).
 */
async function getPublicWebsite({ schoolId, slug } = {}) {
  let targetSlug = slug ? String(slug).trim().toLowerCase() : '';
  let active = true;

  if (schoolId) {
    const sub = await getSubscription(schoolId);
    if (!targetSlug) targetSlug = sub.websiteSlug || '';
    active = isActiveStatus(sub);
  }
  if (!targetSlug) return { website: null };

  const snap = await db.ref(`websiteSchools/${targetSlug}`).once('value');
  const website = snap.exists() ? snap.val() : null;
  if (!website || !active) return { website: null };

  return { website };
}

module.exports = {
  getSubscription,
  getWebsiteSchool,
  getPublicWebsite,
  isWebsiteActive,
  activateSubscription,
  setAutoRenew,
  cancelSubscription,
  processExpirations,
  processAutoRenewals,
  upsertWebsiteSchool,
};
