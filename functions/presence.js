'use strict';

const { success, error, cors } = require('./utils/responses');
const { rateLimit } = require('./utils/rateLimit');
const presenceService = require('./services/presence');

// Public heartbeat endpoint. Always answers quickly and never reveals anything:
// the response carries no presence data (only the Super Admin route returns it).
exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return error('Invalid request body.', 400, 'BAD_REQUEST'); }

  try {
    await rateLimit(event, 'presence', { max: 40, windowSec: 60, extra: String(body.id || '') });
    const headers = event.headers || {};
    const location = {
      city: headers['x-sc-geo-city'] || headers['X-Sc-Geo-City'] || '',
      region: headers['x-sc-geo-region'] || headers['X-Sc-Geo-Region'] || '',
      country: headers['x-sc-geo-country'] || headers['X-Sc-Geo-Country'] || '',
      countryCode: headers['x-sc-geo-country-code'] || headers['X-Sc-Geo-Country-Code'] || ''
    };
    await presenceService.ping(body, location);
    return success({});
  } catch (err) {
    if (err && err.statusCode === 429) return success({});   // quietly ignore floods
    return error('Presence update failed.', 400, 'PRESENCE_ERROR');
  }
};
