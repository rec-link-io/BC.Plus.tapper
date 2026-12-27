'use strict';

const { db } = require('./utils/firebase');
const { success, error, cors } = require('./utils/responses');
const budget = require('./services/dataBudget');

/**
 * Public, read-only list behind the "Find your school" search on the website and white-label pages.
 * Those pages used to download the ENTIRE `websiteSchools` collection into every visitor's browser. This returns the
 * same records, read from Firebase once per cache window. Records the pages themselves always skip (they carry an
 * accessKey/ownerUid, are not school sites, or are not objects) are left out here, so results are identical — and
 * those private fields no longer travel to visitors through this route. The pages keep their original Firebase read as
 * an automatic fallback.
 */
const visible = (s) => s && typeof s === 'object' && !s.accessKey && !s.ownerUid && !(s.platform && s.platform !== 'school-site');

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'GET') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
  try {
    const limits = await budget.limitsFor(db);
    const records = await budget.cached(budget.store('websiteSchools'), 'all', limits.directoryCacheMs, async () => {
      const snap = await db.ref('websiteSchools').once('value');
      const out = {};
      if (snap.exists()) snap.forEach((c) => { const v = c.val(); if (visible(v)) out[c.key] = v; });
      return out;
    }, 5);
    const res = success({ records });
    res.headers = { ...res.headers, 'Cache-Control': `public, max-age=60, s-maxage=${Math.round(limits.directoryCacheMs / 1000)}, stale-while-revalidate=1800` };
    return res;
  } catch (err) {
    console.error('Website schools error:', err);
    return error('Could not load schools right now.', 500, 'SERVER_ERROR');
  }
};
module.exports.visible = visible;
