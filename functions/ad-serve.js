'use strict';

/**
 * Public toast-advert serving.
 * POST { type: 'pick', placement, exclude: [adId] } → one random live ad + display settings
 * POST { type: 'impression' | 'click', adId }       → counters
 */

const { success, error, badRequest, cors } = require('./utils/responses');
const { rateLimit } = require('./utils/rateLimit');
const ads = require('./services/adCampaigns');

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return badRequest('Invalid request body.'); }
  try {
    if (body.type === 'pick') {
      await rateLimit(event, 'ad-pick', { max: 120, windowSec: 600 });
      return success(await ads.pickAd({ placement: body.placement, exclude: body.exclude }));
    }
    if (body.type === 'impression' || body.type === 'click') {
      await rateLimit(event, `ad-${body.type}`, { max: 240, windowSec: 600 });
      await ads.recordEvent(body.adId, body.type);
      return success({});
    }
    return badRequest('Invalid request type.');
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
    console.error('ad-serve error:', err);
    return success({ ad: null }); // never break a portal because of an advert
  }
};
