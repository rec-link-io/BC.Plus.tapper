'use strict';

const { db } = require('./utils/firebase');
const { success, error, cors } = require('./utils/responses');
const budget = require('./services/dataBudget');

// Public, read-only — confirmed against the live school_directory.html:
// reads `schoolProfile` and filters on the `listed` boolean.
// Phase 23: the answer is the same for every visitor, so it is read from Firebase once per cache window
// (not once per visit) and the browser/CDN may reuse it too. A newly listed school appears within the window.

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'GET') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  try {
    const limits = await budget.limitsFor(db);
    const schools = await budget.cached(budget.store('directory'), 'listed', limits.directoryCacheMs, async () => {
      const snap = await db.ref('schoolProfile').once('value');
      const out = [];
      if (snap.exists()) snap.forEach(c => {
        const v = c.val();
        if (v.listed) out.push({ id: c.key, ...v });
      });
      return out;
    }, 5);
    const res = success({ schools });
    res.headers = { ...res.headers, 'Cache-Control': `public, max-age=60, s-maxage=${Math.round(limits.directoryCacheMs / 1000)}, stale-while-revalidate=1800` };
    return res;
  } catch (err) {
    console.error('School directory error:', err);
    return error('Error loading schools. Please refresh.', 500, 'SERVER_ERROR');
  }
};
