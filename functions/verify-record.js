'use strict';

/**
 * FREE single academic verification (public).
 * POST { kind: 'result' | 'certificate', id }
 * No scratch PIN, no payment, no Payment Core. Read-only against the original
 * published records; returns a clear status and a minimal summary only.
 */

const { success, error, badRequest, cors } = require('./utils/responses');
const { rateLimit } = require('./utils/rateLimit');
const verification = require('./services/verification');

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return badRequest('Invalid request body.'); }
  try {
    await rateLimit(event, 'verify-record', { max: 40, windowSec: 600 });
    const out = await verification.verifySingle({ kind: body.kind, id: body.id });
    return success({ verification: out });
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
    console.error('verify-record error:', err);
    return error('Unable to verify this record right now.', 500, 'VERIFY_ERROR');
  }
};
