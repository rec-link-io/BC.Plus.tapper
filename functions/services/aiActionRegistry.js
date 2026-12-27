'use strict';

/**
 * TrustRecord AI Action Registry (phase 1)
 *
 * This is deliberately a small, server-side bridge to existing services.
 * It does not write directly to school data and it never trusts a role or
 * school id supplied in the chat message. The caller passes the context
 * already authenticated by functions/ai.js.
 */
const crypto = require('crypto');
const { db } = require('../utils/firebase');
const { getSchool } = require('../utils/auth');
const admissions = require('./admissions');
const transcripts = require('./transcripts');
const directory = require('./directory');
const studentsService = require('./students');
const teachersService = require('./teachers');
const staffHrService = require('./staffHr');
const timetableService = require('./timetable');
const examinationsService = require('./examinations');
const resultsService = require('./results');
const resultControlService = require('./resultControl');
const academicService = require('./academic');

const OFFICE_ADMISSIONS_READ = new Set([
  'admissions', 'registrar', 'principal', 'vice_principal',
  'vice_principal_academics', 'vice_principal_admin', 'head_teacher',
  'school_administration'
]);
const CONFIRM_WORDS = /^(yes|yes please|confirm|confirm it|proceed|go ahead|do it|apply it|i confirm)$/i;
const CANCEL_WORDS = /^(no|cancel|cancel it|stop|do not|don't|never mind|nevermind)$/i;
const STATUS_WORDS = new Set(['pending', 'reviewed', 'contacted', 'enrolled', 'declined']);
const clean = (v, n = 180) => String(v == null ? '' : v).replace(/[<>]/g, '').trim().slice(0, n);

function canReadAdmissions(ctx) {
  return !!ctx.schoolId && (ctx.role === 'school_admin' || (ctx.role === 'office' && OFFICE_ADMISSIONS_READ.has(ctx.officeType)));
}
function canUpdateAdmissions(ctx) { return !!ctx.schoolId && ctx.role === 'school_admin' && !!ctx.userId; }
function canRegisterStudent(ctx) { return !!ctx.schoolId && !!ctx.userId && (ctx.role === 'school_admin' || (ctx.role === 'office' && ['registrar', 'principal'].includes(ctx.officeType))); }
function parseStudentRegistration(q) {
  const text = clean(q, 1200);
  if (!/\b(register|create|enrol|enroll|add)\s+(?:a\s+)?student\b/i.test(text)) return null;
  // Accept both explicit field syntax and natural instructions such as
  // “Register a student named David Okoro into JSS1, gender male”.
  const name = text.match(/\bname\s*[:=]\s*[\"']?([^,;\"']{2,150})/i)
    || text.match(/\bnamed\s+([a-z][a-z .'-]{1,148}?)(?=\s+(?:into|in|to)\s+|[,;]|$)/i);
  const classId = text.match(/\bclass(?:\s*id)?\s*[:=]\s*[\"']?([a-z0-9 _-]{1,80})/i)
    || text.match(/\b(?:into|in|to)\s+(?:class\s+)?([a-z0-9][a-z0-9 _-]{0,78}?)(?=\s*,?\s*(?:gender|sex)\b|[,;]|$)/i);
  const gender = text.match(/\b(?:gender|sex)\s*[:=]?\s*(male|female)\b/i);
  if (!name || !classId || !gender) return { incomplete: true };
  return { name: clean(name[1], 150), classId: clean(classId[1], 80), gender: gender[1].toLowerCase() === 'male' ? 'Male' : 'Female' };
}

function parseTeacherRegistration(q) {
  const text = clean(q, 1200);
  if (!/^register\s+teacher\b/i.test(text)) return null;
  const body = text.replace(/^register\s+teacher\s*/i, '');
  const fields = {};
  for (const part of body.split(';')) {
    const m = part.match(/^\s*(id|teacherId|name|phone|subjectIds|classes|formClasses)\s*:\s*(.*?)\s*$/i);
    if (m && m[2]) fields[m[1].toLowerCase()] = m[2];
  }
  const id = clean(fields.id || fields.teacherid || '', 40).toUpperCase();
  const name = clean(fields.name || '', 120);
  const subjectIds = String(fields.subjectids || '').split('|').map(x => clean(x, 80)).filter(Boolean);
  const classes = String(fields.classes || '').split('|').map(x => clean(x, 80)).filter(Boolean);
  const formClasses = String(fields.formclasses || '').split('|').map(x => clean(x, 80)).filter(Boolean);
  if (!id || !name || !subjectIds.length) return { incomplete: true };
  if (!/^[A-Z0-9_-]{2,40}$/.test(id)) return { invalid: 'Use a valid teacher ID containing letters, numbers, hyphens or underscores.' };
  if (subjectIds.length > 30 || classes.length > 30 || formClasses.length > 30) return { invalid: 'Too many subject or class assignments were supplied.' };
  return { id, name, phone: clean(fields.phone || '', 30), subjectIds, classes, formClasses };
}
function canRegisterTeacher(ctx) { return !!ctx && !!ctx.schoolId && !!ctx.userId && ctx.role === 'school_admin'; }

function parseTeacherManagementCommand(q) {
  const text = clean(q, 1400);
  let m;
  if ((m = text.match(/^update\s+teacher\s+([a-z0-9_-]{2,80})\s*:\s*(.+)$/i))) {
    const data = { teacherId: m[1].toUpperCase() };
    for (const part of m[2].split(/[;,]/)) {
      const pair = part.match(/^\s*(name|fullName|email|phone|gender|qualification|specialization|address)\s*=\s*(.*?)\s*$/i);
      if (pair && pair[2]) { const key = pair[1].toLowerCase(); const normalized = ({ name: 'fullName', fullname: 'fullName', email: 'email', phone: 'phone', gender: 'gender', qualification: 'qualification', specialization: 'specialization', address: 'address' })[key]; data[normalized] = clean(pair[2], 250); }
    }
    return Object.keys(data).length > 1 ? { action: 'teachers.update', data } : { incomplete: true };
  }
  if ((m = text.match(/^assign\s+teacher\s+([a-z0-9_-]{2,80})\s+(subjects|classes|formClasses)\s*=\s*(.*)$/i))) {
    const field = ({ subjects: 'assignedSubjects', classes: 'classes', formclasses: 'formClasses' })[m[2].toLowerCase()];
    const values = m[3].split('|').map(x => clean(x, 80)).filter(Boolean);
    if (!values.length || values.length > 30) return { invalid: 'Provide between 1 and 30 valid IDs separated by |.' };
    return { action: 'teachers.update', data: { teacherId: m[1].toUpperCase(), [field]: values } };
  }
  // Phase 16 natural-language subject allocation and removal. These commands
  // update the authoritative teacher assignment arrays through teachersService.
  if ((m = text.match(/^assign\s+(?:subject\s+)?([a-z0-9_-]{2,80})\s+to\s+teacher\s+([a-z0-9_-]{2,80})$/i))) {
    return { action: 'teachers.update', data: { teacherId: m[2].toUpperCase(), assignedSubjects: [m[1].toUpperCase()] }, assignmentMode: 'add-subject', subjectId: m[1].toUpperCase() };
  }
  if ((m = text.match(/^remove\s+subject\s+([a-z0-9_-]{2,80})\s+from\s+teacher\s+([a-z0-9_-]{2,80})$/i))) {
    return { action: 'teachers.removeSubject', data: { teacherId: m[2].toUpperCase() }, subjectId: m[1].toUpperCase() };
  }
  if ((m = text.match(/^reset\s+(?:the\s+)?password\s+for\s+(?:teacher\s+)?([a-z0-9_-]{2,80})$/i))) return { action: 'teachers.resetPassword', data: { teacherId: m[1].toUpperCase() } };
  if ((m = text.match(/^(?:suspend|deactivate)\s+teacher\s+([a-z0-9_-]{2,80})$/i))) return { action: 'teachers.status', data: { teacherId: m[1].toUpperCase(), status: 'suspended' } };
  if ((m = text.match(/^(?:reactivate|activate)\s+teacher\s+([a-z0-9_-]{2,80})$/i))) return { action: 'teachers.status', data: { teacherId: m[1].toUpperCase(), status: 'active' } };
  return null;
}
function canManageTeachers(ctx) { return !!ctx && !!ctx.schoolId && !!ctx.userId && ctx.role === 'school_admin'; }

function resultPipelineIntent(q) {
  const text = clean(q, 1200);
  // Draft-specific requests now use Phase 7B record-level listing/preview.
  if (draftPreviewIntent(text)) return null;
  if (!/\b(show|list|view|check|review|summari[sz]e|report|what|which|how many)\b/i.test(text)) return null;
  if (/\b(result|score)\b.{0,45}\b(processing overview|pipeline|workflow status|stage status)\b|\b(processing overview|result pipeline|result workflow status)\b/i.test(text)) return 'pipeline-overview';
  if (/\b(draft results?|results? awaiting publication|unpublished drafts?)\b/i.test(text)) return 'draft-overview';
  if (/\b(raw scores?|score submissions?)\b.{0,45}\b(awaiting processing|not processed|unprocessed|waiting to be processed)\b|\b(unprocessed score submissions?|scores? awaiting processing)\b/i.test(text)) return 'raw-pending-overview';
  return null;
}
function draftPreviewIntent(q) {
  const text = clean(q, 1200);
  if (!/\b(show|list|view|preview|inspect|display|find|open)\b/i.test(text)) return null;
  if (!/\b(draft\s+results?|result\s+drafts?)\b/i.test(text)) return null;
  if (/\b(preview|inspect|open|full|complete|details?)\b/i.test(text) || /\bstudentId\s*[:=]/i.test(text)) return 'draft-preview';
  return 'draft-list';
}
function formatDraftPreview(detail) {
  const student = detail.student || {};
  const cls = detail.class || {}, session = detail.session || {}, term = detail.term || {};
  const draft = detail.draft || {};
  const rows = Array.isArray(detail.rows) ? detail.rows : [];
  const lines = [
    `DRAFT RESULT PREVIEW — ${clean(student.name || 'Student', 100)} (${clean(student.id || '', 60)})`,
    `Class: ${clean(cls.name || cls.id || '—', 80)} | Session: ${clean(session.name || session.id || '—', 60)} | Term: ${clean(term.name || term.id || '—', 50)}`,
    `Status: DRAFT — NOT PUBLISHED${detail.stale ? ' (STALE: raw scores were edited after this draft was processed)' : ''}`,
    '',
    'Subject performance:'
  ];
  rows.slice(0, 30).forEach((r, i) => {
    const components = Array.isArray(r.components) && r.components.length
      ? r.components.map(c => `${clean(c.name, 30)} ${Number((r.assessmentScores || {})[c.id] || 0)}/${Number(c.max || 0)}`).join(', ')
      : `CA ${Number(r.ca || 0)}`;
    lines.push(`${i + 1}. ${clean(r.subject || r.subjectId || 'Subject', 80)} — ${components}; Exam ${Number(r.exam || 0)}/${Number(r.examMax || 0)}; Total ${Number(r.total || 0)}/100; Grade ${clean(r.grade || '—', 12)}; ${clean(r.remark || '', 30)}`);
  });
  if (rows.length > 30) lines.push(`Showing 30 of ${rows.length} subject records.`);
  lines.push('', `Processed draft summary: Total ${Number(draft.total || 0)}; Average ${draft.average == null ? '—' : Number(draft.average)}; Grade ${clean(draft.grade || '—', 12)}; Position ${draft.position == null ? '—' : draft.position} of ${draft.classSize == null ? '—' : draft.classSize}.`);
  if (detail.stale) lines.push('Important: the raw scores have changed since this draft was processed. The displayed subject rows reflect current raw scores, while the summary above is the stored processed draft snapshot. Reprocess through the normal result workflow before relying on the draft.');
  lines.push('This is a read-only preview using TrustRecord’s existing result-control service. It does not edit scores, recalculate or publish results.');
  return lines.join('\n');
}
function formatDraftList(items, meta = {}) {
  if (!items.length) return 'No previewable draft results were found for the selected filters. Drafts whose underlying raw-score records were unavailable were not reconstructed.';
  const lines = items.slice(0, 10).map((r, i) => {
    const d = r.draft || {}, s = r.student || {}, c = r.class || {}, se = r.session || {}, t = r.term || {};
    return `${i + 1}. ${clean(s.name || 'Student', 90)} (${clean(s.id || '', 50)}) — ${clean(c.name || c.id || 'Class', 60)}, ${clean(se.name || se.id || 'Session', 50)}, ${clean(t.name || t.id || 'Term', 40)}; average ${d.average == null ? '—' : Number(d.average)}, grade ${clean(d.grade || '—', 10)}${r.stale ? '; stale draft' : ''}.`;
  });
  return `Found ${Number(meta.total || items.length)} draft result(s); showing ${items.length} previewable record(s).\n${lines.join('\n')}\nThese are unpublished drafts. Ask “preview draft result studentId=...” to inspect one record. This list is read-only.`;
}

function formatResultPipeline(batches, intent, filters = {}) {
  const rows = (batches || []).filter(row =>
    (!filters.classId || String(row.classId) === String(filters.classId)) &&
    (!filters.sessionId || String(row.sessionId) === String(filters.sessionId)) &&
    (!filters.termId || String(row.termId) === String(filters.termId)) &&
    (intent !== 'draft-overview' || Number(row.drafts || 0) > 0) &&
    (intent !== 'raw-pending-overview' || Number(row.unprocessedRows || 0) > 0)
  );
  const scope = [filters.classId && `class ${filters.classId}`, filters.sessionId && `session ${filters.sessionId}`, filters.termId && `term ${filters.termId}`].filter(Boolean).join(', ');
  if (!rows.length) return `No matching ${intent === 'draft-overview' ? 'draft result batches' : intent === 'raw-pending-overview' ? 'unprocessed raw-score batches' : 'result-processing batches'} were found${scope ? ` for ${scope}` : ''}. This report describes records already present in TrustRecord; it does not infer missing teacher submissions.`;
  const totals = rows.reduce((a, r) => ({ raw: a.raw + Number(r.rawRows || 0), processedRaw: a.processedRaw + Number(r.processedRawRows || 0), pending: a.pending + Number(r.unprocessedRows || 0), drafts: a.drafts + Number(r.drafts || 0), published: a.published + Number(r.published || 0) }), { raw: 0, processedRaw: 0, pending: 0, drafts: 0, published: 0 });
  const lines = rows.slice(0, 15).map((r, i) => `${i + 1}. ${clean(r.className || r.classId || 'Class', 70)} — ${clean(r.sessionName || r.sessionId || 'Session', 50)}, ${clean(r.termName || r.termId || 'Term', 40)}: ${Number(r.rawRows || 0)} retained raw score row(s) (${Number(r.processedRawRows || 0)} processed, ${Number(r.unprocessedRows || 0)} awaiting processing), ${Number(r.drafts || 0)} draft result(s), ${Number(r.published || 0)} published student result(s)${r.publicationSource && r.publicationSource !== 'processedResults' ? ` [publication status read from ${r.publicationSource}]` : ''}${r.stale ? '; draft may be stale after score edits' : ''}.`);
  const heading = intent === 'draft-overview' ? 'Draft result overview' : intent === 'raw-pending-overview' ? 'Raw score processing overview' : 'Result-processing overview';
  return `${heading}${scope ? ` for ${scope}` : ''}. ${rows.length} batch(es): ${totals.raw} retained raw score row(s), ${totals.processedRaw} already processed, ${totals.pending} awaiting processing, ${totals.drafts} draft student result(s), and ${totals.published} published student result(s).\n${lines.join('\n')}${rows.length > 15 ? `\nShowing 15 of ${rows.length} batches.` : ''}\nThis is a read-only status report. It does not identify teachers who have not submitted, because an authoritative class-subject assignment matrix is not established by these batch records.`;
}

function academicOperationsIntent(q) {
  const text = clean(q, 1200);
  if (((/\b(student|learner|pupil)\b/i.test(text)) || /\bmy\s+(?:academic\s+)?results?\b/i.test(text)) && /\b(results?|scores?|performance|grades?)\b/i.test(text)
      && /\b(show|list|view|check|find|explain|retrieve|summari[sz]e)\b/i.test(text)) return 'student-results';
  if (/\b(examination|examinations|exam|exams|question papers?)\b/i.test(text)
      && /\b(show|list|view|check|pending|submitted|approved|rejected|status|how many|count)\b/i.test(text)) return 'examinations';
  if (!/\bmy\b/i.test(text) && /\b(raw scores?|score submissions?|result submissions?|results?)\b/i.test(text)
      && /\b(show|list|view|check|pending|submitted|processed|how many|count|status|summary)\b/i.test(text)) return 'score-submissions';
  return null;
}
function formatExaminationSummary(rows) {
  if (!rows.length) return 'There are no examinations in your authorized view.';
  const counts = {};
  rows.forEach(row => { const status = clean(row.status || 'unknown', 30).toLowerCase(); counts[status] = (counts[status] || 0) + 1; });
  const lines = rows.slice(0, 10).map((row, i) => `${i + 1}. ${clean(row.title || 'Untitled examination', 100)} — ${clean(row.className || row.classId || 'Class not specified', 60)}; ${clean(row.subjectName || row.subjectId || 'Subject not specified', 60)}; ${clean(row.status || 'unknown', 30)} (ID: ${clean(row.examId || row.id || '', 70)})`);
  const breakdown = Object.entries(counts).map(([status, count]) => `${status}: ${count}`).join('; ');
  return `I found ${rows.length} examination record${rows.length === 1 ? '' : 's'}. Status breakdown: ${breakdown}.\n${lines.join('\n')}${rows.length > 10 ? `\nShowing the first 10 of ${rows.length}.` : ''}`;
}
async function formatScoreSubmissionSummary(rows, schoolId) {
  if (!rows.length) return 'No score submissions were found for the selected filters.';

  // Resolve internal keys through the school's Academic Setup catalogues.
  const [sessionsSnap, termsSnap, classesSnap] = await Promise.all([
    db.ref(`sessions/${schoolId}`).once('value'),
    db.ref(`terms/${schoolId}`).once('value'),
    db.ref(`classes/${schoolId}`).once('value')
  ]);
  const toMap = (snap) => {
    const map = new Map();
    if (snap && snap.exists()) snap.forEach(child => {
      const value = child.val() || {};
      if (child.key) map.set(child.key, clean(value.name || value.title || '', 100));
    });
    return map;
  };
  const sessionNames = toMap(sessionsSnap);
  const termNames = toMap(termsSnap);
  const classNames = toMap(classesSnap);
  const readable = (map, id, fallback) => map.get(String(id || '')) || fallback;

  const groups = new Map();
  for (const row of rows) {
    const label = [
      readable(sessionNames, row.sessionId, 'Academic session name unavailable'),
      readable(termNames, row.termId, 'Term name unavailable'),
      readable(classNames, row.classId, 'Class name unavailable')
    ].join(' | ');
    const current = groups.get(label) || { total: 0, pending: 0, processed: 0 };
    current.total++;
    if (row.processed) current.processed++; else current.pending++;
    groups.set(label, current);
  }
  const lines = [...groups.entries()].slice(0, 10).map(([label, value]) =>
    `${label}: ${value.total} submission record(s), ${value.pending} awaiting processing, ${value.processed} processed`);
  const pending = rows.filter(row => !row.processed).length;
  return `I found ${rows.length} score-submission record(s) across ${groups.size} class/session/term group(s). ${pending} record(s) are awaiting processing and ${rows.length - pending} are processed.\n${lines.join('\n')}${groups.size > 10 ? `\nShowing 10 of ${groups.size} groups.` : ''}\nFor privacy, this summary does not display individual student scores.`;
}

function academicPerformanceIntent(q) {
  const text = clean(q, 1200);
  if (!/\b(show|list|view|analyse|analyze|check|identify|compare|summari[sz]e|report)\b/i.test(text)) return null;
  if (/\b(students?\s+who\s+(?:failed|are\s+failing)|failed\s+students?|subject\s+failures?)\b/i.test(text)) return 'failed-students';
  if (/\b(subject|course)\s+(?:performance|analysis|summary|results?)\b|\bperformance\s+by\s+(?:subject|course)\b/i.test(text)) return 'subject-performance';
  if (/\b(class|overall|academic)\s+performance\b|\bperformance\s+(?:summary|report|analysis)\b/i.test(text)) return 'class-performance';
  return null;
}
function academicGuidanceIntent(q) {
  const text = clean(q, 1200);
  if (!/\b(show|list|view|analyse|analyze|check|identify|compare|summari[sz]e|report|generate|recommend|give|provide)\b/i.test(text)) return null;
  if (/\b(student|learner|pupil)\b.{0,50}\b(progress report|academic report|performance report)\b|\b(progress report|academic report)\b.{0,50}\b(student|learner|pupil)\b/i.test(text)) return 'student-progress-report';
  if (/\b(subjects?|courses?)\b.{0,55}\b(need|needs|needing|requiring|for)\b.{0,25}\b(attention|review|improvement|support|teaching)\b|\b(weakest|underperforming)\s+(subjects?|courses?)\b/i.test(text)) return 'subject-attention';
  if (/\b(recommend|recommendations|suggestions)\b.{0,45}\b(academic|student|teaching|intervention|follow[- ]?up)\b|\b(academic|student|teaching)\b.{0,45}\b(recommendations|suggestions)\b/i.test(text)) return 'academic-recommendations';
  return null;
}
function formatStudentProgressReport(rows, filters = {}) {
  const visible = unlockedPublishedRows(rows);
  if (!visible.length) return 'No unlocked published academic records were found for this student and period. Locked, draft and unpublished results are excluded.';
  const byPeriod = new Map();
  visible.forEach(row => {
    const key = `${clean(row.sessionId || '—', 40)} / ${clean(row.termId || '—', 30)}`;
    if (!byPeriod.has(key)) byPeriod.set(key, []);
    byPeriod.get(key).push(row);
  });
  const lines = [`Academic progress report for ${clean(visible[0].studentName || 'Student', 90)} (${clean(filters.studentId || visible[0].studentId || '', 60)}).`, `Unlocked published result periods available: ${byPeriod.size}.`];
  [...byPeriod.entries()].slice(0, 8).forEach(([period, periodRows]) => {
    const row = periodRows[0];
    const failed = storedFailures(row);
    const subjects = Object.values(row.scoreDetails || {}).filter(d => Number.isFinite(Number(d && d.total)));
    lines.push(`${period}: average ${Number.isFinite(Number(row.average)) ? Number(row.average) : 'not recorded'}; overall grade ${clean(row.overallGrade || '—', 12)}; ${subjects.length} subject score(s); ${failed.length} failed subject(s)${failed.length ? ` (${failed.join(', ')})` : ''}.`);
  });
  if (visible.length > 8) lines.push(`Showing 8 of ${visible.length} published result records.`);
  lines.push('This report summarizes stored published records only; it does not create or change official grades.');
  return lines.join('\n');
}
function formatSubjectAttention(rows, filters = {}) {
  const visible = unlockedPublishedRows(rows);
  if (!visible.length) return 'No unlocked published result data is available for subject-attention analysis. Locked, draft and unpublished results are excluded.';
  const subjects = new Map();
  visible.forEach(row => Object.entries(row.scoreDetails || {}).forEach(([id, detail]) => {
    const name = clean(detail && detail.subjectName || id, 80);
    const item = subjects.get(name) || { assessed: 0, failed: 0 };
    if (Number.isFinite(Number(detail && detail.total))) item.assessed++;
    if (storedFailures({ scoreDetails: { [id]: detail } }).length) item.failed++;
    subjects.set(name, item);
  }));
  const ranked = [...subjects.entries()].filter(([, v]) => v.assessed > 0).map(([name, v]) => ({ name, ...v, rate: v.failed / v.assessed })).sort((a,b) => b.rate - a.rate || b.failed - a.failed);
  if (!ranked.length) return 'No subject score details were available for this analysis.';
  const lines = ranked.slice(0, 12).map((v, i) => `${i+1}. ${v.name}: ${v.failed} failed of ${v.assessed} assessed (${(v.rate*100).toFixed(1)}%).`);
  const flagged = ranked.filter(v => v.failed > 0);
  return `Subject review indicators for session ${clean(filters.sessionId || '—', 40)}, term ${clean(filters.termId || '—', 30)}${filters.classId ? `, class ${clean(filters.classId, 60)}` : ''}. These are descriptive failure rates, not a judgment of teacher quality.\n${lines.join('\n')}${flagged.length ? `\n${flagged.length} subject(s) have at least one recorded failure and may merit a review of topic coverage, assessment design and available learner support.` : '\nNo failed subject records were found.'}`;
}
function formatAcademicRecommendations(rows, filters = {}) {
  const visible = unlockedPublishedRows(rows);
  if (!visible.length) return 'There is not enough unlocked published result data to make academic recommendations. Locked, draft and unpublished results are excluded.';
  const subjectMap = new Map();
  const studentFlags = [];
  visible.forEach(row => {
    const failures = storedFailures(row);
    if (failures.length) studentFlags.push({ name: clean(row.studentName || 'Student', 90), id: clean(row.studentId || '', 60), failures });
    Object.entries(row.scoreDetails || {}).forEach(([id, detail]) => {
      const name = clean(detail && detail.subjectName || id, 80);
      const item = subjectMap.get(name) || { assessed: 0, failed: 0 };
      if (Number.isFinite(Number(detail && detail.total))) item.assessed++;
      if (storedFailures({ scoreDetails: { [id]: detail } }).length) item.failed++;
      subjectMap.set(name, item);
    });
  });
  const weakSubjects = [...subjectMap.entries()].filter(([, v]) => v.failed > 0).sort((a,b) => (b[1].failed/b[1].assessed) - (a[1].failed/a[1].assessed));
  const lines = [`Evidence reviewed: ${visible.length} unlocked published result record(s) for session ${clean(filters.sessionId || '—', 40)}, term ${clean(filters.termId || '—', 30)}${filters.classId ? `, class ${clean(filters.classId, 60)}` : ''}.`];
  if (studentFlags.length) lines.push(`Student follow-up: ${studentFlags.length} student result(s) contain stored failed subject grades. Review the individual subject records with the relevant teacher and student support team.`);
  if (weakSubjects.length) {
    lines.push('Subject-level suggestions:');
    weakSubjects.slice(0, 8).forEach(([name, v]) => lines.push(`- ${name}: review the scheme-of-work coverage, identify commonly missed learning objectives, and consider a short diagnostic assessment followed by targeted revision.`));
  }
  if (!studentFlags.length && !weakSubjects.length) lines.push('No stored failed subject indicators were found. Continue routine assessment and monitor the next published period.');
  lines.push('These are AI-generated suggestions for staff review, not diagnoses, official decisions or changes to student records. The available dataset does not establish causes such as attendance, teaching quality or home circumstances.');
  return lines.join('\n');
}

function academicInterventionIntent(q) {
  const text = clean(q, 1200);
  if (!/\b(show|list|view|analyse|analyze|check|identify|compare|summari[sz]e|report|find)\b/i.test(text)) return null;
  if (/\b(declin(?:e|ing)|drop(?:ped)?|worsen(?:ing)?)\b.{0,45}\b(performance|average|results?)\b|\b(performance|average|results?)\b.{0,45}\b(declin(?:e|ing)|drop(?:ped)?|worsen(?:ing)?)\b/i.test(text)) return 'declining-performance';
  if (/\b(multiple|two or more|2 or more)\b.{0,35}\b(fail(?:ed|ing)?|failures?)\b|\b(fail(?:ed|ing)?|failures?)\b.{0,35}\b(multiple|two or more|2 or more)\b/i.test(text)) return 'multiple-failures';
  if (/\b(at[- ]risk|academic attention|needs? (?:academic )?follow[- ]?up|requiring? (?:academic )?attention|students? who need help)\b/i.test(text)) return 'academic-attention';
  return null;
}
function academicFiltersFromQuestion(q) {
  const filters = {};
  for (const field of ['sessionId', 'termId', 'classId', 'compareSessionId', 'compareTermId', 'studentId']) {
    const match = q.match(new RegExp(`\\b${field}\\s*[:=]\\s*([a-z0-9_-]{1,80})`, 'i'));
    if (match) filters[field] = match[1];
  }
  const subject = q.match(/\bsubject(?:\s*id)?\s*[:=]\s*([a-z0-9_-]{1,80})/i);
  if (subject) filters.subjectId = subject[1];
  return filters;
}
function storedFailures(row) {
  return Object.entries(row.scoreDetails || {}).filter(([, detail]) => {
    const grade = clean(detail && detail.grade || '', 20);
    const remark = clean(detail && detail.remark || '', 40).toLowerCase();
    return remark === 'fail' || /^f(?:9)?$/i.test(grade);
  }).map(([subjectId, detail]) => clean(detail.subjectName || subjectId, 80));
}
function unlockedPublishedRows(rows) {
  return (rows || []).filter(r => !r.locked && r.unlocked !== false && r.scoreDetails && typeof r.scoreDetails === 'object');
}
function formatAcademicInterventions(currentRows, intent, filters = {}, comparisonRows = []) {
  const visible = unlockedPublishedRows(currentRows);
  const lockedCount = (currentRows || []).filter(r => r.locked).length;
  const scope = [filters.classId && `class ${filters.classId}`, filters.sessionId && `session ${filters.sessionId}`, filters.termId && `term ${filters.termId}`].filter(Boolean).join(', ');
  if (!visible.length) return `No unlocked published result data is available for academic intervention analysis${scope ? ` for ${scope}` : ''}. Draft, unpublished and locked results are excluded.`;
  if (intent === 'declining-performance') {
    const baseline = unlockedPublishedRows(comparisonRows);
    const byStudent = new Map(baseline.filter(r => r.studentId && Number.isFinite(Number(r.average))).map(r => [String(r.studentId), r]));
    const declines = visible.filter(r => r.studentId && Number.isFinite(Number(r.average)) && byStudent.has(String(r.studentId))).map(r => {
      const previous = byStudent.get(String(r.studentId));
      return { name: clean(r.studentName || r.student && r.student.name || previous.studentName || 'Student', 90), id: clean(r.studentId, 60), current: Number(r.average), previous: Number(previous.average), change: Number(r.average) - Number(previous.average) };
    }).filter(r => r.change < 0).sort((a,b) => a.change - b.change);
    if (!declines.length) return `No declining averages were found among students with unlocked published results in both comparison periods. ${baseline.length} comparison result(s) and ${visible.length} current result(s) were checked.${lockedCount ? ` ${lockedCount} locked current result(s) were excluded.` : ''}`;
    const lines = declines.slice(0, 15).map((r,i) => `${i+1}. ${r.name} (${r.id}) — ${r.previous} to ${r.current} (${r.change.toFixed(1)} points)`);
    return `I found ${declines.length} student(s) whose recorded average declined from session ${filters.compareSessionId}, term ${filters.compareTermId} to session ${filters.sessionId}, term ${filters.termId}${filters.classId ? ` in class ${filters.classId}` : ''}. This is an indicator for review, not a diagnosis.\n${lines.join('\n')}${declines.length > 15 ? `\nShowing 15 of ${declines.length}.` : ''}${lockedCount ? `\n${lockedCount} locked current result(s) were excluded.` : ''}`;
  }
  const flagged = visible.map(r => ({ name: clean(r.studentName || r.student && r.student.name || 'Student', 90), id: clean(r.studentId || '', 60), failures: storedFailures(r) })).filter(r => r.failures.length && (intent !== 'multiple-failures' || r.failures.length >= 2)).sort((a,b) => b.failures.length - a.failures.length);
  if (!flagged.length) return intent === 'multiple-failures' ? 'No students with two or more failed subject records were found in the unlocked published results.' : 'No failed subject records were found in the unlocked published results. No students were flagged by this rule.';
  const lines = flagged.slice(0, 15).map((r,i) => `${i+1}. ${r.name} (${r.id || 'ID unavailable'}) — ${r.failures.length} failed subject(s): ${r.failures.join(', ')}`);
  const heading = intent === 'multiple-failures' ? 'students with two or more failed subjects' : 'students flagged for academic follow-up because at least one published subject is recorded as failed';
  return `I found ${flagged.length} ${heading}${scope ? ` for ${scope}` : ''}. This is a review flag based on existing grades/remarks, not an automatic student classification.\n${lines.join('\n')}${flagged.length > 15 ? `\nShowing 15 of ${flagged.length}.` : ''}${lockedCount ? `\n${lockedCount} locked result(s) were excluded.` : ''}`;
}

function formatAcademicPerformance(rows, intent, filters = {}) {
  // listPublishedResults redacts locked results. Never derive score analytics from
  // those redacted rows, since their score payload is intentionally unavailable.
  const visible = rows.filter(r => !r.locked && r.unlocked !== false && r.scoreDetails && typeof r.scoreDetails === 'object');
  const lockedCount = rows.filter(r => r.locked).length;
  if (!visible.length) {
    return `No unlocked published result data is available for this analysis${lockedCount ? `; ${lockedCount} result(s) are locked by the school's access policy` : ''}. Draft and unpublished results are not included.`;
  }
  const scope = [filters.classId && `class ${filters.classId}`, filters.sessionId && `session ${filters.sessionId}`, filters.termId && `term ${filters.termId}`].filter(Boolean).join(', ');
  if (intent === 'failed-students') {
    const failures = [];
    visible.forEach(r => Object.entries(r.scoreDetails || {}).filter(([sid]) => !filters.subjectId || String(sid).toLowerCase() === String(filters.subjectId).toLowerCase()).forEach(([sid, detail]) => {
      const grade = clean(detail && detail.grade || '', 20);
      const remark = clean(detail && detail.remark || '', 40).toLowerCase();
      if (remark === 'fail' || /^f(?:9)?$/i.test(grade)) failures.push({ name: clean(r.studentName || r.student && r.student.name || 'Student', 90), id: clean(r.studentId || '', 60), subject: clean(detail.subjectName || sid, 80), grade: grade || 'Fail', average: detail.total });
    }));
    if (!failures.length) return `No failed subject records were found in the unlocked published results${scope ? ` for ${scope}` : ''}.`;
    const lines = failures.slice(0, 15).map((f, i) => `${i + 1}. ${f.name} (${f.id || 'ID unavailable'}) — ${f.subject}: ${f.grade}${Number.isFinite(Number(f.average)) ? `, ${f.average} marks` : ''}`);
    return `I found ${failures.length} failed subject record(s) in unlocked published results${scope ? ` for ${scope}` : ''}.\n${lines.join('\n')}${failures.length > 15 ? `\nShowing 15 of ${failures.length}.` : ''}${lockedCount ? `\n${lockedCount} locked result(s) were excluded.` : ''}`;
  }
  if (intent === 'subject-performance') {
    const subjects = new Map();
    visible.forEach(r => Object.entries(r.scoreDetails || {}).filter(([sid]) => !filters.subjectId || String(sid).toLowerCase() === String(filters.subjectId).toLowerCase()).forEach(([sid, detail]) => {
      const name = clean(detail.subjectName || sid, 80);
      const total = Number(detail.total);
      if (!Number.isFinite(total)) return;
      const item = subjects.get(name) || { count: 0, sum: 0, failed: 0 };
      item.count++; item.sum += total;
      if (String(detail.remark || '').toLowerCase() === 'fail' || /^f(?:9)?$/i.test(String(detail.grade || ''))) item.failed++;
      subjects.set(name, item);
    }));
    const list = [...subjects.entries()].sort((a,b) => (b[1].sum/b[1].count) - (a[1].sum/a[1].count));
    if (!list.length) return 'Published results were found, but they contain no usable subject-score details for analysis.';
    return `Subject performance${scope ? ` for ${scope}` : ''}, based on ${visible.length} unlocked published student result(s):\n` + list.slice(0, 15).map(([name,v],i) => `${i+1}. ${name}: average ${Math.round(v.sum/v.count*10)/10} across ${v.count} score(s); ${v.failed} failed`).join('\n') + (lockedCount ? `\n${lockedCount} locked result(s) were excluded.` : '');
  }
  const averages = visible.map(r => Number(r.average)).filter(Number.isFinite);
  const mean = averages.length ? Math.round(averages.reduce((a,b)=>a+b,0)/averages.length*10)/10 : null;
  const grades = {};
  visible.forEach(r => { const g = clean(r.overallGrade || 'Not graded', 20); grades[g] = (grades[g] || 0)+1; });
  return `Class/overall performance${scope ? ` for ${scope}` : ''}: ${visible.length} unlocked published student result(s) analysed${mean === null ? '' : `; mean student average ${mean}`} . Grade distribution: ${Object.entries(grades).map(([g,n])=>`${g}: ${n}`).join('; ')}.${lockedCount ? ` ${lockedCount} locked result(s) were excluded.` : ''} Draft and unpublished results are not included.`;
}

function formatStudentAcademicRecord(rawRows, publishedRows) {
  const lines = [];
  const locked = publishedRows.filter(r => r.locked);
  const available = publishedRows.filter(r => !r.locked);
  if (rawRows.length) {
    lines.push(`Raw score submissions: ${rawRows.length}`);
    rawRows.slice(0, 12).forEach((r, i) => {
      const subject = clean(r.subjectName || r.subjectId || 'Subject not specified', 70);
      const total = Number.isFinite(Number(r.total)) ? Number(r.total) : null;
      const status = r.processed ? 'processed into a result draft' : 'awaiting result processing';
      lines.push(`${i + 1}. ${subject} — ${total === null ? 'score not available' : `${total} marks`}${r.grade ? `; grade ${clean(r.grade, 12)}` : ''}; ${status}; session ${clean(r.sessionId || '—', 40)}, term ${clean(r.termId || '—', 30)}.`);
    });
    if (rawRows.length > 12) lines.push(`Showing 12 of ${rawRows.length} raw submissions.`);
  }
  if (available.length) {
    lines.push(`Published results available to view: ${available.length}`);
    available.slice(0, 8).forEach((r, i) => {
      lines.push(`${i + 1}. Session ${clean(r.sessionId || '—', 40)}, term ${clean(r.termId || '—', 30)} — average ${r.average ?? '—'}, grade ${clean(r.overallGrade || '—', 12)}, ${clean(r.overallRemark || '', 60)}.`);
    });
  }
  if (locked.length) lines.push(`${locked.length} published result(s) are locked by the school's result-access policy. Scores and grades are not shown until the required access is unlocked.`);
  if (!rawRows.length && !publishedRows.length) return 'I could not find academic score or result records for that student in the selected session and term.';
  return lines.join('\n');
}

function teacherOperationsIntent(q) {
  const text = clean(q, 1200);
  // How-to questions about clocking in/out are guidance, not attendance-record lookups.
  if (/\b(?:how do i|how to|where do i|where can i)\b/i.test(text) && /\bclock(?:\s*in|\s*out)|check in|check out\b/i.test(text)) return null;
  if (/\b(leave requests?|staff leave|teacher leave|leave applications?)\b/i.test(text) && /\b(show|list|view|check|pending|status|how many)\b/i.test(text)) return 'leave';
  if (/\b(clock(?:ed)?\s*in|clock(?:ed)?\s*out|staff attendance|teacher attendance|attendance report|days present|workload report)\b/i.test(text) || (/\battendance\b/i.test(text) && /\b(show|view|check|my|teacher|staff|report|summary)\b/i.test(text))) return 'attendance';
  if (/\b(timetable|teaching schedule|class schedule)\b/i.test(text) && /\b(show|view|check|display|my|for)\b/i.test(text)) return 'timetable';
  return null;
}
function parseTimetableTarget(q) {
  const text = clean(q, 1200);
  const classMatch = text.match(/\bclass(?:\s*id)?\s*[:=]\s*([a-z0-9_-]{1,80})/i);
  const armMatch = text.match(/\barm(?:\s*id)?\s*[:=]\s*([a-z0-9_-]{1,80})/i);
  return classMatch ? { classId: clean(classMatch[1], 80), armId: armMatch ? clean(armMatch[1], 80) : null } : null;
}
function formatLeaveRows(rows) {
  if (!rows.length) return 'There are no leave applications in your authorized view.';
  return `I found ${rows.length} leave application${rows.length === 1 ? '' : 's'}:\n` + rows.slice(0, 10).map((r, i) => `${i + 1}. ${clean(r.staffName || 'Staff member', 80)} — ${clean(r.type || 'leave', 30).replace(/_/g, ' ')}; ${clean(r.from, 10)} to ${clean(r.to, 10)}; ${clean(r.status || 'pending', 20)} (ID: ${clean(r.id, 60)})`).join('\n') + (rows.length > 10 ? `\nShowing the first 10 of ${rows.length}.` : '');
}
function formatClockTime(value) {
  if (!value) return 'Not recorded';
  const d = new Date(Number(value));
  return Number.isNaN(d.getTime()) ? 'Recorded' : d.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });
}

function generateTeacherAccessKey() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let key = 'TCH-';
  for (let i = 0; i < 6; i++) key += alphabet[crypto.randomInt(0, alphabet.length)];
  return key;
}

function parseAdmissionStatusCommand(question) {
  const q = clean(question, 1200);
  const m = q.match(/\b(?:mark|set|change|update)\s+(?:admission\s+)?(?:application\s+)?(?:id\s*)?([a-z0-9_-]{6,})\s+(?:status\s+)?(?:to|as)\s+(pending|reviewed|contacted|enrolled|declined)\b/i)
    || q.match(/\b(?:mark|set|change|update)\s+(?:admission\s+)?(?:application\s+)?(?:id\s*)?([a-z0-9_-]{6,})\s+(pending|reviewed|contacted|enrolled|declined)\b/i);
  if (!m) return null;
  return { applicationId: m[1], status: m[2].toLowerCase() };
}
function looksLikeAdmissionList(q) {
  return /\b(admission|admissions|applicant|applicants|applications)\b/i.test(q)
    && /\b(show|list|view|check|how many|count|display|find|what|pending|status)\b/i.test(q);
}
function looksLikeTranscriptList(q) {
  return /\b(transcript|transcripts)\b/i.test(q)
    && /\b(show|list|view|check|how many|count|display|find)\b/i.test(q);
}
function directoryRequest(q, kind) {
  const noun = kind === 'students' ? /\b(students|pupils|learners)\b/i : /\b(teachers|teaching staff)\b/i;
  return noun.test(q) && /\b(show|list|view|display|find|who|directory)\b/i.test(q) && !/\bhow many\b|\bcount\b/i.test(q);
}
function formatDirectory(result, kind) {
  const label = kind === 'students' ? 'student' : 'teacher';
  const rows = (result.rows || []).slice(0, 10);
  const heading = `I found ${result.total || 0} ${label}${(result.total || 0) === 1 ? '' : 's'} in ${result.scopeLabel || 'your authorized directory'}.`;
  if (!rows.length) return heading;
  const lines = rows.map((row, i) => {
    const name = clean(row.name || row.fullName || 'Name not provided', 90);
    const id = clean(row.studentId || row.teacherId || row.id || '', 60);
    const extra = kind === 'students' ? (row.className ? ` — ${clean(row.className, 50)}` : '') : (row.subjects && row.subjects.length ? ` — ${row.subjects.slice(0, 3).map(x => clean(x, 35)).join(', ')}` : '');
    return `${i + 1}. ${name}${extra}${id ? ` (ID: ${id})` : ''}`;
  });
  return `${heading}\n${lines.join('\n')}${(result.total || 0) > rows.length ? `\nShowing the first ${rows.length} of ${result.total}.` : ''}`;
}

function studentLookupQuery(q) {
  const text = clean(q, 1200);
  const m = text.match(/\b(?:find|locate|look\s+up|view|show)\s+(?:the\s+)?(?:student|learner|pupil)(?:\s+(?:profile|record|details))?\s*(?:named|called|with\s+(?:id|student\s+id)|id|:)?\s*["']?([^"'?.!,;]{2,100})["']?\s*\??$/i);
  if (!m) return null;
  const target = clean(m[1], 100);
  return target.length >= 2 ? target : null;
}
function teacherLookupQuery(q) {
  const text = clean(q, 1200);
  const m = text.match(/\b(?:find|locate|look\s+up|view|show)\s+(?:the\s+)?teacher(?:\s+(?:profile|record|details))?\s*(?:named|called|with\s+(?:id|teacher\s+id)|id|:)?\s*["']?([^"'?.!,;]{2,100})["']?\s*\??$/i);
  if (!m) return null;
  const target = clean(m[1], 100);
  return target.length >= 2 ? target : null;
}
function formatTeacherProfile(row, includeContacts = false) {
  const name = clean(row.name || row.fullName || 'Name not provided', 100);
  const subjects = Array.isArray(row.subjects) ? row.subjects : (Array.isArray(row.assignedSubjects) ? row.assignedSubjects : []);
  const classes = Array.isArray(row.classes) ? row.classes : (Array.isArray(row.assignedClasses) ? row.assignedClasses : []);
  const fields = [
    `Teacher: ${name}`,
    `Teacher ID: ${clean(row.teacherId || row.id || 'Not available', 80)}`,
    `Status: ${clean(row.status || 'active', 30)}`,
    `Subjects: ${subjects.length ? subjects.map(x => clean(typeof x === 'object' ? (x.name || x.id) : x, 60)).join(', ') : 'Not assigned'}`,
    `Classes: ${classes.length ? classes.map(x => clean(typeof x === 'object' ? (x.name || x.id) : x, 60)).join(', ') : 'Not assigned'}`
  ];
  if (row.qualification) fields.push(`Qualification: ${clean(row.qualification, 100)}`);
  if (row.specialization) fields.push(`Specialization: ${clean(row.specialization, 100)}`);
  if (includeContacts && row.phone) fields.push(`Phone: ${clean(row.phone, 40)}`);
  if (includeContacts && row.email) fields.push(`Email: ${clean(row.email, 120)}`);
  return fields.join('\n');
}

function formatStudentProfile(row) {
  const name = clean(row.name || row.fullName || 'Name not provided', 100);
  const status = clean(row.status || 'active', 30);
  const fields = [
    `Student: ${name}`,
    `Student ID: ${clean(row.studentId || row.id || 'Not available', 80)}`,
    `Admission Number: ${clean(row.admissionNumber || 'Not available', 80)}`,
    `Class: ${clean(row.className || row.classId || 'Not assigned', 80)}`,
    `Status: ${status}`,
  ];
  if (row.gender) fields.push(`Gender: ${clean(row.gender, 20)}`);
  return fields.join('\n');
}


function parseStudentManagementCommand(q) {
  const text = clean(q, 1200);
  let m;
  if ((m = text.match(/^update\s+student\s+([a-z0-9_-]{2,80})\s*:\s*(.+)$/i))) {
    const data = { studentId: m[1] };
    for (const part of m[2].split(/[;,]/)) {
      const pair = part.match(/^\s*(name|gender|dateOfBirth|dob|phone|email|address|parentName|parentPhone|classId|armId|admissionNumber)\s*=\s*(.*?)\s*$/i);
      if (pair && pair[2]) data[pair[1]] = clean(pair[2], 300);
    }
    return Object.keys(data).length > 1 ? { action: 'students.update', data } : null;
  }
  if ((m = text.match(/^(?:reset|change)\s+(?:the\s+)?password\s+for\s+(?:student\s+)?([a-z0-9_-]{2,80})$/i))) return { action: 'students.resetPassword', data: { studentId: m[1] } };
  if ((m = text.match(/^mark\s+student\s+([a-z0-9_-]{2,80})\s+as\s+alumni(?:\s+because\s+(.+))?$/i))) return { action: 'students.markAlumni', data: { studentId: m[1], reason: clean(m[2] || 'Completed schooling', 200) } };
  if ((m = text.match(/^reactivate\s+(?:alumni\s+)?student\s+([a-z0-9_-]{2,80})\s+in\s+classId\s*=\s*([a-z0-9_-]+)\s+armId\s*=\s*([a-z0-9_-]+)$/i))) return { action: 'students.reactivate', data: { studentId: m[1], classId: m[2], armId: m[3] } };
  if ((m = text.match(/^transfer\s+student\s+([a-z0-9_-]{2,80})\s+into\s+classId\s*=\s*([a-z0-9_-]+)(?:\s+armId\s*=\s*([a-z0-9_-]+))?(?:\s+reason\s*=\s*(.+))?$/i))) return { action: 'students.transfer', data: { studentId: m[1].toUpperCase(), classId: m[2], ...(m[3] ? { armId: m[3] } : {}), ...(m[4] ? { reason: clean(m[4], 200) } : {}) } };
  return null;
}
function canManageStudentRecords(ctx, action) {
  if (!ctx || !ctx.schoolId || !ctx.userId) return false;
  if (ctx.role === 'school_admin') return true;
  if (ctx.role !== 'office') return false;
  if (action === 'students.update') return ['registrar', 'principal'].includes(ctx.officeType);
  if (action === 'students.resetPassword') return ctx.officeType === 'registrar';
  if (action === 'students.transfer') return false; // Cross-school enrollment is restricted to School Admin.
  return ctx.officeType === 'principal';
}
function studentActionLabel(action) {
  return ({ 'students.update': 'update this student record', 'students.resetPassword': 'reset this student password', 'students.markAlumni': 'move this student to alumni', 'students.reactivate': 'reactivate this student', 'students.transfer': 'enroll this student through the transfer workflow' })[action] || 'perform this student operation';
}


function parseScoreCorrectionRequest(q) {
  const text = clean(q, 1200);
  if (!/^request\s+(?:a\s+)?score\s+correction\b/i.test(text)) return null;
  const fields = {};
  for (const part of text.replace(/^request\s+(?:a\s+)?score\s+correction\s*/i, '').split(/[;\n]/)) {
    const m = part.match(/^\s*(studentId|classId|sessionId|termId|subjectId|ca|exam|reason)\s*[:=]\s*(.*?)\s*$/i);
    if (m) fields[m[1].toLowerCase()] = m[2];
  }
  const data = {
    studentId: clean(fields.studentid, 80), classId: clean(fields.classid, 80),
    sessionId: clean(fields.sessionid, 80), termId: clean(fields.termid, 80),
    subjectId: clean(fields.subjectid, 80), reason: clean(fields.reason, 300)
  };
  if (!data.studentId || !data.classId || !data.sessionId || !data.termId || !data.subjectId || !data.reason) return { incomplete: true };
  if (fields.ca === undefined && fields.exam === undefined) return { incomplete: true };
  const number = (v) => v === undefined ? undefined : Number(v);
  data.ca = number(fields.ca); data.exam = number(fields.exam);
  if ((data.ca !== undefined && (!Number.isFinite(data.ca) || data.ca < 0 || data.ca > 100)) || (data.exam !== undefined && (!Number.isFinite(data.exam) || data.exam < 0 || data.exam > 100))) return { invalid: 'The requested CA and exam scores must be valid numbers between 0 and 100.' };
  return { data };
}
function correctionRequestIntent(q) {
  const text = clean(q, 1000);
  if (/\b(show|list|view)\b.*\b(pending\s+)?result\s+correction\s+requests?\b/i.test(text)) return 'list';
  const approve = text.match(/^approve\s+result\s+correction\s+request\s+([a-z0-9_-]{4,100})$/i);
  if (approve) return { action: 'approve', requestId: approve[1] };
  const reject = text.match(/^reject\s+result\s+correction\s+request\s+([a-z0-9_-]{4,100})(?:\s+reason\s*=\s*(.+))?$/i);
  if (reject) return { action: 'reject', requestId: reject[1], reason: clean(reject[2] || 'Rejected by authorized reviewer', 250) };
  return null;
}
function formatCorrectionRequests(rows) {
  if (!rows.length) return 'There are no pending result correction requests.';
  return `Pending result correction requests (${rows.length}):\n` + rows.slice(0, 15).map((r, i) => {
    const d = r.requested || {};
    const changes = [d.ca !== undefined ? `CA → ${d.ca}` : '', d.exam !== undefined ? `Exam → ${d.exam}` : ''].filter(Boolean).join(', ');
    return `${i + 1}. ${r.id} — ${clean(d.studentId, 60)} / ${clean(d.subjectId, 60)}; ${changes}; requested by ${clean(r.requesterName || r.requesterId, 80)}; reason: ${clean(d.reason, 180)}`;
  }).join('\n') + (rows.length > 15 ? `\nShowing 15 of ${rows.length}.` : '') + '\nThese are requests only; no scores have been changed.';
}

function summarizeAdmission(a) {
  return {
    id: clean(a.id, 100),
    name: clean(a.fullName || a.applicantName || a.name || [a.firstName, a.lastName].filter(Boolean).join(' '), 100) || 'Name not provided',
    status: clean(a.status || 'pending', 30).toLowerCase(),
    submittedAt: clean(a.submittedAt || a.createdAt || '', 40)
  };
}

async function pendingRef(ctx) {
  return db.ref(`ai/pendingActions/${ctx.schoolId}/${ctx.userId}`);
}
async function audit(ctx, action, targetId, detail) {
  const id = `AIA${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  await db.ref(`ai/actionAudit/${id}`).set({
    id, timestamp: Date.now(), schoolId: ctx.schoolId, userId: ctx.userId || null,
    role: ctx.role, officeType: ctx.officeType || null, action,
    targetId: clean(targetId, 100), detail: clean(detail, 300), success: true
  });
}

function parseSubjectCreationCommand(q) {
  const text = clean(q, 1200);
  if (!/^(?:please\s+)?(?:create|add)\s+(?:a\s+)?subject\b/i.test(text)) return null;
  const name = text.match(/\bname\s*[:=]\s*[\"']?([^,;\"']{2,100})/i);
  const code = text.match(/\bcode\s*[:=]\s*[\"']?([a-z0-9_-]{2,20})/i);
  const category = text.match(/\bcategory\s*[:=]\s*[\"']?([^,;\"']{2,40})/i);
  if (!name || !code) return { incomplete: true };
  return { name: clean(name[1], 100), code: clean(code[1], 20).toUpperCase(), category: category ? clean(category[1], 40) : 'Core' };
}

function parseClassCreationCommand(q) {
  const text = clean(q, 1200);
  const m = text.match(/^(?:please\s+)?(?:create|add)\s+(?:a\s+)?class\s+(?:named\s+|called\s+)?([a-z0-9][a-z0-9 _-]{0,79})$/i);
  if (!m) return null;
  const name = clean(m[1], 80).replace(/\s+/g, ' ');
  if (!name || /^(named|called)$/i.test(name)) return { incomplete: true };
  return { name };
}

const ADMIN_WORKSPACE_DESTINATIONS = Object.freeze([
  { key: 'dashboard', label: 'School dashboard', href: '/admin-landing.html', terms: /\b(dashboard|home|overview)\b/i, description: 'School-wide overview and administration.' },
  { key: 'admissions', label: 'Admissions', href: '/admissions.html', terms: /\b(admissions?|applicants?)\b/i, description: 'Review and manage admission applications.' },
  { key: 'settings', label: 'School settings', href: '/settings.html', terms: /\b(settings?|configuration)\b/i, description: 'Review school configuration.' },
  { key: 'finance', label: 'Bursar and finance', href: '/bursar.html', terms: /\b(finance|bursar|fees?|payments?|debtors?)\b/i, description: 'Open the school finance workspace.' },
  { key: 'examinations', label: 'Examination office', href: '/examination-office.html', terms: /\b(examinations?|exam office|results?)\b/i, description: 'Open examination and result operations.' },
  { key: 'registrar', label: 'Registrar office', href: '/registrar.html', terms: /\b(registrar|student registration|student records)\b/i, description: 'Open registrar and student administration.' }
]);

function workspaceNavigationIntent(question) {
  const q = clean(question, 500);
  if (!/\b(open|go to|take me to|show me|navigate to|launch)\b/i.test(q)) return null;
  const matches = ADMIN_WORKSPACE_DESTINATIONS.filter(item => item.terms.test(q));
  return matches.length === 1 ? matches[0] : null;
}

function workspaceCapabilityIntent(question) {
  return /\b(what can you do|what can i do|available actions|help me operate|admin capabilities|your capabilities)\b/i.test(clean(question, 500));
}


// Machine-readable capability catalogue for the Universal AI Control Engine.
// This describes only operations already implemented by this registry; it does
// not grant permissions or create new backend capabilities.
const CAPABILITY_CATALOG = Object.freeze([
  { id: 'workspace.navigation', label: 'Open authorized workspaces', verbs: ['open','navigate','launch'], roles: ['school_admin'], mode: 'navigation' },
  { id: 'students.lookup', label: 'Find and inspect student records', verbs: ['find','search','show','open','view'], roles: ['school_admin','office'], mode: 'read' },
  { id: 'students.directory', label: 'List authorized student directory', verbs: ['list','show','count'], roles: ['school_admin','office'], mode: 'read' },
  { id: 'students.register', label: 'Register a student', verbs: ['register','enrol','enroll','add'], roles: ['school_admin','registrar','principal'], mode: 'write-confirmed' },
  { id: 'teachers.lookup', label: 'Find and inspect teacher records', verbs: ['find','search','show','open','view'], roles: ['school_admin','office'], mode: 'read' },
  { id: 'teachers.manage', label: 'Manage teacher records and assignments', verbs: ['update','assign','remove','activate','deactivate'], roles: ['school_admin'], mode: 'write-confirmed' },
  { id: 'subjects.create', label: 'Create academic subjects', verbs: ['create','add'], roles: ['school_admin'], mode: 'write-confirmed' },
  { id: 'subjects.allocate', label: 'Allocate subjects to teachers', verbs: ['assign','remove'], roles: ['school_admin'], mode: 'write-confirmed' },
  { id: 'classes.create', label: 'Create classes', verbs: ['create','add'], roles: ['school_admin'], mode: 'write-confirmed' },
  { id: 'admissions.review', label: 'Review admission applications', verbs: ['list','show','review','update'], roles: ['school_admin','authorized_office'], mode: 'read-or-confirmed-write' },
  { id: 'results.inspect', label: 'Inspect result pipeline and draft results', verbs: ['show','list','view','preview'], roles: ['school_admin','authorized_office','teacher'], mode: 'read' },
  { id: 'results.correction', label: 'Request or review result corrections', verbs: ['request','approve','reject','list'], roles: ['school_admin','teacher'], mode: 'confirm-or-review' },
  { id: 'academic.reports', label: 'Review academic performance and progress', verbs: ['analyze','report','summarize','compare'], roles: ['school_admin','authorized_office'], mode: 'read' },
  { id: 'coordination.monitor', label: 'Monitor office coordination', verbs: ['monitor','review','follow up'], roles: ['school_admin','leadership_office'], mode: 'read-or-confirmed-action' }
]);
function capabilityCatalog(ctx) {
  const role = String(ctx && ctx.role || 'public');
  const office = String(ctx && ctx.officeType || '');
  return CAPABILITY_CATALOG.filter(item => item.roles.includes(role) ||
    (item.roles.includes('authorized_office') && role === 'office') ||
    (item.roles.includes('leadership_office') && role === 'office' && ['principal','vice_principal','vice_principal_academics','vice_principal_admin','head_teacher'].includes(office)))
    .map(({id,label,verbs,mode}) => ({id,label,verbs,mode}));
}

async function handle({ question, ctx }) {
  const q = clean(question, 1200);

  if (!q || !ctx || !ctx.schoolId) return null;

  // Phase 14: conversational navigation and a capability launcher. Destinations
  // are a fixed allowlist; no model-generated URL is ever executed.
  if (ctx.role === 'school_admin') {
    if (workspaceCapabilityIntent(q)) {
      const items = ADMIN_WORKSPACE_DESTINATIONS.map(item => ({
        title: item.label, description: item.description,
        actions: [{ label: 'Open workspace', href: item.href, primary: true }]
      }));
      return { handled: true, answer: 'You can open these verified school workspaces directly from this conversation. Choose a workspace below; your normal login and page permissions still apply.', intent: 'WORKSPACE_CAPABILITIES', tool: 'workspace.launcher', provider: 'native', ui: [{ type: 'list', icon: '▦', title: 'School administration workspaces', subtitle: 'Choose where you want to work.', items: items.map(x => ({ title: x.title, description: x.description })), actions: items.map(x => x.actions[0]) }] };
    }
    const destination = workspaceNavigationIntent(q);
    if (destination) return {
      handled: true, answer: `Opening ${destination.label}. You can return to the AI workspace whenever you need another task.`,
      intent: 'WORKSPACE_NAVIGATION', tool: `workspace.${destination.key}`, provider: 'native',
      links: [{ label: `Open ${destination.label}`, href: destination.href }],
      ui: [{ type: 'text', icon: '↗', title: destination.label, subtitle: destination.description, content: 'This opens the existing TrustRecord workspace. Its own authentication, role checks and school-scoped services remain in force.', expanded: true, actions: [{ label: `Open ${destination.label}`, href: destination.href, primary: true }] }]
    };
  }

  // Phase 7C: correction requests are routed for review. Teachers may request
  // changes only to their own identifiable raw submissions; only School Admin
  // can approve/reject and invoke the existing result-control correction service.
  const correctionIntent = correctionRequestIntent(q);
  if (correctionIntent === 'list') {
    if (ctx.role !== 'school_admin') return { handled: true, answer: 'Only the School Administrator can review school-wide result correction requests.', intent: 'ACTION_FORBIDDEN', tool: 'results.correction.list', provider: 'native' };
    const snap = await db.ref(`ai/resultCorrectionRequests/${ctx.schoolId}`).once('value');
    const rows = [];
    if (snap.exists()) snap.forEach(child => { const v = child.val() || {}; if (v.status === 'pending') rows.push({ id: child.key, ...v }); });
    rows.sort((a,b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
    await audit(ctx, 'results.correction.list', 'school-scope', `Viewed ${rows.length} pending correction request(s)`).catch(() => {});
    return { handled: true, answer: formatCorrectionRequests(rows), intent: 'ACTION_READ', tool: 'results.correction.list', provider: 'native', suggestions: rows[0] ? [`Approve result correction request ${rows[0].id}`, `Reject result correction request ${rows[0].id}`] : ['Show draft results'] };
  }
  if (correctionIntent && typeof correctionIntent === 'object') {
    if (ctx.role !== 'school_admin' || !ctx.userId) return { handled: true, answer: 'Only the authenticated School Administrator can approve or reject result correction requests.', intent: 'ACTION_FORBIDDEN', tool: `results.correction.${correctionIntent.action}`, provider: 'native' };
    const requestSnap = await db.ref(`ai/resultCorrectionRequests/${ctx.schoolId}/${correctionIntent.requestId}`).once('value');
    const request = requestSnap.val();
    if (!request || request.status !== 'pending') return { handled: true, answer: 'That correction request was not found or is no longer pending.', intent: 'ACTION_NOT_FOUND', tool: `results.correction.${correctionIntent.action}`, provider: 'native' };
    const action = correctionIntent.action === 'approve' ? 'results.correction.approve' : 'results.correction.reject';
    const data = { requestId: correctionIntent.requestId, reason: correctionIntent.reason || '' };
    await (await pendingRef(ctx)).set({ action, schoolId: ctx.schoolId, userId: ctx.userId, data, createdAt: Date.now(), expiresAt: Date.now() + 2 * 60 * 1000 });
    return { handled: true, answer: correctionIntent.action === 'approve'
      ? `Please confirm approval of correction request ${correctionIntent.requestId}. The existing result-control service will validate and save the requested score change, then recalculate any affected draft. Published results cannot be edited. Reply Confirm or Cancel. This confirmation expires in 2 minutes.`
      : `Please confirm rejection of correction request ${correctionIntent.requestId}. Reason: ${data.reason}. No score will be changed. Reply Confirm or Cancel. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: action, provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }
  const correctionRequest = parseScoreCorrectionRequest(q);
  if (correctionRequest) {
    if (correctionRequest.incomplete) return { handled: true, answer: 'To request a correction, provide studentId, classId, sessionId, termId, subjectId, at least one of ca or exam, and a reason. Example: Request score correction studentId=STU123; classId=JSS1; sessionId=2026; termId=T1; subjectId=MATH; exam=65; reason=The paper was re-marked.', intent: 'ACTION_INPUT_REQUIRED', tool: 'results.correction.request', provider: 'native' };
    if (correctionRequest.invalid) return { handled: true, answer: correctionRequest.invalid, intent: 'ACTION_INVALID', tool: 'results.correction.request', provider: 'native' };
    if (!['teacher', 'school_admin'].includes(ctx.role) || !ctx.userId) return { handled: true, answer: 'Only the submitting teacher or School Administrator can request a score correction through the AI.', intent: 'ACTION_FORBIDDEN', tool: 'results.correction.request', provider: 'native' };
    const school = await getSchool(ctx.schoolId);
    let detail;
    try { detail = await resultControlService.getResultDetail(school, correctionRequest.data); }
    catch (err) { return { handled: true, answer: 'I could not locate that student result. Check the student, class, session, term and subject IDs.', intent: 'ACTION_NOT_FOUND', tool: 'results.correction.request', provider: 'native' }; }
    if (detail.status === 'published') return { handled: true, answer: 'This result is already published. The AI cannot request a raw-score edit against a published result; use the school’s formal published-result correction/withdrawal policy.', intent: 'ACTION_CONFLICT', tool: 'results.correction.request', provider: 'native' };
    const row = (detail.rows || []).find(r => String(r.subjectId || '').toLowerCase() === correctionRequest.data.subjectId.toLowerCase());
    if (!row || !row.rawKey) return { handled: true, answer: 'I could not find a raw score row for that subject and student in the selected period.', intent: 'ACTION_NOT_FOUND', tool: 'results.correction.request', provider: 'native' };
    const rawSnap = await db.ref(`rawResults/${ctx.schoolId}/${row.rawKey}`).once('value');
    const raw = rawSnap.val();
    if (!raw || String(raw.studentId) !== correctionRequest.data.studentId || String(raw.subjectId || '').toLowerCase() !== correctionRequest.data.subjectId.toLowerCase()) return { handled: true, answer: 'The underlying score record could not be safely verified. No request was created.', intent: 'ACTION_CONFLICT', tool: 'results.correction.request', provider: 'native' };
    if (ctx.role === 'teacher') {
      const submittingTeacher = String(raw.teacherId || raw.teacherUid || raw.submittedBy || raw.teacher || '');
      if (!submittingTeacher || submittingTeacher !== String(ctx.teacherId || ctx.userId)) return { handled: true, answer: 'You can request corrections only for score records that TrustRecord identifies as submitted by your teacher account. This record does not have a matching submitter identity.', intent: 'ACTION_FORBIDDEN', tool: 'results.correction.request', provider: 'native' };
    }
    const components = Array.isArray(raw.assessmentComponents) ? raw.assessmentComponents : [];
    if (correctionRequest.data.ca !== undefined && components.length > 1) return { handled: true, answer: 'This score uses multiple assessment components. Please use the existing result editor to request component-specific changes; the AI will not guess which component “CA” refers to.', intent: 'ACTION_INPUT_REQUIRED', tool: 'results.correction.request', provider: 'native' };
    const id = `RC${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const record = {
      id, schoolId: ctx.schoolId, status: 'pending', rawKey: row.rawKey,
      requesterId: ctx.userId, requesterRole: ctx.role, requesterName: clean(ctx.displayName || ctx.fullName || ctx.email || ctx.userId, 100),
      createdAt: Date.now(),
      target: { studentId: correctionRequest.data.studentId, classId: correctionRequest.data.classId, sessionId: correctionRequest.data.sessionId, termId: correctionRequest.data.termId, subjectId: correctionRequest.data.subjectId },
      original: { ca: Number(raw.caScore || 0), exam: Number(raw.examScore || 0) },
      requested: { ...(correctionRequest.data.ca !== undefined ? { ca: correctionRequest.data.ca } : {}), ...(correctionRequest.data.exam !== undefined ? { exam: correctionRequest.data.exam } : {}), reason: correctionRequest.data.reason }
    };
    await db.ref(`ai/resultCorrectionRequests/${ctx.schoolId}/${id}`).set(record);
    await audit(ctx, 'results.correction.request', id, `Requested score correction for ${record.target.studentId}/${record.target.subjectId}`).catch(() => {});
    return { handled: true, answer: `Correction request ${id} has been submitted for School Administrator review.\nStudent: ${record.target.studentId}\nSubject: ${record.target.subjectId}\nCurrent CA/Exam: ${record.original.ca}/${record.original.exam}\nRequested: ${record.requested.ca === undefined ? 'unchanged' : `CA ${record.requested.ca}`} / ${record.requested.exam === undefined ? 'unchanged' : `Exam ${record.requested.exam}`}\nReason: ${record.requested.reason}\n\nNo score has been changed. The request is now awaiting authorization.`, intent: 'ACTION_COMPLETED', tool: 'results.correction.request', provider: 'native', suggestions: ['Show my results', 'Show draft results'] };
  }


  // Phase 7A: read-only result pipeline visibility. Uses the existing result-control
  // overview so the AI reports raw/draft/published stages without changing records.
  const pipelineIntent = resultPipelineIntent(q);
  if (pipelineIntent) {
    const allowed = ctx.role === 'school_admin' || (ctx.role === 'office' && [
      'examination_office', 'principal', 'vice_principal_academics', 'internal_audit'
    ].includes(ctx.officeType));
    if (!allowed) return { handled: true, answer: 'Your account or office is not authorized to view the result-processing overview.', intent: 'ACTION_FORBIDDEN', tool: `academic.${pipelineIntent}`, provider: 'native' };
    try {
      const school = await getSchool(ctx.schoolId);
      const filters = academicFiltersFromQuestion(q);
      const overview = await resultControlService.getProcessingOverview(school);
      const answer = formatResultPipeline(overview.batches || [], pipelineIntent, filters);
      await audit(ctx, `academic.${pipelineIntent}`, filters.classId || 'school-scope', `Viewed result pipeline status across ${overview.batches?.length || 0} batch(es)`).catch(() => {});
      return { handled: true, answer, intent: 'ACTION_READ', tool: `academic.${pipelineIntent}`, provider: 'native', suggestions: ['Show draft results sessionId=2026 termId=T1', 'Show unprocessed score submissions sessionId=2026 termId=T1'] };
    } catch (err) {
      console.error('[AI result pipeline]', err && err.message);
      return { handled: true, answer: 'I could not retrieve the result-processing overview right now. Please try again.', intent: 'ACTION_FAILED', tool: `academic.${pipelineIntent}`, provider: 'native' };
    }
  }

  // Phase 7B: read-only draft result listing and preview through the same
  // result-control service used by the School Admin result preview.
  const draftIntent = draftPreviewIntent(q);
  if (draftIntent) {
    const allowed = ctx.role === 'school_admin' || (ctx.role === 'office' && [
      'examination_office', 'principal', 'vice_principal_academics', 'internal_audit'
    ].includes(ctx.officeType));
    if (!allowed) return { handled: true, answer: 'Your account or office is not authorized to inspect draft results.', intent: 'ACTION_FORBIDDEN', tool: `academic.${draftIntent}`, provider: 'native' };
    try {
      const filters = academicFiltersFromQuestion(q);
      if (draftIntent === 'draft-preview' && !filters.studentId) return { handled: true, answer: 'Please include the student ID to preview a draft, for example: “Preview draft result studentId=STU123 classId=JSS1 sessionId=2026 termId=T1”.', intent: 'ACTION_NEEDS_INPUT', tool: `academic.${draftIntent}`, provider: 'native' };
      const school = await getSchool(ctx.schoolId);
      const result = await resultControlService.listDraftResults(school, { ...filters, limit: draftIntent === 'draft-preview' ? 1 : 10 });
      const answer = draftIntent === 'draft-preview'
        ? (result.results[0] ? formatDraftPreview(result.results[0]) : 'No matching draft result was found for that student and period. Published results are not treated as drafts, and no result was changed.')
        : formatDraftList(result.results || [], result);
      await audit(ctx, `academic.${draftIntent}`, filters.studentId || filters.classId || 'school-scope', `Viewed ${result.shown || 0} draft result preview(s); ${result.skipped || 0} could not be safely previewed`).catch(() => {});
      return { handled: true, answer, intent: 'ACTION_READ', tool: `academic.${draftIntent}`, provider: 'native', suggestions: ['Preview draft result studentId=STU123 classId=JSS1 sessionId=2026 termId=T1', 'Show draft results sessionId=2026 termId=T1'] };
    } catch (err) {
      console.error('[AI draft result preview]', err && err.message);
      return { handled: true, answer: 'I could not retrieve the draft result preview right now. Please try again.', intent: 'ACTION_FAILED', tool: `academic.${draftIntent}`, provider: 'native' };
    }
  }

  // Phase 6E: evidence-based academic progress reports and recommendations.
  // All insights use the existing published-result service; no student data is changed.
  const guidanceIntent = academicGuidanceIntent(q);
  if (guidanceIntent) {
    const allowed = ctx.role === 'school_admin' || (ctx.role === 'office' && [
      'examination_office', 'principal', 'vice_principal_academics', 'internal_audit'
    ].includes(ctx.officeType));
    if (!allowed) return { handled: true, answer: 'Your account or office is not authorized to view academic guidance reports.', intent: 'ACTION_FORBIDDEN', tool: `academic.${guidanceIntent}`, provider: 'native' };
    try {
      const filters = academicFiltersFromQuestion(q);
      if (!filters.sessionId || !filters.termId) return { handled: true, answer: 'Please specify sessionId and termId, for example: “Show subject review indicators sessionId=2026 termId=T1 classId=JSS1”.', intent: 'ACTION_NEEDS_INPUT', tool: `academic.${guidanceIntent}`, provider: 'native' };
      if (guidanceIntent === 'student-progress-report' && !filters.studentId) return { handled: true, answer: 'Please include the student ID, for example: “Show student progress report studentId=STU123 sessionId=2026 termId=T1”.', intent: 'ACTION_NEEDS_INPUT', tool: `academic.${guidanceIntent}`, provider: 'native' };
      const school = await getSchool(ctx.schoolId);
      const result = await resultsService.listPublishedResults(school, {
        sessionId: filters.sessionId, termId: filters.termId, classId: filters.classId,
        studentId: filters.studentId
      });
      const rows = result.results || [];
      const answer = guidanceIntent === 'student-progress-report'
        ? formatStudentProgressReport(rows, filters)
        : guidanceIntent === 'subject-attention'
          ? formatSubjectAttention(rows, filters)
          : formatAcademicRecommendations(rows, filters);
      await audit(ctx, `academic.${guidanceIntent}`, filters.studentId || filters.classId || 'school-scope', `Reviewed ${rows.length} published records for academic guidance`).catch(() => {});
      return { handled: true, answer, intent: 'ACTION_READ', tool: `academic.${guidanceIntent}`, provider: 'native', suggestions: ['Show subject review indicators sessionId=2026 termId=T1', 'Give academic recommendations sessionId=2026 termId=T1 classId=JSS1'] };
    } catch (err) {
      console.error('[AI academic guidance]', err && err.message);
      return { handled: true, answer: 'I could not prepare the academic guidance report right now. Please try again.', intent: 'ACTION_FAILED', tool: `academic.${guidanceIntent}`, provider: 'native' };
    }
  }

  // Phase 6D: academic intervention indicators. This remains read-only and
  // relies exclusively on published, unlocked results and stored grades/averages.
  const interventionIntent = academicInterventionIntent(q);
  if (interventionIntent) {
    const allowed = ctx.role === 'school_admin' || (ctx.role === 'office' && [
      'examination_office', 'principal', 'vice_principal_academics', 'internal_audit'
    ].includes(ctx.officeType));
    if (!allowed) return { handled: true, answer: 'Your account or office is not authorized to view academic intervention indicators.', intent: 'ACTION_FORBIDDEN', tool: `academic.${interventionIntent}`, provider: 'native' };
    try {
      const school = await getSchool(ctx.schoolId);
      const filters = academicFiltersFromQuestion(q);
      if (!filters.sessionId || !filters.termId) return { handled: true, answer: 'Please specify sessionId and termId, for example: “Show students needing academic attention sessionId=2026 termId=T1”.', intent: 'ACTION_NEEDS_INPUT', tool: `academic.${interventionIntent}`, provider: 'native' };
      if (interventionIntent === 'declining-performance' && (!filters.compareSessionId || !filters.compareTermId)) return { handled: true, answer: 'To compare declining performance, provide compareSessionId and compareTermId as the earlier period, alongside sessionId and termId for the current period.', intent: 'ACTION_NEEDS_INPUT', tool: `academic.${interventionIntent}`, provider: 'native' };
      const current = await resultsService.listPublishedResults(school, { sessionId: filters.sessionId, termId: filters.termId, classId: filters.classId });
      let comparison = { results: [] };
      if (interventionIntent === 'declining-performance') comparison = await resultsService.listPublishedResults(school, { sessionId: filters.compareSessionId, termId: filters.compareTermId, classId: filters.classId });
      const rows = current.results || [];
      await audit(ctx, `academic.${interventionIntent}`, filters.classId || 'school-scope', `Reviewed ${rows.length} published records for academic intervention indicators`).catch(() => {});
      return { handled: true, answer: formatAcademicInterventions(rows, interventionIntent, filters, comparison.results || []), intent: 'ACTION_READ', tool: `academic.${interventionIntent}`, provider: 'native', suggestions: ['Show students with multiple failed subjects sessionId=2026 termId=T1', 'Show declining performance sessionId=2026 termId=T1 compareSessionId=2025 compareTermId=T3'] };
    } catch (err) {
      console.error('[AI academic interventions]', err && err.message);
      return { handled: true, answer: 'I could not analyse academic intervention indicators right now. Please try again.', intent: 'ACTION_FAILED', tool: `academic.${interventionIntent}`, provider: 'native' };
    }
  }

  // Phase 6C: read-only academic performance intelligence. Analytics use only
  // unlocked published results returned by the existing result service.
  const performanceIntent = academicPerformanceIntent(q);
  if (performanceIntent) {
    const allowed = ctx.role === 'school_admin' || (ctx.role === 'office' && [
      'examination_office', 'principal', 'vice_principal_academics', 'internal_audit'
    ].includes(ctx.officeType));
    if (!allowed) return { handled: true, answer: 'Your account or office is not authorized to view school academic performance analytics.', intent: 'ACTION_FORBIDDEN', tool: `academic.${performanceIntent}`, provider: 'native' };
    try {
      const school = await getSchool(ctx.schoolId);
      const filters = academicFiltersFromQuestion(q);
      if (!filters.sessionId || !filters.termId) {
        return { handled: true, answer: 'Please specify both sessionId and termId, for example: “Show class performance sessionId=2026 termId=T1 classId=JSS1”.', intent: 'ACTION_NEEDS_INPUT', tool: `academic.${performanceIntent}`, provider: 'native' };
      }
      const result = await resultsService.listPublishedResults(school, filters);
      const rows = result.results || [];
      await audit(ctx, `academic.${performanceIntent}`, filters.classId || 'school-scope', `Analysed ${rows.length} published result records; locked records excluded from score calculations`).catch(() => {});
      return { handled: true, answer: formatAcademicPerformance(rows, performanceIntent, filters), intent: 'ACTION_READ', tool: `academic.${performanceIntent}`, provider: 'native', suggestions: ['Show subject performance sessionId=2026 termId=T1', 'Show students who failed sessionId=2026 termId=T1'] };
    } catch (err) {
      console.error('[AI academic performance]', err && err.message);
      return { handled: true, answer: 'I could not analyse academic performance right now. Please try again.', intent: 'ACTION_FAILED', tool: `academic.${performanceIntent}`, provider: 'native' };
    }
  }

  // Phase 6A: read-only academic operations. All records are retrieved through the
  // existing examination and results services; this layer never calculates or publishes results.
  const academicIntent = (ctx.role === 'student' || !/\bmy\s+(?:academic\s+)?results?\b/i.test(q)) ? academicOperationsIntent(q) : null;
  if (academicIntent) {
    const isTeacher = ctx.role === 'teacher' && !!ctx.teacherId;
    const isAdmin = ctx.role === 'school_admin';
    const isStudentSelf = academicIntent === 'student-results' && ctx.role === 'student' && !!ctx.studentId;
    const officeAllowed = ctx.role === 'office' && (
      academicIntent === 'examinations'
        ? ['examination_office', 'principal', 'vice_principal_academics'].includes(ctx.officeType)
        : ['examination_office', 'principal', 'vice_principal_academics', 'internal_audit'].includes(ctx.officeType)
    );
    const resultsOfficeAllowed = ctx.role === 'office' && ['examination_office', 'principal', 'vice_principal_academics', 'registrar'].includes(ctx.officeType);
    if (academicIntent === 'student-results' && !isAdmin && !resultsOfficeAllowed && !isStudentSelf) {
      return { handled: true, answer: "Your account or office is not authorized to view this student's academic results.", intent: 'ACTION_FORBIDDEN', tool: 'academic.studentResults', provider: 'native' };
    }
    if (academicIntent !== 'student-results' && !isAdmin && !officeAllowed && !(isTeacher && academicIntent === 'examinations')) {
      return { handled: true, answer: 'Your account or office is not authorized to view these academic records.', intent: 'ACTION_FORBIDDEN', tool: `academic.${academicIntent}`, provider: 'native' };
    }
    try {
      const school = await getSchool(ctx.schoolId);
      if (academicIntent === 'student-results') {
        const idMatch = q.match(/\b(?:student\s+id|studentId|student)\s*[:=]?\s*([A-Z0-9][A-Z0-9_-]{2,79})\b/i);
        const targetId = isStudentSelf ? String(ctx.studentId) : (idMatch ? idMatch[1] : '');
        if (!targetId) return { handled: true, answer: 'Please include the student ID, for example: “Show results for student STU123”.', intent: 'ACTION_NEEDS_INPUT', tool: 'academic.studentResults', provider: 'native' };
        if (isStudentSelf && idMatch && String(idMatch[1]).toLowerCase() !== String(ctx.studentId).toLowerCase()) {
          return { handled: true, answer: 'Students can only view their own academic records.', intent: 'ACTION_FORBIDDEN', tool: 'academic.studentResults', provider: 'native' };
        }
        const filters = { studentId: targetId };
        for (const field of ['sessionId', 'termId']) {
          const match = q.match(new RegExp(`\\b${field}\\s*[:=]\\s*([a-z0-9_-]{1,80})`, 'i'));
          if (match) filters[field] = match[1];
        }
        const [rawResult, publishedResult] = await Promise.all([
          resultsService.listRawResults(school, filters),
          resultsService.listPublishedResults(school, filters)
        ]);
        // Students see only published results; raw submissions are internal academic records.
        const rawRows = isStudentSelf ? [] : (rawResult.results || []);
        const publishedRows = publishedResult.results || [];
        await audit(ctx, 'academic.studentResults.read', targetId, `Viewed ${rawRows.length} raw and ${publishedRows.length} published result records`).catch(() => {});
        return { handled: true, answer: formatStudentAcademicRecord(rawRows, publishedRows), intent: 'ACTION_READ', tool: 'academic.studentResults', provider: 'native', suggestions: ['Show score submission summary', 'Show pending score submissions'] };
      }
      if (academicIntent === 'examinations') {
        const statusMatch = q.match(/\b(pending|submitted|approved|rejected|draft|archived)\b/i);
        let result;
        if (isTeacher) {
          const teacherSnap = await db.ref(`teachers/${ctx.schoolId}/${ctx.teacherId}`).once('value');
          if (!teacherSnap.exists()) return { handled: true, answer: 'I could not find the teacher profile linked to your account.', intent: 'ACTION_NOT_FOUND', tool: 'academic.examinations', provider: 'native' };
          const teacher = { id: ctx.teacherId, ...teacherSnap.val() };
          result = await examinationsService.listTeacherExaminations(school, teacher, {});
        } else {
          result = await examinationsService.listExaminations(school, statusMatch ? { status: statusMatch[1].toLowerCase() } : {});
        }
        const rows = result.examinations || [];
        await audit(ctx, 'academic.examinations.list', 'authorized-scope', `Viewed ${rows.length} examination records`).catch(() => {});
        return { handled: true, answer: formatExaminationSummary(rows), intent: 'ACTION_READ', tool: 'academic.examinations.list', provider: 'native', suggestions: ['Show pending examinations', 'Show score submission summary'] };
      }
      if (!isAdmin && !officeAllowed) return { handled: true, answer: 'Only the School Administrator and specifically authorized academic offices can view score-submission summaries.', intent: 'ACTION_FORBIDDEN', tool: 'academic.scoreSubmissions.summary', provider: 'native' };
      const filters = {};
      for (const field of ['sessionId', 'termId', 'classId']) {
        const match = q.match(new RegExp(`\\b${field}\\s*[:=]\\s*([a-z0-9_-]{1,80})`, 'i'));
        if (match) filters[field] = match[1];
      }
      if (/\bpending\b/i.test(q)) filters.pendingOnly = true;
      const result = await resultsService.listRawResults(school, filters);
      const rows = result.results || [];
      await audit(ctx, 'academic.scoreSubmissions.summary', 'authorized-scope', `Viewed summary for ${rows.length} score submissions`).catch(() => {});
      return { handled: true, answer: await formatScoreSubmissionSummary(rows, school.id), intent: 'ACTION_READ', tool: 'academic.scoreSubmissions.summary', provider: 'native', suggestions: ['Show pending examinations', 'Show examination status'] };
    } catch (err) {
      if (/not available to your office|not permitted|not authorized/i.test(String(err && err.message))) return { handled: true, answer: 'Your account or office is not authorized to view these academic records.', intent: 'ACTION_FORBIDDEN', tool: `academic.${academicIntent}`, provider: 'native' };
      console.error('[AI academic operations]', err && err.message);
      return { handled: true, answer: 'I could not retrieve the academic records right now. Please try again.', intent: 'ACTION_FAILED', tool: `academic.${academicIntent}`, provider: 'native' };
    }
  }

  // Phase 5D: read-only teacher/staff operations, routed through existing HR and timetable services.
  // Student attendance/timetable questions belong to the student-native handlers;
  // do not misclassify phrases such as 'my attendance' as staff operations.
  let opsIntent = ['student', 'result_checker', 'public'].includes(ctx.role) ? null : teacherOperationsIntent(q);
  // Teachers' personal timetable questions must use the role-aware native
  // timetable handler, which filters lessons by teacherId and resolves
  // subject/class names. The generic timetable action is for authorized
  // administrators and offices viewing a selected class timetable.
  if (ctx.role === 'teacher' && opsIntent === 'timetable') opsIntent = null;
  if (opsIntent) {
    const school = await getSchool(ctx.schoolId);
    const isTeacher = ctx.role === 'teacher' && !!ctx.teacherId;
    const isAdmin = ctx.role === 'school_admin';
    const isOffice = ctx.role === 'office' && !!ctx.officeType;
    if (!isTeacher && !isAdmin && !isOffice) {
      return { handled: true, answer: 'This teacher operation is available only to the relevant authenticated teacher, School Administrator or an authorized school office.', intent: 'ACTION_FORBIDDEN', tool: `teachers.${opsIntent}`, provider: 'native' };
    }
    const actor = isTeacher
      ? { officeType: 'teacher', teacherId: ctx.teacherId, id: ctx.teacherId, fullName: ctx.displayName || 'Teacher' }
      : { officeType: isAdmin ? 'principal' : ctx.officeType, officeId: ctx.officeId || ctx.userId, id: ctx.officeId || ctx.userId, fullName: ctx.displayName || ctx.email || 'School user' };
    try {
      if (opsIntent === 'leave') {
        const result = await staffHrService.leaveList(school, actor);
        let rows = result.leave || [];
        if (/\bpending\b/i.test(q)) rows = rows.filter(r => String(r.status || '').toLowerCase() === 'pending');
        if (/\bapproved\b/i.test(q)) rows = rows.filter(r => String(r.status || '').toLowerCase() === 'approved');
        await audit(ctx, 'staff.leave.list', 'authorized-scope', `Viewed ${rows.length} leave applications`).catch(() => {});
        return { handled: true, answer: formatLeaveRows(rows), intent: 'ACTION_READ', tool: 'staff.leave.list', provider: 'native', suggestions: ['Show pending leave requests', 'Show my attendance'] };
      }
      if (opsIntent === 'attendance') {
        if (isTeacher) {
          const date = new Date().toISOString().slice(0, 10);
          const snap = await db.ref(`officeAttendance/${ctx.schoolId}/${date}/${ctx.teacherId}`).once('value');
          const row = snap.val() || {};
          const answer = `Your attendance for ${date}:\nClock-in: ${formatClockTime(row.clockIn)}\nClock-out: ${formatClockTime(row.clockOut)}\nStatus: ${row.clockIn ? (row.clockOut ? 'Clocked out' : 'Currently clocked in') : 'No clock-in recorded'}.`;
          await audit(ctx, 'teacher.attendance.self', ctx.teacherId, 'Viewed own attendance').catch(() => {});
          return { handled: true, answer, intent: 'ACTION_READ', tool: 'teacher.attendance.self', provider: 'native', suggestions: ['Show my leave requests', 'Show my timetable'] };
        }
        const daysMatch = q.match(/\b(\d{1,2})\s+days?\b/i);
        const result = await staffHrService.attendanceSummary(school, actor, { days: daysMatch ? Number(daysMatch[1]) : 14 });
        const rows = (result.rows || []).filter(r => /teacher/i.test(r.role || '') || actor.officeType === 'principal' || actor.officeType === 'vice_principal' || actor.officeType === 'vice_principal_admin' || actor.officeType === 'human_resources' || actor.officeType === 'school_administration' || actor.officeType === 'internal_audit');
        const summary = rows.slice(0, 10).map((r, i) => `${i + 1}. ${clean(r.name, 80)} — ${r.daysPresent}/${result.days} days`).join('\n');
        await audit(ctx, 'staff.attendance.summary', 'authorized-scope', `Viewed ${result.days}-day attendance summary`).catch(() => {});
        return { handled: true, answer: rows.length ? `Teacher attendance summary for the last ${result.days} days:\n${summary}${rows.length > 10 ? `\nShowing 10 of ${rows.length} teachers.` : ''}` : `No teacher attendance records were found in the authorized view for the last ${result.days} days.`, intent: 'ACTION_READ', tool: 'staff.attendance.summary', provider: 'native', suggestions: ['Show pending leave requests', 'List teachers'] };
      }
      if (opsIntent === 'timetable') {
        const timetableOffices = new Set(['principal', 'vice_principal', 'vice_principal_academics', 'head_teacher', 'hod', 'academic_coordinator', 'examination', 'registrar', 'school_administration']);
        if (isOffice && !timetableOffices.has(ctx.officeType)) return { handled: true, answer: 'Your office is not authorized to view class timetables.', intent: 'ACTION_FORBIDDEN', tool: 'timetable.read', provider: 'native' };
        let target = parseTimetableTarget(q);
        if (isTeacher && !target) {
          const teacherSnap = await db.ref(`teachers/${ctx.schoolId}/${ctx.teacherId}`).once('value');
          const teacher = teacherSnap.val() || {};
          const assigned = Array.isArray(teacher.classes) ? teacher.classes : Array.isArray(teacher.assignedClasses) ? teacher.assignedClasses : [];
          const first = assigned[0];
          const classId = typeof first === 'object' ? (first.id || first.classId) : first;
          if (classId) target = { classId: String(classId), armId: null };
          if (!target) return { handled: true, answer: 'I could not identify a class assigned to your teacher account. Ask your School Administrator to check your class assignments, or specify classId=CLASS_ID.', intent: 'ACTION_NEEDS_DETAILS', tool: 'teacher.timetable', provider: 'native' };
        }
        if (!target) return { handled: true, answer: 'Please specify the class ID, for example: Show timetable for classId=JSS1; armId=A.', intent: 'ACTION_NEEDS_DETAILS', tool: 'timetable.read', provider: 'native' };
        if (isTeacher) {
          const teacherSnap = await db.ref(`teachers/${ctx.schoolId}/${ctx.teacherId}`).once('value');
          const teacher = teacherSnap.val() || {};
          const assigned = [...(Array.isArray(teacher.classes) ? teacher.classes : []), ...(Array.isArray(teacher.assignedClasses) ? teacher.assignedClasses : [])].map(x => String(typeof x === 'object' ? (x.id || x.classId) : x));
          if (!assigned.includes(String(target.classId))) return { handled: true, answer: 'Your teacher account is not assigned to that class, so I cannot display its timetable.', intent: 'ACTION_FORBIDDEN', tool: 'teacher.timetable', provider: 'native' };
        }
        const result = await timetableService.loadTimetable(school, target);
        const slots = Object.entries(result.timetable || {}).slice(0, 30).map(([slot, value]) => `${clean(slot, 50)}: ${clean(typeof value === 'object' ? (value.subjectName || value.subject || value.teacherName || JSON.stringify(value)) : value, 100)}`);
        await audit(ctx, 'timetable.read', `${target.classId}${target.armId ? `_${target.armId}` : ''}`, 'Viewed class timetable').catch(() => {});
        return { handled: true, answer: result.message === 'No timetable has been created for this class.' ? `No timetable has been created for class ${target.classId}${target.armId ? `, arm ${target.armId}` : ''}.` : `Timetable for class ${target.classId}${target.armId ? `, arm ${target.armId}` : ''}:\n${slots.join('\n') || 'The timetable contains no displayable entries.'}${Object.keys(result.timetable || {}).length > slots.length ? '\nShowing the first 30 entries.' : ''}`, intent: 'ACTION_READ', tool: 'timetable.read', provider: 'native', suggestions: ['Show my attendance', 'Show my leave requests'] };
      }
    } catch (err) {
      if (/not available to your office|not permitted|not authorized/i.test(String(err && err.message))) return { handled: true, answer: 'Your account or office is not authorized to view this information.', intent: 'ACTION_FORBIDDEN', tool: `teachers.${opsIntent}`, provider: 'native' };
      console.error('[AI teacher operations]', err && err.message);
      return { handled: true, answer: 'I could not retrieve that information right now. Please check the record or try again.', intent: 'ACTION_FAILED', tool: `teachers.${opsIntent}`, provider: 'native' };
    }
  }

  // Phase 4B: confirm and execute student lifecycle changes through existing services.
  const actionRef = ctx.userId ? await pendingRef(ctx) : null;
  const storedAction = actionRef ? (await actionRef.once('value')).val() : null;
  // Phase 15: subject creation through the existing Academic Setup service.
  const subjectCreate = parseSubjectCreationCommand(q);
  if (subjectCreate) {
    if (ctx.role !== 'school_admin' || !ctx.userId) return { handled: true, answer: 'Only the authenticated School Administrator can create subjects through the AI.', intent: 'ACTION_FORBIDDEN', tool: 'subjects.create', provider: 'native' };
    if (subjectCreate.incomplete) return { handled: true, answer: 'Please provide both a subject name and a unique subject code. Example: Create subject name: Mathematics, code: MTH, category: Core.', intent: 'ACTION_INPUT_REQUIRED', tool: 'subjects.create', provider: 'native', suggestions: ['Create subject name: Mathematics, code: MTH, category: Core'] };
    const subjectsSnap = await db.ref(`subjects/${ctx.schoolId}`).once('value');
    let duplicate = false;
    if (subjectsSnap.exists()) subjectsSnap.forEach(child => { const value = child.val() || {}; if (String(value.code || '').toUpperCase() === subjectCreate.code || String(value.name || '').trim().toLowerCase() === subjectCreate.name.toLowerCase()) duplicate = true; });
    if (duplicate) return { handled: true, answer: `A subject with the name “${subjectCreate.name}” or code “${subjectCreate.code}” already exists. No changes were made.`, intent: 'ACTION_CONFLICT', tool: 'subjects.create', provider: 'native' };
    await actionRef.set({ action: 'subjects.create', schoolId: ctx.schoolId, userId: ctx.userId, data: subjectCreate, createdAt: Date.now(), expiresAt: Date.now() + 2 * 60 * 1000 });
    return { handled: true, answer: `Review this new subject before creation:\nSubject: ${subjectCreate.name}\nCode: ${subjectCreate.code}\nCategory: ${subjectCreate.category}\n\nNothing has been saved yet. Confirm to create this subject or Cancel. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: 'subjects.create', provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }
  if (storedAction && storedAction.action === 'subjects.create') {
    if (Number(storedAction.expiresAt || 0) < Date.now()) { await actionRef.remove(); return { handled: true, answer: 'That subject-creation confirmation has expired. Please submit the command again.', intent: 'ACTION_EXPIRED', tool: storedAction.action, provider: 'native' }; }
    if (CANCEL_WORDS.test(q)) { await actionRef.remove(); return { handled: true, answer: 'Subject creation cancelled. No subject was created.', intent: 'ACTION_CANCELLED', tool: storedAction.action, provider: 'native' }; }
    if (CONFIRM_WORDS.test(q)) {
      if (ctx.role !== 'school_admin' || storedAction.schoolId !== ctx.schoolId || storedAction.userId !== ctx.userId) { await actionRef.remove(); return { handled: true, answer: 'This subject-creation confirmation is not valid for your account.', intent: 'ACTION_FORBIDDEN', tool: storedAction.action, provider: 'native' }; }
      const school = await getSchool(ctx.schoolId);
      const result = await academicService.createSubject(school, storedAction.data, ctx.email || ctx.displayName || ctx.userId);
      await actionRef.remove();
      await audit(ctx, 'subjects.create', result.subjectId, `Created subject ${result.subject.name} (${result.subject.code})`).catch(() => {});
      return { handled: true, answer: `Subject created successfully.\nName: ${result.subject.name}\nCode: ${result.subject.code}\nSubject ID: ${result.subjectId}\nCategory: ${result.subject.category}`, intent: 'ACTION_COMPLETED', tool: storedAction.action, provider: 'native', suggestions: ['List subjects', `Assign ${result.subject.name} to a teacher`] };
    }
    return { handled: true, answer: `Subject creation is awaiting confirmation: ${storedAction.data.name} (${storedAction.data.code}). Reply Confirm or Cancel.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: storedAction.action, provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }

  const classCreate = parseClassCreationCommand(q);
  if (classCreate) {
    if (ctx.role !== 'school_admin' || !ctx.userId) return { handled: true, answer: 'Only the authenticated School Administrator can create a school class through the AI.', intent: 'ACTION_FORBIDDEN', tool: 'classes.create', provider: 'native' };
    if (classCreate.incomplete) return { handled: true, answer: 'Please provide the class name. Example: Create class JSS1.', intent: 'ACTION_INPUT_REQUIRED', tool: 'classes.create', provider: 'native' };
    const school = await getSchool(ctx.schoolId);
    const existing = await db.ref(`classes/${ctx.schoolId}`).orderByChild('name').equalTo(classCreate.name).once('value');
    if (existing.exists()) return { handled: true, answer: `A class named ${classCreate.name} already exists. No changes were made.`, intent: 'ACTION_CONFLICT', tool: 'classes.create', provider: 'native' };
    await actionRef.set({ action: 'classes.create', schoolId: ctx.schoolId, userId: ctx.userId, data: classCreate, createdAt: Date.now(), expiresAt: Date.now() + 2 * 60 * 1000 });
    return { handled: true, answer: `I am ready to create this class:\nClass name: ${classCreate.name}\nSchool: ${clean(school.name || school.schoolName || ctx.schoolId, 100)}\n\nNothing has been created yet. Reply Confirm to create the class or Cancel. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: 'classes.create', provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }
  if (storedAction && storedAction.action === 'classes.create') {
    if (Number(storedAction.expiresAt || 0) < Date.now()) {
      await actionRef.remove();
      return { handled: true, answer: 'That class-creation confirmation has expired. Please submit the command again.', intent: 'ACTION_EXPIRED', tool: storedAction.action, provider: 'native' };
    }
    if (CANCEL_WORDS.test(q)) {
      await actionRef.remove();
      return { handled: true, answer: 'Class creation cancelled. No class was created.', intent: 'ACTION_CANCELLED', tool: storedAction.action, provider: 'native' };
    }
    if (CONFIRM_WORDS.test(q)) {
      if (ctx.role !== 'school_admin' || storedAction.schoolId !== ctx.schoolId || storedAction.userId !== ctx.userId) {
        await actionRef.remove();
        return { handled: true, answer: 'This class-creation confirmation is not valid for your account.', intent: 'ACTION_FORBIDDEN', tool: storedAction.action, provider: 'native' };
      }
      const school = await getSchool(ctx.schoolId);
      const result = await academicService.createClass(school, storedAction.data, ctx.email || ctx.displayName || ctx.userId);
      await actionRef.remove();
      await audit(ctx, 'classes.create', result.classId, `Created class ${result.class.name}`).catch(() => {});
      return { handled: true, answer: `Class created successfully.\nName: ${result.class.name}\nClass ID: ${result.classId}\n\nThe class is now available in the school's class records.`, intent: 'ACTION_COMPLETED', tool: storedAction.action, provider: 'native', suggestions: ['List classes', `Show students in ${result.class.name}`] };
    }
    return { handled: true, answer: `A class creation is awaiting confirmation: ${storedAction.data.name}. Reply Confirm to create it or Cancel to leave the school records unchanged.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: storedAction.action, provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }

  if (storedAction && ['results.correction.approve', 'results.correction.reject'].includes(storedAction.action)) {
    if (Number(storedAction.expiresAt || 0) < Date.now()) {
      await actionRef.remove();
      return { handled: true, answer: 'That correction-review confirmation has expired. Please submit the review command again.', intent: 'ACTION_EXPIRED', tool: storedAction.action, provider: 'native' };
    }
    if (CANCEL_WORDS.test(q)) {
      await actionRef.remove();
      return { handled: true, answer: 'Correction review cancelled. The request remains pending and no score was changed.', intent: 'ACTION_CANCELLED', tool: storedAction.action, provider: 'native' };
    }
    if (CONFIRM_WORDS.test(q)) {
      if (ctx.role !== 'school_admin' || storedAction.schoolId !== ctx.schoolId || storedAction.userId !== ctx.userId) {
        await actionRef.remove();
        return { handled: true, answer: 'This correction-review confirmation is not valid for your account.', intent: 'ACTION_FORBIDDEN', tool: storedAction.action, provider: 'native' };
      }
      const id = storedAction.data.requestId;
      const ref = db.ref(`ai/resultCorrectionRequests/${ctx.schoolId}/${id}`);
      const snap = await ref.once('value');
      const request = snap.val();
      if (!request || request.status !== 'pending') {
        await actionRef.remove();
        return { handled: true, answer: 'The correction request is no longer pending. No score was changed.', intent: 'ACTION_CONFLICT', tool: storedAction.action, provider: 'native' };
      }
      if (storedAction.action === 'results.correction.reject') {
        await ref.update({ status: 'rejected', reviewedAt: Date.now(), reviewedBy: ctx.userId, reviewReason: clean(storedAction.data.reason, 250) });
        await actionRef.remove();
        await audit(ctx, 'results.correction.reject', id, 'Correction request rejected; no score changed').catch(() => {});
        return { handled: true, answer: `Correction request ${id} has been rejected. No score was changed.`, intent: 'ACTION_COMPLETED', tool: storedAction.action, provider: 'native' };
      }
      const rawRef = db.ref(`rawResults/${ctx.schoolId}/${request.rawKey}`);
      const rawSnap = await rawRef.once('value');
      const raw = rawSnap.val();
      if (!raw || String(raw.studentId) !== String(request.target.studentId) || String(raw.subjectId || '').toLowerCase() !== String(request.target.subjectId).toLowerCase()) {
        await actionRef.remove();
        return { handled: true, answer: 'The underlying score record no longer matches this request. Refresh and investigate manually; no score was changed.', intent: 'ACTION_CONFLICT', tool: storedAction.action, provider: 'native' };
      }
      if (Number(raw.caScore || 0) !== Number(request.original.ca || 0) || Number(raw.examScore || 0) !== Number(request.original.exam || 0)) {
        await actionRef.remove();
        return { handled: true, answer: 'The original score has changed since this request was submitted. This request is now stale; create a fresh correction request after reviewing the current record. No score was changed.', intent: 'ACTION_CONFLICT', tool: storedAction.action, provider: 'native' };
      }
      const school = await getSchool(ctx.schoolId);
      const edit = { rawKey: request.rawKey, note: `AI correction request ${id}: ${request.requested.reason}` };
      if (request.requested.ca !== undefined) edit.ca = request.requested.ca;
      if (request.requested.exam !== undefined) edit.exam = request.requested.exam;
      const result = await resultControlService.updateRawResult(school, edit, ctx.email || ctx.displayName || ctx.userId);
      await ref.update({ status: 'approved', reviewedAt: Date.now(), reviewedBy: ctx.userId, appliedAt: Date.now(), resultMessage: clean(result.message || 'Score correction applied', 250) });
      await actionRef.remove();
      await audit(ctx, 'results.correction.approve', id, `Approved and applied correction for ${request.target.studentId}/${request.target.subjectId}`).catch(() => {});
      return { handled: true, answer: `Correction request ${id} was approved and applied through TrustRecord's existing result-control service. ${result.message || ''}${result.warning ? `\nWarning: ${result.warning}` : ''}\nThe raw-score edit history has been updated. Any affected draft was recalculated by the existing processing workflow where applicable.`, intent: 'ACTION_COMPLETED', tool: storedAction.action, provider: 'native', suggestions: ['Show draft results', 'Show result processing overview'] };
    }
  }
  if (storedAction && String(storedAction.action || '').startsWith('teachers.')) {
    if (Number(storedAction.expiresAt || 0) < Date.now()) {
      await actionRef.remove();
      return { handled: true, answer: 'That teacher operation confirmation has expired. Please submit the command again.', intent: 'ACTION_EXPIRED', tool: storedAction.action, provider: 'native' };
    }
    if (CANCEL_WORDS.test(q)) {
      await actionRef.remove();
      const cancelledTool = storedAction.action;
      return { handled: true, answer: cancelledTool === 'teachers.create' ? 'Teacher registration cancelled. No teacher record was created.' : 'Teacher operation cancelled. No teacher record was changed.', intent: 'ACTION_CANCELLED', tool: cancelledTool, provider: 'native' };
    }
    if (CONFIRM_WORDS.test(q)) {
      if (!canRegisterTeacher(ctx) || storedAction.schoolId !== ctx.schoolId || storedAction.userId !== ctx.userId) {
        await actionRef.remove();
        return { handled: true, answer: 'This teacher operation confirmation is not valid for your account.', intent: 'ACTION_FORBIDDEN', tool: storedAction.action, provider: 'native' };
      }
      const school = await getSchool(ctx.schoolId);
      const data = storedAction.data || {};
      const actor = ctx.email || ctx.userEmail || ctx.displayName || ctx.userId;
      let result;
      if (storedAction.action === 'teachers.create') {
        const accessKey = generateTeacherAccessKey();
        result = await teachersService.createTeacher(school, { ...data, accessKey }, actor);
        await actionRef.remove();
        await audit(ctx, 'teachers.create', result.teacherId, `Registered ${result.name}`).catch(err => console.error('[AI action audit]', err && err.message));
        return { handled: true, answer: `Teacher registered successfully.\nName: ${result.name}\nTeacher ID: ${result.teacherId}\nSubjects assigned: ${result.subjectCount}\nClasses assigned: ${(data.classes || []).length}\n\nOne-time teacher access key: ${accessKey}\nShare this key securely with the teacher. It is a login credential; do not post it in a public group. The key is shown here once.`, intent: 'ACTION_COMPLETED', tool: 'teachers.create', provider: 'native', suggestions: [`Find teacher ${result.teacherId}`, 'List teachers'] };
      }
      const teacherRef = db.ref(`teachers/${ctx.schoolId}/${data.teacherId}`);
      const teacherSnap = await teacherRef.once('value');
      if (!teacherSnap.exists()) {
        await actionRef.remove();
        return { handled: true, answer: `Teacher ${data.teacherId} could not be found. No changes were made.`, intent: 'ACTION_NOT_FOUND', tool: storedAction.action, provider: 'native' };
      }
      if (storedAction.action === 'teachers.update') result = await teachersService.updateTeacher(school, data, actor);
      else if (storedAction.action === 'teachers.status') result = await teachersService.updateTeacher(school, data, actor);
      else if (storedAction.action === 'teachers.resetPassword') result = await teachersService.resetTeacherPassword(school, data, actor);
      await actionRef.remove();
      await audit(ctx, storedAction.action, data.teacherId, 'Confirmed teacher management operation').catch(err => console.error('[AI action audit]', err && err.message));
      const answer = storedAction.action === 'teachers.resetPassword'
        ? `Teacher password reset completed for ${teacherSnap.val().fullName || teacherSnap.val().name || data.teacherId}.\nNew one-time access key: ${result.accessKey}\nShare it securely with the teacher. It is shown here once.`
        : storedAction.action === 'teachers.status'
        ? `Teacher ${data.teacherId} is now ${data.status}.`
        : `Teacher record updated successfully for ${teacherSnap.val().fullName || teacherSnap.val().name || data.teacherId}.`;
      return { handled: true, answer, intent: 'ACTION_COMPLETED', tool: storedAction.action, provider: 'native', suggestions: [`Find teacher ${data.teacherId}`, 'List teachers'] };
    }
  }
  if (storedAction && String(storedAction.action || '').startsWith('students.') && storedAction.action !== 'students.create') {
    if (Number(storedAction.expiresAt || 0) < Date.now()) {
      await actionRef.remove();
      return { handled: true, answer: 'That student operation confirmation has expired. Please submit the command again.', intent: 'ACTION_EXPIRED', tool: storedAction.action, provider: 'native' };
    }
    if (CANCEL_WORDS.test(q)) {
      await actionRef.remove();
      return { handled: true, answer: 'Cancelled. No student record was changed.', intent: 'ACTION_CANCELLED', tool: storedAction.action, provider: 'native' };
    }
    if (CONFIRM_WORDS.test(q)) {
      if (storedAction.schoolId !== ctx.schoolId || storedAction.userId !== ctx.userId || !canManageStudentRecords(ctx, storedAction.action)) {
        await actionRef.remove();
        return { handled: true, answer: 'This confirmation is no longer valid for your account.', intent: 'ACTION_FORBIDDEN', tool: storedAction.action, provider: 'native' };
      }
      const school = await getSchool(ctx.schoolId);
      const actor = ctx.email || ctx.userEmail || ctx.displayName || ctx.userId;
      const data = storedAction.data || {};
      if (data.studentId) data.studentId = await studentsService.resolveStudentId(data.studentId);
      // Recheck school enrollment before every operation; service methods also validate their own targets.
      const enrollment = await db.ref(`studentEnrollments/${data.studentId}/${ctx.schoolId}`).once('value');
      if (storedAction.action !== 'students.transfer' && !enrollment.exists()) {
        await actionRef.remove();
        return { handled: true, answer: 'I could not find that student in this school. No changes were made.', intent: 'ACTION_NOT_FOUND', tool: storedAction.action, provider: 'native' };
      }
      let result;
      if (storedAction.action === 'students.update') result = await studentsService.updateStudent(school, data, actor);
      else if (storedAction.action === 'students.resetPassword') result = await studentsService.resetStudentPassword(school, data, actor);
      else if (storedAction.action === 'students.markAlumni') result = await studentsService.markAlumni(school, data, actor);
      else if (storedAction.action === 'students.reactivate') result = await studentsService.reactivateStudent(school, data, actor);
      else if (storedAction.action === 'students.transfer') {
        const check = await studentsService.searchStudentForTransfer(school, { studentId: data.studentId }, actor);
        if (check.alreadyActive) throw new Error('Student is already enrolled in this school.');
        if (check.enrollmentBlocked) throw new Error('Transfer is blocked by this school’s transfer-debt clearance policy. Resolve the reported debt before proceeding.');
        result = await studentsService.transferStudent(school, data, actor);
      }
      await actionRef.remove();
      await audit(ctx, storedAction.action, data.studentId, 'Confirmed student lifecycle operation').catch(err => console.error('[AI action audit]', err && err.message));
      const answer = storedAction.action === 'students.transfer'
        ? `${result.message}\nStudent ID: ${result.studentId}\nPrevious school: ${result.previousSchoolId || 'No previous active enrollment'}\nNew class: ${result.currentClass}${result.currentArm ? ` — ${result.currentArm}` : ''}\nThe student's permanent Global Student ID and school history have been preserved.`
        : storedAction.action === 'students.resetPassword'
        ? `Password reset completed for ${result.studentName} (${data.studentId}). The new credential is available through the platform's existing credential-print workflow; it is not displayed in this chat.`
        : (result.message || `${studentActionLabel(storedAction.action)} completed for ${result.studentName || data.studentId}.`);
      return { handled: true, answer, intent: 'ACTION_COMPLETED', tool: storedAction.action, provider: 'native', suggestions: ['Find student ' + data.studentId, 'List students'] };
    }
  }

  // Confirmed student registration uses the platform's existing student service.
  // Only School Admin, Registrar and Principal can initiate this AI workflow.
  if (canRegisterStudent(ctx)) {
    const actionRef = await pendingRef(ctx);
    const pendingAction = (await actionRef.once('value')).val();
    if (pendingAction && pendingAction.action === 'students.create' && Number(pendingAction.expiresAt || 0) >= Date.now()) {
      if (CANCEL_WORDS.test(q)) { await actionRef.remove(); return { handled: true, answer: 'Student registration cancelled. No student record was created.', intent: 'ACTION_CANCELLED', tool: 'students.create', provider: 'native' }; }
      if (CONFIRM_WORDS.test(q)) {
        if (pendingAction.schoolId !== ctx.schoolId || pendingAction.userId !== ctx.userId) { await actionRef.remove(); return { handled: true, answer: 'That confirmation is no longer valid. Please submit the registration command again.', intent: 'ACTION_EXPIRED', tool: 'students.create', provider: 'native' }; }
        const school = await getSchool(ctx.schoolId);
        const actor = { fullName: ctx.displayName || 'Authorized User', officeType: ctx.officeType || 'school_admin', officeName: ctx.officeType ? `${ctx.officeType} Office` : 'School Administration', officeId: ctx.officeId || null };
        const result = await studentsService.createStudent(school, { ...pendingAction.data, createdByRole: ctx.role === 'school_admin' ? 'admin' : ctx.officeType, pendingApproval: false }, actor);
        await actionRef.remove();
        await audit(ctx, 'students.create', result.studentId, `Registered ${result.studentName}; admission ${result.admissionNumber}`).catch(err => console.error('[AI action audit]', err && err.message));
        return { handled: true, answer: `Student registered successfully.\nName: ${result.studentName}\nStudent ID: ${result.studentId}\nAdmission Number: ${result.admissionNumber}\nClass ID: ${result.classId}\nThe initial credential is stored in the platform's existing credential-print workflow; I have not displayed a password in this chat.`, intent: 'ACTION_COMPLETED', tool: 'students.create', provider: 'native', suggestions: ['Find student by ID', 'List students'] };
      }
    } else if (pendingAction && Number(pendingAction.expiresAt || 0) < Date.now()) { await actionRef.remove(); }
  }

  // A pending admission-status action belongs to the authenticated school-admin account.
  if (canUpdateAdmissions(ctx)) {
    const ref = await pendingRef(ctx);
    const snap = await ref.once('value');
    const pending = snap.val();
    if (pending && Number(pending.expiresAt || 0) < Date.now()) await ref.remove();
    else if (pending && CANCEL_WORDS.test(q)) {
      await ref.remove();
      return { handled: true, answer: 'Okay. I cancelled that change. No admission record was modified.', intent: 'ACTION_CANCELLED', tool: 'admissions.cancel', provider: 'native', suggestions: ['Show pending admissions', 'List admission applications'] };
    } else if (pending && CONFIRM_WORDS.test(q)) {
      if (pending.schoolId !== ctx.schoolId || pending.userId !== ctx.userId || pending.action !== 'admissions.updateStatus') {
        await ref.remove();
        return { handled: true, answer: 'That confirmation is no longer valid. Please give the command again.', intent: 'ACTION_EXPIRED', tool: 'admissions.updateStatus', provider: 'native' };
      }
      const school = await getSchool(ctx.schoolId);
      // Re-check the target and its current state immediately before applying the update.
      const list = await admissions.listAdmissions(school);
      const current = (list.applications || []).find(a => String(a.id) === String(pending.applicationId));
      if (!current) { await ref.remove(); return { handled: true, answer: 'I could not find that admission application. No change was made.', intent: 'ACTION_FAILED', tool: 'admissions.updateStatus', provider: 'native' }; }
      if (String(current.status || 'pending').toLowerCase() === pending.status) {
        await ref.remove();
        return { handled: true, answer: `That application is already marked ${pending.status}. No change was needed.`, intent: 'ACTION_NOOP', tool: 'admissions.updateStatus', provider: 'native' };
      }
      await admissions.updateAdmissionStatus(school, { id: pending.applicationId, status: pending.status }, ctx.userId);
      await ref.remove();
      await audit(ctx, 'admissions.updateStatus', pending.applicationId, `Status changed to ${pending.status}`).catch((err) => console.error('[AI action audit]', err && err.message));
      return { handled: true, answer: `Done. Admission application ${pending.applicationId} is now marked ${pending.status}.`, intent: 'ACTION_COMPLETED', tool: 'admissions.updateStatus', provider: 'native', suggestions: ['Show pending admissions', 'List admission applications'] };
    }
  }

  const registration = parseStudentRegistration(q);
  if (/\b(register|create|enrol|enroll|add)\s+(?:a\s+)?student\b/i.test(q)) {
    if (!canRegisterStudent(ctx)) return { handled: true, answer: 'Your account is not authorized to register students through the AI. This operation is available to School Admin, Registrar and Principal accounts.', intent: 'ACTION_FORBIDDEN', tool: 'students.create', provider: 'native' };
    if (!registration || registration.incomplete) return { handled: true, answer: 'To prepare a student registration, provide all three required details in one message using this format:\nRegister student name: Amina Bello, classId: JSS1A, gender: Female\n\nUse the exact class ID configured in your school. I will show you a summary and ask for confirmation before creating the record.', intent: 'ACTION_NEEDS_DETAILS', tool: 'students.create', provider: 'native' };
    const school = await getSchool(ctx.schoolId);
    let classSnap = await db.ref(`classes/${ctx.schoolId}/${registration.classId}`).once('value');
    let resolvedClassId = registration.classId;
    // If the user supplied a visible class name rather than its database ID,
    // resolve an exact case-insensitive name match within this school only.
    if (!classSnap.exists()) {
      const classesSnap = await db.ref(`classes/${ctx.schoolId}`).once('value');
      let match = null;
      if (classesSnap.exists()) classesSnap.forEach(child => {
        const row = child.val() || {};
        const label = String(row.name || row.title || row.className || '').trim();
        if (label && label.toLowerCase() === registration.classId.toLowerCase()) match = { key: child.key, row };
      });
      if (match) { resolvedClassId = match.key; classSnap = { exists: () => true, val: () => match.row }; }
    }
    if (!classSnap.exists()) return { handled: true, answer: `I could not find a class matching “${registration.classId}” in this school. Please provide the exact class name or class ID. No student record was created.`, intent: 'ACTION_NOT_FOUND', tool: 'students.create', provider: 'native' };
    registration.classId = resolvedClassId;
    const ref = await pendingRef(ctx);
    await ref.set({ action: 'students.create', schoolId: ctx.schoolId, userId: ctx.userId, data: registration, createdAt: Date.now(), expiresAt: Date.now() + 2 * 60 * 1000 });
    const classData = classSnap.val() || {};
    const classLabel = clean(classData.name || classData.title || registration.classId, 80);
    return { handled: true, answer: `Please review this student registration. Nothing has been saved yet.\nName: ${registration.name}\nClass: ${classLabel}\nGender: ${registration.gender}\n\nConfirm to create the student record, or cancel to abandon it. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: 'students.create', provider: 'native', suggestions: ['Confirm', 'Cancel'], ui: [{ type: 'list', icon: '＋', title: 'New student registration', subtitle: 'Review the details before creating the record.', items: [{ title: 'Student name', description: registration.name }, { title: 'Class', description: classLabel }, { title: 'Gender', description: registration.gender }], actions: [{ label: 'Confirm registration', prompt: 'Confirm', primary: true }, { label: 'Cancel', prompt: 'Cancel' }] }] };
  }

  const statusCommand = parseAdmissionStatusCommand(q);
  if (statusCommand) {
    if (!canUpdateAdmissions(ctx)) {
      return { handled: true, answer: 'Your current account is not authorized to change admission statuses. I can still help you view admission information if your office has access.', intent: 'ACTION_FORBIDDEN', tool: 'admissions.updateStatus', provider: 'native' };
    }
    const school = await getSchool(ctx.schoolId);
    const list = await admissions.listAdmissions(school);
    const current = (list.applications || []).find(a => String(a.id) === statusCommand.applicationId);
    if (!current) return { handled: true, answer: `I could not find admission application ${statusCommand.applicationId} in this school. Please check the application ID.`, intent: 'ACTION_NOT_FOUND', tool: 'admissions.updateStatus', provider: 'native' };
    const ref = await pendingRef(ctx);
    const expiresAt = Date.now() + 2 * 60 * 1000;
    await ref.set({ action: 'admissions.updateStatus', schoolId: ctx.schoolId, userId: ctx.userId, applicationId: statusCommand.applicationId, status: statusCommand.status, createdAt: Date.now(), expiresAt });
    const name = summarizeAdmission(current).name;
    return { handled: true, answer: `Please confirm: change ${name}'s admission application (${statusCommand.applicationId}) from ${clean(current.status || 'pending', 30)} to ${statusCommand.status}?\n\nReply “confirm” to apply this change, or “cancel” to leave the record unchanged. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: 'admissions.updateStatus', provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }

  if (looksLikeAdmissionList(q) && canReadAdmissions(ctx)) {
    const school = await getSchool(ctx.schoolId);
    const result = await admissions.listAdmissions(school);
    let rows = (result.applications || []).map(summarizeAdmission);
    if (/\bpending\b/i.test(q)) rows = rows.filter(a => a.status === 'pending');
    const total = rows.length;
    const shown = rows.slice(0, 10);
    const answer = !total ? 'There are no matching admission applications.' :
      `I found ${total} ${/\bpending\b/i.test(q) ? 'pending ' : ''}admission application${total === 1 ? '' : 's'}.${shown.length ? '\n' + shown.map((a, i) => `${i + 1}. ${a.name} — ${a.status} (ID: ${a.id})`).join('\n') : ''}${total > shown.length ? `\nShowing the first ${shown.length}; there are ${total} in total.` : ''}`;
    return { handled: true, answer, intent: 'ACTION_READ', tool: 'admissions.list', provider: 'native', suggestions: ['Show pending admissions', 'List admission applications'] };
  }

  if (looksLikeTranscriptList(q) && ctx.role === 'school_admin') {
    const school = await getSchool(ctx.schoolId);
    const result = await transcripts.list(school, {});
    const rows = result.transcripts || [];
    return { handled: true, answer: rows.length ? `Your school has ${result.total || rows.length} transcript record${(result.total || rows.length) === 1 ? '' : 's'}. I can help you locate one by student name or transcript serial number.` : 'There are no transcript records for this school yet.', intent: 'ACTION_READ', tool: 'transcripts.list', provider: 'native', suggestions: ['Show school statistics', 'How do I generate a transcript?'] };
  }

  const studentCommand = parseStudentManagementCommand(q);
  if (studentCommand && studentCommand.data && studentCommand.data.studentId) {
    try { studentCommand.data.studentId = await studentsService.resolveStudentId(studentCommand.data.studentId); }
    catch (_) { return { handled: true, answer: 'I could not find that student identity. Please check the Student ID.', intent: 'ACTION_NOT_FOUND', tool: studentCommand.action, provider: 'native' }; }
  }
  if (studentCommand && studentCommand.action === 'students.transfer') {
    if (ctx.role !== 'school_admin' || !ctx.userId) return { handled: true, answer: 'Only an authenticated School Administrator can initiate a cross-school student transfer.', intent: 'ACTION_FORBIDDEN', tool: 'students.transfer', provider: 'native' };
    const school = await getSchool(ctx.schoolId);
    const check = await studentsService.searchStudentForTransfer(school, { studentId: studentCommand.data.studentId }, ctx.userId);
    if (check.alreadyActive) return { handled: true, answer: 'This student is already actively enrolled in your school. Use the existing in-school class/arm change workflow instead.', intent: 'ACTION_NO_CHANGE', tool: 'students.transfer', provider: 'native' };
    if (check.enrollmentBlocked) return { handled: true, answer: 'This transfer cannot proceed because the school’s transfer-debt clearance policy blocks a student with reported outstanding debt at another school. No record was changed.', intent: 'ACTION_BLOCKED', tool: 'students.transfer', provider: 'native' };
    const profile = check.profile || {};
    const active = (check.schools || []).find(x => x.status === 'active');
    const expiresAt = Date.now() + 2 * 60 * 1000;
    await (await pendingRef(ctx)).set({ ...studentCommand, schoolId: ctx.schoolId, userId: ctx.userId, createdAt: Date.now(), expiresAt });
    return { handled: true, answer: `Please confirm transfer enrollment for ${clean(profile.name || profile.fullName || studentCommand.data.studentId, 100)} (Global Student ID: ${studentCommand.data.studentId}) into ${clean(school.name || school.schoolName || 'this school', 100)}.\nDestination class ID: ${studentCommand.data.classId}${studentCommand.data.armId ? `\nDestination arm ID: ${studentCommand.data.armId}` : ''}\nPrevious active school: ${active ? clean(active.schoolName || active.schoolId || active.id, 100) : 'None'}\nReported debt policy check: Passed.\n\nThis uses TrustRecord’s existing transfer service, preserves the Global Student ID and appends permanent school-transfer history. Reply Confirm to proceed or Cancel. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: 'students.transfer', provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }
  if (studentCommand) {
    if (!canManageStudentRecords(ctx, studentCommand.action)) {
      return { handled: true, answer: 'Your account or office is not authorized to perform this student-management operation.', intent: 'ACTION_FORBIDDEN', tool: studentCommand.action, provider: 'native' };
    }
    const school = await getSchool(ctx.schoolId);
    const studentSnap = await db.ref(`students/${studentCommand.data.studentId}`).once('value');
    const enrollmentSnap = await db.ref(`studentEnrollments/${studentCommand.data.studentId}/${ctx.schoolId}`).once('value');
    if (!studentSnap.exists() || !enrollmentSnap.exists()) {
      return { handled: true, answer: 'I could not find that student enrolled in this school. Please verify the student ID.', intent: 'ACTION_NOT_FOUND', tool: studentCommand.action, provider: 'native' };
    }
    if (studentCommand.action === 'students.update') {
      const allowed = ['name','gender','dateOfBirth','dob','phone','email','address','parentName','parentPhone','classId','armId','admissionNumber'];
      const keys = Object.keys(studentCommand.data).filter(k => k !== 'studentId');
      if (keys.some(k => !allowed.includes(k))) return { handled: true, answer: 'One or more fields cannot be updated through this command.', intent: 'ACTION_INVALID', tool: studentCommand.action, provider: 'native' };
    }
    if (studentCommand.action === 'students.markAlumni' && enrollmentSnap.val().status === 'alumni') {
      return { handled: true, answer: 'This student is already marked as alumni.', intent: 'ACTION_NO_CHANGE', tool: studentCommand.action, provider: 'native' };
    }
    const expiresAt = Date.now() + 2 * 60 * 1000;
    await (await pendingRef(ctx)).set({ ...studentCommand, schoolId: ctx.schoolId, userId: ctx.userId, createdAt: Date.now(), expiresAt });
    const studentName = clean(studentSnap.val().name || studentSnap.val().fullName || studentCommand.data.studentId, 100);
    const changes = Object.entries(studentCommand.data).filter(([k]) => k !== 'studentId').map(([k,v]) => `${k}: ${clean(v, 100)}`).join('\n');
    return { handled: true, answer: `Please confirm: ${studentActionLabel(studentCommand.action)} for ${studentName} (ID: ${studentCommand.data.studentId})?${changes ? '\n' + changes : ''}\n\nReply Confirm to proceed or Cancel to leave the record unchanged. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: studentCommand.action, provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }

  // Phase 5B: teacher registration through the existing teacher service.
  if (/^register\s+teacher\b/i.test(q)) {
    if (!canRegisterTeacher(ctx)) return { handled: true, answer: 'Only an authenticated School Administrator can register teachers through the AI.', intent: 'ACTION_FORBIDDEN', tool: 'teachers.create', provider: 'native' };
    const registration = parseTeacherRegistration(q);
    if (!registration || registration.incomplete) return { handled: true, answer: 'To register a teacher, use this format with the exact IDs configured in your school:\nRegister teacher id: TCH001; name: Amina Bello; subjectIds: SUB_MATH|SUB_ENG; classes: JSS1|JSS2; formClasses: JSS1; phone: 08000000000\n\nSeparate multiple subject or class IDs with |. At least one subject ID is required. I will ask you to confirm before creating the record.', intent: 'ACTION_INPUT_REQUIRED', tool: 'teachers.create', provider: 'native' };
    if (registration.invalid) return { handled: true, answer: registration.invalid, intent: 'ACTION_INVALID', tool: 'teachers.create', provider: 'native' };
    const school = await getSchool(ctx.schoolId);
    const existing = await db.ref(`teachers/${ctx.schoolId}/${registration.id}`).once('value');
    if (existing.exists()) return { handled: true, answer: `Teacher ID ${registration.id} already exists in this school. No record was created.`, intent: 'ACTION_CONFLICT', tool: 'teachers.create', provider: 'native' };
    // Validate referenced subjects/classes before asking for confirmation; the service repeats validation at execution.
    for (const subjectId of registration.subjectIds) {
      const snap = await db.ref(`subjects/${ctx.schoolId}/${subjectId}`).once('value');
      if (!snap.exists()) return { handled: true, answer: `I could not find subject ID ${subjectId}. Check the exact subject ID and try again.`, intent: 'ACTION_NOT_FOUND', tool: 'teachers.create', provider: 'native' };
    }
    for (const classId of [...registration.classes, ...registration.formClasses]) {
      const snap = await db.ref(`classes/${ctx.schoolId}/${classId}`).once('value');
      if (!snap.exists()) return { handled: true, answer: `I could not find class ID ${classId}. Check the exact class ID and try again.`, intent: 'ACTION_NOT_FOUND', tool: 'teachers.create', provider: 'native' };
    }
    const expiresAt = Date.now() + 2 * 60 * 1000;
    await (await pendingRef(ctx)).set({ action: 'teachers.create', schoolId: ctx.schoolId, userId: ctx.userId, data: registration, createdAt: Date.now(), expiresAt });
    return { handled: true, answer: `Please confirm this teacher registration:\nName: ${registration.name}\nTeacher ID: ${registration.id}\nPhone: ${registration.phone || 'Not provided'}\nSubject IDs: ${registration.subjectIds.join(', ')}\nClass IDs: ${registration.classes.length ? registration.classes.join(', ') : 'None'}\nForm-teacher class IDs: ${registration.formClasses.length ? registration.formClasses.join(', ') : 'None'}\n\nThe platform will generate a new teacher access key after confirmation. Reply Confirm to create this teacher or Cancel. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: 'teachers.create', provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }

  // Phase 5C: teacher updates, assignments, credential reset and account status.
  const teacherCommand = parseTeacherManagementCommand(q);
  if (teacherCommand) {
    if (!canManageTeachers(ctx)) return { handled: true, answer: 'Only an authenticated School Administrator can change teacher records or credentials through the AI.', intent: 'ACTION_FORBIDDEN', tool: teacherCommand.action || 'teachers.manage', provider: 'native' };
    if (teacherCommand.incomplete) return { handled: true, answer: 'Provide at least one field to update. Example: Update teacher TCH001: name=Amina Bello; phone=08000000000; qualification=B.Ed.', intent: 'ACTION_INPUT_REQUIRED', tool: 'teachers.update', provider: 'native' };
    if (teacherCommand.invalid) return { handled: true, answer: teacherCommand.invalid, intent: 'ACTION_INVALID', tool: 'teachers.update', provider: 'native' };
    const data = teacherCommand.data;
    const snap = await db.ref(`teachers/${ctx.schoolId}/${data.teacherId}`).once('value');
    if (!snap.exists()) return { handled: true, answer: `I could not find teacher ${data.teacherId} in this school.`, intent: 'ACTION_NOT_FOUND', tool: teacherCommand.action, provider: 'native' };
    if (teacherCommand.assignmentMode === 'add-subject') {
      const subjectSnap = await db.ref(`subjects/${ctx.schoolId}/${teacherCommand.subjectId}`).once('value');
      if (!subjectSnap.exists()) return { handled: true, answer: `I could not find subject ${teacherCommand.subjectId} in this school. Use its actual subject ID.`, intent: 'ACTION_NOT_FOUND', tool: 'teachers.update', provider: 'native' };
      const current = Array.isArray(snap.val().assignedSubjects) ? snap.val().assignedSubjects : (Array.isArray(snap.val().subjectIds) ? snap.val().subjectIds : []);
      data.assignedSubjects = [...new Set([...current, teacherCommand.subjectId])];
      if (current.includes(teacherCommand.subjectId)) return { handled: true, answer: `Subject ${teacherCommand.subjectId} is already assigned to this teacher.`, intent: 'ACTION_NO_CHANGE', tool: 'teachers.update', provider: 'native' };
    }
    if (teacherCommand.action === 'teachers.removeSubject') {
      const subjectSnap = await db.ref(`subjects/${ctx.schoolId}/${teacherCommand.subjectId}`).once('value');
      if (!subjectSnap.exists()) return { handled: true, answer: `I could not find subject ${teacherCommand.subjectId} in this school.`, intent: 'ACTION_NOT_FOUND', tool: teacherCommand.action, provider: 'native' };
      const current = Array.isArray(snap.val().assignedSubjects) ? snap.val().assignedSubjects : (Array.isArray(snap.val().subjectIds) ? snap.val().subjectIds : []);
      if (!current.includes(teacherCommand.subjectId)) return { handled: true, answer: `Subject ${teacherCommand.subjectId} is not currently assigned to teacher ${data.teacherId}.`, intent: 'ACTION_NO_CHANGE', tool: teacherCommand.action, provider: 'native' };
      data.assignedSubjects = current.filter(id => id !== teacherCommand.subjectId);
      teacherCommand.action = 'teachers.update';
    }
    if (teacherCommand.action === 'teachers.status' && String(snap.val().status || 'active').toLowerCase() === data.status) return { handled: true, answer: `Teacher ${data.teacherId} is already ${data.status}.`, intent: 'ACTION_NO_CHANGE', tool: teacherCommand.action, provider: 'native' };
    const changes = Object.entries(data).filter(([k]) => k !== 'teacherId').map(([k,v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : clean(v, 150)}`).join('\n');
    await (await pendingRef(ctx)).set({ action: teacherCommand.action, schoolId: ctx.schoolId, userId: ctx.userId, data, createdAt: Date.now(), expiresAt: Date.now() + 2 * 60 * 1000 });
    const actionLabel = teacherCommand.action === 'teachers.resetPassword' ? 'reset the teacher password' : teacherCommand.action === 'teachers.status' ? `${data.status} this teacher account` : 'update this teacher record';
    return { handled: true, answer: `Please confirm that you want to ${actionLabel} for ${snap.val().fullName || snap.val().name || data.teacherId} (ID: ${data.teacherId}).\n${changes}\n\nReply Confirm to proceed or Cancel to leave the record unchanged. This confirmation expires in 2 minutes.`, intent: 'ACTION_CONFIRMATION_REQUIRED', tool: teacherCommand.action, provider: 'native', suggestions: ['Confirm', 'Cancel'] };
  }

  // Phase 5A: teacher profile lookup. School Admin may search the school-wide teacher
  // collection; office users are restricted to the authoritative directory scope.
  const teacherTarget = teacherLookupQuery(q);
  if (teacherTarget) {
    if (ctx.role !== 'school_admin' && ctx.role !== 'office') {
      return { handled: true, answer: 'Teacher profile lookup is available to School Admin and offices authorized to view the teacher directory.', intent: 'ACTION_FORBIDDEN', tool: 'teachers.lookup', provider: 'native' };
    }
    const school = await getSchool(ctx.schoolId);
    let rows = [];
    let includeContacts = ctx.role === 'school_admin';
    try {
      if (ctx.role === 'school_admin') {
        const snap = await db.ref(`teachers/${ctx.schoolId}`).once('value');
        if (snap.exists()) snap.forEach(child => {
          const row = { id: child.key, ...(child.val() || {}) };
          if (String(row.status || 'active').toLowerCase() !== 'deleted') rows.push(row);
        });
      } else {
        const result = await directory.teacherDirectory(school, { ...ctx, officeType: ctx.officeType });
        rows = result.rows || [];
      }
    } catch (err) {
      if (/not available to your office/i.test(String(err && err.message))) return { handled: true, answer: 'Your office is not authorized to view teacher profiles.', intent: 'ACTION_FORBIDDEN', tool: 'teachers.lookup', provider: 'native' };
      throw err;
    }
    const term = teacherTarget.toLowerCase();
    rows = rows.filter(row => [row.teacherId, row.id, row.name, row.fullName].some(v => String(v || '').toLowerCase().includes(term))).slice(0, 25);
    if (!rows.length) return { handled: true, answer: `I could not find a teacher matching “${teacherTarget}” in your authorized school records.`, intent: 'ACTION_NOT_FOUND', tool: 'teachers.lookup', provider: 'native', suggestions: ['List teachers'] };
    if (rows.length > 1) {
      const options = rows.slice(0, 10).map((row, i) => `${i + 1}. ${clean(row.name || row.fullName || 'Unnamed teacher', 90)} (ID: ${clean(row.teacherId || row.id, 70)})`).join('\n');
      return { handled: true, answer: `I found ${rows.length} possible matches. Please search again using the teacher's exact ID.\n${options}`, intent: 'ACTION_AMBIGUOUS', tool: 'teachers.lookup', provider: 'native' };
    }
    const row = rows[0];
    await audit(ctx, 'teachers.lookup', row.teacherId || row.id, 'Viewed teacher profile').catch(err => console.error('[AI action audit]', err && err.message));
    return { handled: true, answer: formatTeacherProfile(row, includeContacts), intent: 'ACTION_READ', tool: 'teachers.lookup', provider: 'native', suggestions: ['Find another teacher', 'List teachers'] };
  }

  // Phase 4A: locate a student through the authoritative school directory.
  // School Admin has school-wide access; office users are constrained by directory.js.
  const lookupTarget = studentLookupQuery(q);
  if (lookupTarget) {
    const isAdmin = ctx.role === 'school_admin';
    if (!isAdmin && ctx.role !== 'office') {
      return { handled: true, answer: 'Student profile lookup is available to School Admin and offices authorized to view the student directory.', intent: 'ACTION_FORBIDDEN', tool: 'students.lookup', provider: 'native' };
    }
    const school = await getSchool(ctx.schoolId);
    let rows = [];
    try {
      if (isAdmin) {
        const result = await studentsService.getSchoolStudents(school, { search: lookupTarget, limit: 25 });
        rows = Object.values(result.students || {}).concat(Object.values(result.alumni || {})).map((r) => ({ ...r, studentId: r.studentId || r.id }));
      } else {
        const result = await directory.studentDirectory(school, { ...ctx, officeType: ctx.officeType });
        const term = lookupTarget.toLowerCase();
        rows = (result.rows || []).filter((r) => [r.studentId, r.name, r.admissionNumber].some((v) => String(v || '').toLowerCase().includes(term))).slice(0, 25);
      }
    } catch (err) {
      if (/not available to your office/i.test(String(err && err.message))) return { handled: true, answer: 'Your office is not authorized to view student profiles.', intent: 'ACTION_FORBIDDEN', tool: 'students.lookup', provider: 'native' };
      throw err;
    }
    if (!rows.length) return { handled: true, answer: `I could not find a student matching “${lookupTarget}” in your authorized school records.`, intent: 'ACTION_NOT_FOUND', tool: 'students.lookup', provider: 'native', suggestions: ['List students'] };
    if (rows.length > 1) {
      const options = rows.slice(0, 10).map((r, i) => `${i + 1}. ${clean(r.name || 'Unnamed student', 90)} (ID: ${clean(r.studentId || r.id, 70)})`).join('\n');
      return { handled: true, answer: `I found ${rows.length} possible matches. Please search again using the student's exact ID.\n${options}`, intent: 'ACTION_AMBIGUOUS', tool: 'students.lookup', provider: 'native' };
    }
    const row = rows[0];
    await audit(ctx, 'students.lookup', row.studentId || row.id, 'Viewed student directory profile').catch((err) => console.error('[AI action audit]', err && err.message));
    return { handled: true, answer: formatStudentProfile(row), intent: 'ACTION_READ', tool: 'students.lookup', provider: 'native', suggestions: ['Find another student', 'List students'] };
  }

  // Phase 2: office directories are read through the platform's authoritative directory
  // service. That service enforces each office's full-school or HOD department scope.
  if ((ctx.role === 'office' || ctx.role === 'school_admin') && (directoryRequest(q, 'students') || directoryRequest(q, 'teachers'))) {
    const kind = directoryRequest(q, 'students') ? 'students' : 'teachers';
    const school = await getSchool(ctx.schoolId);
    const actor = { ...ctx, officeType: ctx.officeType };
    try {
      let result;
      if (ctx.role === 'school_admin' && kind === 'teachers') {
        const snap = await db.ref(`teachers/${ctx.schoolId}`).once('value');
        const rows = [];
        if (snap.exists()) snap.forEach(child => { const row = { id: child.key, ...(child.val() || {}) }; if (String(row.status || 'active').toLowerCase() !== 'deleted') rows.push(row); });
        rows.sort((a, b) => String(a.name || a.fullName || '').localeCompare(String(b.name || b.fullName || '')));
        result = { rows: rows.map(r => ({ ...r, teacherId: r.id, subjects: r.assignedSubjects || [], classes: r.classes || [] })), total: rows.length, scopeLabel: 'Whole school' };
      } else if (ctx.role === 'school_admin' && kind === 'students') {
        const data = await studentsService.getSchoolStudents(school, { limit: 500 });
        const rows = Object.values(data.students || {}).map(r => ({ ...r, studentId: r.studentId || r.id }));
        result = { rows, total: Number(data.total || rows.length), scopeLabel: 'Whole school' };
      } else {
        result = kind === 'students'
          ? await directory.studentDirectory(school, actor)
          : await directory.teacherDirectory(school, actor);
      }
      return {
        handled: true,
        answer: formatDirectory(result, kind),
        intent: 'ACTION_READ',
        tool: kind === 'students' ? 'directory.students' : 'directory.teachers',
        provider: 'native',
        suggestions: kind === 'students' ? ['Show my office responsibilities', 'How many students are active?'] : ['Show my office responsibilities', 'How many teachers are active?']
      };
    } catch (err) {
      if (/not available to your office/i.test(String(err && err.message))) {
        return { handled: true, answer: 'Your office is not authorized to view that directory.', intent: 'ACTION_FORBIDDEN', tool: kind === 'students' ? 'directory.students' : 'directory.teachers', provider: 'native' };
      }
      throw err;
    }
  }
  return null;
}

module.exports = {
  handle, capabilityCatalog, CAPABILITY_CATALOG,
  __internals: { canReadAdmissions, canUpdateAdmissions, canRegisterStudent, parseStudentRegistration, parseAdmissionStatusCommand, looksLikeAdmissionList, looksLikeTranscriptList, directoryRequest, formatDirectory, studentLookupQuery, formatStudentProfile, teacherLookupQuery, formatTeacherProfile, parseTeacherRegistration, canRegisterTeacher, parseTeacherManagementCommand, canManageTeachers, generateTeacherAccessKey, teacherOperationsIntent, academicOperationsIntent, academicPerformanceIntent, academicInterventionIntent, academicGuidanceIntent, resultPipelineIntent, draftPreviewIntent, parseScoreCorrectionRequest, correctionRequestIntent, formatCorrectionRequests, formatDraftPreview, formatDraftList, formatResultPipeline, academicFiltersFromQuestion, formatStudentProgressReport, formatSubjectAttention, formatAcademicRecommendations, formatAcademicPerformance, formatAcademicInterventions, formatExaminationSummary, formatScoreSubmissionSummary, formatStudentAcademicRecord, parseTimetableTarget, formatLeaveRows, parseStudentManagementCommand, canManageStudentRecords, parseClassCreationCommand, parseSubjectCreationCommand, OFFICE_ADMISSIONS_READ, STATUS_WORDS, ADMIN_WORKSPACE_DESTINATIONS, workspaceNavigationIntent, workspaceCapabilityIntent }
};
