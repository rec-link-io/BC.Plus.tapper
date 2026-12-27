'use strict';

/**
 * Scheduled / manual runner for website subscription lifecycle.
 * Configure Netlify scheduled function (cron) to hit this daily, or call
 * Super Admin actions processWebsiteExpirations / processWebsiteAutoRenewals.
 *
 * Auth: Authorization Bearer <CRON_SECRET> from the CRON_SECRET Netlify environment variable
 * (no Netlify environment variables).
 */

const websiteSubscription = require('./services/websiteSubscription');
const { success, error, unauthorized, cors } = require('./utils/responses');
const secrets = require('./config/secrets');

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();

  // Fail closed: the endpoint NEVER runs without a real secret.
  const secret = String(secrets.CRON_SECRET || '');
  if (!secret || /REPLACE_ME/i.test(secret)) {
    console.error('[website-subscription-jobs] CRON_SECRET is not configured — refusing to run.');
    return error('Scheduled jobs are not configured.', 503, 'NOT_CONFIGURED');
  }
  const auth = String(event.headers.authorization || event.headers.Authorization || '');
  const given = Buffer.from(auth);
  const wanted = Buffer.from(`Bearer ${secret}`);
  if (given.length !== wanted.length || !require('crypto').timingSafeEqual(given, wanted)) {
    return unauthorized('Invalid cron secret.');
  }

  try {
    const exp = await websiteSubscription.processExpirations();
    const ren = await websiteSubscription.processAutoRenewals();
    return success({ expirations: exp, renewals: ren });
  } catch (err) {
    console.error('[website-subscription-jobs]', err);
    return error(err.message || 'Job failed', 500);
  }
};
