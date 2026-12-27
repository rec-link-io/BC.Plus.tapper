'use strict';

/**
 * TrustRecord Data Protection Mode — keeps database traffic (Firebase downloads) low without touching any record.
 *
 *  - Smart caching : short-lived in-memory cache with in-flight de-duplication, so identical requests made at the
 *                    same time (or moments apart) cost ONE database read, not many.
 *  - AI resource control : per-school hourly/daily ceilings and result caching for the AI report engine, so the
 *                    assistant cannot silently turn into the biggest consumer of database reads.
 *  - Switch        : platform/dataProtection { enabled }. Default is ON. The super admin can turn it off.
 *
 * Nothing here deletes, hides or alters data. Caches live only in the memory of a running function instance
 * (they vanish on their own); the budgets are per-instance guard-rails, not billing-grade metering.
 */

const LIMITS = {
  protection: { reportCacheMs: 5 * 60e3, pulseCacheMs: 10 * 60e3, dashboardCacheMs: 2 * 60e3, auditRows: 120, ledgerRows: 100, reportsPerDay: 40, narrationsPerHour: 10, narrationCacheMs: 15 * 60e3, statsCacheMs: 30 * 60e3, directoryCacheMs: 10 * 60e3, pulseDomains: ['admissions', 'offices', 'examinations'] },
  normal: { reportCacheMs: 60e3, pulseCacheMs: 60e3, dashboardCacheMs: 30e3, auditRows: 300, ledgerRows: 200, reportsPerDay: 400, narrationsPerHour: 100, narrationCacheMs: 2 * 60e3, statsCacheMs: 5 * 60e3, directoryCacheMs: 2 * 60e3, pulseDomains: ['admissions', 'results', 'examinations', 'offices', 'teachers', 'finance'] }
};

/* ───────────── cache ───────────── */
const stores = new Map();
function store(name) { if (!stores.has(name)) stores.set(name, new Map()); return stores.get(name); }
/** cached(store, key, ttlMs, producer): returns the fresh value, or shares one in-flight producer call. Errors are never cached. */
async function cached(storeMap, key, ttlMs, producer, max = 300) {
  const now = Date.now(); const hit = storeMap.get(key);
  if (hit && hit.exp > now) return hit.promise;
  const promise = Promise.resolve().then(producer);
  storeMap.set(key, { exp: now + Math.max(0, ttlMs), promise });
  promise.catch(() => { if (storeMap.get(key) && storeMap.get(key).promise === promise) storeMap.delete(key); });
  if (storeMap.size > max) { for (const k of storeMap.keys()) { storeMap.delete(k); if (storeMap.size <= max * 0.8) break; } }   // oldest first
  return promise;
}
const counters = new Map();
/** Fixed-window counter. Returns { ok, used, remaining }. */
function take(key, maxPerWindow, windowMs, now = Date.now()) {
  let c = counters.get(key);
  if (!c || c.resetAt <= now) { c = { n: 0, resetAt: now + windowMs }; counters.set(key, c); if (counters.size > 2000) counters.delete(counters.keys().next().value); }
  if (c.n >= maxPerWindow) return { ok: false, used: c.n, remaining: 0, resetInMs: c.resetAt - now };
  c.n++; return { ok: true, used: c.n, remaining: maxPerWindow - c.n };
}

/* ───────────── protection switch ───────────── */
let modeCache = { at: 0, enabled: true };
async function isProtectionOn(db, now = Date.now()) {
  if (now - modeCache.at < 5 * 60e3) return modeCache.enabled;
  try { const v = (await db.ref('platform/dataProtection/enabled').once('value')).val(); modeCache = { at: now, enabled: v !== false }; }
  catch (_) { modeCache = { at: now, enabled: true }; }     // if even this cannot be read, stay in the cheap mode
  return modeCache.enabled;
}
async function limitsFor(db) { return LIMITS[(await isProtectionOn(db)) ? 'protection' : 'normal']; }
async function getMode(db) { const on = await isProtectionOn(db); return { enabled: on, limits: LIMITS[on ? 'protection' : 'normal'] }; }
async function setMode(db, enabled, actor) {
  await db.ref('platform/dataProtection').set({ enabled: enabled !== false, updatedAt: Date.now(), updatedBy: String(actor || 'super-admin').slice(0, 120) });
  modeCache = { at: Date.now(), enabled: enabled !== false };
  return getMode(db);
}
function resetForTests() { stores.clear(); counters.clear(); modeCache = { at: 0, enabled: true }; }

module.exports = { LIMITS, store, cached, take, isProtectionOn, limitsFor, getMode, setMode, resetForTests };
