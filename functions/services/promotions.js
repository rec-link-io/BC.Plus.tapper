'use strict';

/**
 * Promotions Service
 * ────────────────────────────────────────────────────────────────
 * End-of-session class promotion. Two modes, both admin-confirmed:
 *
 *   - "automatic": the school sets a pass-mark cutoff. calculatePromotions()
 *     reads each student's PUBLISHED result average for the chosen
 *     session/term and recommends Promote or Repeat. Nothing moves yet —
 *     this is a preview only.
 *   - "manual": the admin skips calculation entirely and just decides
 *     each student's outcome themselves in the same review screen.
 *
 * In both modes, applyPromotions() is the only thing that actually moves
 * students, and it always runs from an explicit list of admin-confirmed
 * decisions — there is no code path that promotes anyone without that
 * confirmation step.
 *
 * A class's "next class" (where its students go when promoted) is not
 * inferable from class names alone (schools name classes very
 * differently), so it must be configured once per class via
 * setClassPromotionPath().
 */

const { db } = require('../utils/firebase');
const { requireFields, sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');
const { markAlumni, syncSchoolStudentIndex } = require('./students');
const { schoolEnrollmentSnap } = require('./schoolEnrollments');

async function getPromotionSettings(school) {
  const snap = await db.ref(`promotionSettings/${school.id}`).once('value');
  const s = snap.exists() ? snap.val() : {};
  return {
    success: true,
    settings: {
      mode: s.mode === 'automatic' ? 'automatic' : 'manual', // manual by default — never silently switches a school to automatic
      cutoff: Number.isFinite(Number(s.cutoff)) ? Number(s.cutoff) : 40
    }
  };
}

async function savePromotionSettings(school, data, userEmail) {
  const mode = data?.mode === 'automatic' ? 'automatic' : 'manual';
  const cutoff = Math.max(0, Math.min(100, Number(data?.cutoff)));
  if (!Number.isFinite(cutoff)) throw new Error('Cutoff must be a number between 0 and 100.');

  await db.ref(`promotionSettings/${school.id}`).set({ mode, cutoff, updatedAt: Date.now(), updatedBy: userEmail });
  await logAudit(school.id, 'Promotion settings updated', `mode=${mode}, cutoff=${cutoff}%`, userEmail);
  return { success: true, settings: { mode, cutoff } };
}

async function setClassPromotionPath(school, data, userEmail) {
  requireFields(data, ['classId']);
  const classId = sanitizeString(data.classId, 80);
  const nextClassId = data.nextClassId ? sanitizeString(data.nextClassId, 80) : null;

  const classSnap = await db.ref(`classes/${school.id}/${classId}`).once('value');
  if (!classSnap.exists()) throw new Error('Class not found.');

  if (nextClassId) {
    const nextSnap = await db.ref(`classes/${school.id}/${nextClassId}`).once('value');
    if (!nextSnap.exists()) throw new Error('Selected next class does not exist.');
    if (nextClassId === classId) throw new Error('A class cannot promote into itself.');
  }

  await db.ref(`classes/${school.id}/${classId}/nextClassId`).set(nextClassId);
  await logAudit(school.id, 'Class promotion path set', `${classSnap.val().name} → ${nextClassId || '(graduates / terminal class)'}`, userEmail);
  return { success: true };
}

/**
 * Preview only — never moves anyone. Returns each active student in the
 * class along with their published result average for the given
 * session/term (if any) and a recommendation, so the admin can review
 * before calling applyPromotions().
 */
async function calculatePromotions(school, data) {
  requireFields(data, ['classId', 'sessionId', 'termId']);
  const { classId, sessionId, termId } = data;

  const [classSnap, enrollSnap, resultsSnap, settingsRes] = await Promise.all([
    db.ref(`classes/${school.id}/${classId}`).once('value'),
    schoolEnrollmentSnap(db, school.id),   // verified per-school read when proven safe; otherwise the original full read
    db.ref(`processedResults/${school.id}`).once('value'),
    getPromotionSettings(school)
  ]);

  if (!classSnap.exists()) throw new Error('Class not found.');
  const cls = classSnap.val();
  const cutoff = settingsRes.settings.cutoff;

  // Every published result for this exact session/term, keyed by studentId.
  const resultByStudent = {};
  if (resultsSnap.exists()) {
    resultsSnap.forEach(node => {
      const r = node.val() || {};
      if (r.status === 'published' && r.classId === classId && r.sessionId === sessionId && r.termId === termId && r.studentId) {
        resultByStudent[r.studentId] = r;
      }
    });
  }

  // Active students currently enrolled in this class at this school.
  const students = [];
  if (enrollSnap.exists()) {
    const tasks = [];
    enrollSnap.forEach(studentNode => {
      const enrollment = studentNode.child(school.id);
      if (!enrollment.exists()) return;
      const e = enrollment.val() || {};
      if (e.classId !== classId) return;
      if (String(e.status || '').toLowerCase() !== 'active') return;
      tasks.push(
        db.ref(`students/${studentNode.key}`).once('value').then(snap => {
          if (!snap.exists()) return;
          const student = snap.val();
          const result = resultByStudent[studentNode.key];
          const average = result ? Number(result.average) : null;
          students.push({
            studentId: studentNode.key,
            name: student.name || studentNode.key,
            average,
            hasResult: !!result,
            recommendation: average == null ? 'undecided' : (average >= cutoff ? 'promote' : 'repeat')
          });
        })
      );
    });
    await Promise.all(tasks);
  }

  students.sort((a, b) => (b.average ?? -1) - (a.average ?? -1));

  return {
    success: true,
    className: cls.name,
    nextClassId: cls.nextClassId || null,
    cutoff,
    students
  };
}

/**
 * The only function that actually moves students. Takes an explicit,
 * admin-confirmed decision per student — used identically whether that
 * list came from the calculator (automatic mode) or was built entirely
 * by hand (manual mode).
 */
async function applyPromotions(school, data, userEmail) {
  requireFields(data, ['classId', 'decisions']);
  const { classId, decisions } = data;
  if (!Array.isArray(decisions) || !decisions.length) throw new Error('No decisions were provided.');

  const classSnap = await db.ref(`classes/${school.id}/${classId}`).once('value');
  if (!classSnap.exists()) throw new Error('Class not found.');
  const cls = classSnap.val();

  const updates = {};
  const graduateIds = [];
  const promotedIds = [];
  let promoted = 0, repeated = 0;

  for (const d of decisions) {
    const studentId = sanitizeString(d?.studentId || '', 80);
    if (!studentId) continue;
    const action = d?.action;

    if (action === 'promote') {
      if (!cls.nextClassId) {
        throw new Error(`"${cls.name}" has no next class configured yet. Set its promotion path first, or choose "Graduate" for students finishing their final class.`);
      }
      updates[`studentEnrollments/${studentId}/${school.id}/classId`] = cls.nextClassId;
      updates[`studentEnrollments/${studentId}/${school.id}/armId`] = null;
      promotedIds.push(studentId);
      promoted++;
    } else if (action === 'repeat') {
      repeated++; // no data change — staying in the same class is the default state
    } else if (action === 'graduate') {
      graduateIds.push(studentId);
    }
    // 'undecided' or anything else: skip — the admin chose not to decide yet.
  }

  if (Object.keys(updates).length) await db.ref().update(updates);
  // The per-school student index (schoolStudents) carries classId/armId too. It must follow the enrollment, otherwise
  // promoted students keep appearing in their OLD class in lists, search and fee reports until something else touches them.
  const indexSyncFailed = [];
  for (let i = 0; i < promotedIds.length; i += 10) {
    await Promise.all(promotedIds.slice(i, i + 10).map((id) => syncSchoolStudentIndex(school.id, id).catch((err) => { console.error('[Promotions] index sync failed for', id, err && err.message); indexSyncFailed.push(id); })));
  }
  for (const studentId of graduateIds) {
    await markAlumni(school, { studentId }, userEmail);
  }

  await logAudit(
    school.id,
    'Class promotion applied',
    `${cls.name}: ${promoted} promoted, ${graduateIds.length} graduated, ${repeated} repeating`,
    userEmail
  );

  return {
    success: true,
    message: `${promoted} student(s) promoted, ${graduateIds.length} graduated, ${repeated} kept in the same class.`,
    ...(indexSyncFailed.length ? { indexSyncFailed, warning: `${indexSyncFailed.length} student list entr${indexSyncFailed.length === 1 ? 'y' : 'ies'} could not be refreshed; open the student list once to repair it.` } : {})
  };
}

module.exports = {
  getPromotionSettings,
  savePromotionSettings,
  setClassPromotionPath,
  calculatePromotions,
  applyPromotions
};
