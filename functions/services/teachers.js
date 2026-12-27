'use strict';

/**
 * Teachers Service
 *
 * Handles all teacher management for My School.
 *
 * Functions:
 *   createTeacher()
 *   updateTeacher()
 *   deleteTeacher()
 */

const { db } = require('../utils/firebase');
const {
  requireFields,
  sanitizeString,
  validateEmail
} = require('../utils/validators');
const { logAudit } = require('./audit');

// ─────────────────────────────────────────────────────────────
// CREATE TEACHER
// ─────────────────────────────────────────────────────────────

async function createTeacher(school, data, userEmail) {
  requireFields(data, [
    'id',
    'name',
    'accessKey',
    'subjectIds'
  ]);

  const teacherId = sanitizeString(data.id, 40).toUpperCase();
  const fullName = sanitizeString(data.name, 120);
  const accessKey = sanitizeString(data.accessKey, 30).toUpperCase();

  if (!Array.isArray(data.subjectIds) || !data.subjectIds.length) {
    throw new Error('Select at least one subject.');
  }

  // Prevent duplicate teacher id in this school
  const existingSnap = await db
    .ref(`teachers/${school.id}/${teacherId}`)
    .once('value');

  if (existingSnap.exists()) {
    throw new Error('A teacher with this ID already exists.');
  }

  // Verify subjects exist
  for (const subjectId of data.subjectIds) {
    const subjectSnap = await db
      .ref(`subjects/${school.id}/${subjectId}`)
      .once('value');

    if (!subjectSnap.exists()) {
      throw new Error(`Subject not found (${subjectId}).`);
    }
  }

  // Verify classes exist (if any provided)
  const classes = Array.isArray(data.classes) ? data.classes : [];

  for (const classId of classes) {
    const classSnap = await db
      .ref(`classes/${school.id}/${classId}`)
      .once('value');

    if (!classSnap.exists()) {
      throw new Error(`Class not found (${classId}).`);
    }
  }

  const formClasses = Array.isArray(data.formClasses) ? data.formClasses : [];
  for (const classId of formClasses) {
    const classSnap = await db.ref(`classes/${school.id}/${classId}`).once('value');
    if (!classSnap.exists()) throw new Error(`Class not found (${classId}).`);
  }

  const teacher = {
    id: teacherId,
    schoolId: school.id,

    name: fullName,
    fullName,

    phone: sanitizeString(data.phone || '', 30),

    accessKey,

    assignedSubjects: data.subjectIds,

    classes,

    formClasses,
    classTeacherOf: data.classTeacherOf || (formClasses[0] || null),

    status: 'active',

    createdBy: userEmail,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  await db
    .ref(`teachers/${school.id}/${teacherId}`)
    .set(teacher);

  await logAudit(
    school.id,
    'Teacher created',
    fullName,
    userEmail
  );

  return {
    success: true,
    teacherId,
    id: teacherId,
    name: fullName,
    subjectCount: data.subjectIds.length,
    teacher,
    message: `${fullName} created successfully.`
  };
}

// ─────────────────────────────────────────────────────────────
// UPDATE TEACHER
// ─────────────────────────────────────────────────────────────

async function updateTeacher(school, data, userEmail) {
  
  requireFields(data, ['teacherId']);
  
  const ref = db.ref(
    `teachers/${school.id}/${data.teacherId}`
  );
  
  const snap = await ref.once('value');
  
  if (!snap.exists()) {
    throw new Error('Teacher not found.');
  }
  
  const updates = {};
  
  if (data.fullName !== undefined) {
    const fullName = sanitizeString(data.fullName, 120);
    updates.fullName = fullName;
    updates.name = fullName;
  }
  
if (data.email !== undefined) {
  const email = validateEmail(data.email);

  const emailSnap = await db
    .ref(`teachers/${school.id}`)
    .orderByChild('email')
    .equalTo(email)
    .once('value');

  if (emailSnap.exists()) {
    let duplicate = false;

    emailSnap.forEach(child => {
      if (child.key !== data.teacherId) {
        duplicate = true;
      }
    });

    if (duplicate) {
      throw new Error(
        'Another teacher already uses this email.'
      );
    }
  }

  updates.email = email;
}
  
  if (data.phone !== undefined)
    updates.phone = sanitizeString(
      data.phone,
      30
    );
  
  if (data.gender !== undefined)
    updates.gender = sanitizeString(
      data.gender,
      20
    );
  
  if (data.qualification !== undefined)
    updates.qualification = sanitizeString(
      data.qualification,
      100
    );
  
  if (data.specialization !== undefined)
    updates.specialization = sanitizeString(
      data.specialization,
      100
    );
  
  if (data.address !== undefined)
    updates.address = sanitizeString(
      data.address,
      250
    );
  
  if (data.classTeacherOf !== undefined) {
    if (data.classTeacherOf) {
      const classSnap = await db
        .ref(`classes/${school.id}/${data.classTeacherOf}`)
        .once('value');
      if (!classSnap.exists()) {
        throw new Error('Selected class does not exist.');
      }
      updates.classTeacherOf = data.classTeacherOf;
    } else {
      updates.classTeacherOf = null;
    }
  }

  // Multiple form-teacher classes (primary + secondary support)
  if (Array.isArray(data.formClasses)) {
    for (const classId of data.formClasses) {
      const classSnap = await db
        .ref(`classes/${school.id}/${classId}`)
        .once('value');
      if (!classSnap.exists()) {
        throw new Error(`Class not found (${classId}).`);
      }
    }
    updates.formClasses = data.formClasses;
  }

  
if (Array.isArray(data.classes)) {

  for (const classId of data.classes) {

    const classSnap = await db
      .ref(`classes/${school.id}/${classId}`)
      .once('value');

    if (!classSnap.exists()) {
      throw new Error(
        `Class not found (${classId}).`
      );
    }

  }

  updates.classes = data.classes;
}

if (Array.isArray(data.assignedSubjects)) {

  for (const subjectId of data.assignedSubjects) {

    const subjectSnap = await db
      .ref(`subjects/${school.id}/${subjectId}`)
      .once('value');

    if (!subjectSnap.exists()) {
      throw new Error(
        `Subject not found (${subjectId}).`
      );
    }

  }

  updates.assignedSubjects =
    data.assignedSubjects;
}
  
  if (data.status !== undefined)
    updates.status = sanitizeString(
      data.status,
      20
    );
  
  updates.updatedAt = Date.now();
  
  await ref.update(updates);
  
  await logAudit(
    school.id,
    'Teacher updated',
    data.teacherId,
    userEmail
  );
  
  return {
    success: true,
    message: 'Teacher updated successfully.'
  };
}

// ─────────────────────────────────────────────────────────────
// DELETE TEACHER
// ─────────────────────────────────────────────────────────────

async function deleteTeacher(
  school,
  data,
  userEmail
) {
  
  requireFields(data, ['teacherId']);
  
  const ref = db.ref(
    `teachers/${school.id}/${data.teacherId}`
  );
  
  const snap = await ref.once('value');
  
  if (!snap.exists()) {
    throw new Error('Teacher not found.');
  }
  
  const teacher = snap.val();

  await ref.remove();

  await logAudit(
    school.id,
    'Teacher permanently deleted',
    teacher.fullName || data.teacherId,
    userEmail
  );
  
  return {
    success: true,
    message: 'Teacher permanently deleted.'
  };
}

// ─────────────────────────────────────────────────────────────
// RESET TEACHER PASSWORD (admin-only — regenerates accessKey)
// ─────────────────────────────────────────────────────────────

function generateAccessKey() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let key = 'TCH-';
  for (let i = 0; i < 6; i++) {
    key += chars[Math.floor(Math.random() * chars.length)];
  }
  return key;
}

async function resetTeacherPassword(school, data, userEmail) {

  requireFields(data, ['teacherId']);

  const ref = db.ref(
    `teachers/${school.id}/${data.teacherId}`
  );

  const snap = await ref.once('value');

  if (!snap.exists()) {
    throw new Error('Teacher not found.');
  }

  const newKey = data.accessKey
    ? sanitizeString(data.accessKey, 30).toUpperCase()
    : generateAccessKey();

  await ref.update({
    accessKey: newKey,
    passwordResetAt: Date.now(),
    passwordResetBy: userEmail
  });

  await logAudit(
    school.id,
    'Teacher password reset',
    snap.val().fullName || data.teacherId,
    userEmail
  );

  return {
    success: true,
    teacherId: data.teacherId,
    teacherName: snap.val().fullName,
    accessKey: newKey,
    message: 'Password reset successfully.'
  };
}

// ─────────────────────────────────────────────────────────────

module.exports = {
  createTeacher,
  updateTeacher,
  deleteTeacher,
  resetTeacherPassword
};
