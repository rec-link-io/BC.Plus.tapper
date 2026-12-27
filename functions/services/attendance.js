'use strict';

/**
 * ATTENDANCE REGISTER SERVICE
 * ────────────────────────────────────────────────────────────────
 * Replaces the old "teacher manually re-types term totals" flow with
 * a single source of truth:
 *
 *   Teacher marks a Weekly Register (class-level, Mon–Fri, using the
 *   school's own configurable status codes)
 *     → stored under weeklyAttendance/{schoolId}/...
 *     → automatically rolled up into a Term Attendance Register
 *       (termAttendanceRegister/{schoolId}/...) every time a week is
 *       submitted, so it never needs a manual "generate" step
 *     → also mirrored into termRecords/.../attendance so the existing
 *       result-slip reader (which already expects that path) keeps
 *       working without any change on its side.
 *
 * Attendance statuses (the T/U/E/P-style codes) are NOT hard-coded —
 * each school configures its own via attendanceConfig/{schoolId},
 * managed from the Grading Configuration page.
 */

const { db } = require('../utils/firebase');
const { schoolEnrollmentSnap } = require('./schoolEnrollments');   // verified per-school read; falls back to the full read unless proven safe
const { requireFields, sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');
const teacherService = require('./teacher');

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];
const MANUAL_TOTALS_SOURCE = 'admin_manual_totals';
const WEEKDAY_LABELS = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday' };

// Used only until a school configures its own statuses — never written
// to the database automatically, exactly like the grading-bands default.
const DEFAULT_STATUSES = [
  { code: 'P', label: 'Present',            color: '#22C55E', present: true },
  { code: 'T', label: 'Late',               color: '#F59E0B', present: true },
  { code: 'E', label: 'Approved Absence',   color: '#8B5CF6', present: false },
  { code: 'U', label: 'Unapproved Absence', color: '#EF4444', present: false }
];

// ────────────────────────────────────────────────
// SMALL LOCAL HELPERS (kept private to this file rather than exported
// from teacher.js, so existing teacher.js code paths are untouched)
// ────────────────────────────────────────────────

function assertAccessKey(teacher, data) {
  const supplied = (data?.accessKey || '').toUpperCase();
  const actual = (teacher.accessKey || '').toUpperCase();
  if (!supplied || !actual || supplied !== actual) {
    throw new Error('Session invalid. Please sign in again.');
  }
}

function assertOwnsClass(teacher, classId) {
  if (!teacher.classes || !teacher.classes.includes(classId)) {
    throw new Error('You are not assigned to this class.');
  }
}

// Normalizes any date the caller sends to the Monday of that week (UTC),
// so "which week is this" can never drift depending on which weekday the
// teacher happened to open the register on.
function mondayOf(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (isNaN(d.getTime())) throw new Error('Invalid date.');
  const day = d.getUTCDay(); // 0 = Sunday ... 6 = Saturday
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

function armKey(armId) {
  return armId ? sanitizeString(armId, 60) : '_';
}

// ────────────────────────────────────────────────
// ATTENDANCE STATUS CONFIGURATION
// ────────────────────────────────────────────────

async function getAttendanceConfig(school) {
  const snap = await db.ref(`attendanceConfig/${school.id}`).once('value');

  if (!snap.exists()) {
    return { success: true, statuses: DEFAULT_STATUSES, configured: false };
  }

  const val = snap.val();
  const statuses = Array.isArray(val.statuses) && val.statuses.length ? val.statuses : DEFAULT_STATUSES;

  return {
    success: true,
    statuses,
    configured: true,
    updatedAt: val.updatedAt || null
  };
}

// Teacher-facing read of the same config — teachers never edit this,
// they only need it to render the register with the right buttons.
async function getTeacherAttendanceConfig(school, teacher, data) {
  assertAccessKey(teacher, data || {});
  return getAttendanceConfig(school);
}

async function saveAttendanceConfig(school, data, userEmail) {
  requireFields(data, ['statuses']);

  if (!Array.isArray(data.statuses) || data.statuses.length === 0) {
    throw new Error('At least one attendance status is required.');
  }
  if (data.statuses.length > 8) {
    throw new Error('You can configure at most 8 attendance statuses.');
  }

  const seen = new Set();

  const statuses = data.statuses.map((s, i) => {
    const code = sanitizeString(s.code, 3).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!code) throw new Error(`Status ${i + 1} needs a short code (e.g. P, A, T).`);
    if (seen.has(code)) throw new Error(`Status code "${code}" is used more than once.`);
    seen.add(code);

    const label = sanitizeString(s.label, 40);
    if (!label) throw new Error(`Status "${code}" needs a label.`);

    const color = /^#[0-9A-Fa-f]{6}$/.test(s.color || '') ? s.color : '#5B6EF5';

    return { code, label, color, present: !!s.present };
  });

  if (!statuses.some(s => s.present)) {
    throw new Error('At least one status must be marked "counts as present" so attendance rates can be calculated.');
  }

  const config = {
    schoolId: school.id,
    statuses,
    updatedAt: Date.now(),
    updatedBy: userEmail
  };

  await db.ref(`attendanceConfig/${school.id}`).set(config);

  await logAudit(
    school.id,
    'Attendance statuses updated',
    `${statuses.length} statuses configured`,
    userEmail
  );

  return { success: true, statuses, message: 'Attendance statuses saved successfully.' };
}

// ────────────────────────────────────────────────
// ROSTER (admin path only — the teacher path reuses
// teacherService.getClassStudents, which already enforces ownership)
// ────────────────────────────────────────────────

async function getRoster(schoolId, classId, armId) {
  const enrollSnap = await schoolEnrollmentSnap(db, schoolId);
  const students = [];

  if (enrollSnap.exists()) {
    const tasks = [];
    enrollSnap.forEach(studentNode => {
      const schoolEnroll = studentNode.child(schoolId);
      if (!schoolEnroll.exists()) return;

      const enrollment = schoolEnroll.val();
      if (enrollment.classId !== classId || enrollment.status !== 'active') return;
      if (armId && enrollment.armId !== armId) return;

      tasks.push(
        db.ref(`students/${studentNode.key}`).once('value').then(snap => {
          if (!snap.exists()) return;
          students.push({ studentId: studentNode.key, ...snap.val() });
        })
      );
    });
    await Promise.all(tasks);
  }

  students.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  return students;
}

// ────────────────────────────────────────────────
// WEEKLY REGISTER — teacher entry point
// ────────────────────────────────────────────────

async function getWeeklyAttendance(school, teacher, data) {
  requireFields(data, ['classId', 'sessionId', 'termId', 'weekStart']);
  assertAccessKey(teacher, data);
  assertOwnsClass(teacher, data.classId);

  const { classId, sessionId, termId } = data;
  const armId = data.armId || null;
  const weekStart = mondayOf(data.weekStart);

  const rosterResult = await teacherService.getClassStudents(school, teacher, {
    classId, armId, accessKey: data.accessKey
  });

  const path = `weeklyAttendance/${school.id}/${classId}/${armKey(armId)}/${sessionId}/${termId}/${weekStart}`;
  const snap = await db.ref(path).once('value');
  const marks = snap.exists() ? snap.val() : {};

  return {
    success: true,
    weekStart,
    students: rosterResult.students,
    marks
  };
}

async function submitWeeklyAttendance(school, teacher, data) {
  requireFields(data, ['classId', 'sessionId', 'termId', 'weekStart', 'records']);
  assertAccessKey(teacher, data);
  assertOwnsClass(teacher, data.classId);

  const { classId, sessionId, termId, records } = data;
  const armId = data.armId || null;
  const weekStart = mondayOf(data.weekStart);

  if (!records || typeof records !== 'object' || !Object.keys(records).length) {
    throw new Error('No attendance records to save.');
  }

  const cfgResult = await getAttendanceConfig(school);
  const validCodes = new Set(cfgResult.statuses.map(s => s.code));

  const now = Date.now();
  const base = `weeklyAttendance/${school.id}/${classId}/${armKey(armId)}/${sessionId}/${termId}/${weekStart}`;
  const updates = {};

  Object.entries(records).forEach(([studentId, days]) => {
    const entry = { markedBy: teacher.id, markedByName: teacher.fullName, updatedAt: now };
    WEEKDAYS.forEach(d => {
      const code = days ? days[d] : null;
      if (code === null || code === undefined || code === '') {
        entry[d] = null;
        return;
      }
      if (!validCodes.has(code)) {
        throw new Error(`"${code}" is not a configured attendance status.`);
      }
      entry[d] = code;
    });
    updates[`${base}/${studentId}`] = entry;
  });

  await db.ref().update(updates);

  await logAudit(
    school.id,
    'Weekly attendance register submitted',
    `${Object.keys(records).length} students \u2022 week of ${weekStart}`,
    teacher.fullName
  );

  // The whole point of this feature: the term register is always
  // current the moment a week is saved — nothing to "generate" later.
  await recomputeTermRegister(school.id, classId, armId, sessionId, termId);

  return { success: true, weekStart, message: 'Weekly attendance register saved.' };
}

// ────────────────────────────────────────────────
// TERM REGISTER — automatic roll-up of every saved week
// ────────────────────────────────────────────────

async function recomputeTermRegister(schoolId, classId, armId, sessionId, termId) {
  const cfgResult = await getAttendanceConfig({ id: schoolId });
  const statuses = cfgResult.statuses || DEFAULT_STATUSES;
  const termSnap = await db.ref(`terms/${schoolId}/${termId}`).once('value');
  const term = termSnap.exists() ? termSnap.val() : {};
  const termStart = term.startDate || term.start || null;
  const termEnd = term.endDate || term.end || null;
  const [dailySnap, enrollSnap] = await Promise.all([
    db.ref(`dailyAttendance/${schoolId}/${classId}`).once('value'),
    schoolEnrollmentSnap(db, schoolId)
  ]);

  // dailyAttendance is class-scoped (the live teacher writer does not put the
  // arm in its path), so an arm-specific register must filter the roster by
  // the enrollment's armId before rolling the daily records up.
  const allowedStudentIds = new Set();
  if (enrollSnap.exists()) {
    enrollSnap.forEach(studentNode => {
      const enrollmentSnap = studentNode.child(schoolId);
      if (!enrollmentSnap.exists()) return;
      const enrollment = enrollmentSnap.val() || {};
      if (enrollment.classId !== classId || enrollment.status !== 'active') return;
      if (armId && enrollment.armId !== armId) return;
      allowedStudentIds.add(studentNode.key);
    });
  }

  const students = {};
  const countsByStudent = {};
  const presentCodes = new Set(statuses.filter(s => s.present).map(s => String(s.code).toLowerCase()));
  const lateStatus = statuses.find(s => String(s.code).toUpperCase() === 'T' || String(s.code).toUpperCase() === 'L' || /late/i.test(s.label || ''));

  if (dailySnap.exists()) {
    dailySnap.forEach(dateNode => {
      const date = dateNode.key;
      if (termStart && date < termStart) return;
      if (termEnd && date > termEnd) return;
      const dayByStudent = {};
      dateNode.forEach(sessionNode => sessionNode.forEach(studentNode => {
        const sid = studentNode.key;
        const status = String((studentNode.val() || {}).status || '').toLowerCase();
        if (!status) return;
        (dayByStudent[sid] ||= []).push(status);
      }));
      Object.entries(dayByStudent).forEach(([sid, statusesForDay]) => {
        if (!allowedStudentIds.has(sid)) return;
        countsByStudent[sid] ||= {};
        const isLate = statusesForDay.some(x => x === 'late' || (lateStatus && (x === String(lateStatus.code).toLowerCase() || x === String(lateStatus.label).toLowerCase())));
        const isPresent = statusesForDay.some(x => x === 'present' || presentCodes.has(x) || statuses.some(st => st.present && String(st.label).toLowerCase() === x));
        const isAbsent = statusesForDay.some(x => x === 'absent' || statuses.some(st => !st.present && (String(st.code).toLowerCase() === x || String(st.label).toLowerCase() === x)));
        const code = isLate && lateStatus ? lateStatus.code : (isPresent ? (statuses.find(st => st.present)?.code || 'P') : (isAbsent ? (statuses.find(st => !st.present)?.code || 'A') : statusesForDay[0]));
        countsByStudent[sid][code] = (countsByStudent[sid][code] || 0) + 1;
      });
    });
  }

  Object.entries(countsByStudent).forEach(([sid, counts]) => {
    const totalMarked = Object.values(counts).reduce((a,b)=>a+b,0);
    const presentDays = Object.entries(counts).reduce((sum,[code,n])=>sum+(presentCodes.has(String(code).toLowerCase())?n:0),0);
    const lateDays = lateStatus ? (counts[lateStatus.code] || 0) : 0;
    students[sid] = { counts, totalMarked, presentDays, absentDays: Math.max(0,totalMarked-presentDays), lateDays, rate: totalMarked ? Math.round((presentDays/totalMarked)*1000)/10 : 0 };
  });

  // Legacy fallback: if no daily records exist, preserve weeklyAttendance data.
  let weeks = [];
  if (!Object.keys(students).length) {
    const weeklyBase = `weeklyAttendance/${schoolId}/${classId}/${armKey(armId)}/${sessionId}/${termId}`;
    const weeklySnap = await db.ref(weeklyBase).once('value');
    if (weeklySnap.exists()) {
      weeklySnap.forEach(weekNode => {
        weeks.push(weekNode.key);
        weekNode.forEach(studentNode => {
          const sid = studentNode.key; const rec = studentNode.val() || {};
          students[sid] ||= { counts:{}, totalMarked:0, presentDays:0, absentDays:0, lateDays:0, rate:0 };
          WEEKDAYS.forEach(day => { const code=rec[day]; if(code) students[sid].counts[code]=(students[sid].counts[code]||0)+1; });
        });
      });
      Object.values(students).forEach(r=>{
        r.totalMarked=Object.values(r.counts).reduce((a,b)=>a+b,0);
        r.presentDays=Object.entries(r.counts).reduce((sum,[code,n])=>sum+(presentCodes.has(String(code).toLowerCase())?n:0),0);
        r.absentDays=Math.max(0,r.totalMarked-r.presentDays);
        r.lateDays=lateStatus?(r.counts[lateStatus.code]||0):0;
        r.rate=r.totalMarked?Math.round((r.presentDays/r.totalMarked)*1000)/10:0;
      });
    }
  }

  const source = Object.keys(countsByStudent).length ? 'dailyAttendance' : 'weeklyAttendance';
  const registerDoc = { schoolId, classId, armId:armId||null, sessionId, termId, statuses, weeksIncluded:weeks, students, source, termStart, termEnd, computedAt:Date.now() };
  await db.ref(`termAttendanceRegister/${schoolId}/${classId}/${armKey(armId)}/${sessionId}/${termId}`).set(registerDoc);
  const legacyUpdates = {};
  // Totals typed in by the school admin (Bulk Score Entry) take priority over the
  // daily-register roll-up, so processing results never overwrites them.
  const manualLocked = new Set();
  await Promise.all(Object.keys(students).map(async sid => {
    try {
      const s = await db.ref(`termRecords/${schoolId}/${sid}/${sessionId}/${termId}/attendance/source`).once('value');
      if (s.val() === MANUAL_TOTALS_SOURCE) manualLocked.add(sid);
    } catch (_) { /* fall through: treat as not locked */ }
  }));
  Object.entries(students).forEach(([sid,r])=>{
    if (manualLocked.has(sid)) return;
    legacyUpdates[`termRecords/${schoolId}/${sid}/${sessionId}/${termId}/attendance`] = { present:r.presentDays, absent:r.absentDays, late:r.lateDays||0, total:r.totalMarked, rate:r.rate, breakdown:r.counts, source };
  });
  if(Object.keys(legacyUpdates).length) await db.ref().update(legacyUpdates);
  return registerDoc;
}

async function getTeacherTermAttendanceRegister(school, teacher, data) {
  requireFields(data, ['classId', 'sessionId', 'termId']);
  assertAccessKey(teacher, data);
  assertOwnsClass(teacher, data.classId);

  const armId = data.armId || null;
  const [registerSnap, rosterResult] = await Promise.all([
    db.ref(`termAttendanceRegister/${school.id}/${data.classId}/${armKey(armId)}/${data.sessionId}/${data.termId}`).once('value'),
    teacherService.getClassStudents(school, teacher, { classId: data.classId, armId, accessKey: data.accessKey })
  ]);

  return {
    success: true,
    register: registerSnap.exists() ? registerSnap.val() : null,
    students: rosterResult.students
  };
}

// ────────────────────────────────────────────────
// ADMIN — view/print any class's register, no teacher ownership check
// ────────────────────────────────────────────────

async function adminGetWeeklyAttendance(school, data) {
  requireFields(data, ['classId', 'sessionId', 'termId', 'weekStart']);
  const armId = data.armId || null;
  const weekStart = mondayOf(data.weekStart);

  const [students, snap] = await Promise.all([
    getRoster(school.id, data.classId, armId),
    db.ref(`weeklyAttendance/${school.id}/${data.classId}/${armKey(armId)}/${data.sessionId}/${data.termId}/${weekStart}`).once('value')
  ]);

  if (snap.exists() && snap.val() && Object.keys(snap.val()).length) {
    return {
      success: true,
      weekStart,
      students,
      marks: snap.val(),
      source: 'weeklyAttendance'
    };
  }

  // Build week marks from dailyAttendance (Mon–Fri of weekStart)
  const marks = {};
  const days = [];
  const base = new Date(weekStart + 'T12:00:00');
  for (let i = 0; i < 5; i++) {
    const d = new Date(base); d.setDate(base.getDate() + i);
    days.push(d.toISOString().slice(0, 10));
  }
  await Promise.all(days.map(async (date) => {
    const daySnap = await db.ref(`dailyAttendance/${school.id}/${data.classId}/${date}`).once('value');
    if (!daySnap.exists()) return;
    // Prefer morning, else first session found
    let sessionData = daySnap.child('morning').val();
    if (!sessionData) {
      daySnap.forEach(s => { if (!sessionData) sessionData = s.val(); });
    }
    if (!sessionData) return;
    Object.entries(sessionData).forEach(([sid, rec]) => {
      if (!marks[sid]) marks[sid] = {};
      marks[sid][date] = (rec && rec.status) || null;
    });
  }));

  return {
    success: true,
    weekStart,
    students,
    marks,
    source: 'dailyAttendance'
  };
}

async function adminGetTermAttendanceRegister(school, data) {
  requireFields(data, ['classId', 'sessionId', 'termId']);
  const armId = data.armId || null;

  const [registerSnap, students, termSnap] = await Promise.all([
    db.ref(`termAttendanceRegister/${school.id}/${data.classId}/${armKey(armId)}/${data.sessionId}/${data.termId}`).once('value'),
    getRoster(school.id, data.classId, armId),
    db.ref(`terms/${school.id}/${data.termId}`).once('value')
  ]);

  // Prefer stored term register if present
  if (registerSnap.exists() && registerSnap.val() && Object.keys(registerSnap.val().students || registerSnap.val()).length) {
    return {
      success: true,
      register: registerSnap.val(),
      students,
      source: 'termAttendanceRegister'
    };
  }

  // Otherwise aggregate from dailyAttendance/{schoolId}/{classId}/{date}/{session}/{studentId}
  let termStart = null, termEnd = null;
  if (termSnap.exists()) {
    const t = termSnap.val();
    termStart = t.startDate || t.start || null;
    termEnd = t.endDate || t.end || null;
  }

  const dailySnap = await db.ref(`dailyAttendance/${school.id}/${data.classId}`).once('value');
  const byStudent = {};
  (students || []).forEach(s => {
    const id = s.canonicalStudentId || s.studentId || s.id;
    byStudent[id] = { present: 0, absent: 0, late: 0, daysMarked: 0 };
  });

  if (dailySnap.exists()) {
    dailySnap.forEach(dateNode => {
      const date = dateNode.key;
      if (termStart && date < termStart) return;
      if (termEnd && date > termEnd) return;

      const dayStatus = {}; // studentId -> { present, late, absent }
      dateNode.forEach(sessionNode => {
        sessionNode.forEach(stuNode => {
          const sid = stuNode.key;
          const st = String((stuNode.val() || {}).status || '').toLowerCase();
          if (!dayStatus[sid]) dayStatus[sid] = { present: false, late: false, absent: false };
          if (st === 'present') dayStatus[sid].present = true;
          else if (st === 'late') { dayStatus[sid].late = true; dayStatus[sid].present = true; }
          else if (st === 'absent') dayStatus[sid].absent = true;
        });
      });

      Object.entries(dayStatus).forEach(([sid, d]) => {
        if (!byStudent[sid]) byStudent[sid] = { present: 0, absent: 0, late: 0, daysMarked: 0 };
        byStudent[sid].daysMarked++;
        if (d.present) byStudent[sid].present++;
        else if (d.absent) byStudent[sid].absent++;
        if (d.late) byStudent[sid].late++;
      });
    });
  }

  return {
    success: true,
    register: { students: byStudent, autoCalculated: true, termStart, termEnd },
    students,
    source: 'dailyAttendance'
  };
}

// Admin-triggered manual refresh — normally unnecessary (submitWeeklyAttendance
// already keeps the term register current), but useful if the school changes
// its attendance-status configuration retroactively and wants totals redone.
async function adminRecomputeTermAttendanceRegister(school, data, userEmail) {
  requireFields(data, ['classId', 'sessionId', 'termId']);
  const armId = data.armId || null;

  const registerDoc = await recomputeTermRegister(school.id, data.classId, armId, data.sessionId, data.termId);

  await logAudit(
    school.id,
    'Term attendance register recomputed',
    `Class ${data.classId} \u2022 ${data.sessionId}/${data.termId}`,
    userEmail
  );

  return { success: true, register: registerDoc };
}

// ────────────────────────────────────────────────
// ADMIN — BULK TERM ATTENDANCE TOTALS
// One-shot entry of total present / absent / late days per student for a
// term, for schools that do not mark daily attendance. Written to the same
// termRecords path the result slip and student portal already read.
// ────────────────────────────────────────────────

function cleanDayCount(value, label, name) {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 366) {
    throw new Error(`${label} days for ${name} must be a whole number between 0 and 366.`);
  }
  return n;
}

async function adminGetTermAttendanceTotals(school, data = {}) {
  requireFields(data, ['sessionId', 'termId', 'classId']);
  const sessionId = String(data.sessionId), termId = String(data.termId), classId = String(data.classId);
  const roster = await getRoster(school.id, classId, data.armId || null);
  const attendance = {};
  await Promise.all(roster.map(async st => {
    const snap = await db.ref(`termRecords/${school.id}/${st.studentId}/${sessionId}/${termId}/attendance`).once('value');
    if (!snap.exists()) return;
    const v = snap.val() || {};
    attendance[st.studentId] = {
      present: v.present ?? null, absent: v.absent ?? null, late: v.late ?? null,
      total: v.total ?? null, rate: v.rate ?? null, source: v.source || null
    };
  }));
  return { success: true, attendance };
}

async function adminSaveTermAttendanceTotals(school, data = {}, userEmail, opts = {}) {
  requireFields(data, ['sessionId', 'termId', 'classId', 'entries']);
  if (!Array.isArray(data.entries) || !data.entries.length) throw new Error('No attendance entries were provided.');
  if (data.entries.length > 1000) throw new Error('Too many attendance entries in one request.');
  const sessionId = String(data.sessionId), termId = String(data.termId), classId = String(data.classId);

  const roster = await getRoster(school.id, classId, null);
  const rosterIds = new Set(roster.map(s => s.studentId));
  const now = Date.now();
  const updates = {};
  const written = {};
  let cleared = 0;
  let skippedPublished = 0;

  for (const entry of data.entries) {
    const studentId = String(entry?.studentId || '').trim();
    if (!studentId) continue;
    if (!rosterIds.has(studentId)) throw new Error(`Student ${studentId} is not an active student in the selected class.`);
    const name = entry.studentName || studentId;
    const base = `termRecords/${school.id}/${studentId}/${sessionId}/${termId}/attendance`;

    if (entry.clear) {
      // Only ever remove totals that were typed in manually; never daily-register data.
      const cur = await db.ref(`${base}/source`).once('value');
      if (cur.val() === MANUAL_TOTALS_SOURCE) { updates[base] = null; written[studentId] = null; cleared++; }
      continue;
    }

    const present = cleanDayCount(entry.present, 'Present', name);
    const absent  = cleanDayCount(entry.absent,  'Absent',  name);
    const late    = cleanDayCount(entry.late,    'Late',    name);
    if (present === null && absent === null && late === null) continue;

    const p = present || 0, a = absent || 0, l = late || 0;
    const total = p + a + l;
    const record = {
      present: p, absent: a, late: l, total,
      // Late pupils were in school, so they count towards the attendance rate.
      rate: total > 0 ? Math.round(((p + l) / total) * 1000) / 10 : 0,
      source: MANUAL_TOTALS_SOURCE, manual: true,
      enteredBy: userEmail || 'School Admin', enteredAt: now
    };
    updates[base] = record;
    written[studentId] = record;
  }

  const ids = Object.keys(written);
  if (!ids.length) throw new Error('Enter present, absent or late days for at least one student.');

  // Keep already-processed result drafts in step, so the result slip shows the new totals
  // without having to reprocess scores.
  try {
    const resSnap = await db.ref(`processedResults/${school.id}`).once('value');
    if (resSnap.exists()) resSnap.forEach(child => {
      const v = child.val() || {};
      if (!Object.prototype.hasOwnProperty.call(written, String(v.studentId))) return;
      if (String(v.sessionId) !== sessionId || String(v.termId) !== termId) return;
      // Teachers may not alter a result the school has already published.
      if (opts.draftOnlyResults && v.status === 'published') { skippedPublished++; return; }
      updates[`processedResults/${school.id}/${child.key}/attendance`] = written[String(v.studentId)];
    });
  } catch (e) { console.warn('Could not sync processed results attendance:', e.message || e); }

  await db.ref().update(updates);
  await logAudit(school.id, 'Bulk attendance totals saved',
    `${ids.length - cleared} saved${cleared ? `, ${cleared} cleared` : ''} • class ${classId} • ${sessionId}/${termId}`,
    userEmail || 'School Admin');

  return {
    success: true, saved: ids.length - cleared, cleared,
    skippedPublished,
    message: (ids.length - cleared > 0
      ? `Attendance totals saved for ${ids.length - cleared} student(s)${cleared ? ` (${cleared} cleared)` : ''}.`
      : `Typed attendance totals cleared for ${cleared} student(s).`) +
      (skippedPublished ? ` ${skippedPublished} already-published result(s) were not changed — ask the school admin to update those.` : '')
  };
}

// Teacher entry points: same storage as the admin tool, limited to the
// teacher's own classes, and never editing an already-published result.
async function teacherGetTermAttendanceTotals(school, teacher, data = {}) {
  assertAccessKey(teacher, data);
  requireFields(data, ['classId']);
  teacherService.assertCanMarkAttendance(teacher, data.classId);
  return adminGetTermAttendanceTotals(school, data);
}

async function teacherSaveTermAttendanceTotals(school, teacher, data = {}) {
  assertAccessKey(teacher, data);
  requireFields(data, ['classId']);
  teacherService.assertCanMarkAttendance(teacher, data.classId);
  return adminSaveTermAttendanceTotals(school, data, `${teacher.fullName || 'Teacher'} (teacher)`, { draftOnlyResults: true });
}

module.exports = {
  teacherGetTermAttendanceTotals,
  teacherSaveTermAttendanceTotals,
  adminGetTermAttendanceTotals,
  adminSaveTermAttendanceTotals,
  WEEKDAYS,
  WEEKDAY_LABELS,
  getAttendanceConfig,
  getTeacherAttendanceConfig,
  saveAttendanceConfig,
  getWeeklyAttendance,
  submitWeeklyAttendance,
  getTeacherTermAttendanceRegister,
  recomputeTermRegister,
  adminGetWeeklyAttendance,
  adminGetTermAttendanceRegister,
  adminRecomputeTermAttendanceRegister,
  getRoster
};
