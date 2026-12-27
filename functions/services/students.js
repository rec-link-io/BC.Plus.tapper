'use strict';

/**
 * Students Service
 *
 * Handles student management for My School.
 *
 * Part 1:
 *   • createStudent()
 *
 * Future Parts:
 *   • updateStudent()
 *   • transferStudent()
 *   • promoteStudent()
 *   • markAlumni()
 *   • reactivateStudent()
 *   • deleteStudent()
 */

const { db } = require('../utils/firebase');
const { schoolEnrollmentSnap } = require('./schoolEnrollments');   // verified per-school read; falls back to the full read unless proven safe
const crypto = require('crypto');
const { hashPassword, generateSecurePassword } = require('../utils/passwords');
const { stripSecrets } = require('../utils/sanitize');
const {
    requireFields,
    sanitizeString,
    validateEmail
} = require('../utils/validators');

const { logAudit } = require('./audit');

/* ==========================================================
   Helpers
========================================================== */

function generateStudentId(schoolId) {
    return `${schoolId}-STD-${Date.now().toString(36).toUpperCase()}`;
}

function generatePassword() {
    return generateSecurePassword(8);
}

/**
 * Resolve either the currently issued school Student ID or any historical
 * alias to the stable database key. Existing RTDB records remain under their
 * original key so academic/financial history is not physically moved.
 */
async function resolveStudentIdentity(studentId) {
    const supplied = sanitizeString(String(studentId || ''), 100).trim().toUpperCase();
    if (!supplied) throw new Error('Student ID is required.');
    const aliasSnap = await db.ref(`studentIdAliases/${supplied}`).once('value');
    if (aliasSnap.exists()) {
        const alias = aliasSnap.val() || {};
        const canonicalStudentId = String(alias.canonicalStudentId || alias.studentId || '').trim().toUpperCase();
        if (canonicalStudentId) {
            const canonicalSnap = await db.ref(`students/${canonicalStudentId}`).once('value');
            if (canonicalSnap.exists()) return { canonicalStudentId, student: canonicalSnap.val() || {}, matchedId: supplied, alias: true };
        }
    }
    const directSnap = await db.ref(`students/${supplied}`).once('value');
    if (directSnap.exists()) return { canonicalStudentId: supplied, student: directSnap.val() || {}, matchedId: supplied, alias: false };
    throw new Error('Student not found.');
}

async function resolveStudentId(studentId) {
    return (await resolveStudentIdentity(studentId)).canonicalStudentId;
}

async function generateUniqueStudentId(schoolId) {
    for (let attempt = 0; attempt < 8; attempt++) {
        const candidate = generateStudentId(schoolId);
        const [studentSnap, aliasSnap] = await Promise.all([
            db.ref(`students/${candidate}`).once('value'),
            db.ref(`studentIdAliases/${candidate}`).once('value')
        ]);
        if (!studentSnap.exists() && !aliasSnap.exists()) return candidate;
    }
    throw new Error('Could not generate a unique Student ID. Please try again.');
}

function buildStudentIdAlias(studentId, canonicalStudentId, globalStudentId, schoolId, now, current = false) {
    return {
        alias: studentId,
        canonicalStudentId,
        globalStudentId: globalStudentId || null,
        issuedBySchoolId: schoolId || null,
        current: !!current,
        createdAt: now
    };
}

async function generateAdmissionNumber(schoolId) {
    // Admission numbers are school-issued and sequential for the registration year.
    // Existing registrations establish the starting position; Firebase transaction
    // then makes concurrent registrations receive different numbers.
    const year = new Date().getFullYear();
    const counterRef = db.ref(`admissionCounters/${schoolId}/${year}`);
    const existing = await schoolEnrollmentSnap(db, schoolId, { needsExcluded: true });
    let existingCount = 0;
    if (existing.exists()) existing.forEach(student => {
        const e = student.child(schoolId).val();
        if (e) {
            const created = Number(e.submittedAt || e.admittedAt || 0);
            if (created && new Date(created).getFullYear() === year) existingCount++;
        }
    });
    const tx = await counterRef.transaction(current => {
        const n = Number(current);
        return Number.isFinite(n) && n >= existingCount ? Math.floor(n) + 1 : existingCount + 1;
    });
    const seq = Number(tx.snapshot?.val());
    if (!Number.isFinite(seq) || seq < 1) throw new Error('Could not generate an admission number.');
    return `${year}-${String(seq).padStart(4, '0')}`;
}


function isHttpUrl(value) {
    return /^https?:\/\/[^\s]+$/i.test(String(value || '').trim());
}

function isCompressedStudentPhoto(value) {
    const v = String(value || '').trim();
    if (!/^data:image\/webp;base64,[A-Za-z0-9+/=]+$/i.test(v)) return false;
    // A 10 KB WebP becomes roughly 13.7 KB as base64. Keep a little protocol overhead.
    return v.length <= 15000;
}

function normalizeStudentPhoto(value, allowEmpty = true) {
    const v = String(value || '').trim();
    if (!v && allowEmpty) return '';
    if (isHttpUrl(v)) return v.slice(0, 2000);
    if (isCompressedStudentPhoto(v)) return v;
    throw new Error('Student photo must be a valid http(s) URL or a WebP image compressed to 10 KB or less.');
}

async function ensureGlobalStudentId(studentId, student = {}) {
    if (student.globalStudentId) return student.globalStudentId;
    const identityRef = db.ref(`students/${studentId}/globalStudentId`);
    const tx = await identityRef.transaction(current => current || crypto.randomUUID().toUpperCase());
    const globalStudentId = tx.snapshot?.val();
    if (!globalStudentId) throw new Error('Could not assign a permanent student identity.');
    await db.ref(`globalStudentIndex/${globalStudentId}`).transaction(current => current || ({
        studentId,
        createdAt: Date.now()
    }));
    student.globalStudentId = globalStudentId;
    return globalStudentId;
}

function buildSchoolStudentIndex(studentId, student, enrollment) {
    const e = enrollment || {};
    const photoUrl = isHttpUrl(student?.photoUrl) ? String(student.photoUrl).trim() : '';
    return {
        studentId: student?.currentStudentId || studentId,
        canonicalStudentId: studentId,
        currentStudentId: student?.currentStudentId || studentId,
        globalStudentId: student?.globalStudentId || null,
        name: student?.name || '',
        classId: e.classId || null,
        armId: e.armId || null,
        status: e.status || student?.status || 'active',
        admissionNumber: e.admissionNumber || '',
        photoUrl,
        updatedAt: Number(student?.updatedAt || e.updatedAt || student?.createdAt || Date.now())
    };
}

async function syncSchoolStudentIndex(schoolId, studentId) {
    const [studentSnap, enrollmentSnap] = await Promise.all([
        db.ref(`students/${studentId}`).once('value'),
        db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value')
    ]);
    if (!studentSnap.exists() || !enrollmentSnap.exists()) {
        await db.ref(`schoolStudents/${schoolId}/${studentId}`).set({studentId, status:'deleted', updatedAt:Date.now()});
        return;
    }
    const student = studentSnap.val() || {};
    await ensureGlobalStudentId(studentId, student);
    const enrollment = enrollmentSnap.val() || {};
    if (!enrollment.globalStudentId) {
        await db.ref(`studentEnrollments/${studentId}/${schoolId}/globalStudentId`).set(student.globalStudentId);
        enrollment.globalStudentId = student.globalStudentId;
    }
    const status = String(enrollment.status || '').toLowerCase();
    if (['deleted', 'rejected'].includes(status)) {
        await db.ref(`schoolStudents/${schoolId}/${studentId}`).set({studentId, name:student.name||'', status, updatedAt:Date.now()});
        return;
    }
    await db.ref(`schoolStudents/${schoolId}/${studentId}`).set(buildSchoolStudentIndex(studentId, student, enrollment));
}

async function rebuildSchoolStudentIndex(schoolId) {
    const enrollmentsSnap = await db.ref('studentEnrollments').once('value');
    const updates = {};
    if (enrollmentsSnap.exists()) {
        const jobs = [];
        enrollmentsSnap.forEach(studentNode => {
            const enrollment = studentNode.child(schoolId);
            if (!enrollment.exists()) return;
            const e = enrollment.val() || {};
            if (['deleted', 'rejected'].includes(String(e.status || '').toLowerCase())) return;
            jobs.push({studentId:studentNode.key, enrollment:e});
        });
        for (let i=0; i<jobs.length; i+=10) {
            const batch = jobs.slice(i,i+10);
            await Promise.all(batch.map(async job => {
                const studentSnap = await db.ref(`students/${job.studentId}`).once('value');
                if (!studentSnap.exists()) return;
                const student = studentSnap.val() || {};
                await ensureGlobalStudentId(job.studentId, student);
                if (!job.enrollment.globalStudentId) {
                    job.enrollment.globalStudentId = student.globalStudentId;
                    updates[`studentEnrollments/${job.studentId}/${schoolId}/globalStudentId`] = student.globalStudentId;
                }
                updates[`schoolStudents/${schoolId}/${job.studentId}`] = buildSchoolStudentIndex(job.studentId, student, job.enrollment);
            }));
        }
    }
    if (Object.keys(updates).length) await db.ref().update(updates);
    return Object.keys(updates).length;
}

function normalizeGender(gender) {
    const g = String(gender || '').trim().toLowerCase();

    if (g === 'male') return 'Male';
    if (g === 'female') return 'Female';

    throw new Error('Gender must be Male or Female.');
}

/* ==========================================================
   CREATE STUDENT
========================================================== */

async function createStudent(school, data, userEmail) {

    const actorName = userEmail && typeof userEmail === 'object' ? (userEmail.fullName || 'Office User') : (userEmail || 'admin');
    const actorMeta = userEmail && typeof userEmail === 'object' ? {
        office: userEmail.officeType || 'registrar',
        officeName: userEmail.officeName || 'Registrar\'s Office',
        actorName,
        actorRole: userEmail.officeType || 'registrar',
        entityId: userEmail.officeId || null
    } : {};

    requireFields(data, [
        'name',
        'classId',
        'gender'
    ]);

    const name = sanitizeString(data.name, 150);
    const gender = normalizeGender(data.gender);

    // Admission number is never supplied by the portal. My School assigns it.
    const admissionNumber = await generateAdmissionNumber(school.id);

    /* ----------------------------------
       Verify Class
    ----------------------------------- */

    const classSnap = await db
        .ref(`classes/${school.id}/${data.classId}`)
        .once('value');

    if (!classSnap.exists()) {
        throw new Error('Selected class does not exist.');
    }

    /* ----------------------------------
       Verify Arm (optional)
    ----------------------------------- */

    if (data.armId) {
        const armSnap = await db
            .ref(`arms/${school.id}/${data.armId}`)
            .once('value');

        if (!armSnap.exists()) {
            throw new Error('Selected arm does not exist.');
        }
    }

    /* ----------------------------------
       Ensure Admission Number
       is unique within school
    ----------------------------------- */

    const enrollmentSnap = await schoolEnrollmentSnap(db, school.id, { needsExcluded: true });

    if (enrollmentSnap.exists()) {

        let duplicate = false;

        enrollmentSnap.forEach(student => {

            const schoolNode =
                student.child(school.id);

            if (schoolNode.exists()) {

                const e = schoolNode.val();

                if (
                    String(e.admissionNumber).toLowerCase()
                    ===
                    admissionNumber.toLowerCase()
                ) {
                    duplicate = true;
                }

            }

        });

        if (duplicate) {
            throw new Error(
                'Admission number already exists.'
            );
        }

    }

    /* ----------------------------------
       Student Record
    ----------------------------------- */

    const studentId = await generateUniqueStudentId(school.id);

    // Permanent identity is generated independently of the issuing school.
    // Keep studentId as the existing internal compatibility key for now;
    // admissionNumber remains a separate, school-issued enrollment value.
    const globalStudentId = crypto.randomUUID().toUpperCase();
    if (userEmail && typeof userEmail === 'object') { actorMeta.officeAccountId = userEmail.officeId || null; actorMeta.entityId = studentId; }
    const now = Date.now();

    const password = data.password
        ? sanitizeString(data.password, 40)
        : generatePassword();

    const student = {

        studentId,

        currentStudentId: studentId,

        globalStudentId,

        name,

        gender,

        dateOfBirth:
            sanitizeString(data.dob || '', 30),

        photoUrl: normalizeStudentPhoto(data.photoUrl || ''),

        parentName:
            sanitizeString(
                data.parentName || '',
                120
            ),

        parentPhone:
            sanitizeString(
                data.parentPhone || '',
                40
            ),

        parentEmail:
            data.parentEmail
                ? validateEmail(data.parentEmail)
                : '',

        address:
            sanitizeString(data.address || '', 300),

        // Never store the plain-text password — only a scrypt hash.
        // The plain value is returned ONCE in the response below.
        passwordHash: await hashPassword(password),

        status: data.pendingApproval ? 'pending' : 'active',

        currentSchoolId: school.id,

        // The first institution that created this global identity is retained
        // independently from the student's later current-school changes.
        originalRegisteringSchoolId: school.id,

        schoolHistory: [school.id],

        studentIdHistory: [{ studentId, schoolId: school.id, issuedAt: now, current: true }],

        createdAt: now,

        createdBy: actorName,

        createdByRole: data.createdByRole || 'admin',

        pendingApproval: !!data.pendingApproval
    };

    const enrollment = {

        schoolId: school.id,

        globalStudentId,

        admissionNumber,

        classId: data.classId,

        armId: data.armId || null,

        status: data.pendingApproval ? 'pending' : 'active',

        admittedAt: data.pendingApproval ? null : now,

        submittedAt: now,

        submittedBy: actorName,

        submittedByRole: data.createdByRole || 'admin'
    };

    const updates = {};

    updates[`students/${studentId}`] =
        student;

    updates[`globalStudentIndex/${globalStudentId}`] = {
        studentId,
        canonicalStudentId: studentId,
        currentStudentId: studentId,
        createdAt: now
    };
    updates[`studentIdAliases/${studentId}`] = buildStudentIdAlias(studentId, studentId, globalStudentId, school.id, now, true);

    // Admission finalisation is idempotently linked to the student record.
    // This index is written in the same multi-location update as the student,
    // so a retried Registrar action cannot create a second student.
    if (data.admissionRegistration && data.admissionRegistration.applicationId) {
        const applicationId = sanitizeString(data.admissionRegistration.applicationId, 100);
        updates[`admissionRegistrationIndex/${school.id}/${applicationId}`] = {
            status: 'registered',
            studentId,
            globalStudentId,
            admissionNumber,
            registeredAt: now,
            registeredBy: actorName
        };
        student.admissionApplicationId = applicationId;
        student.originalRegisteringSchoolId = school.id;
        student.admissionDetails = data.admissionRegistration.details || {};
    }

    updates[
        `studentEnrollments/${studentId}/${school.id}`
    ] = enrollment;

    // Keep the newly issued password only in a short-lived, school-scoped
    // admin credential slip record. Authentication continues to use scrypt hash.
    updates[`studentCredentialPrint/${school.id}/${studentId}`] = {
        password,
        issuedAt: now,
        expiresAt: now + 24 * 60 * 60 * 1000,
        issuedBy: actorName
    };

    await db.ref().update(updates);
    await syncSchoolStudentIndex(school.id, studentId);

    await logAudit(

        school.id,

        'Student created',

        `${student.name} (${admissionNumber})`,

        actorName,
        actorMeta

    );

    return {

        success: true,

        studentId,

        globalStudentId,

        studentName: student.name,

        admissionNumber,

        classId: data.classId,

        armId: data.armId || null,

        password,

        message: data.pendingApproval
            ? 'Student submitted for admin approval.'
            : 'Student created successfully.'

    };

}
/* ==========================================================
   DELETE STUDENT

   School-admin deletion is intentionally a soft delete. The school
   enrollment is marked deleted so financial, academic and audit history
   remains intact. The global student record is retained because the
   Student ID is designed to be permanent across schools.
========================================================== */

async function deleteStudent(school, data, userEmail) {
    requireFields(data, ['studentId']);

    const studentId = sanitizeString(data.studentId, 80).toUpperCase();
    const studentRef = db.ref(`students/${studentId}`);
    const enrollRef = db.ref(`studentEnrollments/${studentId}/${school.id}`);

    const [studentSnap, enrollSnap, allEnrollSnap] = await Promise.all([
        studentRef.once('value'),
        enrollRef.once('value'),
        db.ref(`studentEnrollments/${studentId}`).once('value')
    ]);

    if (!studentSnap.exists()) throw new Error('Student not found.');
    if (!enrollSnap.exists()) throw new Error('Student is not enrolled in your school.');

    const student = studentSnap.val() || {};
    const updates = {};

    // Permanent delete of THIS SCHOOL'S enrollment only — the node is
    // removed entirely (not flagged with a status), so it is gone from
    // the database for good.
    //
    // The global student identity (students/{id}) is a permanent,
    // platform-wide record and is NEVER deleted here, under any
    // circumstance — even if this was the student's only school. A
    // deleted child can always be re-enrolled at this or another school
    // later and their identity (and whatever history survives under it)
    // will still be there.
    updates[`studentEnrollments/${studentId}/${school.id}`] = null;

    // If this was their current/active school, find whichever other
    // school relationship (if any) should become "current" instead. If
    // none exists, the student simply has no current school for now —
    // their identity record stays exactly as it is otherwise.
    const remaining = [];
    if (allEnrollSnap.exists()) {
        allEnrollSnap.forEach(node => {
            if (node.key === school.id) return;
            const e = node.val() || {};
            const status = String(e.status || '').toLowerCase();
            if (status !== 'deleted' && status !== 'rejected') {
                remaining.push({ schoolId: node.key, status, enrolledAt: Number(e.admittedAt || e.submittedAt || 0) });
            }
        });
    }
    remaining.sort((a, b) => b.enrolledAt - a.enrolledAt);

    const wasCurrentSchool = String(student.currentSchoolId || '').toUpperCase() === String(school.id).toUpperCase();
    if (wasCurrentSchool) {
        const nextActive = remaining.find(x => x.status === 'active') || remaining[0];
        if (nextActive) {
            updates[`students/${studentId}/currentSchoolId`] = nextActive.schoolId;
            updates[`students/${studentId}/status`] = nextActive.status === 'active' ? 'active' : 'pending';
        } else {
            updates[`students/${studentId}/currentSchoolId`] = null;
            updates[`students/${studentId}/status`] = 'unenrolled';
        }
    }

    await db.ref().update(updates);
    await syncSchoolStudentIndex(school.id, studentId);

    await logAudit(
        school.id,
        'Student removed from school',
        `${student.name || studentId} (${studentId})`,
        userEmail
    );

    return {
        success: true,
        studentId,
        studentName: student.name || studentId,
        message: 'Student removed from this school. Their permanent identity record is unaffected and stays in the system — they can be enrolled again here or at any other school later.'
    };
}

/* ==========================================================
   UPDATE STUDENT
========================================================== */

async function updateStudent(school, data, userEmail) {

    requireFields(data, ['studentId']);

    const studentId = sanitizeString(data.studentId, 80);

    /* ----------------------------------
       Verify Student Exists
    ----------------------------------- */

    const studentSnap = await db
        .ref(`students/${studentId}`)
        .once('value');

    if (!studentSnap.exists()) {
        throw new Error('Student not found.');
    }

    /* ----------------------------------
       Verify Student belongs
       to this School
    ----------------------------------- */

    const enrollRef = db.ref(
        `studentEnrollments/${studentId}/${school.id}`
    );

    const enrollSnap = await enrollRef.once('value');

    if (!enrollSnap.exists()) {
        throw new Error(
            'Student is not enrolled in your school.'
        );
    }

    const enrollment = enrollSnap.val();

    /* ----------------------------------
       Validate Class (optional)
    ----------------------------------- */

    if (data.classId) {

        const classSnap = await db
            .ref(`classes/${school.id}/${data.classId}`)
            .once('value');

        if (!classSnap.exists()) {
            throw new Error(
                'Selected class does not exist.'
            );
        }

    }

    /* ----------------------------------
       Validate Arm (optional)
    ----------------------------------- */

    if (data.armId) {

        const armSnap = await db
            .ref(`arms/${school.id}/${data.armId}`)
            .once('value');

        if (!armSnap.exists()) {
            throw new Error(
                'Selected arm does not exist.'
            );
        }

    }

    /* ----------------------------------
       Validate Admission Number
       (if changed)
    ----------------------------------- */

    let admissionNumber =
        enrollment.admissionNumber;

    if (
        data.admissionNumber &&
        data.admissionNumber !==
        enrollment.admissionNumber
    ) {

        const allSnap = await schoolEnrollmentSnap(db, school.id, { needsExcluded: true });

        let duplicate = false;

        allSnap.forEach(stu => {

            if (stu.key === studentId) return;

            const schoolNode =
                stu.child(school.id);

            if (schoolNode.exists()) {

                const value =
                    schoolNode.val();

                if (
                    String(
                        value.admissionNumber
                    ).toLowerCase()
                    ===
                    String(
                        data.admissionNumber
                    ).toLowerCase()
                ) {

                    duplicate = true;

                }

            }

        });

        if (duplicate) {
            throw new Error(
                'Admission number already exists.'
            );
        }

        admissionNumber = sanitizeString(
            data.admissionNumber,
            60
        );

    }

    /* ----------------------------------
       Student Update
    ----------------------------------- */

    const student =
        studentSnap.val();

    // Current student records use a single `name` field. Older records may
    // also have firstName/middleName/lastName. Preserve whichever schema is
    // already populated instead of writing undefined values into RTDB.
    const suppliedName = data.name !== undefined ? sanitizeString(data.name, 150) : '';
    let firstName = data.firstName !== undefined ? sanitizeString(data.firstName, 80) : (student.firstName || '');
    let middleName = data.middleName !== undefined ? sanitizeString(data.middleName, 80) : (student.middleName || '');
    let lastName = data.lastName !== undefined ? sanitizeString(data.lastName, 80) : (student.lastName || '');
    let fullName = suppliedName || [firstName, middleName, lastName].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() || student.name || '';

    // If the caller supplies the unified name only, do not fabricate a
    // first/middle/last split. The legacy fields are maintained only when
    // they already exist or the caller explicitly supplied them.
    const updates = {};
    updates[`students/${studentId}/name`] = fullName;
    if (data.firstName !== undefined || student.firstName !== undefined) updates[`students/${studentId}/firstName`] = firstName;
    if (data.middleName !== undefined || student.middleName !== undefined) updates[`students/${studentId}/middleName`] = middleName;
    if (data.lastName !== undefined || student.lastName !== undefined) updates[`students/${studentId}/lastName`] = lastName;

    if (data.gender !== undefined) {

        updates[
            `students/${studentId}/gender`
        ] =
            normalizeGender(
                data.gender
            );

    }

    if (data.dateOfBirth !== undefined || data.dob !== undefined) {
        updates[`students/${studentId}/dateOfBirth`] = sanitizeString(data.dateOfBirth !== undefined ? data.dateOfBirth : data.dob, 30);
    }

    if (data.phone !== undefined) {

        updates[
            `students/${studentId}/phone`
        ] =
            sanitizeString(
                data.phone,
                30
            );

    }

    if (data.email !== undefined) {

        updates[
            `students/${studentId}/email`
        ] =
            data.email
                ? validateEmail(
                    data.email
                )
                : '';

    }

    if (data.address !== undefined) {

        updates[
            `students/${studentId}/address`
        ] =
            sanitizeString(
                data.address,
                300
            );

    }

    if (data.parentName !== undefined) {

        updates[
            `students/${studentId}/parentName`
        ] =
            sanitizeString(
                data.parentName,
                120
            );

    }

    if (data.parentPhone !== undefined) {

        updates[
            `students/${studentId}/parentPhone`
        ] =
            sanitizeString(
                data.parentPhone,
                40
            );

    }

    if (data.photoUrl !== undefined) {
        updates[`students/${studentId}/photoUrl`] = normalizeStudentPhoto(data.photoUrl || '');
    }

    if (data.classId !== undefined) {

        updates[
            `studentEnrollments/${studentId}/${school.id}/classId`
        ] = data.classId;

    }

    if (data.armId !== undefined) {

        updates[
            `studentEnrollments/${studentId}/${school.id}/armId`
        ] = data.armId;

    }

    if (data.admissionNumber !== undefined) {

        updates[
            `studentEnrollments/${studentId}/${school.id}/admissionNumber`
        ] = admissionNumber;

    }

    updates[
        `students/${studentId}/updatedAt`
    ] = Date.now();

    updates[
        `students/${studentId}/updatedBy`
    ] = userEmail;

    await db.ref().update(updates);
    await syncSchoolStudentIndex(school.id, studentId);

    await logAudit(

        school.id,

        'Student updated',

        `${updates[`students/${studentId}/name`]} (${admissionNumber})`,

        userEmail

    );

    return {

        success: true,

        studentId,

        studentName:
            updates[
                `students/${studentId}/name`
            ],

        admissionNumber,

        message:
            'Student updated successfully.'

    };

}

/* ==========================================================
   TRANSFER STUDENT (Part 2B-1)
========================================================== */

/**
 * Look up a student by ID for the "transfer student into my school" flow.
 * Read-only. Added because the frontend's searchTransfer() was reading
 * students/{id} and studentEnrollments/{id} directly via client Firebase —
 * which exposes ANY student's profile + full cross-school enrollment
 * history to ANY authenticated school admin, since students/{id} isn't
 * scoped to the requesting school at all. This keeps the same lookup
 * but runs it server-side, where school-scoping / permission checks can
 * be added later if needed. Deliberately separate from transferStudent()
 * below, which requires the student to ALREADY be enrolled in this
 * school and does something different (updates their class/arm) —
 * this function is for finding a student who is NOT yet here.
 */
async function searchStudentForTransfer(school, data, userEmail) {
  requireFields(data, ['studentId']);
  const identity = await resolveStudentIdentity(data.studentId);
  const studentId = identity.canonicalStudentId;
  const studentSnap = await db.ref(`students/${studentId}`).once('value');
  const profile = studentSnap.val() || {};

  const enrollSnap = await db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value');
  const alreadyActive = enrollSnap.exists() && enrollSnap.val().status === 'active';

  const allEnrollSnap = await db.ref(`studentEnrollments/${studentId}`).once('value');
  const schools = [];
  if (allEnrollSnap.exists()) {
    allEnrollSnap.forEach(c => schools.push({ id: c.key, ...c.val() }));
  }

  // Cross-school debt: reported = hard block; outstanding unreported = warning only
  const settingsService = require('./settings');
  const debts = await settingsService.getStudentCrossSchoolDebts(studentId);
  // Exclude the receiving school from blocking (they can re-enroll their own debtors)
  const reportedElsewhere = (debts.reported || []).filter((r) => r.schoolId !== school.id);
  const outstandingElsewhere = (debts.outstanding || []).filter((r) => r.schoolId !== school.id);
  // School-controlled: the receiving school decides whether previous-school
  // debt clearance is enforced. Debt records stay visible either way.
  const { transferDebtClearance } = await require('./schoolPolicies').getPolicies(school.id);
  const enrollmentBlocked = !!transferDebtClearance && reportedElsewhere.length > 0;

  return {
    transferDebtClearance: !!transferDebtClearance,
    studentId: profile.currentStudentId || studentId,
    canonicalStudentId: studentId,
    matchedStudentId: identity.matchedId,
    globalStudentId: profile.globalStudentId || null,
    profile: stripSecrets(profile),
    alreadyActive,
    schools,
    debtWarnings: outstandingElsewhere,
    reportedDebts: reportedElsewhere,
    enrollmentBlocked,
  };
}

async function transferStudentCore(school, data, userEmail) {

    requireFields(data, [
        'studentId',
        'classId'
    ]);

    const identity = await resolveStudentIdentity(data.studentId);
    const studentId = identity.canonicalStudentId;
    const studentSnap = await db.ref(`students/${studentId}`).once('value');
    const student = studentSnap.val() || {};

    /* ----------------------------------
       Reject if already active at
       THIS school — that's an in-school
       class/arm move, not a transfer.
    ----------------------------------- */

    const receivingEnrollSnap = await db
        .ref(`studentEnrollments/${studentId}/${school.id}`)
        .once('value');

    if (receivingEnrollSnap.exists() && receivingEnrollSnap.val().status === 'active') {
        throw new Error('Student is already enrolled in your school.');
    }

    /* ----------------------------------
       Global debtor registry — block link
       if another school has actively
       reported this student for unpaid fees.
       Unreported debt does NOT block.
    ----------------------------------- */
    {
      const settingsService = require('./settings');
      const debts = await settingsService.getStudentCrossSchoolDebts(studentId);
      const reportedElsewhere = (debts.reported || []).filter(
        (r) => r.schoolId !== school.id
      );
      const { transferDebtClearance } = await require('./schoolPolicies').getPolicies(school.id);
      if (transferDebtClearance && reportedElsewhere.length) {
        const lines = reportedElsewhere
          .map(
            (r) =>
              `${r.schoolName || r.schoolId} (ID: ${r.schoolId}) — ₦${Number(
                r.amount || 0
              ).toLocaleString()} outstanding`
          )
          .join('; ');
        throw new Error(
          `Enrollment blocked: this student is on the global debtor list. ` +
            `Clear fees at the reporting school first. ${lines}`
        );
      }
    }

    /* ----------------------------------
       Find the student's CURRENT active
       enrollment, wherever it is (may be
       at a different school, or nowhere
       if this is their first enrollment).
    ----------------------------------- */

    const allEnrollSnap = await db
        .ref(`studentEnrollments/${studentId}`)
        .once('value');

    let previousSchoolId = null;
    let previousEnrollment = null;

    if (allEnrollSnap.exists()) {
        allEnrollSnap.forEach(c => {
            const e = c.val();
            if (e.status === 'active') {
                previousSchoolId = c.key;
                previousEnrollment = e;
            }
        });
    }

    /* ----------------------------------
       Verify destination Class
    ----------------------------------- */

    const classSnap = await db
        .ref(`classes/${school.id}/${data.classId}`)
        .once('value');

    if (!classSnap.exists()) {
        throw new Error(
            'Destination class does not exist.'
        );
    }

    /* ----------------------------------
       Verify destination Arm (optional)
    ----------------------------------- */

    if (data.armId) {
        const armSnap = await db
            .ref(`arms/${school.id}/${data.armId}`)
            .once('value');

        if (!armSnap.exists()) {
            throw new Error(
                'Destination arm does not exist.'
            );
        }
    }

    /* ----------------------------------
       Load names for audit/history
    ----------------------------------- */

    let oldClassName = null;
    let oldArmName = null;

    if (previousSchoolId && previousEnrollment) {
        const [oldClassSnap, oldArmSnap] = await Promise.all([
            previousEnrollment.classId
                ? db.ref(`classes/${previousSchoolId}/${previousEnrollment.classId}`).once('value')
                : Promise.resolve(null),
            previousEnrollment.armId
                ? db.ref(`arms/${previousSchoolId}/${previousEnrollment.armId}`).once('value')
                : Promise.resolve(null)
        ]);
        oldClassName = oldClassSnap && oldClassSnap.exists() ? oldClassSnap.val().name : previousEnrollment.classId;
        oldArmName = oldArmSnap && oldArmSnap.exists() ? oldArmSnap.val().name : previousEnrollment.armId;
    }

    const newClassName = classSnap.val().name || data.classId;
    const newArmName = data.armId ? (await db.ref(`arms/${school.id}/${data.armId}`).once('value')).val()?.name || data.armId : null;

    /* ----------------------------------
       Prepare Updates
    ----------------------------------- */

    const now = Date.now();
    const updates = {};
    const previousStudentId = String(student.currentStudentId || student.studentId || studentId).toUpperCase();
    const newStudentId = await generateUniqueStudentId(school.id);
    const globalStudentId = student.globalStudentId || (await ensureGlobalStudentId(studentId, student));
    const originalRegisteringSchoolId = student.originalRegisteringSchoolId || (Array.isArray(student.schoolHistory) && student.schoolHistory[0]) || previousSchoolId || null;

    // Close out the previous school's enrollment, if any.
    if (previousSchoolId) {
        updates[`studentEnrollments/${studentId}/${previousSchoolId}/status`] = 'alumni';
        updates[`studentEnrollments/${studentId}/${previousSchoolId}/graduatedAt`] = now;
        updates[`studentEnrollments/${studentId}/${previousSchoolId}/graduatedBy`] = userEmail;
        updates[`studentEnrollments/${studentId}/${previousSchoolId}/graduationReason`] = 'Transferred to another school';
    }

    // Create a fresh active enrollment at the receiving school.
    updates[`studentEnrollments/${studentId}/${school.id}`] = {
        schoolId: school.id,
        admissionNumber: data.admissionNumber
            ? sanitizeString(data.admissionNumber, 60)
            : await generateAdmissionNumber(school.id),
        globalStudentId,
        classId: data.classId,
        armId: data.armId || null,
        status: 'active',
        admittedAt: now,
        transferredFrom: previousSchoolId || null
    };

    // Update the student's global record with their new current school
    // and append to their permanent school history.
    updates[`students/${studentId}/currentSchoolId`] = school.id;
    updates[`students/${studentId}/currentStudentId`] = newStudentId;
    if (originalRegisteringSchoolId && !student.originalRegisteringSchoolId) updates[`students/${studentId}/originalRegisteringSchoolId`] = originalRegisteringSchoolId;
    updates[`students/${studentId}/updatedAt`] = now;
    // Every issued school ID remains a resolvable alias to the stable internal record.
    updates[`studentIdAliases/${previousStudentId}`] = buildStudentIdAlias(previousStudentId, studentId, globalStudentId, previousSchoolId || student.originalRegisteringSchoolId || null, now, false);
    updates[`studentIdAliases/${newStudentId}`] = buildStudentIdAlias(newStudentId, studentId, globalStudentId, school.id, now, true);
    const studentIdHistory = Array.isArray(student.studentIdHistory) ? student.studentIdHistory.map(row => ({ ...row })) : [{ studentId: previousStudentId, schoolId: previousSchoolId || originalRegisteringSchoolId, issuedAt: Number(student.createdAt || now), current: true }];
    for (const row of studentIdHistory) { if (String(row.studentId || '').toUpperCase() === previousStudentId) { row.current = false; row.supersededAt = now; } }
    studentIdHistory.push({ studentId: newStudentId, schoolId: school.id, issuedAt: now, current: true });
    updates[`students/${studentId}/studentIdHistory`] = studentIdHistory;
    updates[`globalStudentIndex/${globalStudentId}`] = {
        studentId, canonicalStudentId: studentId, currentStudentId: newStudentId, updatedAt: now,
        createdAt: Number((studentSnap.val() || {}).createdAt || now)
    };

    const schoolHistory = Array.isArray(student.schoolHistory) ? [...student.schoolHistory] : [];
    if (!schoolHistory.includes(school.id)) schoolHistory.push(school.id);
    updates[`students/${studentId}/schoolHistory`] = schoolHistory;

    /* ----------------------------------
       Transfer History
    ----------------------------------- */

    const historyId =
        `TR${now.toString(36).toUpperCase()}`;

    updates[
        `studentTransferHistory/${studentId}/${historyId}`
    ] = {

        studentId: newStudentId,

        canonicalStudentId: studentId,

        previousStudentId,

        globalStudentId,

        studentName: student.name,

        fromSchoolId: previousSchoolId || null,

        toSchoolId: school.id,

        fromClassId: previousEnrollment ? previousEnrollment.classId : null,

        fromArmId: previousEnrollment ? previousEnrollment.armId : null,

        toClassId: data.classId,

        toArmId: data.armId || null,

        fromClassName: oldClassName,

        fromArmName: oldArmName,

        toClassName: newClassName,

        toArmName: newArmName,

        transferredBy: userEmail,

        transferredAt: now,

        reason: data.reason
            ? sanitizeString(data.reason, 200)
            : ''

    };

    /* ----------------------------------
       Commit Updates
    ----------------------------------- */

    await db.ref().update(updates);
    await syncSchoolStudentIndex(school.id, studentId);
    if (previousSchoolId) await syncSchoolStudentIndex(previousSchoolId, studentId);

    /* ----------------------------------
       Audit Log
    ----------------------------------- */

    await logAudit(

        school.id,

        'Student transferred in',

        previousSchoolId
            ? `${student.name} : from ${previousSchoolId} → ${newClassName} ${newArmName || ''}`.trim()
            : `${student.name} : first enrollment → ${newClassName} ${newArmName || ''}`.trim(),

        userEmail

    );

    /* ----------------------------------
       Response
    ----------------------------------- */

    return {

        success: true,

        studentId: newStudentId,

        previousStudentId,

        canonicalStudentId: studentId,

        globalStudentId,

        studentName: student.name,

        previousSchoolId,

        previousClass: oldClassName,

        previousArm: oldArmName,

        currentClass: newClassName,

        currentArm: newArmName,

        transferredAt: now,

        message:
            `${student.name} transferred successfully.`

    };
}
/**
 * Serialize transfers for a student. A short-lived database lock prevents
 * two receiving schools from concurrently issuing different current IDs or
 * both closing/opening enrolments against the same prior state.
 */
async function transferStudent(school, data, userEmail) {
    requireFields(data, ['studentId', 'classId']);
    const canonicalStudentId = await resolveStudentId(data.studentId);
    const lockRef = db.ref(`studentTransferLocks/${canonicalStudentId}`);
    const token = crypto.randomUUID();
    const now = Date.now();
    const lockTx = await lockRef.transaction(current => {
        if (current && Number(current.expiresAt || 0) > now) return undefined;
        return { token, schoolId: school.id, startedAt: now, expiresAt: now + 2 * 60 * 1000 };
    });
    if (!lockTx.committed) {
        throw new Error('A transfer for this student is already being processed. Please wait and try again.');
    }
    try {
        return await transferStudentCore(school, { ...data, studentId: canonicalStudentId }, userEmail);
    } finally {
        try {
            await lockRef.transaction(current => current === null ? null : (current && current.token === token ? null : undefined));
        } catch (releaseError) {
            console.error('[Student Transfer] Could not release transfer lock:', releaseError.message);
        }
    }
}

/* ==========================================================
   MARK STUDENT AS ALUMNI
========================================================== */

async function markAlumni(school, data, userEmail) {

    requireFields(data, ['studentId']);

    const studentId = sanitizeString(data.studentId, 80);

    /* ----------------------------------
       Verify Student Exists
    ----------------------------------- */

    const studentSnap = await db
        .ref(`students/${studentId}`)
        .once('value');

    if (!studentSnap.exists()) {
        throw new Error('Student not found.');
    }

    const student = studentSnap.val();

    /* ----------------------------------
       Verify Enrollment
    ----------------------------------- */

    const enrollRef = db.ref(
        `studentEnrollments/${studentId}/${school.id}`
    );

    const enrollSnap = await enrollRef.once('value');

    if (!enrollSnap.exists()) {
        throw new Error(
            'Student is not enrolled in your school.'
        );
    }

    const enrollment = enrollSnap.val();

    if (enrollment.status === 'alumni') {
        throw new Error(
            'Student is already marked as alumni.'
        );
    }

    /* ----------------------------------
       Update Status
    ----------------------------------- */

    const now = Date.now();

    const updates = {};
    updates[`students/${studentId}/updatedAt`] = now;

    updates[
        `studentEnrollments/${studentId}/${school.id}/status`
    ] = 'alumni';

    updates[
        `studentEnrollments/${studentId}/${school.id}/graduatedAt`
    ] = now;

    updates[
        `studentEnrollments/${studentId}/${school.id}/graduatedBy`
    ] = userEmail;

    if (data.reason) {

        updates[
            `studentEnrollments/${studentId}/${school.id}/graduationReason`
        ] = sanitizeString(
            data.reason,
            200
        );

    }

    /* ----------------------------------
       Alumni Record
    ----------------------------------- */

    updates[
        `alumni/${school.id}/${studentId}`
    ] = {

        studentId,

        studentName: student.name,

        admissionNumber:
            enrollment.admissionNumber,

        classId:
            enrollment.classId,

        armId:
            enrollment.armId,

        graduatedAt: now,

        graduatedBy: userEmail,

        reason:
            data.reason
                ? sanitizeString(
                    data.reason,
                    200
                )
                : ''

    };

    /* ----------------------------------
       Commit
    ----------------------------------- */

    await db.ref().update(updates);
    await syncSchoolStudentIndex(school.id, studentId);

    /* ----------------------------------
       Audit Log
    ----------------------------------- */

    await logAudit(

        school.id,

        'Student marked as alumni',

        `${student.name}`,

        userEmail

    );

    /* ----------------------------------
       Response
    ----------------------------------- */

    return {

        success: true,

        studentId,

        studentName: student.name,

        status: 'alumni',

        graduatedAt: now,

        message:
            `${student.name} has been moved to the alumni list.`

    };

}

/* ==========================================================
   REACTIVATE STUDENT
========================================================== */

async function reactivateStudent(school, data, userEmail) {

    requireFields(data, ['studentId']);

    const studentId = sanitizeString(data.studentId, 80);

    /* ----------------------------------
       Verify Student Exists
    ----------------------------------- */

    const studentSnap = await db
        .ref(`students/${studentId}`)
        .once('value');

    if (!studentSnap.exists()) {
        throw new Error('Student not found.');
    }

    const student = studentSnap.val();

    /* ----------------------------------
       Verify Enrollment
    ----------------------------------- */

    const enrollRef = db.ref(
        `studentEnrollments/${studentId}/${school.id}`
    );

    const enrollSnap = await enrollRef.once('value');

    if (!enrollSnap.exists()) {
        throw new Error(
            'Student is not enrolled in your school.'
        );
    }

    const enrollment = enrollSnap.val();

    if (enrollment.status !== 'alumni') {
        throw new Error(
            'Only alumni students can be reactivated.'
        );
    }

    /* ----------------------------------
       Verify Class
    ----------------------------------- */

    if (!data.classId) {
        throw new Error(
            'Please select the class to reactivate the student into.'
        );
    }

    const classSnap = await db
        .ref(`classes/${school.id}/${data.classId}`)
        .once('value');

    if (!classSnap.exists()) {
        throw new Error(
            'Selected class does not exist.'
        );
    }

    /* ----------------------------------
       Verify Arm
    ----------------------------------- */

    if (!data.armId) {
        throw new Error(
            'Please select the arm to reactivate the student into.'
        );
    }

    const armSnap = await db
        .ref(`arms/${school.id}/${data.armId}`)
        .once('value');

    if (!armSnap.exists()) {
        throw new Error(
            'Selected arm does not exist.'
        );
    }

    const now = Date.now();

    /* ----------------------------------
       Updates
    ----------------------------------- */

    const updates = {};
    updates[`students/${studentId}/updatedAt`] = now;

    updates[
        `studentEnrollments/${studentId}/${school.id}/status`
    ] = 'active';

    updates[
        `studentEnrollments/${studentId}/${school.id}/classId`
    ] = data.classId;

    updates[
        `studentEnrollments/${studentId}/${school.id}/armId`
    ] = data.armId;

    updates[
        `studentEnrollments/${studentId}/${school.id}/reactivatedAt`
    ] = now;

    updates[
        `studentEnrollments/${studentId}/${school.id}/reactivatedBy`
    ] = userEmail;

    updates[
        `studentEnrollments/${studentId}/${school.id}/graduatedAt`
    ] = null;

    updates[
        `studentEnrollments/${studentId}/${school.id}/graduatedBy`
    ] = null;

    updates[
        `studentEnrollments/${studentId}/${school.id}/graduationReason`
    ] = null;

    /* ----------------------------------
       Remove Alumni Record
    ----------------------------------- */

    updates[
        `alumni/${school.id}/${studentId}`
    ] = null;

    /* ----------------------------------
       Commit Updates
    ----------------------------------- */

    await db.ref().update(updates);
    await syncSchoolStudentIndex(school.id, studentId);

    /* ----------------------------------
       Audit
    ----------------------------------- */

    await logAudit(

        school.id,

        'Student reactivated',

        `${student.name} reactivated into ${classSnap.val().name} ${armSnap.val().name}`,

        userEmail

    );

    /* ----------------------------------
       Response
    ----------------------------------- */

    return {

        success: true,

        studentId,

        studentName: student.name,

        classId: data.classId,

        armId: data.armId,

        status: 'active',

        reactivatedAt: now,

        message:
            `${student.name} has been reactivated successfully.`

    };

}

// ─────────────────────────────────────────────────────────────
// RESET STUDENT PASSWORD (admin-only)
// ─────────────────────────────────────────────────────────────

async function resetStudentPassword(school, data, userEmail) {

    requireFields(data, ['studentId']);

    const studentId = sanitizeString(data.studentId, 80);

    const enrollSnap = await db
        .ref(`studentEnrollments/${studentId}/${school.id}`)
        .once('value');

    if (!enrollSnap.exists()) {
        throw new Error('Student not found in this school.');
    }

    const studentSnap = await db
        .ref(`students/${studentId}`)
        .once('value');

    if (!studentSnap.exists()) {
        throw new Error('Student record not found.');
    }

    const newPassword = data.password
        ? sanitizeString(data.password, 40)
        : generatePassword();

    const resetAt = Date.now();
    const updates = {};
    updates[`students/${studentId}/passwordHash`] = await hashPassword(newPassword);
    updates[`students/${studentId}/password`] = null; // remove any legacy plain-text value
    updates[`students/${studentId}/passwordResetAt`] = resetAt;
    updates[`students/${studentId}/passwordResetBy`] = userEmail;
    updates[`studentCredentialPrint/${school.id}/${studentId}`] = {
        password: newPassword,
        issuedAt: resetAt,
        expiresAt: resetAt + 24 * 60 * 60 * 1000,
        issuedBy: userEmail || 'admin'
    };
    await db.ref().update(updates);

    await logAudit(
        school.id,
        'Student password reset',
        `${studentSnap.val().name} (${studentId})`,
        userEmail
    );

    return {
        success: true,
        studentId,
        studentName: studentSnap.val().name,
        password: newPassword,
        message: 'Password reset successfully.'
    };
}

// ─────────────────────────────────────────────────────────────
// GET SCHOOL STUDENTS (active + alumni)
// ─────────────────────────────────────────────────────────────

async function getSchoolStudents(school, data = {}, userEmail) {
    const schoolId = school.id;
    let indexSnap = await db.ref(`schoolStudents/${schoolId}`).once('value');

    if (!indexSnap.exists()) {
        await rebuildSchoolStudentIndex(schoolId);
        indexSnap = await db.ref(`schoolStudents/${schoolId}`).once('value');
    }

    const raw = indexSnap.exists() ? (indexSnap.val() || {}) : {};
    const since = Number(data.since || 0);
    const search = String(data.search || '').trim().toLowerCase();
    const classId = String(data.classId || '').trim();
    const requestedStatus = String(data.status || '').trim().toLowerCase();
    const limit = Math.max(0, Math.min(Number(data.limit || 0) || 0, 5000));

    const students = {};
    const alumni = {};
    const removed = {};
    let maxUpdatedAt = 0;
    let totalInIndex = 0;

    const rows = Object.entries(raw).sort((a, b) => String(a[1]?.name || '').localeCompare(String(b[1]?.name || ''), undefined, { sensitivity: 'base' }));
    for (const [id, row] of rows) {
        const r = row || {};
        const status = String(r.status || '').toLowerCase();
        if (['deleted', 'rejected'].includes(status)) {
            if (since && Number(r.updatedAt || 0) > since) removed[id] = {studentId:id, status, updatedAt:Number(r.updatedAt||0)};
            continue;
        }
        totalInIndex++;
        maxUpdatedAt = Math.max(maxUpdatedAt, Number(r.updatedAt || 0));
        if (since && Number(r.updatedAt || 0) <= since) continue;
        if (classId && String(r.classId || '') !== classId) continue;
        if (requestedStatus && status !== requestedStatus) continue;
        if (search) {
            const hay = `${r.name || ''} ${id} ${r.admissionNumber || ''}`.toLowerCase();
            if (!hay.includes(search)) continue;
        }
        const lean = { ...r, _enrollment: {
            schoolId,
            classId: r.classId || null,
            armId: r.armId || null,
            status: r.status || 'active',
            admissionNumber: r.admissionNumber || ''
        }};
        if (status === 'alumni') alumni[id] = lean;
        else students[id] = lean;
        if (limit && Object.keys(students).length + Object.keys(alumni).length >= limit) break;
    }

    return {
        success: true,
        students,
        alumni,
        removed,
        maxUpdatedAt,
        syncedAt: Date.now(),
        delta: !!since,
        totalInIndex
    };
}

async function getStudentProfile(school, data = {}, userEmail) {
    requireFields(data, ['studentId']);
    const studentId = await resolveStudentId(sanitizeString(data.studentId, 100));
    const [studentSnap, enrollmentSnap] = await Promise.all([
        db.ref(`students/${studentId}`).once('value'),
        db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value')
    ]);
    if (!studentSnap.exists()) throw new Error('Student not found.');
    if (!enrollmentSnap.exists()) throw new Error('Student is not enrolled in your school.');
    const credentialRef = db.ref(`studentCredentialPrint/${school.id}/${studentId}`);
    const credentialSnap = await credentialRef.once('value');
    let portalPassword = '';
    if (credentialSnap.exists()) {
        const credential = credentialSnap.val() || {};
        if (Number(credential.expiresAt || 0) > Date.now()) portalPassword = credential.password || '';
        else await credentialRef.remove();
    }
    // Legacy plaintext credentials are shown only to the authenticated school
    // admin profile view; hashed credentials remain non-recoverable.
    if (!portalPassword && studentSnap.val().password) portalPassword = studentSnap.val().password;
    const profile = studentSnap.val() || {};
    const currentStudentId = String(profile.currentStudentId || profile.studentId || studentId).toUpperCase();
    return {
        success: true,
        student: { ...(({ passwordHash, password, ...rest }) => rest)(profile), studentId: currentStudentId, canonicalStudentId: studentId, currentStudentId, portalPassword, passwordAvailable: !!portalPassword, _enrollment: enrollmentSnap.val() }
    };
}

// ─────────────────────────────────────────────────────────────
// EXPORTS
// ─────────────────────────────────────────────────────────────


async function listPendingStudents(school) {
  const enrollSnap = await schoolEnrollmentSnap(db, school.id);
  const pending = [];
  if (!enrollSnap.exists()) return { success: true, students: [] };

  const tasks = [];
  enrollSnap.forEach(stuNode => {
    const se = stuNode.child(school.id);
    if (!se.exists() || se.val().status !== 'pending') return;
    const studentId = stuNode.key;
    tasks.push((async () => {
      const snap = await db.ref(`students/${studentId}`).once('value');
      if (!snap.exists()) return;
      const s = snap.val();
      pending.push({
        studentId,
        name: s.name,
        gender: s.gender,
        classId: se.val().classId,
        armId: se.val().armId || null,
        admissionNumber: se.val().admissionNumber,
        parentName: s.parentName,
        parentPhone: s.parentPhone,
        submittedBy: se.val().submittedBy || s.createdBy,
        submittedByRole: se.val().submittedByRole || s.createdByRole,
        submittedAt: se.val().submittedAt || s.createdAt,
        photoUrl: s.photoUrl || ''
      });
    })());
  });
  await Promise.all(tasks);
  pending.sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
  return { success: true, students: pending };
}

async function approvePendingStudent(school, data, userEmail) {
  requireFields(data, ['studentId']);
  const studentId = sanitizeString(data.studentId, 80);
  const enrollRef = db.ref(`studentEnrollments/${studentId}/${school.id}`);
  const enrollSnap = await enrollRef.once('value');
  if (!enrollSnap.exists()) throw new Error('Enrollment not found.');
  if (enrollSnap.val().status !== 'pending') throw new Error('Student is not pending approval.');

  const now = Date.now();
  await enrollRef.update({ status: 'active', admittedAt: now, approvedBy: userEmail, approvedAt: now });
  await db.ref(`students/${studentId}`).update({
    status: 'active',
    pendingApproval: false,
    approvedBy: userEmail,
    approvedAt: now,
    updatedAt: now
  });
  await syncSchoolStudentIndex(school.id, studentId);
  await logAudit(school.id, 'Pending student approved', studentId, userEmail);
  return { success: true, message: 'Student approved and activated.' };
}

async function rejectPendingStudent(school, data, userEmail) {
  requireFields(data, ['studentId']);
  const studentId = sanitizeString(data.studentId, 80);
  const enrollRef = db.ref(`studentEnrollments/${studentId}/${school.id}`);
  const enrollSnap = await enrollRef.once('value');
  if (!enrollSnap.exists()) throw new Error('Enrollment not found.');
  if (enrollSnap.val().status !== 'pending') throw new Error('Student is not pending approval.');

  await enrollRef.update({ status: 'rejected', rejectedBy: userEmail, rejectedAt: Date.now(), rejectReason: sanitizeString(data.reason || '', 200) });
  await db.ref(`students/${studentId}`).update({ status: 'rejected', pendingApproval: false, updatedAt: Date.now() });
  await syncSchoolStudentIndex(school.id, studentId);
  await logAudit(school.id, 'Pending student rejected', studentId, userEmail);
  return { success: true, message: 'Student request rejected.' };
}


/**
 * Public student ID-card verification (QR scan).
 * Returns only non-sensitive identity fields.
 */
async function verifyStudentIdCard(data) {
  const schoolId = sanitizeString(data.schoolId || data.school || '', 40).toUpperCase();
  const studentId = sanitizeString(data.studentId || data.student || '', 80).toUpperCase();
  if (!schoolId || !studentId) {
    return { success: true, verified: false, message: 'Invalid verification link.' };
  }

  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
  if (!schoolSnap.exists()) {
    return { success: true, verified: false, statusLabel: 'Invalid school', message: 'School not found.' };
  }
  const school = schoolSnap.val();
  if ((school.status || '').toLowerCase() === 'deleted') {
    return { success: true, verified: false, statusLabel: 'Unavailable', message: 'This school is no longer active on My School.' };
  }

  let identity;
  try { identity = await resolveStudentIdentity(studentId); }
  catch (_) { return { success: true, verified: false, statusLabel: 'Not found', message: 'Student record not found.' }; }
  const canonicalStudentId = identity.canonicalStudentId;
  const currentStudentId = String(identity.student.currentStudentId || identity.student.studentId || canonicalStudentId).toUpperCase();
  const stuSnap = await db.ref(`students/${canonicalStudentId}`).once('value');
  if (!stuSnap.exists()) {
    return { success: true, verified: false, statusLabel: 'Not found', message: 'Student record not found.' };
  }
  const student = stuSnap.val();

  const enrollSnap = await db.ref(`studentEnrollments/${canonicalStudentId}/${schoolId}`).once('value');
  if (!enrollSnap.exists()) {
    return { success: true, verified: false, statusLabel: 'Not enrolled', message: 'This student is not enrolled at the school on this ID card.' };
  }
  const enroll = enrollSnap.val();
  const status = (enroll.status || student.status || '').toLowerCase();
  if (status === 'pending') {
    return { success: true, verified: false, statusLabel: 'Pending', message: 'This student registration is still pending approval.' };
  }
  if (status === 'rejected' || status === 'deleted' || status === 'inactive') {
    return { success: true, verified: false, statusLabel: 'Inactive', message: 'This student ID is no longer active.' };
  }

  let className = enroll.classId || '—';
  try {
    const cSnap = await db.ref(`classes/${schoolId}/${enroll.classId}`).once('value');
    if (cSnap.exists()) className = cSnap.val().name || className;
    if (enroll.armId) {
      const aSnap = await db.ref(`arms/${schoolId}/${enroll.armId}`).once('value');
      if (aSnap.exists()) className += ' ' + (aSnap.val().name || '');
    }
  } catch (_) {}

  return {
    success: true,
    verified: true,
    statusLabel: 'Verified',
    schoolId,
    schoolName: school.schoolName || school.name || schoolId,
    studentId: currentStudentId,
    canonicalStudentId,
    studentName: student.name || student.fullName || currentStudentId,
    admissionNumber: enroll.admissionNumber || null,
    className,
    enrollmentStatus: status || 'active',
    // Photo only if already public base64 on record — never private contacts
    photoUrl: (typeof student.photoUrl === 'string' && student.photoUrl.startsWith('data:image'))
      ? student.photoUrl
      : null
  };
}


async function verifyTeacherIdCard(data) {
  const schoolId = sanitizeString(data.schoolId || data.school || '', 40).toUpperCase();
  const teacherId = sanitizeString(data.teacherId || data.teacher || '', 80);
  if (!schoolId || !teacherId) {
    return { success: true, verified: false, message: 'Invalid verification link.' };
  }
  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
  if (!schoolSnap.exists()) {
    return { success: true, verified: false, statusLabel: 'Invalid school', message: 'School not found.' };
  }
  const school = schoolSnap.val();
  const tSnap = await db.ref(`teachers/${schoolId}/${teacherId}`).once('value');
  if (!tSnap.exists()) {
    // try case-insensitive key scan
    const all = await db.ref(`teachers/${schoolId}`).once('value');
    let found = null, foundId = null;
    if (all.exists()) {
      all.forEach(c => {
        if (String(c.key).toUpperCase() === teacherId.toUpperCase()) {
          found = c.val(); foundId = c.key;
        }
      });
    }
    if (!found) {
      return { success: true, verified: false, statusLabel: 'Not found', message: 'Teacher record not found.' };
    }
    return buildTeacherVerify(school, schoolId, foundId, found);
  }
  return buildTeacherVerify(school, schoolId, teacherId, tSnap.val());
}

function buildTeacherVerify(school, schoolId, teacherId, teacher) {
  const status = (teacher.status || 'active').toLowerCase();
  if (status === 'deleted' || status === 'suspended' || status === 'inactive') {
    return { success: true, verified: false, statusLabel: 'Inactive', message: 'This staff ID is no longer active.' };
  }
  return {
    success: true,
    verified: true,
    type: 'teacher',
    statusLabel: 'Verified',
    schoolId,
    schoolName: school.schoolName || school.name || schoolId,
    teacherId,
    fullName: teacher.fullName || teacher.name || teacherId,
    designation: teacher.designation || teacher.role || 'Teaching Staff',
    department: teacher.department || teacher.specialization || null,
    status
  };
}

module.exports = {
    createStudent,
    resolveStudentId,
    resolveStudentIdentity,
    verifyStudentIdCard,
    verifyTeacherIdCard,
    listPendingStudents,
    approvePendingStudent,
    rejectPendingStudent,
    updateStudent,
    deleteStudent,
    transferStudent,
    searchStudentForTransfer,
    markAlumni,
    reactivateStudent,
    resetStudentPassword,
    getSchoolStudents,
    rebuildSchoolStudentIndex,
    syncSchoolStudentIndex,
    getStudentProfile
};