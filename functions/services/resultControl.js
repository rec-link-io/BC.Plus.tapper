'use strict';

/**
 * Result Control — what the school admin may do with a result at each stage.
 *
 *   RAW        teacher / admin scores in rawResults        → viewable, EDITABLE
 *   DRAFT      engine output (processedResults, "draft")   → viewable, EDITABLE (through its raw scores),
 *                                                            can be UNDONE back to raw
 *   PUBLISHED  public result + verification code                 → viewable behind the scratch-PIN lock
 *
 * Raw scores are the single source of truth. A draft is never hand-patched: editing a draft edits the raw
 * rows it was built from and the processing engine recomputes totals, averages, grades and class positions.
 * Drafts and published results can be withdrawn to raw; permanent deletion is a separate explicit action.
 */

const { db } = require('../utils/firebase');
const { logAudit } = require('./audit');
const results = require('./results');

const norm = (v) => String(v == null ? '' : v).trim();
const same = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const r2 = (v) => Math.round(Number(v) * 100) / 100;
const actorName = (e) => (e && typeof e === 'object' ? (e.fullName || e.email || 'School Admin') : (e || 'School Admin'));
const groupKey = (c, s, t) => [c, s, t].map((x) => norm(x).toLowerCase()).join('|');

// Keep legacy result records comparable with current records throughout the workflow.
function normalizeGroupFields(v = {}) {
  return {
    ...v,
    classId: v.classId ?? v.classID ?? v.class ?? v.className,
    sessionId: v.sessionId ?? v.sessionID ?? v.session,
    termId: v.termId ?? v.termID ?? v.term
  };
}

function fail(message, code) { const e = new Error(message); e.code = code || 'RESULT_CONTROL'; return e; }

/* ───────────────────────────── loading helpers ───────────────────────────── */

async function loadGrading(school) {
  const g = (await db.ref(`gradingConfig/${school.id}`).once('value')).val() || {};
  const components = Array.isArray(g.assessmentComponents) && g.assessmentComponents.length ? g.assessmentComponents : [{ id: 'ca', name: 'CA', maxScore: Number(g.caMax || 40) }];
  return { bands: Array.isArray(g.bands) && g.bands.length ? g.bands : results.DEFAULT_BANDS, components, examMax: Number(g.examMax || 60) };
}

/** Raw rows with legacy field aliases normalised (the engine accepts the same aliases). */
async function scanRaw(school) {
  const snap = await db.ref(`rawResults/${school.id}`).once('value');
  const rows = [];
  if (snap.exists()) snap.forEach((c) => {
    const v = c.val() || {};
    const classId = v.classId ?? v.classID ?? v.class ?? v.className;
    const sessionId = v.sessionId ?? v.sessionID ?? v.session;
    const termId = v.termId ?? v.termID ?? v.term;
    if (!v.studentId) return;
    rows.push(normalizeGroupFields({ key: c.key, ...v, classId, sessionId, termId }));
  });
  return rows;
}
async function scanProcessed(school) {
  const snap = await db.ref(`processedResults/${school.id}`).once('value');
  const rows = [];
  if (snap.exists()) snap.forEach((c) => rows.push(normalizeGroupFields({ key: c.key, ...(c.val() || {}) })));
  return rows;
}
async function nameMaps(school) {
  const [sessions, terms, classes, subjects] = await Promise.all(['sessions', 'terms', 'classes', 'subjects'].map(async (n) => (await db.ref(`${n}/${school.id}`).once('value')).val() || {}));
  const nm = (m, id) => (m[id] && (m[id].name || m[id].title)) || norm(id);
  const canonical = (m, value) => {
    const v = norm(value); if (!v) return v;
    if (Object.prototype.hasOwnProperty.call(m, v)) return v;
    const lower = v.toLowerCase();
    const match = Object.entries(m).find(([, rec]) => norm(rec && (rec.name || rec.title)).toLowerCase() === lower);
    return match ? match[0] : v;
  };
  return {
    session: (id) => nm(sessions, id), term: (id) => nm(terms, id), cls: (id) => nm(classes, id), subject: (id) => nm(subjects, id),
    canonical: (o) => ({ ...o, classId: canonical(classes, o.classId), sessionId: canonical(sessions, o.sessionId), termId: canonical(terms, o.termId) })
  };
}

const sameGroup = (a, b) => {
  const x = normalizeGroupFields(a), y = normalizeGroupFields(b);
  return same(x.classId, y.classId) && same(x.sessionId, y.sessionId) && same(x.termId, y.termId);
};

function describeRow(r, grading, names) {
  const comps = Array.isArray(r.assessmentComponents) && r.assessmentComponents.length ? r.assessmentComponents : grading.components;
  const ass = r.assessmentScores || (comps.length === 1 ? { [comps[0].id]: Number(r.caScore || 0) } : {});
  const ca = comps.reduce((n, c) => n + (Number(ass[c.id]) || 0), 0);
  const exam = Number(r.examScore || 0);
  const total = Math.min(100, ca + exam);
  const g = results.getGrade(total, grading.bands);
  return {
    rawKey: r.key, subjectId: r.subjectId, subject: names.subject(r.subjectId),
    components: comps.map((c) => ({ id: c.id, name: c.name, max: Number(c.maxScore) })), assessmentScores: Object.fromEntries(comps.map((c) => [c.id, Number(ass[c.id]) || 0])),
    ca, exam, examMax: grading.examMax, total, grade: g.grade, remark: g.remark,
    teacher: r.teacherName || (r.submissionRole === 'school_admin' ? 'School Admin' : ''), submittedAt: Number(r.submittedAt || 0),
    processed: !!r.processed, editedAt: Number(r.editedAt || 0) || null, editedBy: r.editedBy || null
  };
}

function summarise(rows, grading) {
  if (!rows.length) return { subjects: 0, total: 0, average: null, grade: '', remark: '' };
  const total = rows.reduce((n, r) => n + r.total, 0), average = r2(total / rows.length), g = results.getGrade(average, grading.bands);
  return { subjects: rows.length, total, average, grade: g.grade, remark: g.remark };
}

/* ───────────────────────────────── detail ───────────────────────────────── */

/**
 * One preview for every list. Pass { resultKey } for a processed result, or
 * { studentId, classId, sessionId, termId } for raw scores that are not processed yet.
 */
async function getResultDetail(school, data = {}) {
  const [grading, names, processed] = await Promise.all([loadGrading(school), nameMaps(school), scanProcessed(school)]);
  let rec = null;
  if (norm(data.resultKey)) rec = processed.find((p) => p.key === norm(data.resultKey)) || null;
  if (norm(data.resultKey) && !rec) throw fail('That result could not be found.', 'NOT_FOUND');

  let studentId = rec ? rec.studentId : norm(data.studentId), classId = rec ? rec.classId : data.classId, sessionId = rec ? rec.sessionId : data.sessionId, termId = rec ? rec.termId : data.termId;
  if (!studentId || !classId || !sessionId || !termId) throw fail('Student, class, session and term are required.', 'BAD_REQUEST');

  if (!rec) { // prefer the published, then the draft record of the same student and term
    const matches = processed.filter((p) => same(p.studentId, studentId) && sameGroup(p, { classId, sessionId, termId }));
    rec = matches.find((p) => p.status === 'published') || matches.find((p) => p.status === 'draft') || null;
  }
  const status = rec ? (rec.status === 'published' ? 'published' : 'draft') : 'raw';
  const head = {
    success: true, status, resultKey: rec ? rec.key : null,
    student: { id: studentId, name: (rec && rec.studentName) || '' },
    class: { id: classId, name: names.cls(classId) }, session: { id: sessionId, name: names.session(sessionId) }, term: { id: termId, name: names.term(termId) },
    grading: { bands: grading.bands, components: grading.components, examMax: grading.examMax }
  };

  if (status === 'published') {
    const policies = await require('./schoolPolicies').getPolicies(school.id);
    const needsPin = results.resultPinRequired(rec, policies);
    const unlocked = !needsPin || (rec.access === 'pin' && Number(rec.pinRedeemedAt || 0) > 0);
    if (!unlocked) return { ...head, editable: false, locked: true, message: 'This published result is locked. Unlock it with a result scratch PIN to view the scores.' };
    const rows = Object.entries(rec.scoreDetails || {}).map(([sid, d]) => ({ rawKey: d.rawKey || null, subjectId: sid, subject: d.subjectName || names.subject(sid), ca: Number(d.ca) || 0, exam: Number(d.exam) || 0, total: Number(d.total) || 0, grade: d.grade || '', remark: d.remark || '', components: [], assessmentScores: {} }));
    return { ...head, editable: false, locked: false, rows, summary: { subjects: rows.length, total: num(rec.total), average: num(rec.average), grade: rec.overallGrade || '', remark: rec.overallRemark || '' }, position: num(rec.position), classSize: num(rec.classSize), publishedAt: Number(rec.publishedAt || 0) || null, verificationCode: rec.verificationCode || null, message: 'Published results are final and cannot be edited.' };
  }

  const raw = (await scanRaw(school)).filter((r) => same(r.studentId, studentId) && sameGroup(r, { classId, sessionId, termId }));
  if (!raw.length) throw fail('No raw scores were found for this student in the selected term.', 'NOT_FOUND');
  const byKey = {}; raw.forEach((r) => { const k = norm(r.subjectId) || r.key; if (!byKey[k] || Number(r.submittedAt || 0) >= Number(byKey[k].submittedAt || 0)) byKey[k] = r; });
  const rows = Object.values(byKey).map((r) => describeRow(r, grading, names)).sort((a, b) => a.subject.localeCompare(b.subject));
  if (!head.student.name) head.student.name = raw[0].studentName || studentId;
  const out = { ...head, editable: true, rows, summary: summarise(rows, grading) };
  if (rec) { // a draft: show what the engine produced, and whether it is out of date
    out.draft = { position: num(rec.position), classSize: num(rec.classSize), total: num(rec.total), average: num(rec.average), grade: rec.overallGrade || '', processedAt: Number(rec.processedAt || 0) || null };
    out.stale = rows.some((r) => (r.editedAt || r.submittedAt) > Number(rec.processedAt || 0));
    out.message = 'This is a draft. Edit the scores and save to recalculate, or undo it to send everything back to Raw Scores.';
  } else out.message = 'These scores have not been processed yet. You can edit them before running the processing engine.';
  return out;
}

/* ───────────────────────────────── editing ──────────────────────────────── */

function validateEdit(row, edit, grading, label) {
  const comps = Array.isArray(row.assessmentComponents) && row.assessmentComponents.length ? row.assessmentComponents : grading.components;
  const ass = { ...(row.assessmentScores || (comps.length === 1 ? { [comps[0].id]: Number(row.caScore || 0) } : {})) };
  const incoming = edit.assessmentScores && typeof edit.assessmentScores === 'object' ? edit.assessmentScores : (edit.ca !== undefined && comps.length === 1 ? { [comps[0].id]: edit.ca } : {});
  for (const c of comps) {
    if (incoming[c.id] === undefined) continue;
    const raw = incoming[c.id]; const n = raw === '' || raw === null ? 0 : Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > Number(c.maxScore)) throw fail(`${c.name} for ${label} must be between 0 and ${c.maxScore}.`, 'INVALID_SCORE');
    ass[c.id] = n;
  }
  let exam = Number(row.examScore || 0);
  if (edit.exam !== undefined) {
    const n = edit.exam === '' || edit.exam === null ? 0 : Number(edit.exam);
    if (!Number.isFinite(n) || n < 0 || n > grading.examMax) throw fail(`Exam score for ${label} must be between 0 and ${grading.examMax}.`, 'INVALID_SCORE');
    exam = n;
  }
  const ca = comps.reduce((n, c) => n + (Number(ass[c.id]) || 0), 0);
  const total = Math.min(100, ca + exam);
  const g = results.getGrade(total, grading.bands);
  return { comps, ass, ca, exam, total, grade: g.grade, remark: g.remark };
}

/**
 * Edit raw scores. Accepts { edits:[{ rawKey, assessmentScores?, ca?, exam? }], note? }.
 * All-or-nothing: every score is validated before anything is written. If the student is in a draft,
 * the engine is re-run for that class/term so totals, averages, grades and positions stay correct.
 */
async function updateRawResult(school, data = {}, actor) {
  const edits = Array.isArray(data.edits) ? data.edits : (data.rawKey ? [data] : []);
  if (!edits.length) throw fail('There is nothing to save.', 'BAD_REQUEST');
  const [grading, processed, rawAll] = await Promise.all([loadGrading(school), scanProcessed(school), scanRaw(school)]);
  const byKey = Object.fromEntries(rawAll.map((r) => [r.key, r]));
  const now = Date.now(), by = actorName(actor), updates = {}, touchedGroups = {}, summary = [];

  for (const e of edits) {
    const row = byKey[norm(e.rawKey)];
    if (!row) throw fail('One of the score rows could not be found. Refresh and try again.', 'NOT_FOUND');
    if (row.schoolId && row.schoolId !== school.id) throw fail('That score belongs to another school.', 'FORBIDDEN');
    const published = processed.find((p) => p.status === 'published' && same(p.studentId, row.studentId) && sameGroup(p, row));
    if (published) throw fail('This student\u2019s result for this term is already published and can no longer be edited.', 'RESULT_PUBLISHED');
    const label = `${row.studentName || row.studentId} (${row.subjectId})`;
    const v = validateEdit(row, e, grading, label);
    const log = { ...(row.editLog || {}) };
    const keys = Object.keys(log).sort(); while (keys.length >= 20) delete log[keys.shift()];
    log[now] = { by, note: norm(data.note || e.note).slice(0, 200), from: { ca: Number(row.caScore || 0), exam: Number(row.examScore || 0) }, to: { ca: v.ca, exam: v.exam } };
    const base = `rawResults/${school.id}/${row.key}`;
    updates[`${base}/assessmentScores`] = v.ass; updates[`${base}/assessmentComponents`] = v.comps;
    updates[`${base}/caScore`] = v.ca; updates[`${base}/examScore`] = v.exam; updates[`${base}/total`] = v.total;
    updates[`${base}/grade`] = v.grade; updates[`${base}/remark`] = v.remark;
    updates[`${base}/editedAt`] = now; updates[`${base}/editedBy`] = by; updates[`${base}/editLog`] = log;
    touchedGroups[groupKey(row.classId, row.sessionId, row.termId)] = { classId: row.classId, sessionId: row.sessionId, termId: row.termId };
    summary.push(`${row.studentName || row.studentId}: ${row.subjectId} ${Number(row.caScore || 0) + Number(row.examScore || 0)}→${v.total}`);
  }
  await db.ref().update(updates);
  await logAudit(school.id, 'Raw scores edited', summary.slice(0, 8).join('; ') + (summary.length > 8 ? ` (+${summary.length - 8} more)` : ''), by);

  // Re-run the engine for every touched class/term that currently holds drafts.
  let reprocessed = 0, warning = null;
  for (const g of Object.values(touchedGroups)) {
    const hasDraft = processed.some((p) => p.status === 'draft' && sameGroup(p, g));
    if (!hasDraft) continue;
    try { await results.processResults(school, g, actor); reprocessed++; }
    catch (err) { warning = `Scores were saved, but the drafts could not be recalculated: ${err.message}`; }
  }
  return { success: true, saved: edits.length, reprocessed, warning, message: reprocessed ? `Saved. The draft was recalculated (totals, grades and positions).` : `Saved ${edits.length} score${edits.length === 1 ? '' : 's'}.` };
}


/** Remove one subject row from one student's editable raw result sheet. */
async function removeRawSubject(school, data = {}, actor) {
  const rawKey = norm(data.rawKey);
  if (!rawKey) throw fail('Choose a subject to remove.', 'BAD_REQUEST');
  const [raw, processed] = await Promise.all([scanRaw(school), scanProcessed(school)]);
  const row = raw.find((r) => r.key === rawKey);
  if (!row) throw fail('That subject record could not be found. Refresh and try again.', 'NOT_FOUND');
  if (row.schoolId && row.schoolId !== school.id) throw fail('That score belongs to another school.', 'FORBIDDEN');
  if (processed.some((p) => p.status === 'published' && same(p.studentId, row.studentId) && sameGroup(p, row))) {
    throw fail("This student result for this term is already published and cannot be changed.", 'RESULT_PUBLISHED');
  }
  const by = actorName(actor), now = Date.now();
  await db.ref(`rawResults/${school.id}/${row.key}`).remove();
  await logAudit(school.id, 'Student subject removed from raw result', `${row.studentName || row.studentId}: ${row.subjectId} (${row.classId || ''}, ${row.termId || ''})`, by);
  let reprocessed = false, warning = null;
  if (processed.some((p) => p.status === 'draft' && same(p.studentId, row.studentId) && sameGroup(p, row))) {
    try { await results.processResults(school, { classId: row.classId, sessionId: row.sessionId, termId: row.termId }, actor); reprocessed = true; }
    catch (err) { warning = `Subject removed, but the draft could not be recalculated: ${err.message}`; }
  }
  return { success: true, removed: true, subjectId: row.subjectId, reprocessed, warning, message: "Subject removed from this student raw result. Other students and the school subject list were not changed." };
}

/** Convert existing editable raw scores when the school switches between one and two CA columns. */
async function migrateAssessmentConfiguration(school, previous, next, actor) {
  const oldC = Array.isArray(previous?.assessmentComponents) && previous.assessmentComponents.length ? previous.assessmentComponents : [{ id: 'ca', name: 'CA', maxScore: Number(previous?.caMax || 40) }];
  const newC = Array.isArray(next?.assessmentComponents) ? next.assessmentComponents : [];
  if (!((oldC.length === 1 && newC.length === 2) || (oldC.length === 2 && newC.length === 1))) return { migrated: 0, skippedPublished: 0, groups: [] };
  const [raw, processed] = await Promise.all([scanRaw(school), scanProcessed(school)]);
  const updates = {}, groups = {}, now = Date.now(), by = actorName(actor);
  let migrated = 0, skippedPublished = 0;
  for (const row of raw) {
    const published = processed.some((p) => p.status === 'published' && same(p.studentId, row.studentId) && sameGroup(p, row));
    if (published) { skippedPublished++; continue; }
    // Idempotency: only convert rows whose stored component structure matches the old layout.
    const stored = Array.isArray(row.assessmentComponents) && row.assessmentComponents.length ? row.assessmentComponents : oldC;
    if (stored.length !== oldC.length) continue;
    const values = row.assessmentScores || (oldC.length === 1 ? { [oldC[0].id]: Number(row.caScore || 0) } : {});
    let converted;
    if (oldC.length === 1) {
      const value = Number(values[oldC[0].id] ?? row.caScore ?? 0);
      const half = Math.round((value / 2) * 100) / 100;
      converted = { [newC[0].id]: half, [newC[1].id]: Math.round((value - half) * 100) / 100 };
    } else {
      const a = Number(values[oldC[0].id] || 0), b = Number(values[oldC[1].id] || 0);
      converted = { [newC[0].id]: Math.round((a + b) * 100) / 100 };
    }
    const ca = newC.reduce((sum, c) => sum + (Number(converted[c.id]) || 0), 0);
    const base = `rawResults/${school.id}/${row.key}`;
    updates[`${base}/assessmentScores`] = converted;
    updates[`${base}/assessmentComponents`] = newC;
    updates[`${base}/caScore`] = Math.round(ca * 100) / 100;
    updates[`${base}/assessmentMigration`] = { at: now, by, fromCount: oldC.length, toCount: newC.length, from: values, to: converted };
    updates[`${base}/editedAt`] = now; updates[`${base}/editedBy`] = by;
    groups[groupKey(row.classId, row.sessionId, row.termId)] = { classId: row.classId, sessionId: row.sessionId, termId: row.termId };
    migrated++;
  }
  if (Object.keys(updates).length) await db.ref().update(updates);
  return { migrated, skippedPublished, groups: Object.values(groups) };
}

/* ─────────────────────────────── undo to raw ────────────────────────────── */

/**
 * Send drafts back to raw. { classId, sessionId, termId } undoes the whole class/term;
 * add { resultKey } or { resultKeys } to target specific result records.
 */
async function undoDraftResults(school, data = {}, actor) {
  const resultKey = norm(data.resultKey);
  const resultKeys = Array.isArray(data.resultKeys) ? [...new Set(data.resultKeys.map(norm).filter(Boolean))] : [];
  if (!resultKey && !resultKeys.length && !(norm(data.classId) && norm(data.sessionId) && norm(data.termId))) throw fail('Choose a class, session and term, or one result, to undo.', 'BAD_REQUEST');
  const [processed, rawAll] = await Promise.all([scanProcessed(school), scanRaw(school)]);
  // Prefer explicit database keys supplied by the visible draft list. This avoids
  // relying on class/session/term labels that may differ across legacy records.
  const requestedKeys = resultKey ? [resultKey] : resultKeys;
  const drafts = processed.filter((p) => same(p.status, 'draft') && (requestedKeys.length ? requestedKeys.includes(p.key) : sameGroup(p, data)));
  if (!drafts.length) {
    if (resultKey && processed.some((p) => p.key === resultKey && same(p.status, 'published'))) throw fail('Published results are final and cannot be undone.', 'RESULT_PUBLISHED');
    throw fail('There are no draft results to undo for that selection.', 'NOT_FOUND');
  }
  const now = Date.now(), by = actorName(actor), updates = {}; let restored = 0;
  const rawKeys = new Set();
  for (const d of drafts) {
    updates[`processedResults/${school.id}/${d.key}`] = null;
    Object.values(d.scoreDetails || {}).forEach((x) => { if (x && x.rawKey) rawKeys.add(x.rawKey); });
    rawAll.filter((r) => same(r.studentId, d.studentId) && sameGroup(r, d)).forEach((r) => rawKeys.add(r.key));
  }
  const existingRaw = new Set(rawAll.map((r) => r.key));
  for (const k of rawKeys) if (existingRaw.has(k)) { updates[`rawResults/${school.id}/${k}/processed`] = false; updates[`rawResults/${school.id}/${k}/undoneAt`] = now; updates[`rawResults/${school.id}/${k}/undoneBy`] = by; restored++; }
  await db.ref().update(updates);
  await logAudit(school.id, 'Draft results undone', `${drafts.length} draft${drafts.length === 1 ? '' : 's'} returned to raw scores${resultKey ? ` (${drafts[0].studentName || drafts[0].studentId})` : ''}`, by);
  return { success: true, undone: drafts.length, rawRestored: restored, message: `${drafts.length} draft${drafts.length === 1 ? '' : 's'} sent back to Raw Scores.${resultKey && drafts.length === 1 ? ' Run the processing engine again to refresh class positions.' : ''}` };
}


/* ───────────────────── published reversal and deletion ─────────────────── */
async function undoPublishedResults(school, data = {}, actor) {
  const requested = Array.isArray(data.resultKeys) ? [...new Set(data.resultKeys.map(norm).filter(Boolean))] : (norm(data.resultKey) ? [norm(data.resultKey)] : []);
  const [processed, rawAll] = await Promise.all([scanProcessed(school), scanRaw(school)]);
  const selected = processed.filter(p => p.status === 'published' && (requested.length ? requested.includes(p.key) : sameGroup(p, data)));
  if (!selected.length) throw fail('No published results match the selected class, session and term.', 'NOT_FOUND');
  const rawByKey = new Map(rawAll.map(r => [r.key, r]));
  const now = Date.now(), by = actorName(actor), updates = {}, verificationCodes = new Set();
  let restored = 0;
  for (const result of selected) {
    updates[`processedResults/${school.id}/${result.key}`] = null;
    if (result.verificationCode) verificationCodes.add(result.verificationCode);
    const keys = new Set();
    Object.values(result.scoreDetails || {}).forEach(x => { if (x?.rawKey) keys.add(String(x.rawKey)); });
    rawAll.filter(r => same(r.studentId, result.studentId) && sameGroup(r, result)).forEach(r => keys.add(r.key));
    for (const key of keys) if (rawByKey.has(key)) {
      updates[`rawResults/${school.id}/${key}/processed`] = false;
      updates[`rawResults/${school.id}/${key}/undoneAt`] = now;
      updates[`rawResults/${school.id}/${key}/undoneBy`] = by;
      restored++;
    }
  }
  for (const code of verificationCodes) updates[`verificationCodes/${code}`] = null;
  await db.ref().update(updates);
  await logAudit(school.id, 'Published results withdrawn', `${selected.length} published result(s) withdrawn and returned to raw scores; ${restored} raw score row(s) restored.`, by);
  return { success: true, undone: selected.length, rawRestored: restored, message: `${selected.length} published result(s) withdrawn from public verification and returned to Raw Results.` };
}

/** Permanently delete only explicitly selected raw rows and/or processed result records. */
async function deleteResultRecords(school, data = {}, actor) {
  const rawKeys = [...new Set((Array.isArray(data.rawKeys) ? data.rawKeys : []).map(norm).filter(Boolean))];
  const resultKeys = [...new Set((Array.isArray(data.resultKeys) ? data.resultKeys : (data.resultKey ? [data.resultKey] : [])).map(norm).filter(Boolean))];
  if (!rawKeys.length && !resultKeys.length) throw fail('Select at least one result record to delete.', 'BAD_REQUEST');
  const [rawAll, processed] = await Promise.all([scanRaw(school), scanProcessed(school)]);
  const rawSet = new Set(rawAll.map(r => r.key));
  const resultMap = new Map(processed.map(r => [r.key, r]));
  const updates = {}, verificationCodes = new Set(), now = Date.now(), by = actorName(actor);
  let deletedRaw = 0, deletedResults = 0;
  for (const key of rawKeys) {
    if (!rawSet.has(key)) continue;
    updates[`rawResults/${school.id}/${key}`] = null;
    deletedRaw++;
  }
  for (const key of resultKeys) {
    const result = resultMap.get(key);
    if (!result) continue;
    updates[`processedResults/${school.id}/${key}`] = null;
    if (result.verificationCode) verificationCodes.add(result.verificationCode);
    Object.values(result.scoreDetails || {}).forEach(x => {
      if (x?.rawKey && rawSet.has(String(x.rawKey))) {
        updates[`rawResults/${school.id}/${x.rawKey}`] = null;
        deletedRaw++;
      }
    });
    rawAll.filter(r => same(r.studentId, result.studentId) && sameGroup(r, result)).forEach(r => {
      if (!rawKeys.includes(r.key) && !Object.prototype.hasOwnProperty.call(updates, `rawResults/${school.id}/${r.key}`)) {
        updates[`rawResults/${school.id}/${r.key}`] = null; deletedRaw++;
      }
    });
    deletedResults++;
  }
  for (const code of verificationCodes) updates[`verificationCodes/${code}`] = null;
  if (!deletedRaw && !deletedResults) throw fail('The selected records no longer exist. Refresh the results list and try again.', 'NOT_FOUND');
  await db.ref().update(updates);
  await logAudit(school.id, 'Result records permanently deleted', `${deletedResults} processed result(s) and ${deletedRaw} raw score row(s) deleted.`, by);
  return { success: true, deletedResults, deletedRaw, message: `Deleted ${deletedResults} processed result(s) and ${deletedRaw} raw score row(s). This cannot be reversed.` };
}

/* ───────────────────────────── engine overview ──────────────────────────── */

/** One line per class / session / term: where it is in the raw → draft → published pipeline. */
async function getProcessingOverview(school) {
  const [raw, processed, names] = await Promise.all([scanRaw(school), scanProcessed(school), nameMaps(school)]);
  const groups = {};
  const canonicalGroup = (o) => {
    const n = names.canonical(normalizeGroupFields(o));
    return { ...n, _key: groupKey(n.classId, n.sessionId, n.termId) };
  };
  const getGroup = (o) => {
    const n = canonicalGroup(o);
    return groups[n._key] ||= {
      classId: n.classId, sessionId: n.sessionId, termId: n.termId,
      students: new Set(), rawRows: 0, processedRawRows: 0, unprocessedRows: 0,
      draftStudents: new Set(), publishedStudents: new Set(), processedStudents: new Set(),
      lastProcessedAt: 0, lastEditedAt: 0
    };
  };

  // processedResults is the publication authority. Build a student-level index
  // first so legacy raw rows that lack processed:true are not misreported as pending.
  const resultState = new Map();
  processed.forEach((p) => {
    if (!p.studentId) return;
    const n = canonicalGroup(p);
    const key = `${n._key}|${norm(p.studentId).toLowerCase()}`;
    const status = norm(p.status || p.resultStatus || p.publicationStatus).toLowerCase();
    const current = resultState.get(key) || { status: '' };
    // Published is terminal and must never be downgraded by a duplicate draft.
    if (status === 'published' || (status === 'draft' && current.status !== 'published')) current.status = status;
    resultState.set(key, current);

    const x = getGroup(p);
    if (status === 'draft') {
      x.draftStudents.add(norm(p.studentId));
      x.lastProcessedAt = Math.max(x.lastProcessedAt, Number(p.processedAt || 0));
    } else if (status === 'published') {
      x.publishedStudents.add(norm(p.studentId));
    }
    if (status === 'draft' || status === 'published') x.processedStudents.add(norm(p.studentId));
  });

  // Raw rows are retained source/audit records. Their mere existence, or a
  // raw-row publication label, must never determine whether a student result
  // is published. Only processedResults.status === 'published' does that.
  raw.forEach((r) => {
    const x = getGroup(r);
    const studentKey = `${canonicalGroup(r)._key}|${norm(r.studentId).toLowerCase()}`;
    const state = resultState.get(studentKey);
    x.students.add(norm(r.studentId));
    x.rawRows++;
    const alreadyProcessed = r.processed === true || state?.status === 'draft' || state?.status === 'published';
    if (alreadyProcessed) x.processedRawRows++;
    else x.unprocessedRows++;
    x.lastEditedAt = Math.max(x.lastEditedAt, Number(r.editedAt || 0));
  });

  const rows = Object.values(groups).map((x) => {
    const published = x.publishedStudents.size;
    const drafts = x.draftStudents.size;
    const stage = x.unprocessedRows > 0
      ? (drafts > 0 || published > 0 ? 'mixed' : 'raw')
      : (drafts > 0 && published > 0 ? 'mixed' : (drafts > 0 ? 'draft' : (published > 0 ? 'published' : 'processed')));
    return {
      classId: x.classId, sessionId: x.sessionId, termId: x.termId,
      className: names.cls(x.classId), sessionName: names.session(x.sessionId), termName: names.term(x.termId),
      rawStudents: x.students.size, rawRows: x.rawRows, processedRawRows: x.processedRawRows,
      unprocessedRows: x.unprocessedRows, drafts, published,
      publicationSource: 'processedResults.status',
      stale: drafts > 0 && x.lastEditedAt > x.lastProcessedAt,
      lastProcessedAt: x.lastProcessedAt || null, stage
    };
  }).sort((a, b) => String(a.className).localeCompare(String(b.className)) || String(b.sessionName).localeCompare(String(a.sessionName)));
  return { success: true, batches: rows };
}


/** List only existing draft records and build their detail from the same
 * result-control preview used by the School Admin interface. This is read-only.
 * Filters are exact IDs; the caller is responsible for authorization.
 */
async function listDraftResults(school, filters = {}) {
  const processed = await scanProcessed(school);
  const drafts = processed.filter((r) => r.status === 'draft'
    && (!filters.studentId || same(r.studentId, filters.studentId))
    && (!filters.classId || same(r.classId, filters.classId))
    && (!filters.sessionId || same(r.sessionId, filters.sessionId))
    && (!filters.termId || same(r.termId, filters.termId)))
    .sort((a, b) => Number(b.processedAt || 0) - Number(a.processedAt || 0));
  const selected = drafts.slice(0, Math.max(1, Math.min(Number(filters.limit) || 10, 20)));
  const details = [];
  for (const draft of selected) {
    try {
      const detail = await getResultDetail(school, { resultKey: draft.key });
      if (detail.status === 'draft') details.push(detail);
    } catch (err) {
      // A draft without a corresponding raw-score set cannot be previewed safely.
      // Keep it out of the preview rather than reconstructing or guessing scores.
      if (err && err.code !== 'NOT_FOUND') throw err;
    }
  }
  return { success: true, total: drafts.length, shown: details.length, results: details, skipped: Math.max(0, drafts.length - details.length) };
}

module.exports = { getResultDetail, listDraftResults, updateRawResult, removeRawSubject, migrateAssessmentConfiguration, undoDraftResults, undoPublishedResults, deleteResultRecords, getProcessingOverview };
