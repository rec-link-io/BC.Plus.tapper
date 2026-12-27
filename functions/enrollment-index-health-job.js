'use strict';

/**
 * Weekly student-index health check (scheduled). One download of each collection verifies EVERY school, renews each
 * school's proof (so verified reads stay enabled) and removes the proof for any school whose index has gaps (so those
 * schools automatically fall back to the full, always-correct read). Result: platform/enrollmentIndex/health.
 */
const { db } = require('./utils/firebase');
const enrollments = require('./services/schoolEnrollments');

exports.handler = async () => {
  try {
    const r = await enrollments.auditAllSchools(db);
    return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ success: true, schools: r.schools, safe: r.safe, unsafe: r.unsafe }) };
  } catch (err) {
    console.error('[EnrollmentIndexHealth] failed:', err);
    return { statusCode: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ success: false, error: err.message }) };
  }
};
exports.config = { schedule: '@weekly' };
