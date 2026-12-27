'use strict';

/**
 * Paid BULK academic verification (public; the requester holds a per-batch
 * access token, no accounts). Payment goes through the existing Payment Core.
 *
 * POST { type: 'pricing' | 'quote' | 'create' | 'confirm' | 'report', ... }
 */

const { success, error, badRequest, cors } = require('./utils/responses');
const { rateLimit } = require('./utils/rateLimit');
const verification = require('./services/verification');
const monetization = require('./services/monetization');

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return badRequest('Invalid request body.'); }
  try {
    switch (body.type) {
      case 'pricing':
        return success({ pricing: (await monetization.getPublicPricing()).verification });
      case 'quote':
        await rateLimit(event, 'bulk-verify-quote', { max: 60, windowSec: 600 });
{
        const q = await verification.quoteBulk(body.ids, { check: !!body.check });
        delete q.parsed; delete q.verified; delete q.notVerifiedAll;
        return success(q);
      }
      case 'create':
        await rateLimit(event, 'bulk-verify-create', { max: 10, windowSec: 600 });
        return success(await verification.createBulkBatch(body, { event }));
      case 'confirm':
        await rateLimit(event, 'bulk-verify-confirm', { max: 60, windowSec: 600 });
        return success(await verification.confirmBulkBatch(body));
      case 'report':
        await rateLimit(event, 'bulk-verify-report', { max: 60, windowSec: 600 });
        return success(await verification.getBulkReport(body));
      default:
        return badRequest('Invalid request type.');
    }
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
    console.error('bulk-verify error:', err);
    return error(err.message || 'Request failed.', 400);
  }
};
