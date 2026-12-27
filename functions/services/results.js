'use strict';

/**
 * Results Service
 *
 * processResults  — Takes raw scores from teachers, computes totals,
 *                   averages, positions, and saves processed results.
 *
 * publishResults  — Marks processed results as published so students
 *                   can unlock them with scratch pins.
 */

const { db }               = require('../utils/firebase');
const { schoolEnrollmentSnap } = require('./schoolEnrollments');   // verified per-school read; falls back to the full read unless proven safe
const crypto               = require('crypto');
const { requireFields }    = require('../utils/validators');
const { logAudit }         = require('./audit');
const attendanceService    = require('./attendance');

// ── GRADING HELPER ────────────────────────────────────────────────────────────

function generateVerificationCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = n => {
    const bytes = crypto.randomBytes(n);
    return Array.from(bytes, b => chars[b % chars.length]).join('');
  };
  return `SC-${part(4)}-${part(4)}-${part(4)}`;
}

// Nigerian secondary-school default grading scale. Schools may still
// override these bands in their own Grading Settings.
const DEFAULT_BANDS = [
  { min: 75, max: 100, grade: 'A1', remark: 'Excellent' },
  { min: 70, max: 74, grade: 'B2', remark: 'Very Good' },
  { min: 65, max: 69, grade: 'B3', remark: 'Good' },
  { min: 60, max: 64, grade: 'C4', remark: 'Credit' },
  { min: 55, max: 59, grade: 'C5', remark: 'Credit' },
  { min: 50, max: 54, grade: 'C6', remark: 'Credit' },
  { min: 45, max: 49, grade: 'D7', remark: 'Pass' },
  { min: 40, max: 44, grade: 'E8', remark: 'Pass' },
  { min: 0, max: 39, grade: 'F9', remark: 'Fail' },
];

function getGrade(score, bands = []) {
  const activeBands = (bands && bands.length > 0) ? bands : DEFAULT_BANDS;
  for (const b of activeBands) {
    if (score >= b.min && Math.floor(score) <= b.max) return { grade: b.grade, remark: b.remark };
  }
  return { grade: 'F', remark: 'Fail' };
}

// ── PROCESS RESULTS ────────────────────────────────────────────────────────────

async function processResults(school, data, userEmail) {
  requireFields(data, ['sessionId', 'termId', 'classId']);

  const { sessionId, termId, classId } = data;
  const norm = v => String(v ?? '').trim();
  const selectedSession = norm(sessionId);
  const selectedTerm = norm(termId);
  const selectedClass = norm(classId);

  // Load grading configuration for this school.
  const [gradingSnap, subjectsSnap, classSnap] = await Promise.all([
    db.ref(`gradingConfig/${school.id}`).once('value'),
    db.ref(`subjects/${school.id}`).once('value'),
    db.ref(`classes/${school.id}/${classId}`).once('value')
  ]);
  const resultDisplay = ['position','grade','both','neither'].includes(classSnap.val()?.resultDisplay) ? classSnap.val().resultDisplay : 'both';
  const grading = gradingSnap.exists() ? gradingSnap.val() : {};
  const subjectCatalog = subjectsSnap.exists() ? (subjectsSnap.val() || {}) : {};
  const bands = grading.bands || [];

  // Raw score submissions are the authoritative input to the processing engine.
  // Do not depend on a separate enrollment index to discover the students: older
  // schools may have valid raw submissions whose enrollment record is missing or
  // uses a legacy status value. The teacher could only submit scores for students
  // returned by the teacher roster, so the submitted raw rows are the safest
  // source for this processing operation.
  const rawSnap = await db.ref(`rawResults/${school.id}`).once('value');
  if (!rawSnap.exists()) {
    throw new Error('No raw results have been submitted yet.');
  }

  const same = (a,b) => norm(a).toLowerCase() === norm(b).toLowerCase();
  const allRaw = [];
  rawSnap.forEach(c => {
    const v = c.val() || {};
    // Accept current fields plus legacy aliases so older teacher submissions are
    // not invisible to the processing engine. Values are compared case-insensitively
    // after trimming because IDs can come from older/manual forms in mixed case.
    const rawClass = v.classId ?? v.classID ?? v.class ?? v.className;
    const rawSession = v.sessionId ?? v.sessionID ?? v.session;
    const rawTerm = v.termId ?? v.termID ?? v.term;
    if (
      same(rawClass, selectedClass) &&
      same(rawSession, selectedSession) &&
      same(rawTerm, selectedTerm) &&
      v.studentId
    ) {
      allRaw.push({ key: c.key, ...v, classId: rawClass, sessionId: rawSession, termId: rawTerm });
    }
  });

  if (!allRaw.length) {
    throw new Error(
      'No submitted scores were found for the selected class, session and term. ' +
      'Check that teachers have final-submitted scores for this exact selection.'
    );
  }

  // Load student profiles from the IDs actually present in the submitted scores.
  const studentIds = [...new Set(allRaw.map(r => String(r.studentId)))];
  const studentProfiles = {};
  await Promise.all(studentIds.map(async id => {
    const snap = await db.ref(`students/${id}`).once('value');
    if (snap.exists()) studentProfiles[id] = require('../utils/sanitize').stripSecrets(snap.val());
  }));

  // One subject must contribute once. If legacy/duplicate raw rows exist for the
  // same student + subject, use the most recently submitted row instead of
  // counting the subject twice.
  const byStudent = {};
  for (const raw of allRaw) {
    const sid = String(raw.studentId);
    byStudent[sid] ||= {};
    const subjectKey = norm(raw.subjectId) || `__subject_${raw.key}`;
    const previous = byStudent[sid][subjectKey];
    if (!previous || Number(raw.submittedAt || 0) >= Number(previous.submittedAt || 0)) {
      byStudent[sid][subjectKey] = raw;
    }
  }

  const results = [];
  const processedRawKeys = new Set();

  for (const stuId of Object.keys(byStudent)) {
    const stuScores = Object.values(byStudent[stuId]);
    let totalScore = 0;
    let subjectCount = 0;
    const scoreDetails = {};

    for (const raw of stuScores) {
      const components = Array.isArray(raw.assessmentComponents) && raw.assessmentComponents.length
        ? raw.assessmentComponents
        : (Array.isArray(grading.assessmentComponents) && grading.assessmentComponents.length
            ? grading.assessmentComponents
            : [{ id: 'ca', name: 'CA', maxScore: Number(grading.caMax || 40) }]);

      const assessmentScores = {};
      let ca = 0;
      for (const component of components) {
        const n = Math.max(0, Number(raw.assessmentScores?.[component.id] ?? (component.id === 'ca' ? raw.caScore : 0)) || 0);
        const max = Number(component.maxScore);
        const safe = Number.isFinite(max) && max > 0 ? Math.min(n, max) : n;
        assessmentScores[component.id] = safe;
        ca += safe;
      }

      if (!raw.assessmentScores && !components.some(c => c.id === 'ca')) {
        ca = Math.max(0, Number(raw.caScore) || 0);
      }

      const exam = Math.max(0, Number(raw.examScore) || 0);
      const sub = Math.min(100, ca + exam);
      const { grade, remark } = getGrade(sub, bands);

      scoreDetails[raw.subjectId || raw.key] = {
        ca,
        exam,
        assessmentScores,
        assessmentComponents: components,
        total: sub,
        grade,
        remark,
        subjectName: subjectCatalog[raw.subjectId]?.name || '',
        creditUnit: subjectCatalog[raw.subjectId]?.creditUnit ?? null,
        rawKey: raw.key
      };
      totalScore += sub;
      subjectCount++;
      processedRawKeys.add(raw.key);
    }

    if (subjectCount > 0) {
      const average = Math.round((totalScore / subjectCount) * 10) / 10;
      results.push({
        stuId,
        student: studentProfiles[stuId] || {},
        totalScore,
        average,
        subjectCount,
        scoreDetails
      });
    }
  }

  if (!results.length) {
    throw new Error('Submitted score records were found, but none could be processed.');
  }

  // Attendance is an automatic end-of-term calculation. Keep the official
  // term register synchronized before the academic result draft is created,
  // so the result and attendance record always refer to the same term.
  try {
    await attendanceService.recomputeTermRegister(
      school.id, classId, null, sessionId, termId
    );
  } catch (attendanceError) {
    // A school may have no attendance records yet. That must not prevent
    // academic score processing; the result simply carries no attendance.
    console.warn('Automatic term attendance sync skipped:', attendanceError.message || attendanceError);
  }

  const attendanceByStudent = {};
  const termAssessmentByStudent = {};
  await Promise.all(results.map(async r => {
    try {
      const snap = await db.ref(`termRecords/${school.id}/${r.stuId}/${sessionId}/${termId}`).once('value');
      if (snap.exists()) {
        const termRecord = snap.val() || {};
        if (termRecord.attendance) attendanceByStudent[r.stuId] = termRecord.attendance;
        termAssessmentByStudent[r.stuId] = {
          affectiveDomain: termRecord.affectiveDomain || null,
          psychomotorDomain: termRecord.psychomotorDomain || null,
          conduct: termRecord.conduct || null,
          teacherRemark: termRecord.teacherRemark || null,
          assessmentStatus: termRecord.assessmentStatus || 'not_started',
          assessmentSubmittedByName: termRecord.assessmentSubmittedByName || null,
          assessmentSubmittedBy: termRecord.assessmentSubmittedBy || null,
          assessmentSubmittedAt: termRecord.assessmentSubmittedAt || null
        };
      }
    } catch (e) {
      console.warn('Could not load term assessment for', r.stuId, e.message || e);
    }
  }));

  // Assign positions, including ties.
  results.sort((a, b) => b.average - a.average);
  let pos = 1;
  for (let i = 0; i < results.length; i++) {
    if (i > 0 && results[i].average < results[i - 1].average) pos = i + 1;
    results[i].position = pos;
  }

  const classSize = results.length;
  const now = Date.now();
  const safePart = value => norm(value).replace(/[.#$\[\]\/]/g, '_');
  const batchUpdates = {};
  const processedResultKeys = new Set();

  // Reuse an existing draft from older releases when it already represents the
  // same student/class/session/term. This prevents a migration from creating
  // duplicate drafts alongside the new deterministic result ID.
  const existingResultsSnap = await db.ref(`processedResults/${school.id}`).once('value');
  const existingDrafts = {};
  if (existingResultsSnap.exists()) {
    existingResultsSnap.forEach(c => {
      const v = c.val() || {};
      if (v.status === 'draft' && same(v.classId, selectedClass) && same(v.sessionId, selectedSession) && same(v.termId, selectedTerm) && v.studentId) {
        existingDrafts[String(v.studentId)] = { key: c.key, value: v };
      }
    });
  }

  for (const r of results) {
    const { grade: overallGrade, remark: overallRemark } = getGrade(r.average, bands);

    // Deterministic result ID makes processing idempotent. Re-running the engine
    // updates the existing draft instead of creating another result for the same
    // student/term.
    const deterministicId = `RES_${safePart(sessionId)}_${safePart(termId)}_${safePart(classId)}_${safePart(r.stuId)}`;
    const legacyDraft = existingDrafts[String(r.stuId)];
    const resultId = legacyDraft?.key || deterministicId;
    const resultPath = `processedResults/${school.id}/${resultId}`;

    const existingSnap = legacyDraft ? null : await db.ref(resultPath).once('value');
    const existing = legacyDraft?.value || (existingSnap?.exists() ? existingSnap.val() : null);
    if (existing?.status === 'published') {
      // Published results are immutable through this processing operation.
      // Teachers' duplicate/correction submissions should be handled before
      // publication rather than silently changing a result students can already
      // verify.
      continue;
    }

    batchUpdates[resultPath] = {
      ...(existing || {}),
      studentId: r.stuId,
      studentName: r.student.name || r.stuId,
      schoolId: school.id,
      classId,
      sessionId,
      termId,
      total: r.totalScore,
      average: r.average,
      position: r.position,
      classSize,
      resultDisplay,
      subjectCount: r.subjectCount,
      overallGrade,
      overallRemark,
      scoreDetails: r.scoreDetails,
      attendance: attendanceByStudent[r.stuId] || null,
      termAssessment: termAssessmentByStudent[r.stuId] || null,
      status: 'draft',
      processedAt: now
    };
    processedResultKeys.add(resultPath);
  }

  if (!processedResultKeys.size) {
    throw new Error('All matching results have already been published. Nothing is available to process.');
  }

  // Mark every raw submission that participated in this processing run. This is
  // intentionally done after the processed result payloads are prepared so a
  // failed write cannot leave scores looking processed when no draft exists.
  for (const key of processedRawKeys) {
    batchUpdates[`rawResults/${school.id}/${key}/processed`] = true;
  }

  await db.ref().update(batchUpdates);

  const className = classSnap.exists() ? classSnap.val().name : classId;

  await logAudit(
    school.id,
    'Results processed',
    `${Object.keys(batchUpdates).filter(k => k.startsWith(`processedResults/${school.id}/`)).length} students · ${className}`,
    userEmail
  );

  const processedRows = results.filter(r => {
    const resultId = `RES_${safePart(sessionId)}_${safePart(termId)}_${safePart(classId)}_${safePart(r.stuId)}`;
    const deterministicPath = `processedResults/${school.id}/${resultId}`;
    const legacyPath = existingDrafts[String(r.stuId)]?.key
      ? `processedResults/${school.id}/${existingDrafts[String(r.stuId)].key}`
      : '';
    return processedResultKeys.has(deterministicPath) || (legacyPath && processedResultKeys.has(legacyPath));
  });

  return {
    success: true,
    processed: processedRows.length,
    classSize: results.length,
    className,
    preview: processedRows.map(r => ({
      studentName: r.student.name || r.stuId,
      total: r.totalScore,
      average: r.average,
      position: r.position,
      overallGrade: getGrade(r.average, bands).grade,
    })),
    message: `${processedRows.length} student result${processedRows.length === 1 ? '' : 's'} processed for ${className}.`
  };
}

// ── PUBLISH RESULTS ────────────────────────────────────────────────────────────

async function publishResults(school, data, userEmail) {
  requireFields(data, ['classId', 'sessionId', 'termId']);

  const { classId, sessionId, termId } = data;
  const norm = v => String(v ?? '').trim().toLowerCase();
  const selectedClass = norm(classId);
  const selectedSession = norm(sessionId);
  const selectedTerm = norm(termId);

  const [snap, currentPolicies] = await Promise.all([
    db.ref(`processedResults/${school.id}`).once('value'),
    require('./schoolPolicies').getPolicies(school.id),
  ]);
  if (!snap.exists()) {
    throw new Error('No processed results found. Run the result processing step first.');
  }

  const batchUpdates = {};
  const liveAssessmentJobs = [];
  const now = Date.now();
  let count = 0;

  snap.forEach(c => {
    const v = c.val();
    if (
      norm(v.classId)   === selectedClass &&
      norm(v.sessionId) === selectedSession &&
      norm(v.termId)    === selectedTerm &&
      v.status          === 'draft'
    ) {
      const resultKey = c.key;
      const existingCode = v.verificationCode;
      const verificationCode = existingCode || generateVerificationCode();

      batchUpdates[`processedResults/${school.id}/${resultKey}/status`] = 'published';
      // The assessment copied at processing time can be stale (teachers often submit
      // conduct/ratings after the admin has processed). Refresh it from the live term record.
      liveAssessmentJobs.push(
        readLiveAssessment(school.id, v.studentId, v.sessionId, v.termId).then(a => {
          if (a) batchUpdates[`processedResults/${school.id}/${resultKey}/termAssessment`] = a;
        })
      );
      batchUpdates[`processedResults/${school.id}/${resultKey}/publishedAt`] = now;
      // Freeze the PIN rule for this result. Later admin switch changes only
      // affect results published after that change.
      batchUpdates[`processedResults/${school.id}/${resultKey}/accessPolicy`] = {
        pinRequired: !!currentPolicies.resultPinRequired,
        capturedAt: now,
        version: 1,
      };
      batchUpdates[`processedResults/${school.id}/${resultKey}/verificationCode`] = verificationCode;
      batchUpdates[`verificationCodes/${verificationCode}`] = {
        verificationCode,
        schoolId: school.id,
        resultKey,
        studentId: v.studentId,
        studentName: v.studentName || v.studentId || '',
        schoolName: school.name || school.schoolName || '',
        sessionId: v.sessionId,
        termId: v.termId,
        classId: v.classId || null,
        total: v.total,
        average: v.average,
        overallGrade: v.overallGrade,
        resultDisplay: v.resultDisplay || 'both',
        position: v.position ?? null,
        classSize: v.classSize ?? null,
        source: 'school_result',
        issuedAt: v.verificationCode ? (v.verificationIssuedAt || now) : now
      };
      batchUpdates[`processedResults/${school.id}/${resultKey}/verificationIssuedAt`] =
        v.verificationIssuedAt || now;
      count++;
    }
  });

  if (count === 0) {
    throw new Error(
      'No draft results found for the selected class, session and term. ' +
      'Results may have already been published, or processing has not been run yet.'
    );
  }

  await Promise.all(liveAssessmentJobs).catch(e => console.warn('Live assessment refresh skipped:', e.message || e));
  await db.ref().update(batchUpdates);

  const classSnap = await db.ref(`classes/${school.id}/${classId}`).once('value');
  const className = classSnap.exists() ? classSnap.val().name : classId;

  await logAudit(school.id, 'Results published', `${count} results · ${className}`, userEmail);

  return {
    success:   true,
    published: count,
    className,
    message:   `${count} results published for ${className}. Students can now unlock results with scratch pins.`,
  };
}


/**
 * List raw score submissions for the school admin Results page.
 */
async function listRawResults(school, data = {}) {
  const snap = await db.ref(`rawResults/${school.id}`).once('value');
  const rows = [];
  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val() || {};
      // optional filters
      if (data.sessionId && v.sessionId !== data.sessionId) return;
      if (data.termId && v.termId !== data.termId) return;
      if (data.classId && v.classId !== data.classId) return;
      if (data.studentId && String(v.studentId || '') !== String(data.studentId)) return;
      if (data.subjectId && String(v.subjectId || '') !== String(data.subjectId)) return;
      if (data.pendingOnly && v.processed) return;
      rows.push({ key: c.key, ...v });
    });
  }
  rows.sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
  return { success: true, results: rows, count: rows.length };
}


const UNLOCK_LOOKUP_CONCURRENCY = 25;

/** Run fn over items with at most `limit` running at once. */
async function mapWithLimit(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

/**
 * Whether a published result has been unlocked with a scratch PIN.
 * Unlock is recorded on the result itself (unlocked: true) and/or under
 * studentResults/{studentId}/{sessionId}_{termId}.
 */
function resultPinRequired(v = {}, currentPolicies = {}) {
  if (v.accessPolicy && typeof v.accessPolicy.pinRequired === 'boolean') {
    return v.accessPolicy.pinRequired;
  }
  // Legacy records: preserve an explicit historical access marker. Records
  // with no marker use the current policy until individually republished.
  if (v.access === 'free') return false;
  if (v.access === 'pin') return true;
  return !!currentPolicies.resultPinRequired;
}

async function isPublishedResultUnlocked(schoolId, resultKey, v = {}) {
  const policies = await require('./schoolPolicies').getPolicies(schoolId);
  if (!resultPinRequired(v, policies)) return true;
  return v.access === 'pin' && Number(v.pinRedeemedAt || 0) > 0;
}

/** Strip score payload so locked results cannot be viewed or printed. */
function redactLockedResult(key, v) {
  return {
    key,
    studentId: v.studentId || '',
    studentName: v.studentName || '',
    classId: v.classId || '',
    sessionId: v.sessionId || '',
    termId: v.termId || '',
    status: v.status || 'published',
    publishedAt: v.publishedAt || null,
    locked: true,
    unlocked: false,
    // Explicitly omit scoreDetails, total, average, grades, position, etc.
    total: null,
    average: null,
    overallGrade: null,
    overallRemark: null,
    position: null,
    classSize: null,
    scoreDetails: null,
    verificationCode: null,
  };
}

/** List published results for the authenticated school's admin portal.
 * Each result's publication-time accessPolicy is authoritative. The current
 * school setting is used only as a compatibility fallback for legacy records
 * that predate publication-time policy snapshots.
 */
async function listPublishedResults(school, data = {}) {
  const [snap, policies] = await Promise.all([
    db.ref(`processedResults/${school.id}`).once('value'),
    require('./schoolPolicies').getPolicies(school.id),
  ]);
  const rows = [];
  if (snap.exists()) {
    snap.forEach((c) => {
      const v = c.val() || {};
      if (v.status !== 'published') return;
      if (data.classId && String(v.classId) !== String(data.classId)) return;
      if (data.sessionId && String(v.sessionId) !== String(data.sessionId)) return;
      if (data.termId && String(v.termId) !== String(data.termId)) return;
      if (data.studentId && String(v.studentId || '') !== String(data.studentId)) return;

      // Access is resolved from the policy snapshot stored on this result,
      // never from the school's current switch.
      const requiresPin = resultPinRequired(v, policies);
      const unlocked = !requiresPin || (v.access === 'pin' && Number(v.pinRedeemedAt || 0) > 0);
      rows.push(unlocked
        ? { key: c.key, ...v, locked: false, unlocked: true }
        : redactLockedResult(c.key, v));
    });
  }
  rows.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  return { success: true, results: rows, count: rows.length };
}

/**
 * School admin unlocks a published result with a result scratch PIN.
 * Same PIN rules as the student checker: validates PIN, consumes it,
 * writes studentResults unlock so the student can also view it, and
 * marks the processed result as unlocked.
 */
async function adminUnlockPublishedResult(school, data = {}, userEmail = null) {
  const adminEmail = String(
    (userEmail && typeof userEmail === 'object' ? userEmail.email : userEmail) || ''
  ).trim();
  const studentId = String(data.studentId || '').trim();
  const pinCode = String(data.pinCode || data.pin || '').trim();
  const resultKey = data.resultKey ? String(data.resultKey).trim() : '';

  if (!studentId) throw new Error('Student ID is required.');
  if (!pinCode) throw new Error('Please enter a valid scratch pin.');

  const pinsService = require('./pins');
  const redeemed = await pinsService.redeemResultPin({
    schoolId: school.id,
    studentId,
    pinCode,
    // Record who really did this: the school admin, not the student.
    unlockedBy: { role: 'admin', id: adminEmail || 'school-admin' },
  });

  try {
    await logAudit(
      school.id,
      'Result unlocked by admin',
      `Unlocked ${studentId} (${redeemed.sessionId}/${redeemed.termId}) with a scratch PIN`,
      adminEmail
    );
  } catch (e) { /* audit is best effort */ }

  // Prefer the result matched by the PIN; optionally verify resultKey.
  if (resultKey && redeemed.resultKey && String(redeemed.resultKey) !== resultKey) {
    throw new Error(
      'This pin does not match the selected result (session/term may differ).'
    );
  }

  const fullKey = redeemed.resultKey;
  const full = redeemed.result || {};
  return {
    success: true,
    unlocked: true,
    resultKey: fullKey,
    sessionId: redeemed.sessionId,
    termId: redeemed.termId,
    result: { key: fullKey, ...full, locked: false, unlocked: true },
    message: 'Result unlocked. The student can also view this result now.',
  };
}


/** Admin-side draft and raw score submission. Uses the exact rawResults schema
 * consumed by teacher submissions and the existing result processing engine. */
function adminRawDraftKey(data) {
  return [data.sessionId, data.termId, data.classId, data.armId || 'all', data.subjectId]
    .map(v => String(v || '').replace(/[.#$\[\]/]/g, '_')).join('_');
}

async function adminGetRawScoreDraft(school, data = {}) {
  requireFields(data, ['sessionId', 'termId', 'classId', 'subjectId']);
  const { sessionId, termId, classId, subjectId, armId = null } = data;
  const rawSnap = await db.ref(`rawResults/${school.id}`).once('value');
  const submittedRows = [];
  if (rawSnap.exists()) rawSnap.forEach(child => {
    const v = child.val() || {};
    if (String(v.sessionId) === String(sessionId) && String(v.termId) === String(termId) &&
        String(v.classId) === String(classId) && String(v.subjectId) === String(subjectId) &&
        String(v.armId || '') === String(armId || '')) {
      submittedRows.push({ key: child.key, ...v });
    }
  });
  if (submittedRows.length) return {
    success: true, submitted: true, count: submittedRows.length, hasDraft: false,
    scores: submittedRows.map(v => ({ studentId: String(v.studentId), studentName: v.studentName || v.studentId,
      assessmentScores: v.assessmentScores || {}, exam: v.examScore ?? v.exam ?? '' })),
    processed: submittedRows.some(v => v.processed === true)
  };
  const key = adminRawDraftKey(data);
  const snap = await db.ref(`adminScoreDrafts/${school.id}/${key}`).once('value');
  const draft = snap.exists() ? snap.val() : null;
  return { success: true, submitted: false, hasDraft: !!draft, scores: draft?.scores ? Object.values(draft.scores) : [], updatedAt: draft?.updatedAt || null };
}

async function adminSaveRawScoreDraft(school, data = {}, userEmail) {
  requireFields(data, ['sessionId', 'termId', 'classId', 'subjectId', 'scores']);
  if (!Array.isArray(data.scores) || !data.scores.length) throw new Error('Load students before saving a score draft.');
  const status = await adminGetRawScoreDraft(school, data);
  if (status.submitted) throw new Error('Scores have already been submitted for this selection.');
  const key = adminRawDraftKey(data);
  const scoreMap = {};
  for (const entry of data.scores) {
    if (!entry?.studentId) continue;
    scoreMap[String(entry.studentId)] = {
      studentId: String(entry.studentId),
      studentName: String(entry.studentName || entry.studentId),
      assessmentScores: entry.assessmentScores && typeof entry.assessmentScores === 'object' ? entry.assessmentScores : {},
      exam: entry.exam === '' || entry.exam === undefined ? null : entry.exam
    };
  }
  const payload = { schoolId: school.id, sessionId: String(data.sessionId), termId: String(data.termId),
    classId: String(data.classId), armId: data.armId || null, subjectId: String(data.subjectId),
    scores: scoreMap, updatedAt: Date.now(), updatedBy: userEmail || 'School Admin' };
  await db.ref(`adminScoreDrafts/${school.id}/${key}`).set(payload);
  await logAudit(school.id, 'Admin raw score draft saved', `${Object.keys(scoreMap).length} students · ${data.subjectId}`, userEmail || 'School Admin');
  return { success: true, studentCount: Object.keys(scoreMap).length, updatedAt: payload.updatedAt, message: 'Draft saved. You can continue later and submit when ready.' };
}

async function adminSubmitRawScores(school, data = {}, userEmail) {
  requireFields(data, ['sessionId', 'termId', 'classId', 'subjectId', 'scores']);
  if (!Array.isArray(data.scores) || !data.scores.length) throw new Error('Provide at least one student score entry.');
  const sessionId=String(data.sessionId), termId=String(data.termId), classId=String(data.classId), subjectId=String(data.subjectId), armId=data.armId || null;
  const [classSnap, sessionSnap, termSnap, subjectSnap, gradeSnap, enrollSnap] = await Promise.all([
    db.ref(`classes/${school.id}/${classId}`).once('value'), db.ref(`sessions/${school.id}/${sessionId}`).once('value'),
    db.ref(`terms/${school.id}/${termId}`).once('value'), db.ref(`subjects/${school.id}/${subjectId}`).once('value'),
    db.ref(`gradingConfig/${school.id}`).once('value'), schoolEnrollmentSnap(db, school.id)
  ]);
  if(!classSnap.exists())throw new Error('Class not found.');
  if(!sessionSnap.exists())throw new Error('Academic session not found.');
  if(!termSnap.exists())throw new Error('Term not found.');
  if(!subjectSnap.exists())throw new Error('Subject not found.');
  const grading=gradeSnap.exists()?gradeSnap.val()||{}:{};
  const components=Array.isArray(grading.assessmentComponents)&&grading.assessmentComponents.length?grading.assessmentComponents:[{id:'ca',name:'CA',maxScore:Number(grading.caMax||40)}];
  const examMax=Number(grading.examMax||60);
  const existing=await db.ref(`rawResults/${school.id}`).once('value');
  const existingByStudent = new Map();
  if(existing.exists()) existing.forEach(child=>{
    const v=child.val()||{};
    if(String(v.sessionId)===sessionId && String(v.termId)===termId && String(v.classId)===classId &&
       String(v.subjectId)===subjectId && String(v.armId||'')===String(armId||'')) {
      existingByStudent.set(String(v.studentId), { key: child.key, value: v });
    }
  });
  const now=Date.now(), updates={}, seen=new Set();
  for(const entry of data.scores){
    const studentId=String(entry?.studentId||'').trim();if(!studentId||seen.has(studentId))continue;seen.add(studentId);
    const enrollment=enrollSnap.child(studentId).child(school.id);
    if(!enrollment.exists())throw new Error(`Student ${studentId} is not enrolled in this school.`);
    const e=enrollment.val()||{};
    if(String(e.status||'').toLowerCase()!=='active'||String(e.classId||'')!==classId||(armId&&String(e.armId||'')!==String(armId)))throw new Error(`Student ${studentId} is not an active student in the selected class and arm.`);
    const incoming=entry.assessmentScores||{};const assessmentScores={};
    for(const component of components){const raw=incoming[component.id];const n=raw===''||raw===null||raw===undefined?0:Number(raw);if(!Number.isFinite(n)||n<0||n>Number(component.maxScore))throw new Error(`${component.name} score for ${entry.studentName||studentId} must be between 0 and ${component.maxScore}.`);assessmentScores[component.id]=n;}
    const examRaw=entry.exam;const examScore=examRaw===''||examRaw===null||examRaw===undefined?0:Number(examRaw);
    if(!Number.isFinite(examScore)||examScore<0||examScore>examMax)throw new Error(`Exam score for ${entry.studentName||studentId} must be between 0 and ${examMax}.`);
    const caScore=components.reduce((sum,c)=>sum+Number(assessmentScores[c.id]||0),0);
    const {grade,remark}=getGrade(caScore+examScore,grading.bands||[]);
    const studentSnap=await db.ref(`students/${studentId}`).once('value');
    const studentName=studentSnap.exists()?studentSnap.val()?.name||entry.studentName||studentId:entry.studentName||studentId;
    const prior = existingByStudent.get(studentId);
    const resultKey = prior?.key || `${sessionId}_${termId}_${classId}_${armId || 'all'}_${subjectId}_${studentId}`;
    const priorValue = prior?.value || {};
    const correction = !!prior;
    const correctionHistory = Array.isArray(priorValue.correctionHistory) ? priorValue.correctionHistory.slice() : [];
    if (correction) correctionHistory.push({ correctedAt: now, correctedBy: userEmail || 'School Admin',
      previousAssessmentScores: priorValue.assessmentScores || {}, previousExamScore: priorValue.examScore ?? null,
      newAssessmentScores: assessmentScores, newExamScore: examScore });
    updates[`rawResults/${school.id}/${resultKey}`]={...priorValue,schoolId:school.id,studentId,studentName,subjectId,classId,armId,
      teacherId:priorValue.teacherId||null,teacherName:priorValue.teacherName||'School Admin',
      submittedBy:priorValue.submittedBy||userEmail||'School Admin',submissionRole:priorValue.submissionRole||'school_admin',
      source:priorValue.source||'admin_bulk_score_entry', assessmentScores,assessmentComponents:components,
      caScore,examScore,total:caScore+examScore,grade,remark,sessionId,termId,
      processed:false, submittedAt:priorValue.submittedAt||now,
      ...(correction ? { correctedAt:now, correctedBy:userEmail||'School Admin', correctionHistory } : {})};
  }
  if(!seen.size)throw new Error('No valid student score entries were provided.');
  const draftKey=adminRawDraftKey(data);
  updates[`adminScoreDrafts/${school.id}/${draftKey}`]=null;
  await db.ref().update(updates);
  const corrected = [...seen].filter(id => existingByStudent.has(id)).length;
  await logAudit(school.id, corrected ? 'Admin raw scores corrected' : 'Admin raw scores submitted',
    `${seen.size} students · ${subjectId} · ${classId} · ${sessionId}/${termId} · ${corrected} corrected`,userEmail||'School Admin');
  return {success:true,submitted:seen.size,corrected,message:corrected
    ? `Saved scores for ${seen.size} student(s), including ${corrected} correction(s). Updated records are back in the Raw Results queue for reprocessing.`
    : `Submitted raw scores for ${seen.size} student(s). They are now waiting in Raw Results for processing.`};
}

/**
 * School Admin bulk manual publish.
 * Admin enters scores (and optional attendance/remarks) for students in a class.
 * Results are written as published processedResults — students still unlock with
 * a result scratch PIN. No platform publish pin / payment for the school.
 */
async function bulkManualPublishResults(school, data = {}, userEmail) {
  requireFields(data, ['sessionId', 'termId', 'classId']);
  const sessionId = String(data.sessionId).trim();
  const termId = String(data.termId).trim();
  const classId = String(data.classId).trim();
  const entries = Array.isArray(data.students) ? data.students : [];
  if (!entries.length) throw new Error('Add at least one student with scores before publishing.');

  const [classSnap, sessSnap, termSnap, gradeSnap, subjSnap, currentPolicies] = await Promise.all([
    db.ref(`classes/${school.id}/${classId}`).once('value'),
    db.ref(`sessions/${school.id}/${sessionId}`).once('value'),
    db.ref(`terms/${school.id}/${termId}`).once('value'),
    db.ref(`gradingConfig/${school.id}`).once('value'),
    db.ref(`subjects/${school.id}`).once('value'),
    require('./schoolPolicies').getPolicies(school.id),
  ]);
  if (!classSnap.exists()) throw new Error('Class not found.');
  const resultDisplay = ['position','grade','both','neither'].includes(classSnap.val()?.resultDisplay) ? classSnap.val().resultDisplay : 'both';
  if (!sessSnap.exists()) throw new Error('Session not found.');
  if (!termSnap.exists()) throw new Error('Term not found.');

  const grading = gradeSnap.exists() ? (gradeSnap.val() || {}) : {};
  const bands = Array.isArray(grading.bands) && grading.bands.length ? grading.bands : DEFAULT_BANDS;
  const subjects = subjSnap.exists() ? (subjSnap.val() || {}) : {};
  const now = Date.now();

  // Validate enrollments and load names
  const prepared = [];
  for (const entry of entries) {
    const studentId = String(entry.studentId || '').trim();
    if (!studentId) continue;
    const scoresIn = entry.scores && typeof entry.scores === 'object' ? entry.scores : {};
    const scoreDetails = {};
    let totalScore = 0;
    let subjectCount = 0;

    for (const [subjectId, raw] of Object.entries(scoresIn)) {
      if (!subjects[subjectId]) continue;
      const hasCa = raw && raw.ca !== undefined && raw.ca !== null && String(raw.ca).trim() !== '';
      const hasExam = raw && raw.exam !== undefined && raw.exam !== null && String(raw.exam).trim() !== '';
      if (!hasCa && !hasExam) continue;
      const ca = Math.max(0, Number(raw?.ca) || 0);
      const exam = Math.max(0, Number(raw?.exam) || 0);
      const subTotal = Math.min(100, ca + exam);
      const { grade, remark } = getGrade(subTotal, bands);
      scoreDetails[subjectId] = {
        ca,
        exam,
        total: subTotal,
        grade,
        remark,
        subjectName: subjects[subjectId]?.name || subjectId,
        creditUnit: subjects[subjectId]?.creditUnit ?? null,
      };
      totalScore += subTotal;
      subjectCount++;
    }
    if (!subjectCount) continue;

    const enrollSnap = await db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value');
    if (!enrollSnap.exists() || String(enrollSnap.val()?.status || '').toLowerCase() !== 'active') {
      throw new Error(`Student ${studentId} is not an active enrollee of this school.`);
    }
    if (String(enrollSnap.val()?.classId || '') !== classId) {
      throw new Error(`Student ${studentId} is not in the selected class.`);
    }
    const stuSnap = await db.ref(`students/${studentId}`).once('value');
    const studentName = stuSnap.exists() ? (stuSnap.val()?.name || studentId) : studentId;
    const average = Math.round((totalScore / subjectCount) * 10) / 10;
    const { grade: overallGrade, remark: overallRemark } = getGrade(average, bands);

    // Optional attendance
    let attendance = null;
    const att = entry.attendance || {};
    const attObj = {};
    for (const [k, src] of [['present', att.present], ['absent', att.absent], ['late', att.late], ['opened', att.opened ?? att.total]]) {
      if (src === undefined || src === null || String(src).trim() === '') continue;
      const n = Number(src);
      if (Number.isFinite(n) && n >= 0) attObj[k === 'opened' ? 'total' : k] = n;
    }
    // Map opened → also keep as opened for display compatibility
    if (attObj.total != null && att.opened !== undefined) attObj.opened = attObj.total;
    if (Object.keys(attObj).length) {
      const present = Number(attObj.present || 0);
      const total = Number(attObj.total || (present + Number(attObj.absent || 0) + Number(attObj.late || 0)) || 0);
      attendance = {
        present: attObj.present ?? 0,
        absent: attObj.absent ?? 0,
        late: attObj.late ?? 0,
        total: total || undefined,
        opened: attObj.opened ?? attObj.total,
        rate: total > 0 ? Math.round((present / total) * 1000) / 10 : undefined,
        source: 'admin_manual_publish',
      };
    }

    prepared.push({
      studentId,
      studentName,
      totalScore,
      average,
      subjectCount,
      scoreDetails,
      overallGrade,
      overallRemark,
      attendance,
      teacherRemark: String(entry.teacherRemark || '').trim() || '',
      principalRemark: String(entry.principalRemark || '').trim() || '',
      conduct: String(entry.conduct || entry.conductRating || '').trim() || '',
    });
  }

  if (!prepared.length) {
    throw new Error('No valid student scores found. Enter CA/Exam for at least one subject per student.');
  }

  // Positions among this bulk set (and merge with existing published averages in same class/term if any)
  prepared.sort((a, b) => b.average - a.average);
  const classSize = prepared.length;
  let rank = 1;
  prepared.forEach((r, i) => {
    if (i > 0 && r.average < prepared[i - 1].average) rank = i + 1;
    r.position = rank;
  });

  const batchUpdates = {};
  let published = 0;
  let skippedPublished = 0;

  for (const r of prepared) {
    const safe = (s) => String(s || '').replace(/[.#$\[\]/]/g, '_');
    const resultId = `RES_${safe(sessionId)}_${safe(termId)}_${safe(classId)}_${safe(r.studentId)}`;
    const path = `processedResults/${school.id}/${resultId}`;
    const existingSnap = await db.ref(path).once('value');
    if (existingSnap.exists() && existingSnap.val()?.status === 'published') {
      skippedPublished++;
      continue;
    }

    const verificationCode = generateVerificationCode();
    batchUpdates[path] = {
      studentId: r.studentId,
      studentName: r.studentName,
      schoolId: school.id,
      classId,
      sessionId,
      termId,
      total: r.totalScore,
      average: r.average,
      position: r.position,
      classSize,
      resultDisplay,
      subjectCount: r.subjectCount,
      overallGrade: r.overallGrade,
      overallRemark: r.overallRemark,
      scoreDetails: r.scoreDetails,
      attendance: r.attendance,
      teacherRemark: r.teacherRemark || null,
      principalRemark: r.principalRemark || null,
      conductRating: r.conduct || null,
      status: 'published',
      source: 'admin_manual_publish',
      processedAt: now,
      publishedAt: now,
      verificationCode,
      verificationIssuedAt: now,
      publishedBy: userEmail || null,
      unlocked: false,
      // Freeze the school's PIN requirement at publication time for this result.
      accessPolicy: {
        pinRequired: !!currentPolicies.resultPinRequired,
        capturedAt: now,
        version: 1,
      },
    };
    batchUpdates[`verificationCodes/${verificationCode}`] = { verificationCode, schoolId: school.id, resultKey: resultId, studentId: r.studentId, studentName: r.studentName, schoolName: school.name || school.schoolName || '', sessionId, termId, classId, total: r.totalScore, average: r.average, overallGrade: r.overallGrade, resultDisplay, position: r.position, classSize, source: 'school_result', issuedAt: now };

    // Optional term record snapshot for portal attendance / remarks display
    const trBase = `termRecords/${school.id}/${r.studentId}/${sessionId}/${termId}`;
    if (r.attendance) batchUpdates[`${trBase}/attendance`] = r.attendance;
    if (r.teacherRemark) batchUpdates[`${trBase}/teacherRemark`] = r.teacherRemark;
    if (r.principalRemark) batchUpdates[`${trBase}/principalRemark`] = r.principalRemark;
    if (r.conduct) batchUpdates[`${trBase}/conduct`] = r.conduct;

    published++;
  }

  if (!published) {
    throw new Error(
      skippedPublished
        ? 'All selected students already have published results for this class/session/term. Published results are not overwritten.'
        : 'Nothing was published.'
    );
  }

  await db.ref().update(batchUpdates);
  await logAudit(
    school.id,
    'Bulk manual results published',
    `${published} published · class ${classSnap.val()?.name || classId} · ${sessionId}/${termId}` +
      (skippedPublished ? ` · ${skippedPublished} skipped (already published)` : ''),
    userEmail
  );

  return {
    success: true,
    published,
    skippedPublished,
    classSize,
    message: `Published ${published} result(s). Each result keeps the Result PIN Requirement setting captured at publication.` +
      (skippedPublished ? ` ${skippedPublished} already-published result(s) were left unchanged.` : ''),
  };
}



// ── LIVE TEACHER ASSESSMENT (affective / psychomotor / conduct / remark) ──────
async function readLiveAssessment(schoolId, studentId, sessionId, termId) {
  if (!schoolId || !studentId || !sessionId || !termId) return null;
  const snap = await db.ref(`termRecords/${schoolId}/${studentId}/${sessionId}/${termId}`).once('value');
  if (!snap.exists()) return null;
  const t = snap.val() || {};
  return {
    affectiveDomain: t.affectiveDomain || null,
    psychomotorDomain: t.psychomotorDomain || null,
    conduct: t.conduct || null,
    teacherRemark: t.teacherRemark || null,
    assessmentStatus: t.assessmentStatus || 'not_started',
    assessmentSubmittedByName: t.assessmentSubmittedByName || null,
    assessmentSubmittedBy: t.assessmentSubmittedBy || null,
    assessmentSubmittedAt: t.assessmentSubmittedAt || null,
    teacherId: t.teacherId || null,
  };
}

/** Admin print/download: the CURRENT teacher assessment + class-teacher signature for one result. */
async function getResultAssessment(school, data = {}) {
  const studentId = String(data.studentId || '').trim();
  const sessionId = String(data.sessionId || '').trim();
  const termId = String(data.termId || '').trim();
  const classId = String(data.classId || '').trim();
  if (!studentId || !sessionId || !termId) throw new Error('studentId, sessionId and termId are required.');
  const assessment = await readLiveAssessment(school.id, studentId, sessionId, termId);
  const teachersSnap = await db.ref(`teachers/${school.id}`).once('value');
  const ct = require('../utils/resultExtras').classTeacher(assessment || {}, teachersSnap.val() || {}, classId);
  return { success: true, assessment, classTeacher: ct };
}

module.exports = {
  processResults,
  getResultAssessment,
  readLiveAssessment,
  publishResults,
  listRawResults,
  listPublishedResults,
  bulkManualPublishResults,
  adminGetRawScoreDraft,
  adminSaveRawScoreDraft,
  adminSubmitRawScores,
  adminUnlockPublishedResult,
  isPublishedResultUnlocked,
};

// Shared with the result-control service (school admin preview / edit / undo).
module.exports.getGrade = getGrade;
module.exports.DEFAULT_BANDS = DEFAULT_BANDS;
module.exports.resultPinRequired = resultPinRequired;
module.exports.redactLockedResult = redactLockedResult;
