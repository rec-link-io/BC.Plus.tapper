'use strict';

/**
 * Password hashing (scrypt, built into Node — no extra dependency).
 * Same encoded format as services/subAccounts.js:
 *   scrypt$N$r$p$saltB64$hashB64
 *
 * verifyPasswordOrLegacy() also accepts a legacy plain-text value so existing
 * accounts keep working; callers should then upgrade the stored record
 * (see needsUpgrade).
 */

const crypto = require('crypto');
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);

const N = 16384, R = 8, P = 1, KEYLEN = 64;

function isHash(v) {
  return typeof v === 'string' && v.startsWith('scrypt$') && v.split('$').length >= 6;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(String(password), salt, KEYLEN, { N, r: R, p: P, maxmem: 32 * 1024 * 1024 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${Buffer.from(derived).toString('base64')}`;
}

async function verifyPassword(password, encoded) {
  try {
    if (!isHash(encoded)) return false;
    const [, n, r, p, saltB64, hashB64] = String(encoded).split('$');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = await scryptAsync(String(password), Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(n) || N, r: Number(r) || R, p: Number(p) || P, maxmem: 32 * 1024 * 1024
    });
    return crypto.timingSafeEqual(Buffer.from(actual), expected);
  } catch {
    return false;
  }
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Check a candidate against a record that may hold either `passwordHash`
 * (new) or a legacy plain-text `password`.
 * Returns { ok, needsUpgrade }.
 */
async function verifyAgainstRecord(candidate, record = {}) {
  if (record.passwordHash) {
    return { ok: await verifyPassword(candidate, record.passwordHash), needsUpgrade: false };
  }
  if (record.password) {
    const ok = safeEqual(candidate, record.password);
    return { ok, needsUpgrade: ok };
  }
  return { ok: false, needsUpgrade: false };
}

/** Cryptographically secure random password (unambiguous characters). */
function generateSecurePassword(len = 8) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[crypto.randomInt(chars.length)];
  return out;
}

module.exports = { hashPassword, verifyPassword, verifyAgainstRecord, isHash, generateSecurePassword, safeEqual };
