'use strict';

/**
 * Public self-serve advertiser endpoint (no accounts — the Ad ID is the key).
 * POST { type: 'pricing' | 'create' | 'confirm' | 'lookup' | 'renew' | 'delete', ... }
 * Payments use the existing Payment Core; activation happens only after the
 * backend verifies the payment.
 */

const { success, error, badRequest, cors } = require('./utils/responses');
const { rateLimit } = require('./utils/rateLimit');
const ads = require('./services/adCampaigns');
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
        return success({ pricing: (await monetization.getPublicPricing()).ads });
      case 'create':
        await rateLimit(event, 'ad-order-create', { max: 8, windowSec: 600 });
        return success(await ads.createCampaignOrder(body));
      case 'confirm':
        await rateLimit(event, 'ad-order-confirm', { max: 60, windowSec: 600 });
        return success(await ads.confirmOrder(body));
      case 'lookup':
        await rateLimit(event, 'ad-lookup', { max: 20, windowSec: 600 });
        return success(await ads.lookupAd(body));
      case 'renew':
        await rateLimit(event, 'ad-renew', { max: 8, windowSec: 600 });
        return success(await ads.renewCampaign(body));
      case 'delete':
        await rateLimit(event, 'ad-delete', { max: 5, windowSec: 600 });
        return success(await ads.deleteCampaign(body));
      default:
        return badRequest('Invalid request type.');
    }
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
    console.error('ad-orders error:', err);
    return error(err.message || 'Request failed.', 400);
  }
};
