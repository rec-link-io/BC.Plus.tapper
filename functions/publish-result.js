'use strict';

const { db } = require('./utils/firebase');
const crypto = require('crypto');
const { success, error, badRequest, cors } = require('./utils/responses');
const { publicStudent } = require('./utils/sanitize');
const { rateLimit } = require('./utils/rateLimit');
const studentsIdentity = require('./services/students');

// Public function (pin-gated, not Bearer-token-gated) — matches
// manual_upload.html's live behavior, which authenticates via a
// platformPins pin, not a signed-in admin session.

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
    if (body.type === 'student-lookup') {
      await rateLimit(event, 'publish-lookup', { max: 20, windowSec: 60 });
      return await handleStudentLookup(body);
    } else if (body.type === 'validate-pin') {
      await rateLimit(event, 'publish-pin', { max: 15, windowSec: 600 });
      return await handleValidatePin(body);
    } else if (body.type === 'publish') {
      await rateLimit(event, 'publish-submit', { max: 10, windowSec: 600 });
      return await handlePublish(body);
    }
    return badRequest('Invalid request type');
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
    console.error('Publish result error:', err);
    return error(err.message || 'An error occurred. Please try again.', 400);
  }
};

// ════ STEP 1 — STUDENT LOOKUP (read-only) ════
async function handleStudentLookup({ studentId }) {
  const id = (studentId || '').trim().toUpperCase();
  if (id.length < 5) return badRequest('Enter a valid Student ID');

  let identity;
  try { identity = await studentsIdentity.resolveStudentIdentity(id); }
  catch (_) { return error('No student found with this ID.', 404, 'NOT_FOUND'); }
  const currentId = String(identity.student.currentStudentId || identity.student.studentId || identity.canonicalStudentId).toUpperCase();
  // Minimum fields only — never return the full student record.
  return success({ studentId: currentId, canonicalStudentId: identity.canonicalStudentId, student: publicStudent({ ...identity.student, studentId: currentId }, currentId) });
}

// ════ PIN VALIDATION — platformPins/{pin} keyed by the pin text itself ════
async function handleValidatePin({ pin }) {
  const p = (pin || '').trim().toUpperCase();
  if (p.length < 14) return badRequest('Enter the full pin (format: XXXX-XXXXXX-XXXX)');

  const snap = await db.ref(`platformPins/${p}`).once('value');
  if (!snap.exists()) return error('Pin not found. Please check and try again.', 404, 'NOT_FOUND');

  const data = snap.val();
  if (data.used) return error('This pin has already been used.', 400, 'PIN_USED');
  if (data.type !== 'publish' && data.type !== 'manual') {
    return error('This pin is not valid for result publishing.', 400, 'WRONG_PIN_TYPE');
  }

  return success({ valid: true });
}

function getGrade(total) {
  if (total >= 70) return { grade: 'A', remark: 'Excellent' };
  if (total >= 60) return { grade: 'B', remark: 'Very Good' };
  if (total >= 50) return { grade: 'C', remark: 'Good' };
  if (total >= 45) return { grade: 'D', remark: 'Pass' };
  return { grade: 'F', remark: 'Fail' };
}

function genVerificationCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = n => Array.from({ length: n }, () => chars[crypto.randomInt(chars.length)]).join('');
  return `SC-${part(4)}-${part(4)}-${part(4)}`;
}

// ════ STEP 6 — PUBLISH ════
async function handlePublish(body) {
  const {
    pin, studentId, subjects,
    schoolName, schoolState, schoolCountry, schoolAddress, schoolPhone,
    principalName, schoolMotto, schoolType,
    session, term, className,
    conductRating, teacherRemark, principalRemark, nextTermBegins,
    position, classSize,
    attendancePresent, attendanceAbsent, attendanceLate, attendanceOpened,
    assessmentConfig, gradingConfig
  } = body;

  const pinKey = (pin || '').trim().toUpperCase();
  const stuId = (studentId || '').trim().toUpperCase();

  if (!pinKey || pinKey.length < 14) return badRequest('Please validate your pin first.');
  if (!stuId) return badRequest('Student data missing. Go back to Step 1.');
  if (!Array.isArray(subjects) || subjects.length === 0) return badRequest('No subjects found. Go back to Step 3.');
  if (!schoolName || !schoolState || !schoolCountry || !principalName || !session || !className) {
    return badRequest('Missing required school details.');
  }

  const pinSnap = await db.ref(`platformPins/${pinKey}`).once('value');
  if (!pinSnap.exists()) return error('Pin not found. Please check and try again.', 404, 'NOT_FOUND');
  const pinData = pinSnap.val();
  if (pinData.used) return error('This pin has already been used.', 400, 'PIN_USED');
  if (pinData.type !== 'publish' && pinData.type !== 'manual') {
    return error('This pin is not valid for result publishing.', 400, 'WRONG_PIN_TYPE');
  }

  let identity;
  try { identity = await studentsIdentity.resolveStudentIdentity(stuId); }
  catch (_) { return error('Student not found. Go back to Step 1.', 404, 'NOT_FOUND'); }
  const canonicalStudentId = identity.canonicalStudentId;
  const student = identity.student || {};
  const currentStudentId = String(student.currentStudentId || student.studentId || canonicalStudentId).toUpperCase();

  const caMax = assessmentConfig ? Number(assessmentConfig.caMax) : 40;
  const examMax = assessmentConfig ? Number(assessmentConfig.examMax) : 60;
  if (!Number.isFinite(caMax) || !Number.isFinite(examMax) || caMax < 0 || examMax < 1 || caMax + examMax !== 100) {
    return badRequest('Assessment maxima must be valid and add up to 100.');
  }
  const bands = Array.isArray(gradingConfig) && gradingConfig.length ? gradingConfig : [
    { min: 70, max: 100, grade: 'A', remark: 'Excellent' },
    { min: 60, max: 69, grade: 'B', remark: 'Very Good' },
    { min: 50, max: 59, grade: 'C', remark: 'Good' },
    { min: 45, max: 49, grade: 'D', remark: 'Pass' },
    { min: 0, max: 44, grade: 'F', remark: 'Fail' }
  ];
  const sortedBands = bands.map(b => ({ min: Number(b.min), max: Number(b.max), grade: String(b.grade || '').trim().slice(0, 8), remark: String(b.remark || '').trim().slice(0, 60) })).sort((a,b) => a.min - b.min);
  let nextMin = 0;
  for (const band of sortedBands) {
    if (!Number.isInteger(band.min) || !Number.isInteger(band.max) || band.min !== nextMin || band.max < band.min || band.max > 100 || !band.grade || !band.remark) return badRequest('Grading bands must cover 0–100 without gaps or overlaps.');
    nextMin = band.max + 1;
  }
  if (nextMin !== 101) return badRequest('Grading bands must cover every score from 0 to 100.');
  const gradeFor = total => sortedBands.find(b => total >= b.min && Math.floor(total) <= b.max) || { grade: '—', remark: 'Ungraded' };
  const cleanSubjects = subjects.map(s => {
    const name = String(s.name || '').trim().slice(0, 100);
    const ca = Number(s.ca);
    const exam = Number(s.exam);
    if (!name || !Number.isFinite(ca) || !Number.isFinite(exam) || ca < 0 || ca > caMax || exam < 0 || exam > examMax) throw new Error('A subject has a missing name or a score outside the configured maximum.');
    const total = ca + exam;
    const { grade, remark } = gradeFor(total);
    return { name, ca, exam, total, grade, remark };
  });

  const totalSum = cleanSubjects.reduce((s, x) => s + x.total, 0);
  const avg = cleanSubjects.length > 0 ? Math.round((totalSum / cleanSubjects.length) * 10) / 10 : 0;
  const { grade: oGrade, remark: oRemark } = gradeFor(avg);

  const vc = genVerificationCode();
  const now = Date.now();
  const sessionKey = String(session).trim().replace(/[^a-zA-Z0-9]/g, '_');
  const termKey = String(term).trim().replace(/\s+/g, '_');
  const resultId = `MANUAL_${Date.now().toString(36).toUpperCase()}`;

  // Optional attendance — only stored when at least one value is provided.
  const att = {};
  const pNum = attendancePresent !== undefined && attendancePresent !== null && String(attendancePresent).trim() !== ''
    ? Number(attendancePresent) : null;
  const aNum = attendanceAbsent !== undefined && attendanceAbsent !== null && String(attendanceAbsent).trim() !== ''
    ? Number(attendanceAbsent) : null;
  const lNum = attendanceLate !== undefined && attendanceLate !== null && String(attendanceLate).trim() !== ''
    ? Number(attendanceLate) : null;
  const oNum = attendanceOpened !== undefined && attendanceOpened !== null && String(attendanceOpened).trim() !== ''
    ? Number(attendanceOpened) : null;
  if (Number.isFinite(pNum) && pNum >= 0) att.present = pNum;
  if (Number.isFinite(aNum) && aNum >= 0) att.absent = aNum;
  if (Number.isFinite(lNum) && lNum >= 0) att.late = lNum;
  if (Number.isFinite(oNum) && oNum >= 0) att.opened = oNum;
  const attendance = Object.keys(att).length ? att : null;

  const resultData = {
    resultId, studentId: currentStudentId, canonicalStudentId, studentName: student.name || '',
    source: 'manual_upload', status: 'published',
    schoolName, schoolState, schoolCountry,
    schoolAddress: schoolAddress || '', schoolPhone: schoolPhone || '', principalName,
    schoolMotto: schoolMotto || '', schoolType: schoolType || '',
    session, term, className,
    conductRating: conductRating || '', teacherRemark: teacherRemark || '',
    principalRemark: principalRemark || '', nextTermBegins: nextTermBegins || '',
    position: position ? parseInt(position) : null,
    classSize: classSize ? parseInt(classSize) : null,
    attendance,
    assessmentConfig: { caMax, examMax }, gradingConfig: sortedBands,
    subjects: cleanSubjects, subjectCount: cleanSubjects.length,
    total: totalSum, average: avg, overallGrade: oGrade, overallRemark: oRemark,
    verificationCode: vc, pinUsed: pinKey,
    publishedAt: now
  };

  const updates = {};
  updates[`manualResults/${resultId}`] = resultData;
  updates[`studentResults/${canonicalStudentId}/${sessionKey}_${termKey}`] = {
    resultId, source: 'manual_upload', schoolId: 'MANUAL', studentId: currentStudentId, canonicalStudentId,
    schoolName, session, term,
    overallGrade: oGrade, average: avg, total: totalSum,
    verificationCode: vc,
    attendance: attendance || null,
    viewedAt: now, publishedAt: now,
    unlockedAt: now
  };
  updates[`verificationCodes/${vc}`] = {
    resultId, studentId: currentStudentId, canonicalStudentId, studentName: student.name || '',
    schoolId: 'MANUAL', schoolName,
    session, term,
    overallGrade: oGrade, average: avg,
    source: 'manual_upload', issuedAt: now
  };
  updates[`platformPins/${pinKey}/used`] = true;
  updates[`platformPins/${pinKey}/usedAt`] = now;
  updates[`platformPins/${pinKey}/usedBy`] = currentStudentId;
  updates[`platformPins/${pinKey}/usedFor`] = resultId;

  // Atomically claim the PIN. Two simultaneous requests can both pass the
  // read-only checks above, but only ONE transaction can flip used:false→true.
  const pinRef = db.ref(`platformPins/${pinKey}`);
  let denied = null;
  const claim = await pinRef.transaction(cur => {
    if (cur === null) return cur; // SDK re-runs with the real server value
    if (cur.used) { denied = 'PIN_USED'; return; }
    if (cur.type !== 'publish' && cur.type !== 'manual') { denied = 'WRONG_PIN_TYPE'; return; }
    return { ...cur, used: true, usedAt: now, usedBy: currentStudentId, usedFor: resultId };
  });
  if (!claim.committed || claim.snapshot.val() === null) {
    if (denied === 'WRONG_PIN_TYPE') return error('This pin is not valid for result publishing.', 400, 'WRONG_PIN_TYPE');
    if (denied === 'PIN_USED') return error('This pin has already been used.', 400, 'PIN_USED');
    return error('Pin not found. Please check and try again.', 404, 'NOT_FOUND');
  }

  // The pin fields are already written by the transaction above.
  for (const k of Object.keys(updates)) {
    if (k.startsWith(`platformPins/${pinKey}/`)) delete updates[k];
  }

  try {
    await db.ref().update(updates);
  } catch (err) {
    // Publishing failed after the PIN was claimed — release it so it isn't burned.
    await pinRef.update({ used: false, usedAt: null, usedBy: null, usedFor: null }).catch(() => {});
    throw err;
  }

  return success({ verificationCode: vc, studentName: student.name || 'the student' });
}
