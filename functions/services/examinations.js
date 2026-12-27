'use strict';

/**
 * Examination / Question Paper Service
 *
 * Workflow:
 *   Teacher -> Draft -> Submit for Review -> Admin Review -> Approved
 *   Admin may return a submitted paper for correction.
 *
 * Final examination questions are never exposed through public/student routes.
 */

const { db } = require('../utils/firebase');
const { requireFields, sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');

const ALLOWED_TYPES = new Set(['theory', 'objective', 'short_answer', 'essay']);
const MAX_QUESTIONS = 100;
const MAX_TEXT = 5000;

function cleanText(value, max = MAX_TEXT) {
  return sanitizeString(String(value == null ? '' : value), max).trim();
}

function makeId(prefix) {
  return `${prefix}${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
}

// ── CBT integrity helpers ────────────────────────────────────────────────
// A submit call may carry the student's last unsaved answers. Allow a short
// network grace after the deadline; after that only autosaved answers count.
const CBT_SUBMIT_GRACE_MS = 15000;
// The sweeper waits longer than the submit grace so it never pre-empts a
// legitimate last-second submission from the student's device.
const CBT_SWEEP_GRACE_MS = 30000;
const CBT_SWEEP_LIMIT = 200;
const SAFE_KEY = /^[A-Za-z0-9_-]{1,80}$/;
const normAns = v => String(v ?? '').trim().toLowerCase();

// Fisher-Yates: unbiased, unlike sort(() => Math.random() - 0.5).
function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Resolve an answer (option text, "B", "B.", "B)") to an index in the ORIGINAL
// option list, so marking is independent of how options were shuffled.
function optionIndexOf(options, value) {
  const v = normAns(value);
  const opts = Array.isArray(options) ? options : [];
  if (!v) return -1;
  let i = opts.findIndex(o => normAns(o) === v);
  if (i >= 0) return i;
  i = opts.findIndex(o => normAns(o).startsWith(v + '.') || normAns(o).startsWith(v + ')'));
  if (i >= 0) return i;
  if (/^[a-z]$/.test(v)) { const k = v.charCodeAt(0) - 97; if (k < opts.length) return k; }
  return -1;
}

function isObjectiveCorrect(q, response) {
  const chosen = normAns(response), key = normAns(q.answer);
  if (!chosen || !key) return false;
  if (chosen === key) return true;
  const ci = optionIndexOf(q.options, q.answer);
  return ci >= 0 && optionIndexOf(q.options, response) === ci;
}

// Object-only, safe Firebase keys, restricted to this attempt's questions.
function sanitizeAnswers(answers, allowedIds) {
  const out = {};
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return out;
  const allow = Array.isArray(allowedIds) && allowedIds.length ? new Set(allowedIds) : null;
  let n = 0;
  for (const [qid, val] of Object.entries(answers)) {
    const id = String(qid).slice(0, 80);
    if (!SAFE_KEY.test(id) || (allow && !allow.has(id))) continue;
    out[id] = String(val ?? '').slice(0, 1000);
    if (++n >= MAX_QUESTIONS) break;
  }
  return out;
}

async function examHasAttempts(schoolId, examId, exam) {
  if (exam && exam.cbtLocked === true) return true;
  if (!exam || exam.cbtStatus !== 'published') return false;
  const snap = await db.ref(`cbtAttempts/${schoolId}`).once('value');
  let found = false;
  snap.forEach(studentNode => { if (studentNode.child(examId).exists()) { found = true; return true; } });
  if (found) await db.ref(`examinations/${schoolId}/${examId}`).update({ cbtLocked: true });
  return found;
}

function assertTeacherClass(teacher, classId) {
  if (!teacher.classes || !teacher.classes.includes(classId)) {
    throw new Error('You are not assigned to this class.');
  }
}

function assertTeacherSubject(teacher, subjectId) {
  const subjects = teacher.assignedSubjects || teacher.subjectIds || [];
  if (!subjects.includes(subjectId)) {
    throw new Error('You are not assigned to this subject.');
  }
}

function normalizeQuestions(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new Error('Add at least one examination question.');
  if (raw.length > MAX_QUESTIONS) throw new Error(`An examination cannot contain more than ${MAX_QUESTIONS} questions.`);

  return raw.map((q, index) => {
    const type = ALLOWED_TYPES.has(String(q.type || '').toLowerCase()) ? String(q.type).toLowerCase() : 'theory';
    const question = cleanText(q.question, 5000);
    const marks = Number(q.marks);
    if (!question) throw new Error(`Question ${index + 1} is empty.`);
    if (!Number.isFinite(marks) || marks <= 0 || marks > 100) throw new Error(`Question ${index + 1} has an invalid mark value.`);

    let options = [];
    if (type === 'objective') {
      options = Array.isArray(q.options)
        ? q.options.map(v => cleanText(v, 500)).filter(Boolean).slice(0, 10)
        : String(q.options || '').split(/\r?\n/).map(v => cleanText(v, 500)).filter(Boolean).slice(0, 10);
      if (options.length < 2) throw new Error(`Objective question ${index + 1} needs at least two options.`);
    }

    return {
      questionId: cleanText(q.questionId || makeId('Q'), 80),
      type,
      question,
      options,
      answer: cleanText(q.answer, 1000),
      marks,
      order: index + 1,
    };
  });
}

async function getAcademicNames(schoolId, data) {
  const [cls, subj, sess, term] = await Promise.all([
    db.ref(`classes/${schoolId}/${data.classId}`).once('value'),
    db.ref(`subjects/${schoolId}/${data.subjectId}`).once('value'),
    db.ref(`sessions/${schoolId}/${data.sessionId}`).once('value'),
    db.ref(`terms/${schoolId}/${data.termId}`).once('value'),
  ]);
  if (!cls.exists()) throw new Error('Selected class not found.');
  if (!subj.exists()) throw new Error('Selected subject not found.');
  if (!sess.exists()) throw new Error('Selected session not found.');
  if (!term.exists()) throw new Error('Selected term not found.');
  return {
    className: cls.val().name || data.classId,
    subjectName: subj.val().name || data.subjectId,
    sessionName: sess.val().name || data.sessionId,
    termName: term.val().name || data.termId,
  };
}

function publicMetadata(v, includeQuestions = false) {
  const out = { ...v };
  if (!includeQuestions) delete out.questions;
  return out;
}

async function createExamDraft(school, teacher, data) {
  requireFields(data, ['classId', 'subjectId', 'sessionId', 'termId', 'title', 'questions']);
  if (!teacher) throw new Error('Teacher session required.');
  assertTeacherClass(teacher, data.classId);
  assertTeacherSubject(teacher, data.subjectId);

  const names = await getAcademicNames(school.id, data);
  const questions = normalizeQuestions(data.questions);
  const totalMarks = questions.reduce((sum, q) => sum + q.marks, 0);
  const now = Date.now();
  const examId = makeId('EXAM');

  const record = {
    examId,
    schoolId: school.id,
    teacherId: teacher.id,
    teacherName: teacher.fullName || teacher.name || teacher.id,
    classId: data.classId,
    className: names.className,
    subjectId: data.subjectId,
    subjectName: names.subjectName,
    sessionId: data.sessionId,
    sessionName: names.sessionName,
    termId: data.termId,
    termName: names.termName,
    title: cleanText(data.title, 200),
    durationMinutes: Math.max(1, Math.min(600, Number(data.durationMinutes) || 60)),
    instructions: cleanText(data.instructions, 3000),
    totalMarks,
    questionCount: questions.length,
    questions,
    status: 'draft',
    rejectionReason: null,
    createdAt: now,
    updatedAt: now,
    submittedAt: null,
    approvedAt: null,
    approvedBy: null,
  };

  await db.ref(`examinations/${school.id}/${examId}`).set(record);
  await logAudit(school.id, 'Examination draft created', `${record.title} · ${record.className} · ${record.subjectName}`, teacher.fullName || teacher.id);
  return { success: true, examination: publicMetadata(record, true) };
}

async function updateExamDraft(school, teacher, data) {
  requireFields(data, ['examId', 'title', 'questions']);
  if (!teacher) throw new Error('Teacher session required.');

  const ref = db.ref(`examinations/${school.id}/${data.examId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  const existing = snap.val();
  if (existing.teacherId !== teacher.id) throw new Error('You can only edit examinations you created.');
  if (!['draft', 'rejected'].includes(existing.status)) throw new Error('This examination is locked after submission.');
  assertTeacherClass(teacher, existing.classId);
  assertTeacherSubject(teacher, existing.subjectId);

  const questions = normalizeQuestions(data.questions);
  const totalMarks = questions.reduce((sum, q) => sum + q.marks, 0);
  const updates = {
    title: cleanText(data.title, 200),
    durationMinutes: Math.max(1, Math.min(600, Number(data.durationMinutes) || existing.durationMinutes || 60)),
    instructions: cleanText(data.instructions, 3000),
    totalMarks,
    questionCount: questions.length,
    questions,
    updatedAt: Date.now(),
    rejectionReason: existing.status === 'rejected' ? null : existing.rejectionReason || null,
  };
  await ref.update(updates);
  await logAudit(school.id, 'Examination draft updated', `${existing.title} → ${updates.title}`, teacher.fullName || teacher.id);
  return { success: true, examination: publicMetadata({ ...existing, ...updates }, true) };
}

async function submitExam(school, teacher, data) {
  requireFields(data, ['examId']);
  if (!teacher) throw new Error('Teacher session required.');
  const ref = db.ref(`examinations/${school.id}/${data.examId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  const existing = snap.val();
  if (existing.teacherId !== teacher.id) throw new Error('You can only submit your own examination.');
  if (!['draft', 'rejected'].includes(existing.status)) throw new Error('This examination has already been submitted.');
  if (!existing.questions || !existing.questions.length) throw new Error('Add questions before submitting.');

  const now = Date.now();
  await ref.update({ status: 'submitted', submittedAt: now, updatedAt: now, rejectionReason: null });
  await logAudit(school.id, 'Examination submitted for review', `${existing.title} · ${existing.className} · ${existing.subjectName}`, teacher.fullName || teacher.id);
  return { success: true, status: 'submitted', message: 'Examination submitted to the school admin for review.' };
}

async function listTeacherExaminations(school, teacher, data = {}) {
  if (!teacher) throw new Error('Teacher session required.');
  const snap = await db.ref(`examinations/${school.id}`).once('value');
  const list = [];
  if (snap.exists()) snap.forEach(c => {
    const v = c.val();
    if (v && v.teacherId === teacher.id) list.push(publicMetadata({ examId: c.key, ...v }, false));
  });
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { success: true, examinations: list };
}

async function getTeacherExamination(school, teacher, data) {
  requireFields(data, ['examId']);
  if (!teacher) throw new Error('Teacher session required.');
  const snap = await db.ref(`examinations/${school.id}/${data.examId}`).once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  const v = snap.val();
  if (v.teacherId !== teacher.id) throw new Error('Examination access denied.');
  // Questions are available to the author only while still drafting/correcting.
  return { success: true, examination: publicMetadata({ examId: snap.key, ...v }, ['draft', 'rejected'].includes(v.status) || v.cbtStatus === 'published') };
}

async function listExaminations(school, data = {}) {
  const snap = await db.ref(`examinations/${school.id}`).once('value');
  const list = [];
  if (snap.exists()) snap.forEach(c => {
    const v = c.val();
    if (!v) return;
    if (data.status && v.status !== data.status) return;
    if (data.sessionId && v.sessionId !== data.sessionId) return;
    if (data.termId && v.termId !== data.termId) return;
    if (data.classId && v.classId !== data.classId) return;
    list.push(publicMetadata({ examId: c.key, ...v }, false));
  });
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { success: true, examinations: list };
}

async function getExamination(school, data) {
  requireFields(data, ['examId']);
  const snap = await db.ref(`examinations/${school.id}/${data.examId}`).once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  return { success: true, examination: publicMetadata({ examId: snap.key, ...snap.val() }, true) };
}

async function adminUpdateExamination(school, data, actor) {
  requireFields(data, ['examId', 'title', 'questions']);
  const ref = db.ref(`examinations/${school.id}/${data.examId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  const existing = snap.val();
  if (existing.status === 'archived') throw new Error('Archived examination cannot be edited.');
  if (await examHasAttempts(school.id, data.examId, existing)) throw new Error('Students have already started this CBT, so the questions can no longer be edited. Archive it and publish a corrected paper instead.');

  const questions = normalizeQuestions(data.questions);
  const updates = {
    title: cleanText(data.title, 200),
    durationMinutes: Math.max(1, Math.min(600, Number(data.durationMinutes) || 60)),
    instructions: cleanText(data.instructions, 3000),
    totalMarks: questions.reduce((sum, q) => sum + q.marks, 0),
    questionCount: questions.length,
    questions,
    updatedAt: Date.now(),
    lastEditedBy: actor || 'admin',
  };
  await ref.update(updates);
  await logAudit(school.id, 'Examination edited by admin', `${existing.title} · ${data.examId}`, actor || 'admin');
  return { success: true, examination: publicMetadata({ ...existing, ...updates }, true) };
}

async function approveExamination(school, data, actor) {
  const actorName = actor && typeof actor === 'object' ? (actor.fullName || 'Office User') : (actor || 'admin');
  const actorMeta = actor && typeof actor === 'object' ? { office: actor.officeType, officeName: actor.officeName, actorName, actorRole: actor.officeType, officeAccountId: actor.officeId || null, entityId: String(data?.examId || '') } : {};
  requireFields(data, ['examId']);
  const ref = db.ref(`examinations/${school.id}/${data.examId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  const v = snap.val();
  if (!['submitted', 'rejected'].includes(v.status)) throw new Error('Only submitted examinations can be approved.');
  const now = Date.now();
  await ref.update({ status: 'approved', approvedAt: now, approvedBy: actorName, updatedAt: now, rejectionReason: null });
  await logAudit(school.id, 'Examination approved', `${v.title} · ${v.className} · ${v.subjectName}`, actorName, actorMeta);
  return { success: true, status: 'approved', message: 'Examination approved and ready for printing.' };
}

async function rejectExamination(school, data, actor) {
  const actorName = actor && typeof actor === 'object' ? (actor.fullName || 'Office User') : (actor || 'admin');
  const actorMeta = actor && typeof actor === 'object' ? { office: actor.officeType, officeName: actor.officeName, actorName, actorRole: actor.officeType, officeAccountId: actor.officeId || null, entityId: String(data?.examId || '') } : {};
  requireFields(data, ['examId', 'reason']);
  const ref = db.ref(`examinations/${school.id}/${data.examId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  const v = snap.val();
  if (!['submitted', 'approved'].includes(v.status)) throw new Error('This examination cannot be returned for correction from its current status.');
  if (await examHasAttempts(school.id, data.examId, v)) throw new Error('Students have already started this CBT, so it cannot be returned for correction. Archive it and publish a corrected paper instead.');
  const reason = cleanText(data.reason, 1000);
  if (!reason) throw new Error('Enter a correction reason.');
  await ref.update({ status: 'rejected', rejectionReason: reason, updatedAt: Date.now(), approvedAt: null, approvedBy: null });
  await logAudit(school.id, 'Examination returned for correction', `${v.title} · ${reason}`, actorName, actorMeta);
  return { success: true, status: 'rejected', message: 'Examination returned to the teacher for correction.' };
}

async function archiveExamination(school, data, actor) {
  requireFields(data, ['examId']);
  const ref = db.ref(`examinations/${school.id}/${data.examId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  await ref.update({ status: 'archived', updatedAt: Date.now(), archivedAt: Date.now(), archivedBy: actor || 'admin' });
  await logAudit(school.id, 'Examination archived', snap.val().title || data.examId, actor || 'admin');
  return { success: true, status: 'archived' };
}



// CBT publication and attempt engine. Answer keys remain server-side; student
// payloads are always built from a strict allow-list of question fields.
function cbtStudentQuestion(q) {
  return { questionId: q.questionId, type: q.type, question: q.question, options: q.options || [], marks: Number(q.marks || 0), order: q.order };
}

async function unpublishCbt(school, data, actor) {
  requireFields(data, ['examId']);
  const ref = db.ref(`examinations/${school.id}/${data.examId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  const exam = snap.val();
  if (exam.cbtStatus !== 'published' || exam.cbt?.enabled !== true) {
    throw new Error('This CBT is not currently published.');
  }

  // Do not interrupt students or invalidate attempts. Unpublishing is allowed
  // only before the first student starts; existing attempts remain immutable.
  const attemptsSnap = await db.ref(`cbtAttempts/${school.id}`).once('value');
  let hasAttempts = false;
  attemptsSnap.forEach(studentNode => {
    if (studentNode.child(data.examId).exists()) { hasAttempts = true; return true; }
  });
  if (hasAttempts || exam.cbtLocked === true) {
    throw new Error('Students have already started this CBT. It cannot be unpublished because doing so could interrupt their attempts. Allow the exam to finish, then archive it.');
  }

  const now = Date.now();
  const cbt = { ...(exam.cbt || {}), enabled: false, unpublishedAt: now, unpublishedBy: actor || 'admin' };
  await ref.update({ cbt, cbtStatus: 'unpublished', updatedAt: now });
  await logAudit(school.id, 'CBT unpublished', `${exam.title || 'CBT'} · ${exam.className || ''}`, actor || 'admin');
  return { success: true, status: 'unpublished', message: 'CBT unpublished. It is no longer available to students and can be published again before any student starts it.' };
}

async function publishCbt(school, data, actor) {
  requireFields(data, ['examId', 'durationMinutes', 'startAt', 'endAt', 'markingMode']);
  const ref = db.ref(`examinations/${school.id}/${data.examId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Examination not found.');
  const exam = snap.val();
  if (exam.status !== 'approved') throw new Error('Only an approved examination can be published as CBT.');
  const durationMinutes = Math.max(1, Math.min(600, Number(data.durationMinutes) || 30));
  const startAt = Number(data.startAt), endAt = Number(data.endAt);
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) throw new Error('Choose a valid CBT start and end time.');
  const markingMode = ['automatic', 'manual', 'hybrid'].includes(data.markingMode) ? data.markingMode : 'automatic';
  if (await examHasAttempts(school.id, data.examId, exam)) {
    // Once students have started, the rules of the exam are fixed. The only
    // permitted change is giving everyone more time before the window closes.
    const prev = exam.cbt || {};
    if (!(endAt >= Number(prev.endAt))) throw new Error('Students have already started this CBT. Its settings are locked; you can only extend the closing time.');
    // Refuse (rather than silently ignore) any attempt to change other rules.
    const changed = [];
    if (Number(durationMinutes) !== Number(prev.durationMinutes)) changed.push('duration');
    if (startAt !== Number(prev.startAt)) changed.push('start time');
    if (markingMode !== prev.markingMode) changed.push('marking mode');
    if (data.passMark !== undefined && Math.max(0, Math.min(100, Number(data.passMark) || 50)) !== Number(prev.passMark)) changed.push('pass mark');
    if (data.maxAttempts !== undefined && Math.max(1, Math.min(5, Number(data.maxAttempts) || 1)) !== Number(prev.maxAttempts)) changed.push('attempt limit');
    if (data.shuffleQuestions !== undefined && (data.shuffleQuestions === true) !== (prev.shuffleQuestions === true)) changed.push('question shuffling');
    if (data.shuffleOptions !== undefined && (data.shuffleOptions === true) !== (prev.shuffleOptions === true)) changed.push('option shuffling');
    if (data.resultRelease !== undefined && data.resultRelease !== prev.resultRelease) changed.push('result release');
    if (changed.length) throw new Error(`Students have already started this CBT, so its settings are locked (${changed.join(', ')} cannot change). You can only extend the closing time.`);
    const extended = { ...prev, endAt, extendedAt: Date.now(), extendedBy: actor || 'admin' };
    await ref.update({ cbt: extended, updatedAt: Date.now() });
    await logAudit(school.id, 'CBT closing time extended', `${exam.title} · ${exam.className}`, actor || 'admin');
    return { success: true, cbt: extended, locked: true };
  }
  const config = {
    enabled: true, durationMinutes, startAt, endAt,
    passMark: Math.max(0, Math.min(100, Number(data.passMark) || 50)),
    markingMode,
    shuffleQuestions: data.shuffleQuestions === true,
    shuffleOptions: data.shuffleOptions === true,
    maxAttempts: Math.max(1, Math.min(5, Number(data.maxAttempts) || 1)),
    resultRelease: ['immediate', 'after_manual_marking', 'admin_release'].includes(data.resultRelease) ? data.resultRelease : 'after_manual_marking',
    publishedAt: Date.now(), publishedBy: actor || 'admin'
  };
  await ref.update({ cbt: config, cbtStatus: 'published', updatedAt: Date.now() });
  await logAudit(school.id, 'CBT published', `${exam.title} · ${exam.className}`, actor || 'admin');
  return { success: true, cbt: config };
}

async function listStudentCbts(schoolId, studentId, classId) {
  await sweepExpiredCbtAttempts(schoolId, { studentId });
  const snap = await db.ref(`examinations/${schoolId}`).once('value');
  const now = Date.now(), list = [];
  if (snap.exists()) snap.forEach(c => {
    const e = c.val() || {}, cfg = e.cbt || {};
    if (e.status !== 'approved' || e.cbtStatus !== 'published' || !cfg.enabled || e.classId !== classId) return;
    list.push({ examId: c.key, title: e.title, subjectName: e.subjectName, className: e.className, instructions: e.instructions || '', questionCount: e.questionCount || 0, totalMarks: e.totalMarks || 0, durationMinutes: cfg.durationMinutes, startAt: cfg.startAt, endAt: cfg.endAt, markingMode: cfg.markingMode, resultRelease: cfg.resultRelease, status: now < cfg.startAt ? 'scheduled' : (now > cfg.endAt ? 'closed' : 'available') });
  });
  const attemptsSnap = await db.ref(`cbtAttempts/${schoolId}/${studentId}`).once('value');
  const attempts = attemptsSnap.val() || {};
  return list.map(e => { const a = attempts[e.examId]; const showScore = a && ['marked', 'marked_pending_release'].includes(a.status) && (e.resultRelease === 'immediate' || a.resultReleased === true); return { ...e, attempt: a ? { attemptId: a.attemptId, status: a.status, score: showScore ? a.score : null, submittedAt: a.submittedAt, attemptNumber: a.attemptNumber } : null }; });
}

async function getStudentCbtReview(schoolId, studentId, classId, examId) {
  if (!examId) throw new Error('Examination ID is required.');
  const [examSnap, attemptSnap] = await Promise.all([
    db.ref(`examinations/${schoolId}/${examId}`).once('value'),
    db.ref(`cbtAttempts/${schoolId}/${studentId}/${examId}`).once('value'),
  ]);
  if (!examSnap.exists() || !attemptSnap.exists()) throw new Error('Examination review not found.');
  const exam = examSnap.val() || {}, attempt = attemptSnap.val() || {};
  if (exam.classId !== classId || exam.cbtStatus !== 'published' || !exam.cbt?.enabled) throw new Error('This examination does not belong to your class.');
  if (attempt.studentId !== studentId || attempt.status !== 'marked' || attempt.resultReleased !== true) {
    throw new Error('Your examination review is not available yet. Results must be marked and released by the school.');
  }
  const marks = attempt.manualMarks || {};
  const questions = (Array.isArray(exam.questions) ? exam.questions : []).map((q, index) => {
    const response = String((attempt.answers || {})[q.questionId] ?? '');
    const key = String(q.answer || '').trim();
    const isAutoMarked = q.type === 'objective' && !!key && exam.cbt.markingMode !== 'manual';
    let correct = null, score = null, max = Number(q.marks || 0), comment = '';
    if (isAutoMarked) {
      correct = isObjectiveCorrect(q, response);
      score = correct ? max : 0;
    } else if (marks[q.questionId]) {
      score = Number(marks[q.questionId].score || 0);
      max = Number(marks[q.questionId].max ?? max);
      comment = String(marks[q.questionId].comment || '');
    }
    return {
      questionNumber: Number(q.order || index + 1), question: String(q.question || ''), type: q.type || 'theory',
      options: Array.isArray(q.options) ? q.options : [], studentAnswer: response,
      correctAnswer: key || null, score, maxScore: max, correct, comment,
      marking: isAutoMarked ? 'automatic' : (marks[q.questionId] ? 'teacher' : 'not_applicable'),
    };
  });
  return {
    success: true,
    review: {
      examId, title: exam.title || 'CBT Examination', subjectName: exam.subjectName || '',
      className: exam.className || '', sessionName: exam.sessionName || '', termName: exam.termName || '',
      attemptNumber: attempt.attemptNumber || 1, submittedAt: attempt.submittedAt || null,
      markedAt: attempt.markedAt || null, score: Number(attempt.score || 0), maxScore: Number(attempt.maxScore || exam.totalMarks || 0),
      percentage: Number(attempt.percentage || 0), passed: attempt.passed === true,
      timedOut: attempt.timedOut === true, markerName: attempt.markerName || '', questions,
    }
  };
}

async function startStudentCbt(schoolId, studentId, classId, examId) {
  const examRef = db.ref(`examinations/${schoolId}/${examId}`);
  const examSnap = await examRef.once('value');
  if (!examSnap.exists()) throw new Error('CBT examination not found.');
  const exam = examSnap.val(), cfg = exam.cbt || {}, now = Date.now();
  if (exam.status !== 'approved' || exam.cbtStatus !== 'published' || !cfg.enabled || exam.classId !== classId) throw new Error('This CBT is not available to your class.');
  if (now < Number(cfg.startAt)) throw new Error('This examination has not started yet.');
  if (now > Number(cfg.endAt)) throw new Error('The examination window has closed.');
  const ref = db.ref(`cbtAttempts/${schoolId}/${studentId}/${examId}`);
  const priorSnap = await ref.once('value');
  const prior = priorSnap.val();
  const maxAttempts = Number(cfg.maxAttempts || 1);
  if (prior && prior.status === 'in_progress' && now >= Number(prior.deadlineAt)) {
    await submitStudentCbt(schoolId, studentId, examId, {});
    throw new Error('Your examination time expired. Your saved answers have been submitted.');
  }
  // Keep a full copy of a finished attempt before a retake replaces the live
  // record. Keyed by attemptId, so repeating it is harmless.
  if (prior && ['submitted', 'marked', 'marked_pending_release'].includes(prior.status) && Number(prior.attemptNumber || 0) < maxAttempts && prior.attemptId) {
    await db.ref(`cbtAttemptArchive/${schoolId}/${studentId}/${examId}/${prior.attemptId}`).set({ ...prior, archivedAt: now });
  }
  const sourceQuestions = (exam.questions || []).map(cbtStudentQuestion);
  const shuffledQuestionIds = sourceQuestions.map(q => q.questionId);
  if (cfg.shuffleQuestions) shuffleInPlace(shuffledQuestionIds);
  const shuffledOptionLists = {};
  if (cfg.shuffleOptions) sourceQuestions.forEach(q => { shuffledOptionLists[q.questionId] = shuffleInPlace([...q.options]); });
  let blocked = null, created = false;
  const tx = await ref.transaction(current => {
    blocked = null; created = false;
    if (current && current.status === 'in_progress') {
      if (Number(current.deadlineAt) > now) return current;
      blocked = 'expired'; return;
    }
    const count = Number(current?.attemptNumber || 0);
    if (current && ['submitted', 'marking'].includes(current.status)) { blocked = 'pending'; return; }
    if (count >= maxAttempts) { blocked = 'max'; return; }
    const history = Array.isArray(current?.attemptHistory) ? current.attemptHistory.slice(-9) : [];
    if (current && ['marked', 'marked_pending_release'].includes(current.status)) history.push({ attemptId: current.attemptId, attemptNumber: count, status: current.status, score: current.score ?? null, submittedAt: current.submittedAt || null });
    const deadlineAt = Math.min(now + Number(cfg.durationMinutes) * 60000, Number(cfg.endAt));
    created = true;
    return { examId, studentId, attemptId: makeId('ATT'), attemptNumber: count + 1, attemptHistory: history, status: 'in_progress', startedAt: now, deadlineAt, questionOrder: shuffledQuestionIds, optionOrder: shuffledOptionLists, answers: {}, updatedAt: now };
  });
  if (!tx.committed) {
    if (blocked === 'pending') throw new Error('Your previous attempt is still awaiting marking. You can start another attempt once it has been marked.');
    if (blocked === 'expired') throw new Error('Your previous attempt has just expired. Refresh the page.');
    throw new Error('No attempts remaining for this examination.');
  }
  const attempt = tx.snapshot.val();
  if (!attempt) throw new Error('No attempts remaining for this examination.');
  if (attempt.status !== 'in_progress') throw new Error('This examination has already been submitted.');
  // First attempt freezes the paper and its settings.
  if (created && exam.cbtLocked !== true) await examRef.update({ cbtLocked: true, cbtFirstAttemptAt: now });
  const questionMap = new Map(sourceQuestions.map(q => [q.questionId, q]));
  const order = Array.isArray(attempt.questionOrder) ? attempt.questionOrder : sourceQuestions.map(q => q.questionId);
  const questions = order.map(id => questionMap.get(id)).filter(Boolean).map(q => ({
    ...q,
    options: Array.isArray(attempt.optionOrder?.[q.questionId]) ? attempt.optionOrder[q.questionId] : q.options,
  }));
  return { exam: { examId, title: exam.title, subjectName: exam.subjectName, instructions: exam.instructions || '', totalMarks: exam.totalMarks, questions }, attempt: { attemptId: attempt.attemptId, answers: attempt.answers || {}, startedAt: attempt.startedAt, deadlineAt: attempt.deadlineAt, serverNow: now } };
}

async function saveStudentCbtAnswers(schoolId, studentId, examId, answers) {
  const ref = db.ref(`cbtAttempts/${schoolId}/${studentId}/${examId}`);
  const tx = await ref.transaction(current => {
    if (!current || current.status !== 'in_progress' || Date.now() >= Number(current.deadlineAt)) return;
    const safe = sanitizeAnswers(answers, current.questionOrder);
    return { ...current, answers: { ...(current.answers || {}), ...safe }, updatedAt: Date.now() };
  });
  if (!tx.committed) throw new Error('The examination time has expired or the attempt is no longer active.');
  return { saved: true, updatedAt: tx.snapshot.val().updatedAt };
}

async function submitStudentCbt(schoolId, studentId, examId, answers = {}) {
  const examSnap = await db.ref(`examinations/${schoolId}/${examId}`).once('value');
  if (!examSnap.exists()) throw new Error('Examination not found.');
  const exam = examSnap.val(), cfg = exam.cbt || {}, ref = db.ref(`cbtAttempts/${schoolId}/${studentId}/${examId}`);
  const now = Date.now();
  let outcome = null;
  const tx = await ref.transaction(current => {
    if (!current || current.status !== 'in_progress') return;
    const timedOut = now >= Number(current.deadlineAt);
    // The deadline is enforced here, not only in the browser: payload answers
    // sent after the grace window are ignored; only autosaved answers count.
    const lateIgnored = now > Number(current.deadlineAt) + CBT_SUBMIT_GRACE_MS;
    const safeAnswers = lateIgnored ? {} : sanitizeAnswers(answers, current.questionOrder);
    const merged = { ...(current.answers || {}), ...safeAnswers };
    const autoQuestions = (exam.questions || []).filter(q => q.type === 'objective' && q.answer);
    let autoScore = 0, autoMax = 0;
    for (const q of autoQuestions) {
      autoMax += Number(q.marks || 0);
      if (isObjectiveCorrect(q, merged[q.questionId])) autoScore += Number(q.marks || 0);
    }
    const allAuto = autoQuestions.length === (exam.questions || []).filter(q => q.type === 'objective').length && (exam.questions || []).every(q => q.type === 'objective');
    const finalAutomatic = cfg.markingMode !== 'manual' && allAuto;
    const releaseNow = finalAutomatic && cfg.resultRelease !== 'admin_release';
    const status = finalAutomatic ? (releaseNow ? 'marked' : 'marked_pending_release') : 'submitted';
    const percentage = autoMax > 0 ? (autoScore / autoMax) * 100 : 0;
    outcome = { status, autoScore, autoMax, timedOut, allAuto, passMark: cfg.passMark || 50, passed: finalAutomatic ? percentage >= Number(cfg.passMark || 50) : null, percentage: finalAutomatic ? Number(percentage.toFixed(2)) : null };
    return { ...current, answers: merged, status, submittedAt: now, timedOut, lateAnswersIgnored: lateIgnored && Object.keys(sanitizeAnswers(answers, current.questionOrder)).length > 0, autoScore, autoMax, score: finalAutomatic ? autoScore : null, markingStatus: finalAutomatic ? 'auto_marked' : 'pending_teacher', resultReleased: releaseNow, updatedAt: now };
  });
  if (!tx.committed) {
    const existing = tx.snapshot.val();
    if (existing && ['submitted', 'marked', 'marked_pending_release'].includes(existing.status)) return { alreadySubmitted: true, status: existing.status, score: existing.resultReleased === true ? (existing.score ?? null) : null };
    throw new Error('This examination is no longer active.');
  }
  return { submitted: true, ...outcome, score: outcome.status === 'marked' ? outcome.autoScore : null };
}

// Auto-submits attempts whose deadline has passed but whose student never
// came back (closed the app, lost power). Runs lazily whenever a teacher,
// admin or the student themself loads CBT data, so expired scripts always
// reach the marking queue. Uses only answers that were autosaved.
async function sweepExpiredCbtAttempts(schoolId, { studentId = null, limit = CBT_SWEEP_LIMIT } = {}) {
  const now = Date.now(), targets = [];
  const snap = await db.ref(`cbtAttempts/${schoolId}${studentId ? `/${studentId}` : ''}`).once('value');
  const consider = (sid, examNode) => {
    const a = examNode.val() || {};
    if (a.status === 'in_progress' && now > Number(a.deadlineAt) + CBT_SWEEP_GRACE_MS && targets.length < limit) targets.push({ sid, examId: examNode.key });
  };
  snap.forEach(node => { if (studentId) consider(studentId, node); else node.forEach(ex => { consider(node.key, ex); }); });
  let submitted = 0;
  for (const t of targets) {
    try { await submitStudentCbt(schoolId, t.sid, t.examId, {}); submitted++; } catch (_) { /* exam removed or already handled */ }
  }
  return submitted;
}


// Teacher marking centre. Only the teacher who authored the approved paper
// may mark its submissions; all scores are validated against server-side marks.
async function listTeacherCbtMarkingQueue(school, teacher) {
  if (!teacher) throw new Error('Teacher session required.');
  await sweepExpiredCbtAttempts(school.id);
  const [examsSnap, attemptsSnap, studentsSnap] = await Promise.all([
    db.ref(`examinations/${school.id}`).once('value'),
    db.ref(`cbtAttempts/${school.id}`).once('value'),
    db.ref(`schoolStudents/${school.id}`).once('value'),
  ]);
  const exams = {};
  examsSnap.forEach(c => {
    const e = c.val() || {};
    if (e.teacherId === teacher.id && e.status === 'approved' && e.cbtStatus === 'published' && e.cbt?.enabled) exams[c.key] = { examId: c.key, ...e };
  });
  const students = studentsSnap.val() || {};
  const queue = [];
  attemptsSnap.forEach(studentNode => {
    const studentId = studentNode.key;
    const student = students[studentId] || {};
    studentNode.forEach(attemptNode => {
      const exam = exams[attemptNode.key];
      const a = attemptNode.val() || {};
      if (!exam || !['submitted', 'marking'].includes(a.status) || a.markingStatus === 'marked') return;
      queue.push({
        examId: exam.examId, title: exam.title, subjectName: exam.subjectName,
        className: exam.className, markingMode: exam.cbt.markingMode,
        resultRelease: exam.cbt.resultRelease, totalMarks: exam.totalMarks,
        studentId, studentName: student.fullName || student.name || [student.firstName, student.lastName].filter(Boolean).join(' ') || studentId,
        submittedAt: a.submittedAt || null, timedOut: a.timedOut === true,
        autoScore: Number(a.autoScore || 0), autoMax: Number(a.autoMax || 0),
        answers: a.answers || {}, attemptNumber: a.attemptNumber || 1,
      });
    });
  });
  queue.sort((a,b)=>(a.submittedAt||0)-(b.submittedAt||0));
  return { success: true, submissions: queue };
}

async function markTeacherCbtAttempt(school, teacher, data) {
  requireFields(data, ['examId', 'studentId', 'marks']);
  if (!teacher) throw new Error('Teacher session required.');
  const examRef = db.ref(`examinations/${school.id}/${data.examId}`);
  const examSnap = await examRef.once('value');
  if (!examSnap.exists()) throw new Error('Examination not found.');
  const exam = examSnap.val();
  if (exam.teacherId !== teacher.id) throw new Error('Only the teacher who prepared this examination can mark its submissions.');
  if (exam.cbtStatus !== 'published' || !exam.cbt?.enabled) throw new Error('This CBT is not active for marking.');
  const mode = exam.cbt.markingMode;
  if (!['manual', 'hybrid', 'automatic'].includes(mode)) throw new Error('This examination does not require teacher marking.');
  const questions = Array.isArray(exam.questions) ? exam.questions : [];
  // Manual mode marks every question. Hybrid and automatic modes use the
  // answer key for objective questions and send theory/unkeyed items to teacher.
  const eligible = questions.filter(q => mode === 'manual' || q.type !== 'objective' || !String(q.answer || '').trim());
  const supplied = data.marks && typeof data.marks === 'object' ? data.marks : {};
  let manualScore = 0, manualMax = 0;
  const cleanMarks = {};
  for (const q of eligible) {
    const max = Number(q.marks || 0);
    manualMax += max;
    if (!Object.prototype.hasOwnProperty.call(supplied, q.questionId)) throw new Error(`Enter a mark for question ${q.order || ''} before submitting.`);
    const score = Number(supplied[q.questionId]);
    if (!Number.isFinite(score) || score < 0 || score > max) throw new Error(`Question ${q.order || ''} must be marked between 0 and ${max}.`);
    cleanMarks[q.questionId] = { score, max, comment: cleanText(data.comments?.[q.questionId] || '', 500) };
    manualScore += score;
  }
  const ref = db.ref(`cbtAttempts/${school.id}/${data.studentId}/${data.examId}`);
  const now = Date.now();
  let finalRecord = null;
  const tx = await ref.transaction(current => {
    if (!current || !['submitted', 'marking'].includes(current.status) || current.markingStatus === 'marked') return;
    const autoScore = mode === 'manual' ? 0 : Number(current.autoScore || 0);
    const autoMax = mode === 'manual' ? 0 : Number(current.autoMax || 0);
    const score = autoScore + manualScore;
    const maxScore = autoMax + manualMax;
    const percentage = maxScore ? Number((score / maxScore * 100).toFixed(2)) : 0;
    const awaitingRelease = exam.cbt.resultRelease === 'admin_release';
    finalRecord = { score, maxScore, percentage, passed: percentage >= Number(exam.cbt.passMark || 50), awaitingRelease };
    return {
      ...current, status: awaitingRelease ? 'marked_pending_release' : 'marked',
      markingStatus: 'marked', manualMarks: cleanMarks, manualScore, manualMax,
      score, maxScore, percentage, passed: finalRecord.passed,
      markedAt: now, markedBy: teacher.id, markerName: teacher.fullName || teacher.name || teacher.id,
      resultReleased: !awaitingRelease, updatedAt: now,
    };
  });
  if (!tx.committed) throw new Error('This submission has already been marked or is no longer awaiting marking. Refresh the queue.');
  await logAudit(school.id, 'CBT submission marked', `${exam.title} · ${data.studentId} · ${finalRecord.score}/${finalRecord.maxScore}`, teacher.fullName || teacher.id);
  return { success: true, ...finalRecord, status: tx.snapshot.val().status };
}


// School-admin CBT control centre. This deliberately returns operational
// summaries only; student answers and answer keys are not exposed here.
async function getAdminCbtDashboard(school) {
  await sweepExpiredCbtAttempts(school.id);
  const [examsSnap, attemptsSnap, studentsSnap] = await Promise.all([
    db.ref(`examinations/${school.id}`).once('value'),
    db.ref(`cbtAttempts/${school.id}`).once('value'),
    db.ref(`schoolStudents/${school.id}`).once('value'),
  ]);
  const students = studentsSnap.val() || {};
  const attemptsByExam = {};
  attemptsSnap.forEach(studentNode => {
    const studentId = studentNode.key;
    const student = students[studentId] || {};
    studentNode.forEach(attemptNode => {
      const a = attemptNode.val() || {};
      const examId = attemptNode.key;
      if (!attemptsByExam[examId]) attemptsByExam[examId] = [];
      attemptsByExam[examId].push({
        studentId,
        studentName: student.fullName || student.name || [student.firstName, student.lastName].filter(Boolean).join(' ') || studentId,
        status: a.status || 'unknown',
        submittedAt: a.submittedAt || null,
        markedAt: a.markedAt || null,
        score: Number.isFinite(Number(a.score)) ? Number(a.score) : null,
        maxScore: Number.isFinite(Number(a.maxScore)) ? Number(a.maxScore) : null,
        resultReleased: a.resultReleased === true,
        timedOut: a.timedOut === true,
      });
    });
  });
  const examinations = [];
  examsSnap.forEach(c => {
    const e = c.val() || {};
    if (e.cbtStatus !== 'published' || !e.cbt?.enabled) return;
    const attempts = attemptsByExam[c.key] || [];
    const counts = { total: attempts.length, inProgress: 0, submitted: 0, awaitingMarking: 0, marked: 0, awaitingRelease: 0, released: 0 };
    attempts.forEach(a => {
      if (a.status === 'in_progress') counts.inProgress++;
      if (['submitted', 'marking'].includes(a.status)) { counts.submitted++; counts.awaitingMarking++; }
      if (a.status === 'marked_pending_release') { counts.marked++; counts.awaitingRelease++; }
      if (a.status === 'marked') { counts.marked++; if (a.resultReleased) counts.released++; }
    });
    examinations.push({
      examId: c.key, title: e.title || 'CBT Examination', className: e.className || e.classId,
      subjectName: e.subjectName || e.subjectId, teacherName: e.teacherName || e.teacherId,
      sessionName: e.sessionName || '', termName: e.termName || '', totalMarks: e.totalMarks || 0,
      cbt: { durationMinutes: e.cbt.durationMinutes, startAt: e.cbt.startAt, endAt: e.cbt.endAt, resultRelease: e.cbt.resultRelease, markingMode: e.cbt.markingMode },
      counts, attempts: attempts.sort((a,b) => (b.submittedAt || 0) - (a.submittedAt || 0)),
    });
  });
  examinations.sort((a,b) => (b.cbt.startAt || 0) - (a.cbt.startAt || 0));
  return { success: true, examinations };
}

async function adminReleaseCbtResults(school, data, actor) {
  requireFields(data, ['examId']);
  const examSnap = await db.ref(`examinations/${school.id}/${data.examId}`).once('value');
  if (!examSnap.exists()) throw new Error('CBT examination not found.');
  const exam = examSnap.val();
  if (exam.cbtStatus !== 'published' || !exam.cbt?.enabled) throw new Error('This CBT is not published.');
  if (exam.cbt.resultRelease !== 'admin_release') throw new Error('This examination is not configured for administrator-controlled result release.');
  const attemptsRoot = db.ref(`cbtAttempts/${school.id}`);
  const snap = await attemptsRoot.once('value');
  let released = 0;
  const targets = [];
  snap.forEach(studentNode => {
    if (data.studentId && studentNode.key !== data.studentId) return;
    const attempt = studentNode.child(data.examId);
    if (attempt.exists() && attempt.val()?.status === 'marked_pending_release') targets.push({ studentId: studentNode.key, ref: attemptsRoot.child(`${studentNode.key}/${data.examId}`) });
  });
  for (const target of targets) {
    const tx = await target.ref.transaction(current => {
      if (!current || current.status !== 'marked_pending_release') return;
      return { ...current, status: 'marked', resultReleased: true, releasedAt: Date.now(), releasedBy: actor || 'admin', updatedAt: Date.now() };
    });
    if (tx.committed) released++;
  }
  if (released) await logAudit(school.id, 'CBT results released', `${exam.title} · ${released} student result(s)`, actor || 'admin');
  return { success: true, released, message: released ? `${released} result(s) released to students.` : 'There are no marked results awaiting release.' };
}

module.exports = {
  createExamDraft,
  updateExamDraft,
  submitExam,
  listTeacherExaminations,
  getTeacherExamination,
  listExaminations,
  getExamination,
  adminUpdateExamination,
  approveExamination,
  rejectExamination,
  archiveExamination,
  publishCbt, unpublishCbt, listStudentCbts, getStudentCbtReview, startStudentCbt, saveStudentCbtAnswers, submitStudentCbt,
  listTeacherCbtMarkingQueue, markTeacherCbtAttempt,
  getAdminCbtDashboard, adminReleaseCbtResults,
  sweepExpiredCbtAttempts,
  _test: { shuffleInPlace, optionIndexOf, isObjectiveCorrect, sanitizeAnswers },
};
