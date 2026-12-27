'use strict';

/** Fields that must never leave the server in an API response. */
const SECRET_FIELDS = ['password', 'passwordHash', 'passwordResetAt', 'passwordResetBy', 'accessKey', 'accessKeyHash', 'pinUsed'];

function stripSecrets(record) {
  if (!record || typeof record !== 'object') return record;
  const out = { ...record };
  for (const f of SECRET_FIELDS) delete out[f];
  return out;
}

/** Minimum student fields needed by public / pre-login screens. */
function publicStudent(record, id) {
  const s = record || {};
  return {
    studentId: s.currentStudentId || s.studentId || id || '',
    canonicalStudentId: s.canonicalStudentId || s.studentId || id || '',
    name: s.name || '',
    photoUrl: s.photoUrl || '',
    currentSchoolId: s.currentSchoolId || '',
    schoolHistory: Array.isArray(s.schoolHistory) ? s.schoolHistory : [],
  };
}

module.exports = { stripSecrets, publicStudent, SECRET_FIELDS };
