'use strict';

const { db } = require('./utils/firebase');
const { success, error, cors } = require('./utils/responses');
const budget = require('./services/dataBudget');
const statsStore = budget.store('publicStats');

// Public, read-only landing-page counters. Rewritten from a broken
// ESM/ `import` version that also referenced a non-existent `dbr`
// export — Netlify Functions run as CommonJS here (no
// "type": "module" in package.json), so this must match every other
// function file's exports.handler / require() pattern.
//
// NOTE: schools/students are counted with shallow key counts (cheap).
// processedResults and partners are nested/collection reads — fine at
// current scale, but if either collection grows very large this is a
// reasonable place to switch to an incrementing counter maintained on
// write instead of counting on every landing-page load.

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'GET') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  try {
    const limits = await budget.limitsFor(db);
    const payload = await budget.cached(statsStore, 'landing', limits.statsCacheMs, async () => {
    const [schoolsSnap, studentsSnap, processedResultsSnap, partnersSnap] = await Promise.all([
      db.ref('schools').once('value'),
      db.ref('students').once('value'),
      db.ref('processedResults').once('value'),
      db.ref('partners').once('value')
    ]);

    const schools = schoolsSnap.exists() ? Object.keys(schoolsSnap.val()).length : 0;
    const students = studentsSnap.exists() ? Object.keys(studentsSnap.val()).length : 0;

    // processedResults is nested per school: {schoolId: {resultId: {...}}}
    let results = 0;
    if (processedResultsSnap.exists()) {
      processedResultsSnap.forEach(schoolNode => {
        results += schoolNode.numChildren();
      });
    }

    let partners = 0;
    if (partnersSnap.exists()) {
      partnersSnap.forEach(c => {
        if (c.val().status === 'active') partners++;
      });
    }

    return { schools, students, results, partners };
    }, 5);
    const res = success(payload);
    // The browser/CDN may reuse this for a while too, so a busy landing page does not reach the function at all.
    res.headers = { ...res.headers, 'Cache-Control': `public, max-age=300, s-maxage=${Math.round(limits.statsCacheMs / 1000)}, stale-while-revalidate=3600` };
    return res;
  } catch (err) {
    console.error('Stats error:', err);
    return error('Error loading stats.', 500, 'SERVER_ERROR');
  }
};
