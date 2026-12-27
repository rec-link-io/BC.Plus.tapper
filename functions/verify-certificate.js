'use strict';
const { db } = require('./utils/firebase');
const { success, error, badRequest, cors } = require('./utils/responses');
const { rateLimit } = require('./utils/rateLimit');

exports.handler = async event => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return badRequest('Invalid request body.'); }
  try {
    await rateLimit(event, 'verify-general-certificate', { max: 30, windowSec: 600 });
    const code = String(body.code || body.certificateId || '').trim().toUpperCase();
    if (!code) return badRequest('Enter a certificate ID or verification code.');
    let id = code;
    if (code.startsWith('TRC-') && code.split('-').length === 4 && /^[A-Z0-9-]+$/.test(code)) {
      const codeSnap = await db.ref(`certificateVerificationCodes/${code}`).once('value');
      if (!codeSnap.exists()) return error('Certificate verification code not found.', 404, 'NOT_FOUND');
      id = codeSnap.val().certificateId;
    }
    const snap = await db.ref(`generalCertificates/${id}`).once('value');
    if (!snap.exists()) return error('Certificate not found.', 404, 'NOT_FOUND');
    const record = snap.val() || {};
    if (record.status !== 'issued') return error('This certificate is not currently valid.', 400, 'INVALID_STATUS');
    return success({ certificate: record });
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
    console.error('Certificate verification error:', err);
    return error('Unable to verify this certificate right now.', 500, 'VERIFY_ERROR');
  }
};
