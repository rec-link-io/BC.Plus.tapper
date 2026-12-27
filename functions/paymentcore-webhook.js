'use strict';

/**
 * Inbound webhook / callback endpoint for PaymentCore → King of Kings.
 * POST /.netlify/functions/paymentcore-webhook
 *
 * Optional header: x-king-webhook-secret = secrets.PAYMENTCORE_WEBHOOK_SECRET (functions/config/secrets.js — KEYS_README.md)
 * Body: { tx_ref } or PaymentCore-style payload
 *
 * Always returns 200 on handled business outcomes so providers do not
 * retry forever; auth failures return 401.
 */

const { processWebhook } = require('./services/paymentCoreAdapter');
const { success, error, unauthorized, cors, badRequest } = require('./utils/responses');

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') {
    return error('Method not allowed', 405);
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return badRequest('Invalid JSON body.');
  }

  const headers = event.headers || {};

  try {
    const result = await processWebhook(body, headers);
    return success(result);
  } catch (err) {
    if (err.code === 'UNAUTHORIZED' || /Invalid webhook secret/i.test(err.message || '')) {
      return unauthorized(err.message);
    }
    console.error('[paymentcore-webhook]', err);
    // Still 200 for unknown tx to avoid infinite provider retries when misconfigured
    if (/Unknown deposit/i.test(err.message || '')) {
      return success({ ignored: true, message: err.message });
    }
    return error(err.message || 'Webhook processing failed', 400);
  }
};
