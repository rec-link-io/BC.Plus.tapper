'use strict';

/**
 * Authoritative Student Directory and Teacher Directory.
 *
 * ONE record, ONE source. Every office that is entitled to see students or teachers reads them
 * through these functions — never through its own query — so Principal, Vice Principals, Registrar,
 * Head Teacher and Central Admin always see the same school population.
 *
 *   students → schoolStudents/{schoolId}   (the enrolment index Central Admin and Registrar use;
 *                                           reconciled against studentEnrollments, see ensureFreshIndex)
 *   teachers → teachers/{schoolId}         (the same node Central Admin → Teachers manages)
 *
 * "One authoritative record does not mean everyone gets the same permissions": DIRECTORY_ACCESS in
 * officeCatalog.js decides who sees everything, who sees a department, and who sees contact details.
 */

const { db } = require('../utils/firebase');
const studentsService = require('./students');
const { DIRECTORY_ACCESS } = require('./officeCatalog');

const RECONCILE_EVERY_MS = 12 * 60 * 60 * 1000;   // automatic reconciliation of the student index
const MANUAL_REFRESH_MIN_MS = 5 * 60 * 1000;      // a leader may force one at most every 5 minutes

const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();
const sortByName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });

/** Normalises ["A","B"] / {A:true,B:true} / [{id:"A"}] / "A" to ["A","B"]. */
function ids(value) {
  if (value == null || value === '') return [];
  const list = Array.isArray(value) ? value : (typeof value === 'object' ? Object.keys(value).filter((k) => value[k]) : [value]);
  return [...new Set(list.map((x) => (x && typeof x === 'object' ? (x.id || x.classId || x.subjectId || '') : x)).map((x) => String(x).trim()).filter(Boolean))];
}

function rowsOf(snap) {
  const rows = [];
  if (snap && snap.exists()) snap.forEach((c) => { rows.push({ id: c.key, ...(c.val() || {}) }); });
  return rows;
}

function levelFor(kind, actor) {
  const policy = DIRECTORY_ACCESS[kind];
  const t = actor && actor.officeType;
  if (!policy || !t) return null;
  if (policy.full.includes(t)) return 'school';
  if ((policy.department || []).includes(t)) return 'department';
  return null;
}

function assertDirectoryAccess(kind, actor) {
  const level = levelFor(kind, actor);
  if (!level) throw new Error('This operation is not available to your office.');
  return level;
}

async function loadReference(schoolId) {
  const [classesSnap, subjectsSnap] = await Promise.all([db.ref(`classes/${schoolId}`).once('value'), db.ref(`subjects/${schoolId}`).once('value')]);
  const classes = rowsOf(classesSnap).map((c) => ({ id: c.id, name: c.name || c.title || c.id, level: c.level || c.category || '' }));
  const subjects = rowsOf(subjectsSnap).map((s) => ({ id: s.id, name: s.name || s.title || s.id, departmentId: s.departmentId || s.department || '', departmentName: s.departmentName || s.department || '' }));
  classes.sort(sortByName); subjects.sort(sortByName);
  return { classes, subjects, className: new Map(classes.map((c) => [c.id, c.name])), subjectName: new Map(subjects.map((s) => [s.id, s.name])) };
}

/**
 * Makes sure the enrolment index is complete. The index is a cache of studentEnrollments; a partially
 * built cache was why leadership offices showed fewer students than Central Admin. We (1) build it if it
 * is missing, (2) reconcile it automatically every 12 hours, and (3) reconcile on request.
 */
async function ensureFreshIndex(school, { force = false } = {}) {
  const metaRef = db.ref(`schoolStudentIndexMeta/${school.id}`);
  let meta = {};
  try { meta = (await metaRef.once('value')).val() || {}; } catch (_) { meta = {}; }
  const now = Date.now(), last = Number(meta.reconciledAt || 0);
  const stale = !last || now - last > RECONCILE_EVERY_MS;
  const allowedManual = force && now - last > MANUAL_REFRESH_MIN_MS;
  if (!stale && !allowedManual) return { reconciled: false, reconciledAt: last };
  let repaired = 0;
  try { repaired = await studentsService.rebuildSchoolStudentIndex(school.id); } catch (err) { console.error('[Directory] index reconcile failed:', err && err.message); return { reconciled: false, reconciledAt: last, error: true }; }
  await metaRef.set({ reconciledAt: now, rows: repaired });
  return { reconciled: true, reconciledAt: now, rows: repaired };
}

function departmentScope(actor) {
  const subjectIds = ids(actor.assignedSubjectIds || actor.subjectIds || actor.subjectId);
  const classIds = ids(actor.assignedClassIds || actor.classIds || actor.classId);
  const department = lower(actor.departmentId || actor.department || actor.departmentName);
  return { subjectIds, classIds, department, configured: !!(subjectIds.length || classIds.length || department) };
}

function normaliseTeacher(t, ref, canSeeContacts) {
  const subjectIds = ids(t.assignedSubjects || t.subjectIds || t.subjectId);
  const classIds = ids(t.classes || t.assignedClasses || t.classId);
  const formClassIds = ids(t.formClasses || t.classTeacherOf);
  const out = {
    id: t.id,
    teacherId: t.id,
    name: t.name || t.fullName || 'Teacher',
    fullName: t.fullName || t.name || 'Teacher',
    status: lower(t.status) || 'active',
    subjectIds,
    subjects: subjectIds.map((x) => ref.subjectName.get(x) || x),
    classIds,
    classes: classIds.map((x) => ref.className.get(x) || x),
    formClassIds,
    formClasses: formClassIds.map((x) => ref.className.get(x) || x),
    departmentName: t.departmentName || t.department || '',
    lastLoginAt: Number(t.lastLoginAt || 0) || null,
    // kept for older front-end code
    assignedSubjects: subjectIds,
    assignedClasses: classIds,
  };
  if (canSeeContacts) { out.phone = t.phone || ''; out.email = t.email || ''; }
  return out;
}

/** Teacher Directory — every teacher in the school, within the viewer's authority. */
async function teacherDirectory(school, actor) {
  const level = assertDirectoryAccess('teachers', actor);
  const [snap, ref] = await Promise.all([db.ref(`teachers/${school.id}`).once('value'), loadReference(school.id)]);
  const contacts = DIRECTORY_ACCESS.teachers.contacts.includes(actor.officeType);
  const all = rowsOf(snap).filter((t) => lower(t.status || 'active') !== 'deleted');
  let rows = all.map((t) => normaliseTeacher(t, ref, contacts));
  let scopeLabel = 'Whole school';
  let configured = true;
  if (level === 'department') {
    const s = departmentScope(actor);
    configured = s.configured;
    scopeLabel = actor.departmentName || actor.department || 'Assigned department';
    if (!configured) { rows = []; scopeLabel = 'No department, subject or class scope has been assigned to this HOD account. Ask Central Admin to configure the account.'; }
    else {
      const subjects = ref.subjects.filter((x) => (s.subjectIds.length ? s.subjectIds.includes(x.id) : (s.department && lower(x.departmentId || x.departmentName) === s.department)));
      const subjectSet = new Set(subjects.map((x) => x.id)), classSet = new Set(s.classIds);
      // A department head supervises the teachers of the department's SUBJECTS. Only when no subject or
      // department is configured does class overlap decide (a class-only scope).
      const bySubject = subjectSet.size > 0 || !!s.department;
      rows = rows.filter((t) => (bySubject
        ? (t.subjectIds.some((x) => subjectSet.has(x)) || (s.department && lower(t.departmentName) === s.department))
        : t.classIds.some((x) => classSet.has(x))));
    }
  }
  rows.sort(sortByName);
  return {
    success: true, kind: 'teachers', level, scopeLabel, configured,
    schoolTotal: all.length, total: rows.length,
    counts: { total: rows.length, active: rows.filter((t) => t.status === 'active').length, formTeachers: rows.filter((t) => t.formClassIds.length).length },
    rows, classes: ref.classes, subjects: ref.subjects,
  };
}

function studentRow(s, ref) {
  const status = lower(s.status) || 'active';
  const out = {
    id: s.studentId || s.id, studentId: s.studentId || s.id, globalStudentId: s.globalStudentId || '',
    name: s.name || 'Unnamed student', admissionNumber: s.admissionNumber || '',
    classId: s.classId || '', className: ref.className.get(String(s.classId || '')) || '',
    armId: s.armId || '', status, gender: s.gender || '', photoUrl: s.photoUrl || '', updatedAt: Number(s.updatedAt || 0) || null,
  };
  return out;
}

/** Student Directory — every student (and alumni) in the school, within the viewer's authority. */
async function studentDirectory(school, actor, opts = {}) {
  const level = assertDirectoryAccess('students', actor);
  const index = await ensureFreshIndex(school, { force: !!opts.refresh });
  const [res, ref] = await Promise.all([studentsService.getSchoolStudents(school, { limit: 5000 }), loadReference(school.id)]);
  const everyone = Object.values(res.students || {}).concat(Object.values(res.alumni || {}));
  let rows = everyone.map((s) => studentRow(s, ref));
  const schoolTotal = rows.length;
  let scopeLabel = 'Whole school';
  let configured = true;
  if (level === 'department') {
    const s = departmentScope(actor);
    configured = s.configured;
    scopeLabel = actor.departmentName || actor.department || 'Assigned department';
    if (!configured) { rows = []; scopeLabel = 'No department, subject or class scope has been assigned to this HOD account. Ask Central Admin to configure the account.'; }
    else if (s.classIds.length) { const set = new Set(s.classIds); rows = rows.filter((r) => set.has(String(r.classId))); }
  }
  rows.sort(sortByName);
  const byStatus = {};
  rows.forEach((r) => { byStatus[r.status] = (byStatus[r.status] || 0) + 1; });
  const active = rows.filter((r) => !['alumni', 'inactive', 'transferred'].includes(r.status)).length;
  return {
    success: true, kind: 'students', level, scopeLabel, configured,
    schoolTotal, total: rows.length,
    counts: { total: rows.length, active, alumni: byStatus.alumni || 0, byStatus },
    index: { reconciled: !!index.reconciled, reconciledAt: index.reconciledAt || null },
    rows, classes: ref.classes,
  };
}

/** Staff Directory — teaching and non-teaching employees (profiles live in staffHr.js). */
module.exports = { studentDirectory, teacherDirectory, ensureFreshIndex, assertDirectoryAccess, levelFor, departmentScope, loadReference, ids, rowsOf };
