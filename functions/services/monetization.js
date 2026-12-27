'use strict';

/**
 * Platform monetization settings — all Super-Admin controlled.
 *
 *   platformSettings/verificationPricing  – bulk academic verification
 *   platformSettings/adSettings           – advert pricing, duration, toast timing
 *
 * Single verification is ALWAYS free (not configurable here by design).
 */

const { db } = require('../utils/firebase');
const { logPlatformAudit } = require('./audit');

const DEFAULT_VERIFICATION = { pricePerRecord: 850, currency: 'NGN', maxBatchSize: 1000, bulkEnabled: true };
const DEFAULT_ADS = {
  pricePerMonth: 8,        // charged per month
  currency: 'USD',         // USD, or NGN (converted with platformSettings/fx.usdToNgn)
  daysPerMonth: 30,        // how long one paid month runs
  maxMonths: 12,
  toastSeconds: 4,         // how long a toast stays on screen
  minIntervalSec: 25,      // random gap between toasts (min)
  maxIntervalSec: 55,      // random gap between toasts (max)
  firstDelaySec: 8,        // delay before the first toast on a page
  maxPerSession: 12,       // cap per page-visit so users are not spammed
  enabled: true,           // master switch for toast adverts
  selfServeEnabled: true,  // master switch for the public "Advertise" page
};

function num(v, d, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, n));
}

async function getVerificationPricing() {
  const snap = await db.ref('platformSettings/verificationPricing').once('value');
  const v = snap.exists() ? (snap.val() || {}) : {};
  return {
    pricePerRecord: Number(v.pricePerRecord) > 0 ? Number(v.pricePerRecord) : DEFAULT_VERIFICATION.pricePerRecord,
    currency: String(v.currency || DEFAULT_VERIFICATION.currency).toUpperCase(),
    maxBatchSize: num(v.maxBatchSize, DEFAULT_VERIFICATION.maxBatchSize, 1, 20000),
    bulkEnabled: v.bulkEnabled === undefined ? true : !!v.bulkEnabled,
    updatedAt: v.updatedAt || null,
  };
}

async function getAdSettings() {
  const snap = await db.ref('platformSettings/adSettings').once('value');
  const v = snap.exists() ? (snap.val() || {}) : {};
  const d = DEFAULT_ADS;
  const minI = num(v.minIntervalSec, d.minIntervalSec, 5, 3600);
  const maxI = Math.max(minI, num(v.maxIntervalSec, d.maxIntervalSec, 5, 7200));
  return {
    pricePerMonth: Number(v.pricePerMonth) > 0 ? Number(v.pricePerMonth) : d.pricePerMonth,
    currency: ['USD', 'NGN'].includes(String(v.currency || '').toUpperCase()) ? String(v.currency).toUpperCase() : d.currency,
    daysPerMonth: num(v.daysPerMonth, d.daysPerMonth, 1, 366),
    maxMonths: num(v.maxMonths, d.maxMonths, 1, 36),
    toastSeconds: num(v.toastSeconds, d.toastSeconds, 2, 30),
    minIntervalSec: minI,
    maxIntervalSec: maxI,
    firstDelaySec: num(v.firstDelaySec, d.firstDelaySec, 0, 300),
    maxPerSession: num(v.maxPerSession, d.maxPerSession, 1, 100),
    enabled: v.enabled === undefined ? d.enabled : !!v.enabled,
    selfServeEnabled: v.selfServeEnabled === undefined ? d.selfServeEnabled : !!v.selfServeEnabled,
    updatedAt: v.updatedAt || null,
  };
}

async function saveVerificationPricing(data = {}, actor = '') {
  const cur = await getVerificationPricing();
  const next = {
    pricePerRecord: Number(data.pricePerRecord) > 0 ? Number(data.pricePerRecord) : cur.pricePerRecord,
    currency: String(data.currency || cur.currency).toUpperCase() === 'USD' ? 'USD' : 'NGN',
    maxBatchSize: num(data.maxBatchSize, cur.maxBatchSize, 1, 20000),
    bulkEnabled: data.bulkEnabled === undefined ? cur.bulkEnabled : !!data.bulkEnabled,
    updatedAt: Date.now(),
    updatedBy: String((actor && actor.email) || actor || ''),
  };
  await db.ref('platformSettings/verificationPricing').set(next);
  try { await logPlatformAudit('Verification pricing updated', { detail: `${next.pricePerRecord} ${next.currency}/record · max batch ${next.maxBatchSize}`, by: next.updatedBy }); } catch (_) {}
  return { success: true, pricing: await getVerificationPricing() };
}

async function saveAdSettings(data = {}, actor = '') {
  const cur = await getAdSettings();
  const pick = (k, min, max) => num(data[k], cur[k], min, max);
  const minI = pick('minIntervalSec', 5, 3600);
  const next = {
    pricePerMonth: Number(data.pricePerMonth) > 0 ? Number(data.pricePerMonth) : cur.pricePerMonth,
    currency: ['USD', 'NGN'].includes(String(data.currency || '').toUpperCase()) ? String(data.currency).toUpperCase() : cur.currency,
    daysPerMonth: pick('daysPerMonth', 1, 366),
    maxMonths: pick('maxMonths', 1, 36),
    toastSeconds: pick('toastSeconds', 2, 30),
    minIntervalSec: minI,
    maxIntervalSec: Math.max(minI, pick('maxIntervalSec', 5, 7200)),
    firstDelaySec: pick('firstDelaySec', 0, 300),
    maxPerSession: pick('maxPerSession', 1, 100),
    enabled: data.enabled === undefined ? cur.enabled : !!data.enabled,
    selfServeEnabled: data.selfServeEnabled === undefined ? cur.selfServeEnabled : !!data.selfServeEnabled,
    updatedAt: Date.now(),
    updatedBy: String((actor && actor.email) || actor || ''),
  };
  await db.ref('platformSettings/adSettings').set(next);
  try { await logPlatformAudit('Advert settings updated', { detail: `${next.currency} ${next.pricePerMonth}/month · ${next.daysPerMonth} days · toast ${next.toastSeconds}s`, by: next.updatedBy }); } catch (_) {}
  return { success: true, settings: await getAdSettings() };
}

/** Public, non-sensitive snapshot for the Advertise page and verification page. */
async function getPublicPricing() {
  const [v, a] = await Promise.all([getVerificationPricing(), getAdSettings()]);
  return {
    verification: { pricePerRecord: v.pricePerRecord, currency: v.currency, maxBatchSize: v.maxBatchSize, bulkEnabled: v.bulkEnabled },
    ads: { pricePerMonth: a.pricePerMonth, currency: a.currency, daysPerMonth: a.daysPerMonth, maxMonths: a.maxMonths, selfServeEnabled: a.selfServeEnabled },
  };
}

module.exports = { getVerificationPricing, getAdSettings, saveVerificationPricing, saveAdSettings, getPublicPricing };
