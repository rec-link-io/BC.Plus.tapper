'use strict';

/**
 * Fixed-window rate limiter backed by Realtime Database transactions, so it
 * works across stateless Netlify function instances.
 *
 *   await rateLimit(event, 'student-login', { max: 10, windowSec: 300, extra: studentId });
 *
 * Throws an Error with .statusCode = 429 when the limit is exceeded.
 * Fails OPEN if the database is unreachable (never blocks legitimate users
 * because of an infrastructure hiccup).
 */

const crypto = require('crypto');
const { db } = require('./firebase');

function clientIp(event) {
  const h = (event && event.headers) || {};
  return String(
    h['x-nf-client-connection-ip'] || h['client-ip'] ||
    (h['x-forwarded-for'] || '').split(',')[0] || 'unknown'
  ).trim();
}

async function rateLimit(event, bucket, { max = 30, windowSec = 60, extra = '' } = {}) {
  try {
    const windowId = Math.floor(Date.now() / (windowSec * 1000));
    const who = crypto.createHash('sha256').update(`${clientIp(event)}|${extra}`).digest('hex').slice(0, 32);
    const ref = db.ref(`rateLimits/${bucket}/${who}`);
    const result = await ref.transaction(cur => {
      if (!cur || cur.w !== windowId) return { w: windowId, c: 1 };
      return { w: cur.w, c: (cur.c || 0) + 1 };
    });
    const count = result.snapshot.val() ? result.snapshot.val().c : 1;
    if (count > max) {
      const err = new Error('Too many attempts. Please wait a few minutes and try again.');
      err.statusCode = 429;
      err.code = 'RATE_LIMITED';
      throw err;
    }
  } catch (err) {
    if (err && err.statusCode === 429) throw err;
    console.error('[rateLimit] skipped:', err && err.message);
  }
}

module.exports = { rateLimit, clientIp };
