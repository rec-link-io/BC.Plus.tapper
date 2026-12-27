'use strict';

/**
 * Platform ad campaigns (toast adverts) — separate from the legacy
 * `platformAds` home carousel in app.html, which is untouched.
 *
 *   adCampaigns/{adId}   campaign record (status, copy, link, dates, counters)
 *   adCreatives/{adId}   small logo/image data URL (kept out of the hot node)
 *   adOrders/{orderId}   payment orders (new campaign or renewal)
 *
 * Advertisers have NO accounts. Their credential is the Ad ID, which is long
 * and random (AD-XXXX-XXXX-XXXX) and only shown to them after payment.
 *
 * Paid campaigns go live automatically once Payment Core confirms payment
 * (verified on the backend). Duration = months × daysPerMonth (Super Admin
 * setting). When a campaign passes its expiry the system stops serving it and
 * marks it 'expired'. Super Admin can reactivate, pause, add or delete.
 */

const crypto = require('crypto');
const { db } = require('../utils/firebase');
const monetization = require('./monetization');
const paymentCoreAdapter = require('./paymentCoreAdapter');

const DAY = 24 * 60 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const now = () => Date.now();

function newAdId() {
  const part = () => Array.from({ length: 4 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
  return `AD-${part()}-${part()}-${part()}`;
}
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '').trim());

function cleanLink(url) {
  const u = String(url || '').trim();
  if (!/^https:\/\/[^\s"'<>]{3,500}$/i.test(u)) throw new Error('Link must be a full https:// address.');
  return u;
}
function cleanImage(data) {
  if (!data) return '';
  const m = String(data).match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error('Logo must be a PNG, JPG or WebP image.');
  if (Buffer.byteLength(m[2], 'base64') > 120 * 1024) throw new Error('Logo is too large (max 120 KB).');
  return data;
}
function validateCopy(d) {
  const title = clean(d.title, 60);
  const message = clean(d.message, 160);
  if (title.length < 2) throw new Error('Add a short title (e.g. your brand name).');
  if (message.length < 8) throw new Error('Write a short advert message (at least 8 characters).');
  return { title, message, linkUrl: cleanLink(d.linkUrl) };
}
const isLive = (ad, t = now()) => ad && ad.status === 'active' && Number(ad.expiresAt || 0) > t;

/* ───────────────────────── public serving ───────────────────────── */

let _cache = { at: 0, list: [] };
async function liveAds() {
  if (now() - _cache.at < 20000) return _cache.list;
  const snap = await db.ref('adCampaigns').orderByChild('status').equalTo('active').once('value');
  const t = now();
  const list = [];
  const expired = [];
  if (snap.exists()) snap.forEach((c) => {
    const v = c.val() || {};
    if (isLive(v, t)) list.push({ id: c.key, ...v });
    else expired.push(c.key);
  });
  // Lazy expiry sweep (fire and forget).
  expired.forEach((id) => db.ref(`adCampaigns/${id}`).update({ status: 'expired', updatedAt: t }).catch(() => {}));
  _cache = { at: t, list };
  return list;
}
function invalidateCache() { _cache = { at: 0, list: [] }; }

/** Random pick across live ads; avoids repeating `exclude` when possible. */
async function pickAd({ placement = 'all', exclude = [] } = {}) {
  const settings = await monetization.getAdSettings();
  if (!settings.enabled) return { ad: null, settings: publicSettings(settings) };
  let list = await liveAds();
  const place = String(placement || 'all').toLowerCase();
  list = list.filter((a) => {
    const p = Array.isArray(a.placements) && a.placements.length ? a.placements.map((x) => String(x).toLowerCase()) : ['all'];
    return p.includes('all') || p.includes(place);
  });
  const ex = new Set((Array.isArray(exclude) ? exclude : []).map(String));
  const fresh = list.filter((a) => !ex.has(a.id));
  const pool = fresh.length ? fresh : list;
  if (!pool.length) return { ad: null, settings: publicSettings(settings) };
  const ad = pool[crypto.randomInt(pool.length)];
  const imgSnap = await db.ref(`adCreatives/${ad.id}`).once('value');
  return {
    ad: { id: ad.id, title: ad.title, message: ad.message, linkUrl: ad.linkUrl, image: imgSnap.exists() ? imgSnap.val() : (ad.imageUrl || '') },
    settings: publicSettings(settings),
  };
}
function publicSettings(s) {
  return { enabled: s.enabled, toastSeconds: s.toastSeconds, minIntervalSec: s.minIntervalSec, maxIntervalSec: s.maxIntervalSec, firstDelaySec: s.firstDelaySec, maxPerSession: s.maxPerSession };
}

async function recordEvent(adId, type) {
  const id = String(adId || '').trim().toUpperCase();
  if (!/^AD-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(id) && !/^[A-Z0-9-]{4,40}$/.test(id)) return { ok: false };
  const field = type === 'click' ? 'clicks' : 'impressions';
  const ref = db.ref(`adCampaigns/${id}/${field}`);
  await ref.transaction((c) => (Number(c) || 0) + 1);
  return { ok: true };
}

/* ───────────────────────── self-serve orders (public) ───────────────────────── */

async function orderAmount(months) {
  const s = await monetization.getAdSettings();
  const m = Math.floor(Number(months));
  if (!Number.isFinite(m) || m < 1 || m > s.maxMonths) throw new Error(`Choose between 1 and ${s.maxMonths} month(s).`);
  let amount = Math.round(s.pricePerMonth * m * 100) / 100;
  let currency = s.currency;
  let usdAmount = null;
  if (s.currency === 'NGN') {
    // Super Admin priced the advert in NGN directly.
  }
  return { settings: s, months: m, amount, currency, usdAmount };
}

async function startOrder({ adId, months, copy, email, name, returnUrl, kind }) {
  const o = await orderAmount(months);
  if (!o.settings.selfServeEnabled) throw new Error('Advert sales are temporarily closed.');
  const orderId = `ORD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const txRef = paymentCoreAdapter.genTxRef('ADV');
  const ts = now();
  const order = {
    orderId, txRef, adId, kind, months: o.months, amount: o.amount, currency: o.currency,
    daysPerMonth: o.settings.daysPerMonth,
    advertiserEmail: email, advertiserName: name, status: 'awaiting_payment', createdAt: ts, updatedAt: ts,
  };
  await db.ref(`adOrders/${orderId}`).set(order);
  await db.ref(`paymentCoreCheckouts/${txRef}`).set({ txRef, purpose: 'ad_campaign', refId: orderId, amount: o.amount, currency: o.currency, status: 'pending', createdAt: ts, updatedAt: ts });
  const base = /^https:\/\/[^\s]+$/.test(String(returnUrl || '')) ? String(returnUrl).split('?')[0] : '';
  const redirectUrl = base ? `${base}?order=${encodeURIComponent(orderId)}` : '';
  let pay;
  try {
    pay = await paymentCoreAdapter.createCheckoutPayment({
      txRef, amount: o.amount, currency: o.currency, customerName: name || 'Advertiser', customerEmail: email, redirectUrl,
      metadata: { purpose: 'ad_campaign', orderId, adId, months: o.months },
    });
  } catch (err) {
    await db.ref(`adOrders/${orderId}`).update({ status: 'payment_init_failed', error: String(err.message || err).slice(0, 300), updatedAt: now() });
    throw new Error(`Could not start payment: ${err.message}`);
  }
  await db.ref(`adOrders/${orderId}`).update({ paymentLink: pay.paymentLink || null, updatedAt: now() });
  return { orderId, paymentLink: pay.paymentLink || null, amount: o.amount, currency: o.currency, months: o.months };
}

/** New campaign: stored as pending_payment (never served) until payment is confirmed. */
async function createCampaignOrder(d = {}, ctx = {}) {
  const copy = validateCopy(d);
  const image = cleanImage(d.imageData);
  const email = clean(d.email, 160);
  if (!emailOk(email)) throw new Error('Enter a valid email address — your Ad ID and receipt are tied to it.');
  const name = clean(d.advertiserName, 120);
  const adId = newAdId();
  const ts = now();
  await db.ref(`adCampaigns/${adId}`).set({
    adId, ...copy, source: 'paid', status: 'pending_payment', placements: ['all'],
    advertiser: { name, email }, impressions: 0, clicks: 0, totalMonthsPaid: 0,
    createdAt: ts, updatedAt: ts, startsAt: null, expiresAt: 0,
  });
  if (image) await db.ref(`adCreatives/${adId}`).set(image);
  try {
    const order = await startOrder({ adId, months: d.months || 1, copy, email, name, returnUrl: d.returnUrl, kind: 'new' });
    return { success: true, adId, ...order };
  } catch (err) {
    await db.ref(`adCampaigns/${adId}`).remove().catch(() => {});
    await db.ref(`adCreatives/${adId}`).remove().catch(() => {});
    throw err;
  }
}

async function lookupAd({ adId }) {
  const id = String(adId || '').trim().toUpperCase();
  if (!/^AD-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(id)) throw new Error('That is not a valid Ad ID (format AD-XXXX-XXXX-XXXX).');
  const snap = await db.ref(`adCampaigns/${id}`).once('value');
  if (!snap.exists()) throw new Error('Ad ID not found. Check it and try again.');
  const ad = snap.val() || {};
  if (ad.status === 'pending_payment' || ad.status === 'deleted') throw new Error('Ad ID not found. Check it and try again.');
  const t = now();
  const live = isLive(ad, t);
  const imgSnap = await db.ref(`adCreatives/${id}`).once('value');
  return {
    success: true, adId: id,
    ad: { title: ad.title, message: ad.message, linkUrl: ad.linkUrl, image: imgSnap.exists() ? imgSnap.val() : '', status: live ? 'active' : (ad.status === 'paused' ? 'paused' : 'expired'),
      expiresAt: ad.expiresAt || null, impressions: ad.impressions || 0, clicks: ad.clicks || 0 },
  };
}

async function renewCampaign(d = {}) {
  const l = await lookupAd({ adId: d.adId });
  const ad = (await db.ref(`adCampaigns/${l.adId}`).once('value')).val() || {};
  const email = clean(d.email || (ad.advertiser && ad.advertiser.email), 160);
  if (!emailOk(email)) throw new Error('Enter a valid email address for the payment receipt.');
  const order = await startOrder({ adId: l.adId, months: d.months || 1, email, name: (ad.advertiser && ad.advertiser.name) || '', returnUrl: d.returnUrl, kind: 'renewal' });
  return { success: true, adId: l.adId, ...order };
}

async function deleteCampaign({ adId }) {
  const l = await lookupAd({ adId });
  await db.ref(`adCampaigns/${l.adId}`).update({ status: 'deleted', deletedAt: now(), updatedAt: now() });
  await db.ref(`adCreatives/${l.adId}`).remove().catch(() => {});
  invalidateCache();
  return { success: true, adId: l.adId, message: 'Your advert has been deleted.' };
}

/** Verify payment on the backend, then activate/extend exactly once. */
async function settleOrderPayment(orderId) {
  const ref = db.ref(`adOrders/${orderId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Advert order not found.');
  const order = snap.val();
  if (order.status === 'activated') return { status: 'activated', alreadyProcessed: true, adId: order.adId, expiresAt: order.expiresAt };

  const ver = await paymentCoreAdapter.verifyDeposit(order.txRef);
  if (!ver.verified) return { status: 'awaiting_payment', message: 'Payment not confirmed yet.', paymentCoreStatus: ver.status || 'pending' };
  const paid = Number(ver.amount);
  const cur = String(ver.currency || order.currency).toUpperCase();
  if (!Number.isFinite(paid) || paid + 0.0001 < Number(order.amount) || cur !== String(order.currency).toUpperCase()) {
    await ref.update({ status: 'amount_mismatch', updatedAt: now() });
    throw new Error('The amount paid does not match the order. Contact support with your order reference.');
  }
  // Claim activation once.
  const claim = await ref.transaction((c) => {
    if (!c) return c;
    if (c.status === 'awaiting_payment' || c.status === 'payment_init_failed') return { ...c, status: 'activating', paidAt: now(), updatedAt: now() };
    return;
  });
  if (!claim.committed) {
    const cur2 = (await ref.once('value')).val() || {};
    return { status: cur2.status, alreadyProcessed: cur2.status === 'activated', adId: cur2.adId, expiresAt: cur2.expiresAt || null };
  }
  const adRef = db.ref(`adCampaigns/${order.adId}`);
  const adSnap = await adRef.once('value');
  const ad = adSnap.val() || {};
  const t = now();
  const base = isLive(ad, t) ? Number(ad.expiresAt) : t; // renewals stack onto remaining time
  const expiresAt = base + order.months * order.daysPerMonth * DAY;
  await adRef.update({
    status: 'active', startsAt: ad.startsAt || t, expiresAt, updatedAt: t,
    totalMonthsPaid: (Number(ad.totalMonthsPaid) || 0) + order.months,
    lastPaidAt: t,
  });
  await ref.update({ status: 'activated', activatedAt: t, expiresAt, updatedAt: t });
  await db.ref(`paymentCoreCheckouts/${order.txRef}`).update({ status: 'paid', paidAt: t, updatedAt: t });
  invalidateCache();
  return { status: 'activated', alreadyProcessed: false, adId: order.adId, expiresAt };
}

async function confirmOrder({ orderId }) {
  const r = await settleOrderPayment(String(orderId || '').trim());
  return { success: true, ...r };
}

/* ───────────────────────── Super Admin ───────────────────────── */

async function adminListAds() {
  const [snap, ordersSnap] = await Promise.all([db.ref('adCampaigns').once('value'), db.ref('adOrders').once('value')]);
  const t = now();
  const ads = [];
  if (snap.exists()) snap.forEach((c) => {
    const v = c.val() || {};
    if (v.status === 'deleted' || v.status === 'pending_payment') return;
    const live = isLive(v, t);
    const status = live ? 'active' : (v.status === 'paused' ? 'paused' : 'expired');
    if (v.status === 'active' && !live) db.ref(`adCampaigns/${c.key}`).update({ status: 'expired', updatedAt: t }).catch(() => {});
    ads.push({ id: c.key, adId: c.key, title: v.title, message: v.message, linkUrl: v.linkUrl, source: v.source || 'admin', status,
      startsAt: v.startsAt || null, expiresAt: v.expiresAt || null, impressions: v.impressions || 0, clicks: v.clicks || 0,
      advertiser: v.advertiser || null, placements: v.placements || ['all'], totalMonthsPaid: v.totalMonthsPaid || 0, createdAt: v.createdAt || 0 });
  });
  ads.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const orders = [];
  if (ordersSnap.exists()) ordersSnap.forEach((c) => { const o = c.val() || {}; if (o.status === 'activated') orders.push({ orderId: o.orderId, adId: o.adId, months: o.months, amount: o.amount, currency: o.currency, paidAt: o.paidAt || null, kind: o.kind }); });
  orders.sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0));
  const revenue = orders.reduce((m, o) => { m[o.currency] = (m[o.currency] || 0) + Number(o.amount || 0); return m; }, {});
  invalidateCache();
  return { success: true, ads, orders: orders.slice(0, 100), revenue };
}

async function adminGetAdCreative({ adId }) {
  const s = await db.ref(`adCreatives/${String(adId || '').trim()}`).once('value');
  return { success: true, image: s.exists() ? s.val() : '' };
}

/** Create or edit a campaign directly (no payment). `days` sets/extends the run. */
async function adminSaveAd(d = {}, actor = '') {
  const copy = validateCopy(d);
  const image = d.imageData ? cleanImage(d.imageData) : null;
  const placements = (Array.isArray(d.placements) && d.placements.length ? d.placements : ['all']).map((p) => clean(p, 24).toLowerCase()).filter(Boolean).slice(0, 10);
  const t = now();
  let adId = String(d.adId || '').trim().toUpperCase();
  const isNew = !adId;
  if (isNew) adId = newAdId();
  const ref = db.ref(`adCampaigns/${adId}`);
  const cur = (await ref.once('value')).val() || {};
  if (!isNew && !Object.keys(cur).length) throw new Error('Campaign not found.');
  const days = Number(d.days);
  const patch = { adId, ...copy, placements, updatedAt: t, source: cur.source || 'admin' };
  if (isNew) Object.assign(patch, { impressions: 0, clicks: 0, createdAt: t, advertiser: { name: clean(d.advertiserName, 120), email: clean(d.advertiserEmail, 160) }, status: 'active', startsAt: t, expiresAt: t + (Number.isFinite(days) && days > 0 ? days : 30) * DAY });
  else if (Number.isFinite(days) && days > 0) {
    const base = isLive(cur, t) ? Number(cur.expiresAt) : t;
    Object.assign(patch, { status: 'active', startsAt: cur.startsAt || t, expiresAt: base + days * DAY });
  }
  await ref.update(patch);
  if (image) await db.ref(`adCreatives/${adId}`).set(image);
  invalidateCache();
  return { success: true, adId, created: isNew };
}

async function adminSetStatus({ adId, status, days }) {
  const id = String(adId || '').trim().toUpperCase();
  const ref = db.ref(`adCampaigns/${id}`);
  const cur = (await ref.once('value')).val();
  if (!cur) throw new Error('Campaign not found.');
  const t = now();
  if (status === 'paused') await ref.update({ status: 'paused', updatedAt: t });
  else if (status === 'active') {
    // Reactivate: if already expired, restart for `days` (default 30) from now; otherwise resume.
    const d = Number(days) > 0 ? Number(days) : 30;
    const expiresAt = Number(cur.expiresAt || 0) > t ? Number(cur.expiresAt) : t + d * DAY;
    await ref.update({ status: 'active', expiresAt, startsAt: cur.startsAt || t, updatedAt: t });
  } else throw new Error('Unknown status.');
  invalidateCache();
  return { success: true, adId: id };
}

async function adminDeleteAd({ adId }) {
  const id = String(adId || '').trim().toUpperCase();
  if (!id) throw new Error('adId required.');
  await db.ref(`adCampaigns/${id}`).update({ status: 'deleted', deletedAt: now(), updatedAt: now() });
  await db.ref(`adCreatives/${id}`).remove().catch(() => {});
  invalidateCache();
  return { success: true, adId: id };
}

module.exports = {
  pickAd, recordEvent, createCampaignOrder, lookupAd, renewCampaign, deleteCampaign, confirmOrder, settleOrderPayment,
  adminListAds, adminGetAdCreative, adminSaveAd, adminSetStatus, adminDeleteAd, orderAmount,
};
