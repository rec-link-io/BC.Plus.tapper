'use strict';

/**
 * Export printable portal login credentials for a school.
 * School-admin only (wired through api.js SCHOOL_ROUTES).
 */

const { db } = require('../utils/firebase');
const { sanitizeString } = require('../utils/validators');

async function safeVal(path, fallback = null) {
  try {
    const snap = await db.ref(path).once('value');
    return snap.exists() ? snap.val() : fallback;
  } catch (_) {
    return fallback;
  }
}

function classNameOf(classes, classId) {
  if (!classId || !classes) return '';
  const c = classes[classId];
  return (c && (c.name || c.className)) || classId;
}

function armNameOf(arms, armId) {
  if (!armId || !arms) return '';
  const a = arms[armId];
  return (a && a.name) || armId;
}

/**
 * data.type: 'students' | 'teachers'
 * data.classId: optional — filter students to one class (empty = all)
 */
async function exportPortalCredentials(school, data = {}) {
  const type = String(data.type || 'students').toLowerCase() === 'teachers'
    ? 'teachers'
    : 'students';
  const classFilter = data.classId ? sanitizeString(String(data.classId), 60) : '';

  const schoolId = school.id;
  const schoolName = school.schoolName || school.name || schoolId;
  const logoUrl = school.logoUrl || school.logo || '';
  const primaryColor = school.primaryColor || '#5B6EF5';
  const portalBase = (data.portalBase || '').toString().trim() || '';

  if (type === 'teachers') {
    const teachersRaw = (await safeVal(`teachers/${schoolId}`, {})) || {};
    const rows = [];
    for (const [tid, t] of Object.entries(teachersRaw)) {
      if (!t || typeof t !== 'object') continue;
      const status = String(t.status || 'active').toLowerCase();
      if (status === 'deleted' || status === 'inactive') continue;
      rows.push({
        id: t.id || tid,
        name: t.fullName || t.name || tid,
        accessKey: t.accessKey || t.password || '',
        phone: t.phone || '',
        subjects: Array.isArray(t.assignedSubjects) ? t.assignedSubjects.length : 0,
      });
    }
    rows.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return {
      success: true,
      type: 'teachers',
      schoolId,
      schoolName,
      logoUrl,
      primaryColor,
      portalPath: '/teacher.html',
      portalBase,
      count: rows.length,
      rows,
    };
  }

  // Students
  const [indexRaw, classes, arms] = await Promise.all([
    safeVal(`schoolStudents/${schoolId}`, {}),
    safeVal(`classes/${schoolId}`, {}),
    safeVal(`arms/${schoolId}`, {}),
  ]);

  const index = indexRaw && typeof indexRaw === 'object' ? indexRaw : {};
  const candidateIds = [];
  for (const [sid, row] of Object.entries(index)) {
    const r = row || {};
    const status = String(r.status || '').toLowerCase();
    if (['deleted', 'rejected', 'alumni'].includes(status)) continue;
    if (classFilter && String(r.classId || '') !== classFilter) continue;
    candidateIds.push(sid);
  }

  // Load full student records in chunks for passwords
  const CHUNK = 40;
  const rows = [];
  for (let i = 0; i < candidateIds.length; i += CHUNK) {
    const slice = candidateIds.slice(i, i + CHUNK);
    const snaps = await Promise.all(
      slice.map((id) => db.ref(`students/${id}`).once('value'))
    );
    const credentialSnaps = await Promise.all(
      slice.map((id) => db.ref(`studentCredentialPrint/${schoolId}/${id}`).once('value'))
    );
    for (let j = 0; j < slice.length; j++) {
      const id = slice[j];
      const snap = snaps[j];
      const idx = index[id] || {};
      const stu = snap.exists() ? snap.val() : {};
      const credential = credentialSnaps[j].exists() ? (credentialSnaps[j].val() || {}) : {};
      const temporaryPassword = Number(credential.expiresAt || 0) > Date.now() ? String(credential.password || '') : '';
      if (!stu || typeof stu !== 'object') continue;
      if (credentialSnaps[j].exists() && !temporaryPassword) {
        db.ref(`studentCredentialPrint/${schoolId}/${id}`).remove().catch(() => {});
      }
      const st = String(stu.status || idx.status || '').toLowerCase();
      if (['deleted', 'rejected'].includes(st)) continue;
      rows.push({
        studentId: stu.currentStudentId || stu.studentId || idx.studentId || id,
        canonicalStudentId: stu.studentId || id,
        name: stu.name || idx.name || id,
        password: temporaryPassword || stu.password || '',
        passwordHidden: !temporaryPassword && !stu.password && !!stu.passwordHash,
        classId: idx.classId || null,
        className: classNameOf(classes, idx.classId),
        armId: idx.armId || null,
        armName: armNameOf(arms, idx.armId),
        admissionNumber: idx.admissionNumber || '',
        parentName: stu.parentName || '',
        parentPhone: stu.parentPhone || '',
      });
    }
  }

  rows.sort((a, b) => {
    const c = String(a.className).localeCompare(String(b.className));
    if (c) return c;
    return String(a.name).localeCompare(String(b.name));
  });

  // Class list for the UI filter dropdown
  const classList = Object.entries(classes || {})
    .map(([id, c]) => ({ id, name: (c && (c.name || c.className)) || id }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  return {
    success: true,
    type: 'students',
    schoolId,
    schoolName,
    logoUrl,
    primaryColor,
    portalPath: '/student.html',
    portalBase,
    count: rows.length,
    classList,
    rows,
  };
}

/** List classes only (lightweight) for the filter UI */
async function listSchoolClasses(school) {
  const classes = (await safeVal(`classes/${school.id}`, {})) || {};
  const classList = Object.entries(classes)
    .map(([id, c]) => ({ id, name: (c && (c.name || c.className)) || id }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return {
    success: true,
    schoolId: school.id,
    schoolName: school.schoolName || school.name || school.id,
    logoUrl: school.logoUrl || '',
    primaryColor: school.primaryColor || '#5B6EF5',
    classList,
  };
}

module.exports = { exportPortalCredentials, listSchoolClasses };
