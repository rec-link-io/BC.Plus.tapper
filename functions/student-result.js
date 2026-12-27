'use strict';

const crypto = require('crypto');
const { db } = require('./utils/firebase');
const { stripSecrets } = require('./utils/sanitize');
const { success, error, badRequest, cors } = require('./utils/responses');
const pinsService = require('./services/pins');
const resultAccess = require('./services/resultAccess');
const { getPolicies } = require('./services/schoolPolicies');
const { rateLimit } = require('./utils/rateLimit');
const resultPinCheckout = require('./services/resultPinCheckout');
const studentsIdentity = require('./services/students');

// Public function — a student proves ownership via Student ID + scratch
// pin, not a Bearer token, so this intentionally does NOT go through
// verifySession/verifyToken like api.js's admin/teacher routes do.

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return badRequest('Invalid request body.');
  }

  try {
    if (body.type === 'detect-school') {
      return await handleDetectSchool(body);
    } else if (body.type === 'check-result') {
      return await handleCheckResult(body);
    } else if (body.type === 'create-pin-checkout') {
      await rateLimit(event, 'result-pin-checkout', { max: 8, windowSec: 600 });
      return success(await resultPinCheckout.createCheckout({ ...body, source: 'check_result' }));
    } else if (body.type === 'verify-pin-checkout') {
      await rateLimit(event, 'result-pin-verify', { max: 90, windowSec: 600 });
      return success(await resultPinCheckout.verifyPublic(body));
    }
    return badRequest('Invalid request type');
  } catch (err) {
    console.error('Student result error:', err);
    return error(err.message || 'An error occurred. Please try again.', 400);
  }
};

// ════ SCHOOL DETECTION (read-only) ════
async function handleDetectSchool(body) {
  const schoolId = (body.schoolId || '').trim().toUpperCase();
  if (!schoolId || schoolId.length < 8) {
    return badRequest('Invalid school ID.');
  }

  const snap = await db.ref(`schools/${schoolId}`).once('value');
  if (!snap.exists()) {
    return error('School not found.', 404, 'NOT_FOUND');
  }
  const school = snap.val();
  if (school.status === 'suspended' || school.status === 'expired') {
    return error("This school's portal is currently unavailable.", 403, 'FORBIDDEN');
  }

  const [sessSnap, termSnap, classSnap, armSnap, subjSnap] = await Promise.all([
    db.ref(`sessions/${schoolId}`).once('value'),
    db.ref(`terms/${schoolId}`).once('value'),
    db.ref(`classes/${schoolId}`).once('value'),
    db.ref(`arms/${schoolId}`).once('value'),
    db.ref(`subjects/${schoolId}`).once('value')
  ]);

  const policies = await getPolicies(schoolId);
  return success({
    schoolId,
    school,
    resultPinRequired: policies.resultPinRequired,
    sessions: sessSnap.exists() ? sessSnap.val() : {},
    terms: termSnap.exists() ? termSnap.val() : {},
    classes: classSnap.exists() ? classSnap.val() : {},
    arms: armSnap.exists() ? armSnap.val() : {},
    subjects: subjSnap.exists() ? subjSnap.val() : {}
  });
}

// ════ RESULT CHECK (validates student + pin, redeems pin, returns result) ════
//
// Divergence from live school_public_v3.html, kept intentionally (see
// earlier discussion): uses flat students/{studentId} instead of the
// nested students/{schoolId}/{studentId} path that page reads (nothing
// writes there); checks studentEnrollments; matches the pin's own
// sessionId/termId rather than grabbing the first published result.
async function handleCheckResult(body) {
  const schoolId = (body.schoolId || '').trim().toUpperCase();
  const studentId = (body.studentId || '').trim().toUpperCase();
  const pin = (body.pin || '').trim().toUpperCase();

  if (!schoolId) return badRequest('Please enter your School ID first.');
  if (!studentId) return badRequest('Please enter your Student ID.');
  const resultKeyReq = (body.resultKey || '').trim();

  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
  if (!schoolSnap.exists()) return error('School not found. Check your School ID and try again.', 404, 'NOT_FOUND');
  const school = schoolSnap.val();
  if (school.status === 'suspended' || school.status === 'expired') {
    return error("This school's portal is currently unavailable.", 403, 'FORBIDDEN');
  }

  let identity;
  try { identity = await studentsIdentity.resolveStudentIdentity(studentId); }
  catch (_) { return error('Student ID not found. Check and try again.', 404, 'NOT_FOUND'); }
  const canonicalStudentId = identity.canonicalStudentId;
  const [stuSnap, enrollSnap] = await Promise.all([
    db.ref(`students/${canonicalStudentId}`).once('value'),
    db.ref(`studentEnrollments/${canonicalStudentId}/${schoolId}`).once('value')
  ]);
  if (!stuSnap.exists()) return error('Student ID not found. Check and try again.', 404, 'NOT_FOUND');
  if (!enrollSnap.exists()) return error('This student is not enrolled in this school.', 403, 'FORBIDDEN');
  const student = stripSecrets(stuSnap.val());

  // School-controlled: does this school require a scratch PIN?
  const policies = await getPolicies(schoolId);
  const publishedForAccess = await resultAccess.listPublished(schoolId, canonicalStudentId);
  const targetResult = (resultKeyReq && publishedForAccess.find(r => r.key === resultKeyReq)) || publishedForAccess[0];
  if (!targetResult) return error('No published result was found for this student yet.', 404, 'NOT_FOUND');
  const pinRequiredForTarget = resultAccess.requiresPinForResult(targetResult, policies) &&
    !(targetResult.access === 'pin' && Number(targetResult.pinRedeemedAt || 0) > 0);
  let redeemed;
  let available = null;
  if (!pinRequiredForTarget) {
    // FREE ACCESS — no PIN, no payment, no wallet deduction, no commission.
    try {
      redeemed = await resultAccess.getFreeResult({ schoolId, studentId: canonicalStudentId, resultKey: resultKeyReq || null });
      available = redeemed.available;
    } catch (err) {
      const msg = err.message || 'Could not load result.';
      if (err.code === 'INDEBTED') return error(msg.replace(/^INDEBTED:\s*/i, ''), 402, 'INDEBTED');
      if (err.code === 'NOT_PUBLISHED') return error(msg, 404, 'NOT_FOUND');
      return error(msg, 400);
    }
  } else {
    // PIN REQUIRED — existing behaviour. With no PIN supplied, tell the page
    // to show the PIN field (after confirming a published result exists).
    if (!pin) {
      let quote = null;
      try { quote = await resultPinCheckout.getQuote(schoolId); } catch (_) { /* price is optional here */ }
      return success({ pinRequired: true, resultKey: targetResult.key, schoolName: school.schoolName || '', pinPrice: quote ? quote.price : null, canBuyPin: !!quote, message: 'This result requires a scratch PIN to view it.' });
    }
    if (pin.replace(/-/g, '').length < 8) return badRequest('Please enter a valid scratch pin.');
  try {
    redeemed = await pinsService.redeemResultPin({ schoolId, studentId: canonicalStudentId, pinCode: pin });
  } catch (err) {
    const msg = err.message || 'Pin validation failed.';
    if (/not exist/i.test(msg)) return error(msg, 404, 'NOT_FOUND');
    if (/already been used/i.test(msg)) return error(msg, 400, 'PIN_USED');
    if (err.code === 'INDEBTED' || /^INDEBTED:/i.test(msg)) {
      return error(msg.replace(/^INDEBTED:\s*/i, ''), 402, 'INDEBTED');
    }
    if (/not been published/i.test(msg)) return error(msg, 404, 'NOT_FOUND');
    return error(msg, 400);
  }
  }
  const result = redeemed.result;
  if (result && result.student) result.student = stripSecrets(result.student);
  result.key = redeemed.resultKey;

  const trSnap = await db.ref(`termRecords/${schoolId}/${canonicalStudentId}/${redeemed.sessionId}/${redeemed.termId}`).once('value');
  const termRecord = trSnap.exists() ? trSnap.val() : null;

  // Create a short-lived, server-issued AI result context. The AI never
  // trusts a client-supplied result key by itself; it receives this opaque
  // token and validates the stored school/student/result scope server-side.
  const aiResultSessionToken = crypto.randomBytes(24).toString('hex');
  await db.ref(`ai/resultSessions/${aiResultSessionToken}`).set({
    token: aiResultSessionToken, schoolId, studentId: canonicalStudentId, resultKey: redeemed.resultKey,
    createdAt: Date.now(), expiresAt: Date.now() + 30 * 60 * 1000
  });

  let classTeacher = null;
  try {
    const teachersSnap = await db.ref(`teachers/${schoolId}`).once('value');
    const ct = require('./utils/resultExtras').classTeacher(termRecord, teachersSnap.val() || {}, result && result.classId);
    if (ct && (ct.name || ct.signature)) classTeacher = ct;
  } catch (e) { console.warn('class teacher lookup failed:', e && e.message); }

  const [subjSnap, sessSnap, termSnap, classSnap, armSnap] = await Promise.all([
    db.ref(`subjects/${schoolId}`).once('value'),
    db.ref(`sessions/${schoolId}`).once('value'),
    db.ref(`terms/${schoolId}`).once('value'),
    db.ref(`classes/${schoolId}`).once('value'),
    db.ref(`arms/${schoolId}`).once('value')
  ]);

  return success({
    school,
    student: { ...student, studentId: student.currentStudentId || student.studentId || canonicalStudentId, canonicalStudentId },
    studentId: student.currentStudentId || student.studentId || canonicalStudentId,
    result,
    termRecord,
    classTeacher,
    pinRequired: false,
    availableResults: available,
    aiResultSessionToken,
    subjects: subjSnap.exists() ? subjSnap.val() : {},
    sessions: sessSnap.exists() ? sessSnap.val() : {},
    terms: termSnap.exists() ? termSnap.val() : {},
    classes: classSnap.exists() ? classSnap.val() : {},
    arms: armSnap.exists() ? armSnap.val() : {}
  });
}
