const { db } = require('../utils/firebase');
const { schoolEnrollmentSnap } = require('./schoolEnrollments');   // verified per-school read; falls back to the full read unless proven safe
const {
  requireFields,
  sanitizeString
} = require('../utils/validators');

const { logAudit } = require('./audit');

// ────────────────────────────────────────────────
// AUTH / OWNERSHIP HELPERS
// ────────────────────────────────────────────────

// Confirms the teacher record exists and the account is active.
// NOTE: this does NOT authenticate the request — it only looks up a record.
// Every action below also calls assertAccessKey() to confirm the caller
// actually knows this teacher's access key, since a Firebase anonymous
// token proves nothing about which teacherId the caller is allowed to act as.
async function verifyTeacher(school, teacherId) {
  const snap = await db.ref(`teachers/${school.id}/${teacherId}`).once('value');

  if (!snap.exists()) {
    throw new Error('Teacher record not found.');
  }

  const teacher = { id: teacherId, ...snap.val() };

  if (teacher.status === 'deleted' || teacher.status === 'suspended') {
    throw new Error('Teacher account is inactive.');
  }

  return teacher;
}

// Re-checks the access key on every privileged call, not just at login.
function assertAccessKey(teacher, data) {
  const supplied = String(data?.accessKey || '').trim().toUpperCase();
  const actual = String(teacher.accessKey || '').trim().toUpperCase();
  if (!supplied || !actual || supplied !== actual) {
    throw new Error('Session invalid. Please sign in again with your teacher ID and access key.');
  }
}

function assertOwnsClass(teacher, classId) {
  if (!teacher.classes || !teacher.classes.includes(classId)) {
    throw new Error('You are not assigned to this class.');
  }
}

/** Teacher may mark attendance if they teach the class OR are form teacher of it. */
function assertCanMarkAttendance(teacher, classId) {
  const cid = String(classId || '');
  const classes = (Array.isArray(teacher.classes) ? teacher.classes : [])
    .map(c => String(c));
  let formClasses = Array.isArray(teacher.formClasses) ? teacher.formClasses : [];
  // formClasses may be stored as object map { classId: true }
  if (teacher.formClasses && !Array.isArray(teacher.formClasses) && typeof teacher.formClasses === 'object') {
    formClasses = Object.keys(teacher.formClasses).filter(k => teacher.formClasses[k]);
  }
  formClasses = formClasses.map(c => String(c));
  const formOf =
    formClasses.includes(cid) ||
    String(teacher.classTeacherOf || '') === cid;
  const teaches = classes.includes(cid);
  if (!teaches && !formOf) {
    throw new Error('You are not assigned to mark attendance for this class.');
  }
}

function assertOwnsSubject(teacher, subjectId) {
  if (!teacher.assignedSubjects || !teacher.assignedSubjects.includes(subjectId)) {
    throw new Error('You are not assigned to this subject.');
  }
}

const VALID_SESSIONS = ['morning', 'afternoon', 'evening'];
const SESSION_LABELS = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening' };

// A chat belongs to a teacher only if their exact teacherId is one of the
// underscore-delimited segments (or it's a broadcast). Using .includes() on
// the raw string let one teacher's admin chat match another teacher whose
// id happened to be a substring — this is the exact-segment-safe version.
function isOwnChat(teacherId, chatId) {
  if (chatId === 'BROADCAST_ALL' || chatId === 'BROADCAST_STAFF') return true;
  const parts = chatId.split('_');
  return parts.includes(teacherId);
}

function getGrade(total, gradingConfig) {
  const bands = gradingConfig?.bands || [
    { min: 70, max: 100, grade: 'A', remark: 'Excellent' },
    { min: 60, max: 69,  grade: 'B', remark: 'Very Good' },
    { min: 50, max: 59,  grade: 'C', remark: 'Good' },
    { min: 45, max: 49,  grade: 'D', remark: 'Pass' },
    { min: 0,  max: 44,  grade: 'F', remark: 'Fail' }
  ];
  for (const b of bands) {
    if (total >= b.min && Math.floor(total) <= b.max) return { grade: b.grade, remark: b.remark };
  }
  return { grade: 'F', remark: 'Fail' };
}

// ────────────────────────────────────────────────
// LOGIN
// ────────────────────────────────────────────────

async function loadTeacherDashboard(school, data, teacher) {
  requireFields(data, ['teacherId', 'accessKey']);
  assertAccessKey(teacher, data);

  const teacherId = teacher.id;

  const [
    sessionsSnap,
    termsSnap,
    classesSnap,
    armsSnap,
    subjectsSnap,
    timetableSnap,
    contextSnap,
    gradingSnap,
    bursarsSnap
  ] = await Promise.all([
    db.ref(`sessions/${school.id}`).once('value'),
    db.ref(`terms/${school.id}`).once('value'),
    db.ref(`classes/${school.id}`).once('value'),
    db.ref(`arms/${school.id}`).once('value'),
    db.ref(`subjects/${school.id}`).once('value'),
    db.ref(`timetable/${school.id}`).once('value'),
    db.ref(`context/${school.id}`).once('value'),
    db.ref(`gradingConfig/${school.id}`).once('value'),
    db.ref(`bursars/${school.id}`).once('value')
  ]);

  return {
    success: true,

    teacher: {
      id: teacherId,
      fullName: teacher.fullName,
      assignedSubjects: teacher.assignedSubjects || [],
      classes: teacher.classes || [],
      formClasses: teacher.formClasses || (teacher.classTeacherOf ? [teacher.classTeacherOf] : []),
      classTeacherOf: teacher.classTeacherOf || null,
      signatureUrl: teacher.signatureUrl || null
    },

    sessions: sessionsSnap.exists() ? sessionsSnap.val() : {},
    terms: termsSnap.exists() ? termsSnap.val() : {},
    classes: classesSnap.exists() ? classesSnap.val() : {},
    arms: armsSnap.exists() ? armsSnap.val() : {},
    subjects: subjectsSnap.exists() ? subjectsSnap.val() : {},
    timetable: timetableSnap.exists() ? timetableSnap.val() : {},
    context: contextSnap.exists() ? contextSnap.val() : {},
    gradingConfig: gradingSnap.exists() ? gradingSnap.val() : {},
    bursars: bursarsSnap.exists() ? Object.fromEntries(Object.entries(bursarsSnap.val() || {}).map(([id,v]) => [id, { id, fullName: v.fullName || v.name || id, status: v.status || 'active' }])) : {},

    school: {
      id: school.id,
      name: school.schoolName,
      primaryColor: school.primaryColor || '#5B6EF5'
    }
  };
}

// ────────────────────────────────────────────────
// DAILY ATTENDANCE
// ────────────────────────────────────────────────

/**
 * Daily attendance – sessions: morning | afternoon | evening
 * Path: dailyAttendance/{schoolId}/{classId}/{date}/{session}/{studentId}
 */
async function getExistingAttendance(school, teacher, data) {
  requireFields(data, ['classId', 'date', 'session']);
  assertAccessKey(teacher, data);

  const { classId, date, session } = data;
  const sess = String(session).toLowerCase();
  if (!VALID_SESSIONS.includes(sess)) {
    throw new Error('Session must be morning, afternoon or evening.');
  }
  assertCanMarkAttendance(teacher, classId);

  const snap = await db
    .ref(`dailyAttendance/${school.id}/${classId}/${date}/${sess}`)
    .once('value');

  const attendance = {};
  if (snap.exists()) {
    snap.forEach(child => {
      attendance[child.key] = child.val().status;
    });
  }

  return {
    success: true,
    alreadyMarked: snap.exists(),
    session: sess,
    sessionLabel: SESSION_LABELS[sess],
    attendance
  };
}

async function submitDailyAttendance(school, teacher, data) {
  requireFields(data, ['classId', 'date', 'session', 'attendance']);
  assertAccessKey(teacher, data);

  const { classId, date, session, attendance } = data;
  const sess = String(session).toLowerCase();
  if (!VALID_SESSIONS.includes(sess)) {
    throw new Error('Session must be morning, afternoon or evening.');
  }
  assertCanMarkAttendance(teacher, classId);

  if (!attendance || typeof attendance !== 'object') {
    throw new Error('Attendance map is required.');
  }

  const now = Date.now();
  const updates = {};

  Object.entries(attendance).forEach(([studentId, status]) => {
    const st = String(status).toLowerCase();
    if (!['present', 'absent', 'late'].includes(st)) {
      throw new Error('Invalid attendance status. Use present, absent or late.');
    }

    updates[
      `dailyAttendance/${school.id}/${classId}/${date}/${sess}/${studentId}`
    ] = {
      status: st,
      markedBy: teacher.id,
      markedByName: teacher.fullName,
      markedAt: now,
      session: sess
    };
  });

  await db.ref().update(updates);

  // Keep the existing term register / termRecords views synchronized with the
  // live daily-attendance source immediately after a teacher saves attendance.
  // Require lazily to avoid a teacher.js <-> attendance.js circular import.
  try {
    const ctxSnap = await db.ref(`context/${school.id}`).once('value');
    const ctx = ctxSnap.exists() ? ctxSnap.val() : null;
    if (ctx?.sessionId && ctx?.termId) {
      const attendanceService = require('./attendance');
      await attendanceService.recomputeTermRegister(
        school.id, classId, null, ctx.sessionId, ctx.termId
      );
    }
  } catch (syncErr) {
    // Attendance itself was already saved successfully. Surface the sync
    // failure in logs; the admin recompute operation remains available.
    console.error('[submitDailyAttendance] term register sync failed:', syncErr.message);
  }

  await logAudit(
    school.id,
    'Daily attendance submitted',
    `${Object.keys(attendance).length} students • ${date} • ${SESSION_LABELS[sess]}`,
    teacher.fullName
  );

  return {
    success: true,
    message: `${SESSION_LABELS[sess]} attendance recorded successfully.`,
    session: sess
  };
}

// ────────────────────────────────────────────────
// TERM ATTENDANCE – AUTO-CALCULATED FROM DAILY RECORDS
// ────────────────────────────────────────────────

/**
 * Compute present / absent / late totals for a student from all daily
 * session records that fall inside the given term date range.
 * A day counts as:
 *   present  – at least one session marked present (or late counts as present for rate)
 *   late     – any session marked late
 *   absent   – every marked session that day is absent (or no present/late)
 * We count distinct calendar days that have at least one session record.
 */
async function computeTermAttendanceFromDaily(schoolId, classId, studentId, termStart, termEnd) {
  const baseRef = db.ref(`dailyAttendance/${schoolId}/${classId}`);
  const snap = await baseRef.once('value');
  if (!snap.exists()) {
    return { present: 0, absent: 0, late: 0, daysMarked: 0 };
  }

  let present = 0, absent = 0, late = 0, daysMarked = 0;

  snap.forEach(dateNode => {
    const date = dateNode.key;
    if (termStart && date < termStart) return;
    if (termEnd && date > termEnd) return;

    let dayPresent = false;
    let dayLate = false;
    let dayAbsent = false;
    let anyRecord = false;

    dateNode.forEach(sessionNode => {
      const rec = sessionNode.child(studentId);
      if (!rec.exists()) return;
      anyRecord = true;
      const st = (rec.val().status || '').toLowerCase();
      if (st === 'present') dayPresent = true;
      else if (st === 'late') { dayLate = true; dayPresent = true; }
      else if (st === 'absent') dayAbsent = true;
    });

    if (!anyRecord) return;
    daysMarked++;
    if (dayPresent) present++;
    else if (dayAbsent) absent++;
    if (dayLate) late++;
  });

  return { present, absent, late, daysMarked };
}

/**
 * Returns auto-computed term attendance for a list of students.
 * Optionally accepts termStart / termEnd (YYYY-MM-DD). If omitted,
 * all daily records for the class are included.
 */
async function getTermRecordsForStudents(school, teacher, data) {
  requireFields(data, ['studentIds', 'sessionId', 'termId', 'classId']);
  assertAccessKey(teacher, data);

  const { studentIds, sessionId, termId, classId, termStart = null, termEnd = null } = data;
  assertCanMarkAttendance(teacher, classId);

  // Prefer explicit date range; otherwise try to load term dates from school terms
  let start = termStart;
  let end = termEnd;
  if (!start || !end) {
    const termSnap = await db.ref(`terms/${school.id}/${termId}`).once('value');
    if (termSnap.exists()) {
      const t = termSnap.val();
      start = start || t.startDate || t.start || null;
      end = end || t.endDate || t.end || null;
    }
  }

  const records = {};
  await Promise.all(
    (studentIds || []).map(async studentId => {
      const computed = await computeTermAttendanceFromDaily(
        school.id, classId, studentId, start, end
      );
      // Also surface any previously stored manual record for backwards compatibility
      const storedSnap = await db
        .ref(`termRecords/${school.id}/${studentId}/${sessionId}/${termId}`)
        .once('value');
      records[studentId] = {
        attendance: computed,
        autoCalculated: true,
        stored: storedSnap.exists() ? storedSnap.val() : null
      };
    })
  );

  return {
    success: true,
    records,
    autoCalculated: true,
    termStart: start,
    termEnd: end
  };
}

/**
 * Admin / system call: materialise the auto-computed attendance into
 * termRecords so result slips and exports can read a stable snapshot.
 * Teachers no longer call this manually.
 */
async function materialiseTermAttendance(school, data, userEmail) {
  requireFields(data, ['sessionId', 'termId', 'classId']);
  const { sessionId, termId, classId, termStart = null, termEnd = null, studentIds = null } = data;

  let ids = studentIds;
  if (!ids || !ids.length) {
    // Load active students in class
    const enrollSnap = await schoolEnrollmentSnap(db, school.id);
    ids = [];
    if (enrollSnap.exists()) {
      enrollSnap.forEach(stuNode => {
        const schoolEnroll = stuNode.child(school.id);
        if (schoolEnroll.exists()) {
          const enroll = schoolEnroll.val();
          if (enroll.classId === classId && enroll.status === 'active') {
            ids.push(stuNode.key);
          }
        }
      });
    }
  }

  let start = termStart;
  let end = termEnd;
  if (!start || !end) {
    const termSnap = await db.ref(`terms/${school.id}/${termId}`).once('value');
    if (termSnap.exists()) {
      const t = termSnap.val();
      start = start || t.startDate || t.start || null;
      end = end || t.endDate || t.end || null;
    }
  }

  const updates = {};
  const now = Date.now();

  for (const studentId of ids) {
    const computed = await computeTermAttendanceFromDaily(
      school.id, classId, studentId, start, end
    );
    const base = `termRecords/${school.id}/${studentId}/${sessionId}/${termId}`;
    updates[`${base}/attendance`] = {
      present: computed.present,
      absent: computed.absent,
      late: computed.late,
      daysMarked: computed.daysMarked
    };
    updates[`${base}/attendanceAutoCalculated`] = true;
    updates[`${base}/attendanceCalculatedAt`] = now;
  }

  if (Object.keys(updates).length) {
    await db.ref().update(updates);
  }

  await logAudit(
    school.id,
    'Term attendance auto-calculated',
    `Class ${classId} • ${sessionId}/${termId} • ${ids.length} students`,
    userEmail || 'system'
  );

  return {
    success: true,
    message: `Attendance summarised for ${ids.length} students.`,
    count: ids.length
  };
}

/** Kept for API compatibility – teachers should not call this any more. */
async function submitTermAttendance(school, teacher, data) {
  // Redirect to materialise so old UI buttons still work but data is auto-sourced
  assertAccessKey(teacher, data);
  assertCanMarkAttendance(teacher, data.classId);
  return materialiseTermAttendance(school, data, teacher.fullName);
}

// ────────────────────────────────────────────────
// SCORE ENTRY – DRAFT + FINAL SUBMIT
// ────────────────────────────────────────────────
// Draft path:  scoreDrafts/{schoolId}/{teacherId}/{classId}_{subjectId}_{sessionId}_{termId}
// Final path:  rawResults/{schoolId}/...  (unchanged – admin processes these)

function draftKey(classId, subjectId, sessionId, termId) {
  return `${classId}_${subjectId}_${sessionId}_${termId}`;
}

async function getScoreSubmissionStatus(school, teacher, data) {
  requireFields(data, ['classId', 'subjectId', 'sessionId', 'termId']);
  assertAccessKey(teacher, data);

  const { classId, subjectId, sessionId, termId } = data;
  assertOwnsClass(teacher, classId);
  assertOwnsSubject(teacher, subjectId);

  // Check final submission
  const snap = await db.ref(`rawResults/${school.id}`).once('value');
  let count = 0;
  if (snap.exists()) {
    snap.forEach(child => {
      const v = child.val();
      if (
        v.teacherId === teacher.id &&
        v.subjectId === subjectId &&
        v.classId === classId &&
        v.sessionId === sessionId &&
        v.termId === termId
      ) {
        count++;
      }
    });
  }

  // Check draft
  const dKey = draftKey(classId, subjectId, sessionId, termId);
  const draftSnap = await db
    .ref(`scoreDrafts/${school.id}/${teacher.id}/${dKey}`)
    .once('value');
  const hasDraft = draftSnap.exists();
  const draft = hasDraft ? draftSnap.val() : null;

  return {
    success: true,
    submitted: count > 0,
    count,
    hasDraft,
    draftUpdatedAt: draft?.updatedAt || null,
    draftStudentCount: draft?.scores ? Object.keys(draft.scores).length : 0
  };
}

/**
 * Save (or update) a progressive draft. Does NOT lock scores.
 * Teacher can call this many times as they enter CA1, then CA2, then exam, etc.
 */
async function saveScoreDraft(school, teacher, data) {
  requireFields(data, ['classId', 'sessionId', 'termId', 'subjectId', 'scores']);
  assertAccessKey(teacher, data);

  const { classId, sessionId, termId, subjectId, armId = null, scores } = data;
  assertOwnsClass(teacher, classId);
  assertOwnsSubject(teacher, subjectId);

  // Block if already finally submitted
  const status = await getScoreSubmissionStatus(school, teacher, {
    classId, subjectId, sessionId, termId, accessKey: data.accessKey
  });
  if (status.submitted) {
    throw new Error('Scores for this class, subject and term have already been submitted. Drafts are locked.');
  }

  if (!Array.isArray(scores) || scores.length === 0) {
    throw new Error('Provide at least one student score entry.');
  }

  // Soft validation – allow partial scores (null / missing components ok in draft)
  const scoreMap = {};
  for (const entry of scores) {
    if (!entry.studentId) continue;
    scoreMap[entry.studentId] = {
      studentId: entry.studentId,
      assessmentScores: entry.assessmentScores || entry.assessments || null,
      ca: entry.ca !== undefined ? entry.ca : null,
      exam: entry.exam !== undefined ? entry.exam : null,
      studentName: entry.studentName || null
    };
  }

  const dKey = draftKey(classId, subjectId, sessionId, termId);
  const payload = {
    schoolId: school.id,
    teacherId: teacher.id,
    teacherName: teacher.fullName,
    classId,
    subjectId,
    sessionId,
    termId,
    armId: armId || null,
    scores: scoreMap,
    updatedAt: Date.now()
  };

  await db.ref(`scoreDrafts/${school.id}/${teacher.id}/${dKey}`).set(payload);

  await logAudit(
    school.id,
    'Score draft saved',
    `${Object.keys(scoreMap).length} students • ${subjectId}`,
    teacher.fullName
  );

  return {
    success: true,
    message: 'Draft saved. You can continue later and submit when ready.',
    studentCount: Object.keys(scoreMap).length,
    updatedAt: payload.updatedAt
  };
}

/**
 * Load the current draft so the teacher UI can restore partial scores.
 */
async function getScoreDraft(school, teacher, data) {
  requireFields(data, ['classId', 'subjectId', 'sessionId', 'termId']);
  assertAccessKey(teacher, data);

  const { classId, subjectId, sessionId, termId } = data;
  assertOwnsClass(teacher, classId);
  assertOwnsSubject(teacher, subjectId);

  const dKey = draftKey(classId, subjectId, sessionId, termId);
  const snap = await db
    .ref(`scoreDrafts/${school.id}/${teacher.id}/${dKey}`)
    .once('value');

  if (!snap.exists()) {
    return { success: true, hasDraft: false, scores: [] };
  }

  const val = snap.val();
  const scores = Object.values(val.scores || {});

  return {
    success: true,
    hasDraft: true,
    scores,
    updatedAt: val.updatedAt,
    armId: val.armId || null
  };
}

/**
 * Final submit. Validates fully, writes to rawResults, deletes the draft.
 */
async function submitRawScores(school, teacher, data) {
  requireFields(data, ['classId', 'sessionId', 'termId', 'subjectId', 'scores']);
  assertAccessKey(teacher, data);

  const { classId, sessionId, termId, subjectId, armId = null, scores } = data;

  assertOwnsClass(teacher, classId);
  assertOwnsSubject(teacher, subjectId);

  // Refuse duplicate final submissions
  const status = await getScoreSubmissionStatus(school, teacher, {
    classId, subjectId, sessionId, termId, accessKey: data.accessKey
  });
  if (status.submitted) {
    throw new Error('Scores for this class, subject and term have already been submitted.');
  }

  const gradingSnap = await db.ref(`gradingConfig/${school.id}`).once('value');
  const gradingConfig = gradingSnap.exists() ? gradingSnap.val() : {};
  const assessmentComponents = Array.isArray(gradingConfig.assessmentComponents) && gradingConfig.assessmentComponents.length
    ? gradingConfig.assessmentComponents
    : [{ id: 'ca', name: 'CA', maxScore: Number(gradingConfig.caMax || 40) }];
  const examMax = Number(gradingConfig.examMax || 60);

  const now = Date.now();
  const updates = {};

  for (const entry of scores) {
    const studentId = entry.studentId;
    const incoming = entry.assessmentScores || entry.assessments || null;
    const assessmentScores = {};

    if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
      for (const component of assessmentComponents) {
        const value = incoming[component.id] !== undefined ? incoming[component.id] : 0;
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0 || n > Number(component.maxScore)) {
          throw new Error(`${component.name} score for student ${studentId} must be between 0 and ${component.maxScore}.`);
        }
        assessmentScores[component.id] = n;
      }
    } else {
      const legacyCa = Number(entry.ca || 0);
      const first = assessmentComponents[0];
      if (!Number.isFinite(legacyCa) || legacyCa < 0 || legacyCa > Number(first.maxScore)) {
        throw new Error(`${first.name} score for student ${studentId} must be between 0 and ${first.maxScore}.`);
      }
      assessmentScores[first.id] = legacyCa;
      assessmentComponents.slice(1).forEach(c => { assessmentScores[c.id] = 0; });
    }

    const examNum = Number(entry.exam || 0);
    if (!Number.isFinite(examNum) || examNum < 0 || examNum > examMax) {
      throw new Error(`Exam score for student ${studentId} must be between 0 and ${examMax}.`);
    }

    const caNum = assessmentComponents.reduce((sum, c) => sum + Number(assessmentScores[c.id] || 0), 0);
    const total = caNum + examNum;
    const { grade, remark } = getGrade(total, gradingConfig);

    // Stable key so re-submit after clear is clean
    const resultKey = `${sessionId}_${termId}_${classId}_${subjectId}_${studentId}`;
    updates[`rawResults/${school.id}/${resultKey}`] = {
      schoolId: school.id,
      studentId,
      subjectId,
      classId,
      armId: armId || null,
      teacherId: teacher.id,
      teacherName: teacher.fullName,
      assessmentScores,
      assessmentComponents,
      caScore: caNum,
      examScore: examNum,
      total,
      grade,
      remark,
      sessionId,
      termId,
      processed: false,
      submittedAt: now
    };
  }

  // Clear the draft after successful final submit
  const dKey = draftKey(classId, subjectId, sessionId, termId);
  updates[`scoreDrafts/${school.id}/${teacher.id}/${dKey}`] = null;

  await db.ref().update(updates);

  await logAudit(
    school.id,
    'Raw scores submitted',
    `${scores.length} students • ${subjectId}`,
    teacher.fullName
  );

  return {
    success: true,
    message: `${scores.length} scores submitted successfully. Admin can now process results.`
  };
}

// ────────────────────────────────────────────────
// CONDUCT & REMARKS
// ────────────────────────────────────────────────

async function submitConductAndRemarks(school, teacher, data) {
  requireFields(data, ['classId', 'sessionId', 'termId', 'records']);
  assertAccessKey(teacher, data);

  const { classId, sessionId, termId, records } = data;
  const formClasses = Array.isArray(teacher.formClasses)
    ? teacher.formClasses.map(String)
    : (teacher.formClasses && typeof teacher.formClasses === 'object'
      ? Object.keys(teacher.formClasses).filter(k => teacher.formClasses[k]).map(String) : []);
  if (teacher.classTeacherOf) formClasses.push(String(teacher.classTeacherOf));
  if (!formClasses.includes(String(classId))) {
    throw new Error('Only the designated form teacher for this class can submit affective and psychomotor assessments. Ask the school administrator to assign you as the form teacher.');
  }
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('Assessment records are required.');

  // Do not trust student IDs supplied by the browser: every submitted record
  // must belong to an active enrollment in this teacher's designated class.
  const submittedStudentIds = Object.keys(records);
  if (!submittedStudentIds.length) throw new Error('At least one student assessment is required.');
  const enrollmentChecks = await Promise.all(submittedStudentIds.map(async studentId => {
    const snap = await db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value');
    const enrollment = snap.val();
    return { studentId, valid: !!enrollment && enrollment.status === 'active' && String(enrollment.classId) === String(classId) };
  }));
  const invalidEnrollment = enrollmentChecks.find(item => !item.valid);
  if (invalidEnrollment) throw new Error(`Student ${invalidEnrollment.studentId} is not actively enrolled in the selected class.`);

  const affectiveKeys = ['punctuality','neatness','honesty','politeness','attentiveness','relationship','selfControl'];
  const psychomotorKeys = ['handwriting','drawing','sports','music','craft','reading','ict'];
  const validateRatings = (obj, keys, label, studentId) => {
    const out = {};
    for (const key of keys) {
      const value = obj && obj[key] !== '' && obj[key] != null ? Number(obj[key]) : null;
      if (value !== null && (!Number.isInteger(value) || value < 1 || value > 5)) {
        throw new Error(`${label} rating for ${studentId} must be between 1 and 5.`);
      }
      out[key] = value;
    }
    return out;
  };
  const updates = {};
  const now = Date.now();
  for (const [studentId, rec] of Object.entries(records)) {
    const base = `termRecords/${school.id}/${studentId}/${sessionId}/${termId}`;
    const existingSnap = await db.ref(base).once('value');
    const existing = existingSnap.val() || {};
    // A fully completed assessment is immutable. In Submit All mode, skip
    // completed students while still saving every incomplete/not-started one.
    if (existing.assessmentStatus === 'submitted') continue;
    const affective = validateRatings(rec.affectiveDomain, affectiveKeys, 'Affective', studentId);
    const psychomotor = validateRatings(rec.psychomotorDomain, psychomotorKeys, 'Psychomotor', studentId);
    const complete = [...Object.values(affective), ...Object.values(psychomotor)].every(v => v !== null);
    updates[`${base}/affectiveDomain`] = affective;
    updates[`${base}/psychomotorDomain`] = psychomotor;
    updates[`${base}/conduct`] = sanitizeString(rec.conduct || '', 100);
    updates[`${base}/teacherRemark`] = sanitizeString(rec.remark || '', 500);
    updates[`${base}/assessmentStatus`] = complete ? 'submitted' : 'incomplete';
    updates[`${base}/assessmentSubmittedBy`] = teacher.id;
    updates[`${base}/assessmentSubmittedByName`] = teacher.fullName || teacher.name || teacher.id;
    updates[`${base}/assessmentSubmittedAt`] = now;
    updates[`${base}/updatedAt`] = now;
  }

  if (!Object.keys(updates).length) {
    return { success: true, saved: 0, skippedLocked: submittedStudentIds.length, message: 'All selected student assessments are already complete and locked.' };
  }
  await db.ref().update(updates);
  const savedStudents = new Set(Object.keys(updates).map(path => path.split('/')[2]));
  await logAudit(school.id, 'Conduct & remarks submitted', `${savedStudents.size} students; completed records skipped`, teacher.fullName);
  return { success: true, saved: savedStudents.size, skippedLocked: submittedStudentIds.length - savedStudents.size, message: 'Conduct and remarks saved. Incomplete assessments remain editable; completed assessments are locked.' };
}

// ────────────────────────────────────────────────
// MESSAGING
// ────────────────────────────────────────────────

async function getTeacherMessages(school, teacher, data) {
  assertAccessKey(teacher, data);

  const snap = await db.ref(`messages/${school.id}`).once('value');
  const conversations = {};

  if (snap.exists()) {
    snap.forEach(chatSnap => {
      const chatId = chatSnap.key;
      if (!isOwnChat(teacher.id, chatId)) return;

      const msgs = [];
      chatSnap.forEach(messageSnap => msgs.push({ key: messageSnap.key, ...messageSnap.val() }));
      const last = msgs.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))[0];

      conversations[chatId] = {
        chatId,
        lastMessage: last ? last.text?.substring(0, 60) : null,
        lastTimestamp: last?.timestamp || null,
        lastMessageId: last?.key || null,
        lastSenderRole: last?.senderRole || null,
        unread: msgs.filter(m => !m.read && m.senderId !== teacher.id).length
      };
    });
  }

  return {
    success: true,
    conversations
  };
}

async function sendMessage(school, teacher, data) {
  requireFields(data, ['chatId', 'text']);
  assertAccessKey(teacher, data);

  const { chatId, text } = data;

  if (!isOwnChat(teacher.id, chatId)) {
    throw new Error('Unauthorized conversation');
  }

  const message = {
    text: sanitizeString(text, 2000),
    senderId: teacher.id,
    senderName: teacher.fullName,
    senderRole: 'teacher',
    timestamp: Date.now(),
    read: false
  };

  await db.ref(`messages/${school.id}/${chatId}`).push(message);

  await logAudit(school.id, 'Message sent', chatId, teacher.fullName);

  return {
    success: true,
    message: 'Message sent.'
  };
}


async function editMessage(school, teacher, data) {
  requireFields(data, ['chatId', 'messageId', 'text']);
  assertAccessKey(teacher, data);
  if (!isOwnChat(teacher.id, data.chatId) || data.chatId.startsWith('BROADCAST')) throw new Error('You cannot edit this conversation.');
  const clean = sanitizeString(data.text, 2000).trim();
  if (!clean) throw new Error('Message cannot be empty.');
  const ref = db.ref(`messages/${school.id}/${data.chatId}/${data.messageId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Message not found.');
  if (String(snap.val().senderId) !== String(teacher.id)) throw new Error('You can only edit your own messages.');
  await ref.update({ text: clean, editedAt: Date.now() });
  return { success: true, message: 'Message updated.' };
}

async function deleteMessage(school, teacher, data) {
  requireFields(data, ['chatId', 'messageId']);
  assertAccessKey(teacher, data);
  if (!isOwnChat(teacher.id, data.chatId) || data.chatId.startsWith('BROADCAST')) throw new Error('You cannot delete messages in this conversation.');
  const ref = db.ref(`messages/${school.id}/${data.chatId}/${data.messageId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Message not found.');
  if (String(snap.val().senderId) !== String(teacher.id)) throw new Error('You can only delete your own messages.');
  await ref.remove();
  return { success: true, message: 'Message deleted.' };
}

async function getChatMessages(school, teacher, data) {
  requireFields(data, ['chatId']);
  assertAccessKey(teacher, data);

  const { chatId } = data;

  if (!isOwnChat(teacher.id, chatId)) {
    throw new Error('Access denied');
  }

  const snap = await db.ref(`messages/${school.id}/${chatId}`).once('value');
  const messages = [];

  if (snap.exists()) {
    snap.forEach(child => {
      messages.push({ id: child.key, ...child.val() });
    });
  }

  const updates = {};
  if (snap.exists()) {
    snap.forEach(child => {
      const msg = child.val();
      if (!msg.read && msg.senderId !== teacher.id) {
        updates[`messages/${school.id}/${chatId}/${child.key}/read`] = true;
      }
    });
  }

  if (Object.keys(updates).length) {
    await db.ref().update(updates);
  }

  messages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

  return {
    success: true,
    messages
  };
}

// ────────────────────────────────────────────────
// SIGNATURE UPLOAD
// ────────────────────────────────────────────────

async function uploadSignature(school, teacher, data) {
  requireFields(data, ['signatureUrl']);
  assertAccessKey(teacher, data);

  await db.ref(`teachers/${school.id}/${teacher.id}`).update({
    signatureUrl: data.signatureUrl,
    updatedAt: Date.now()
  });

  await logAudit(school.id, 'Signature updated', teacher.fullName, teacher.fullName);

  return {
    success: true,
    message: 'Signature uploaded successfully.'
  };
}

// ────────────────────────────────────────────────
// GET CLASS STUDENTS
// ────────────────────────────────────────────────

async function getClassStudents(school, teacher, data) {
  requireFields(data, ['classId']);
  assertAccessKey(teacher, data);

  const { classId, armId = null } = data;
  // Form teachers need the roster to mark attendance
  assertCanMarkAttendance(teacher, classId);

  const enrollSnap = await schoolEnrollmentSnap(db, school.id);
  const students = [];

  if (enrollSnap.exists()) {
    const tasks = [];

    enrollSnap.forEach(studentNode => {
      const schoolEnroll = studentNode.child(school.id);
      if (!schoolEnroll.exists()) return;

      const enrollment = schoolEnroll.val();
      if (enrollment.classId !== classId || enrollment.status !== 'active') return;
      if (armId && enrollment.armId !== armId) return;

      tasks.push(
        db.ref(`students/${studentNode.key}`).once('value').then(studentSnap => {
          if (!studentSnap.exists()) return;
          students.push({
            studentId: studentNode.key,
            ...studentSnap.val(),
            _enrollment: enrollment
          });
        })
      );
    });

    await Promise.all(tasks);
  }

  students.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  return {
    success: true,
    students,
    count: students.length
  };
}

// ────────────────────────────────────────────────
// TEACHER LOGIN
// ────────────────────────────────────────────────
async function teacherLogin(uid, data) {

  requireFields(data, [
    'schoolId',
    'teacherId',
    'accessKey'
  ]);

  const schoolId = sanitizeString(data.schoolId, 40).toUpperCase();
  const teacherId = sanitizeString(data.teacherId, 40).toUpperCase();
  const accessKey = sanitizeString(data.accessKey, 30).toUpperCase();

  // Verify school exists
  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');

  if (!schoolSnap.exists()) {
    throw new Error('School not found.');
  }

  // Verify teacher exists
  const snap = await db
    .ref(`teachers/${schoolId}/${teacherId}`)
    .once('value');

  if (!snap.exists()) {
    throw new Error('Teacher account not found.');
  }

  const teacher = snap.val();

  if ((teacher.status || '').toLowerCase() !== 'active') {
    throw new Error('Teacher account is inactive.');
  }

  if ((teacher.accessKey || '').toUpperCase() !== accessKey) {
    throw new Error('Invalid access key.');
  }

  // Link this Firebase UID to the teacher session and record the latest sign-in.
  const loginAt = Date.now();
  await db.ref(`teacherSessions/${uid}`).set({ uid, schoolId, teacherId, role: 'teacher', loginAt });
  await db.ref(`teachers/${schoolId}/${teacherId}`).update({ lastLoginAt: loginAt });
  await logAudit(schoolId, 'Office signed in', `${teacher.fullName || teacher.name || teacherId} signed in`, teacher.fullName || teacher.name || teacherId, {
    office: 'teacher', officeName: 'Teacher', actorName: teacher.fullName || teacher.name || teacherId,
    actorRole: 'teacher', entityId: teacherId, officeAccountId: teacherId
  });

  return {
    success: true,
    teacherId,
    schoolId,
    teacherName: teacher.fullName,
    message: 'Login successful.'
  };
}

// ────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────

module.exports = {
  teacherLogin,
  verifyTeacher,
  assertCanMarkAttendance,
  loadTeacherDashboard,
  getExistingAttendance,
  submitDailyAttendance,
  getTermRecordsForStudents,
  submitTermAttendance,
  materialiseTermAttendance,
  getScoreSubmissionStatus,
  saveScoreDraft,
  getScoreDraft,
  submitRawScores,
  submitConductAndRemarks,
  getTeacherMessages,
  sendMessage,
  getChatMessages,
  editMessage,
  deleteMessage,
  getClassStudents,
  uploadSignature
};