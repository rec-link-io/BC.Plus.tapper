'use strict';

/**
 * Phase 6 — Inter-office communication & workflow coordination.
 *
 * Instructions flow down, reports and approval requests flow up. Who may send what to whom is
 * decided HERE (server-side) from ROUTES — the portals only render what this service allows.
 *
 * Data:
 *   officeMessages/{schoolId}/{messageId}        message + workflow status
 *   officeMessageThreads/{schoolId}/{messageId}  replies / status events (kept off the list payload)
 *
 * Offices are addressed by office TYPE (e.g. "principal"): every active account of that office shares
 * the mailbox. Message bodies are never written to audit logs.
 */

const crypto = require('crypto');
const { db } = require('../utils/firebase');
const { sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');

const catalog = require('./officeCatalog');
const OFFICE_LABELS = { ...catalog.OFFICE_TYPES, bursar: 'Bursar' };
const ALL = Object.keys(OFFICE_LABELS);
const without = (list, ...skip) => list.filter((x) => !skip.includes(x));

// sender → { instruction | report | request : [allowed recipient offices] }
const ROUTES = {
  principal:             { instruction: without(ALL, 'principal') },
  vice_principal:        { instruction: without(ALL, 'principal', 'vice_principal'), report: ['principal'], request: ['principal'] },
  head_teacher:          { instruction: ['hod'], report: ['principal', 'vice_principal'], request: ['principal', 'vice_principal'] },
  hod:                   { report: ['head_teacher', 'vice_principal', 'principal'], request: ['head_teacher', 'vice_principal', 'principal'] },
  examination:           { report: ['principal', 'vice_principal', 'head_teacher'], request: ['principal', 'vice_principal'] },
  registrar:             { report: ['principal', 'vice_principal', 'school_administration'], request: ['principal', 'school_administration'] },
  admissions:            { report: ['principal', 'vice_principal', 'school_administration'], request: ['principal', 'school_administration'] },
  school_administration: { instruction: ['registrar', 'admissions', 'student_affairs', 'library', 'ict', 'bursar'], report: ['principal', 'vice_principal'], request: ['principal'] },
  bursar:                { report: ['principal', 'school_administration'], request: ['principal'] },
  student_affairs:       { report: ['principal', 'vice_principal', 'head_teacher'], request: ['principal', 'vice_principal'] },
  counselling:           { report: ['principal', 'vice_principal', 'student_affairs'], request: ['principal'] },
  library:               { report: ['school_administration', 'vice_principal', 'principal'], request: ['school_administration', 'principal'] },
  ict:                   { report: ['school_administration', 'principal', 'vice_principal'], request: ['school_administration', 'principal'] },
};

// Offices added by the School Operations Framework.
Object.assign(ROUTES, {
  vice_principal_academics: { instruction: ['head_teacher', 'hod', 'examination', 'academic_coordinator', 'library'], report: ['principal'], request: ['principal'] },
  vice_principal_admin:     { instruction: without(ALL, 'principal', 'vice_principal', 'vice_principal_academics', 'vice_principal_admin', 'hod', 'examination', 'academic_coordinator', 'internal_audit'), report: ['principal'], request: ['principal'] },
  academic_coordinator:     { report: ['principal', 'vice_principal', 'vice_principal_academics', 'head_teacher'], request: ['principal', 'vice_principal_academics'] },
  human_resources:          { report: ['principal', 'vice_principal', 'vice_principal_admin', 'school_administration'], request: ['principal', 'vice_principal_admin', 'school_administration'] },
  procurement:              { report: ['school_administration', 'principal', 'bursar'], request: ['principal', 'school_administration'] },
  facilities:               { report: ['school_administration', 'principal', 'vice_principal_admin'], request: ['school_administration', 'principal'] },
  health:                   { report: ['principal', 'vice_principal_admin', 'student_affairs'], request: ['principal', 'school_administration'] },
  transport:                { report: ['school_administration', 'principal', 'vice_principal_admin'], request: ['school_administration', 'principal'] },
  sports:                   { report: ['school_administration', 'principal', 'vice_principal_admin', 'student_affairs'], request: ['school_administration', 'principal'] },
  security:                 { report: ['school_administration', 'principal', 'vice_principal_admin'], request: ['school_administration', 'principal'] },
  internal_audit:           { report: ['principal'], request: ['principal'] },
});
// Wherever the single Vice Principal can be addressed, the split Vice Principals can be as well.
for (const route of Object.values(ROUTES)) {
  for (const kind of ['instruction', 'report', 'request']) {
    if (route[kind] && route[kind].includes('vice_principal')) route[kind] = [...new Set([...route[kind], 'vice_principal_academics', 'vice_principal_admin'])];
  }
}
// Principal and Vice Principals can instruct every office, including the new ones (ALL already covers them).
ROUTES.principal.instruction = without(ALL, 'principal');
ROUTES.vice_principal.instruction = without(ALL, 'principal', 'vice_principal', 'vice_principal_academics', 'vice_principal_admin');
ROUTES.school_administration.instruction = ['registrar', 'admissions', 'student_affairs', 'library', 'ict', 'bursar', 'facilities', 'procurement', 'transport', 'security', 'health', 'sports', 'human_resources'];
ROUTES.school_administration.report = [...new Set([...ROUTES.school_administration.report, 'vice_principal_admin'])];
ROUTES.bursar.report = [...new Set([...ROUTES.bursar.report, 'vice_principal_admin'])];

const KINDS = ['instruction', 'report', 'request'];
const PRIORITIES = ['normal', 'high', 'urgent'];
const TERMINAL = new Set(['completed', 'approved', 'rejected', 'returned', 'withdrawn', 'acknowledged_final']);
// What the receiving office may do, by kind → action → { from: statuses, to: new status, noteRequired }
const RECIPIENT_ACTIONS = {
  instruction: {
    acknowledge: { from: ['sent', 'seen'], to: 'acknowledged' },
    complete:    { from: ['sent', 'seen', 'acknowledged'], to: 'completed' },
  },
  report: {
    acknowledge: { from: ['sent', 'seen'], to: 'acknowledged_final' },
    return:      { from: ['sent', 'seen'], to: 'returned', noteRequired: true },
  },
  request: {
    approve: { from: ['sent', 'seen'], to: 'approved' },
    reject:  { from: ['sent', 'seen'], to: 'rejected', noteRequired: true },
  },
};
const DAY = 86400000;

const clean = (v, n) => sanitizeString(v, n);
const isTerminal = (m) => TERMINAL.has(m.status);
const isOverdue = (m, now = Date.now()) => !!m.dueAt && m.dueAt < now && !isTerminal(m);

function actorOf(actor) {
  const officeType = clean(actor && actor.officeType, 40);
  if (!officeType || !OFFICE_LABELS[officeType]) throw new Error('This operation is not available to your office.');
  return {
    officeType,
    officeId: clean((actor && (actor.officeId || actor.id)) || '', 80),
    fullName: clean((actor && actor.fullName) || OFFICE_LABELS[officeType], 120),
  };
}

function publicMessage(m, viewerOffice) {
  return {
    id: m.id, kind: m.kind, subject: m.subject, body: m.body, priority: m.priority, status: m.status,
    fromOffice: m.fromOffice, fromLabel: OFFICE_LABELS[m.fromOffice] || m.fromOffice, fromName: m.fromName,
    toOffice: m.toOffice, toLabel: OFFICE_LABELS[m.toOffice] || m.toOffice,
    createdAt: m.createdAt, updatedAt: m.updatedAt, dueAt: m.dueAt || null, seenAt: m.seenAt || null,
    resolvedAt: m.resolvedAt || null, resolvedBy: m.resolvedBy || '', resolutionNote: m.resolutionNote || '',
    threadCount: m.threadCount || 0, remindCount: m.remindCount || 0, lastRemindedAt: m.lastRemindedAt || null,
    overdue: isOverdue(m), terminal: isTerminal(m),
    direction: viewerOffice ? (m.toOffice === viewerOffice ? 'incoming' : 'outgoing') : undefined,
  };
}

async function loadAll(schoolId) {
  const snap = await db.ref(`officeMessages/${schoolId}`).once('value');
  const rows = [];
  if (snap.exists()) snap.forEach((c) => { const v = c.val(); if (v && v.id) rows.push(v); });
  rows.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return rows.slice(0, 500);
}
async function loadOne(schoolId, id) {
  const snap = await db.ref(`officeMessages/${schoolId}/${clean(id, 80)}`).once('value');
  if (!snap.exists()) throw new Error('Message not found.');
  return snap.val();
}
function assertParty(m, a) {
  if (m.toOffice !== a.officeType && m.fromOffice !== a.officeType) throw new Error('You do not have access to this message.');
}
async function addThread(schoolId, id, entry) {
  const ref = db.ref(`officeMessageThreads/${schoolId}/${id}`).push();
  await ref.set({ id: ref.key, at: Date.now(), ...entry });
  const mref = db.ref(`officeMessages/${schoolId}/${id}`);
  const cur = (await mref.once('value')).val() || {};
  await mref.update({ threadCount: Number(cur.threadCount || 0) + 1, updatedAt: Date.now() });
}
async function audit(school, action, detail, a, m) {
  await logAudit(school.id, action, detail, a.fullName, {
    office: a.officeType, officeName: OFFICE_LABELS[a.officeType], actorName: a.fullName, actorRole: a.officeType,
    entityId: m.id, officeAccountId: a.officeId, metadata: { kind: m.kind, from: m.fromOffice, to: m.toOffice, priority: m.priority, status: m.status },
  });
}

/** What this office may send (drives the "New message" form). */
async function options(school, actor) {
  const a = actorOf(actor);
  const r = ROUTES[a.officeType] || {};
  const out = {};
  KINDS.forEach((k) => { out[k] = (r[k] || []).map((o) => ({ office: o, label: OFFICE_LABELS[o] })); });
  return { success: true, office: a.officeType, officeLabel: OFFICE_LABELS[a.officeType], kinds: out, priorities: PRIORITIES };
}

async function hasActiveAccount(schoolId, officeType) {
  if (officeType === 'bursar') {
    const s = await db.ref(`bursars/${schoolId}`).once('value');
    let ok = false; if (s.exists()) s.forEach((c) => { const v = c.val() || {}; if (String(v.status || '').toLowerCase() === 'active') ok = true; });
    return ok;
  }
  const s = await db.ref(`schoolOffices/${schoolId}/${officeType}`).once('value');
  let ok = false; if (s.exists()) s.forEach((c) => { if ((c.val() || {}).status === 'active') ok = true; });
  return ok;
}

async function send(school, actor, d = {}) {
  const a = actorOf(actor);
  const kind = clean(d.kind, 20), toOffice = clean(d.toOffice, 40);
  if (!KINDS.includes(kind)) throw new Error('Choose what you are sending: instruction, report or approval request.');
  const allowed = (ROUTES[a.officeType] || {})[kind] || [];
  if (!allowed.includes(toOffice)) {
    const what = { instruction: 'instructions', report: 'reports', request: 'approval requests' }[kind];
    throw new Error(`${OFFICE_LABELS[a.officeType]} is not allowed to send ${what} to ${OFFICE_LABELS[toOffice] || 'that office'}.`);
  }
  const subject = clean(d.subject, 140), body = clean(d.body, 4000);
  if (subject.length < 3) throw new Error('Please enter a subject (at least 3 characters).');
  if (body.length < 5) throw new Error('Please write the message (at least 5 characters).');
  const priority = PRIORITIES.includes(d.priority) ? d.priority : 'normal';
  let dueAt = null;
  if (d.dueAt || d.dueDate) {
    const rawDue = d.dueAt || d.dueDate;
    const dateOnly = typeof rawDue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDue);
    const t = typeof rawDue === 'number' ? Number(rawDue) : Date.parse(dateOnly ? `${rawDue}T23:59:59.999Z` : String(rawDue));
    if (!Number.isFinite(t)) throw new Error('The due date is not valid.');
    if (t < Date.now() - DAY) throw new Error('The due date cannot be in the past.');
    dueAt = t;
  }
  if (!(await hasActiveAccount(school.id, toOffice))) throw new Error(`${OFFICE_LABELS[toOffice]} has no active account yet, so it cannot receive messages. Ask Central Admin to set it up.`);

  const id = clean(d.messageId, 80) || `MSG-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const existing = await db.ref(`officeMessages/${school.id}/${id}`).once('value');
  if (existing.exists()) return { success: true, message: publicMessage(existing.val(), a.officeType), reused: true };
  const now = Date.now();
  const row = {
    id, schoolId: school.id, kind, subject, body, priority, status: 'sent',
    fromOffice: a.officeType, fromOfficeId: a.officeId, fromName: a.fullName, toOffice,
    dueAt, createdAt: now, updatedAt: now, threadCount: 0, remindCount: 0,
  };
  await db.ref(`officeMessages/${school.id}/${id}`).set(row);
  await audit(school, 'Office message sent', `${OFFICE_LABELS[a.officeType]} → ${OFFICE_LABELS[toOffice]}: ${kind}`, a, row);
  return { success: true, message: publicMessage(row, a.officeType) };
}

async function box(school, actor, which) {
  const a = actorOf(actor);
  const all = await loadAll(school.id);
  const mine = all.filter((m) => (which === 'inbox' ? m.toOffice === a.officeType : m.fromOffice === a.officeType));
  const messages = mine.map((m) => publicMessage(m, a.officeType));
  const unread = which === 'inbox' ? mine.filter((m) => m.status === 'sent').length : 0;
  const pending = mine.filter((m) => !isTerminal(m)).length;
  return { success: true, box: which, messages, unread, pending, overdue: mine.filter((m) => isOverdue(m)).length };
}
const inbox = (school, actor) => box(school, actor, 'inbox');
const outbox = (school, actor) => box(school, actor, 'outbox');

/** Open a message. The receiving office opening it marks it "seen". */
async function open(school, actor, d = {}) {
  const a = actorOf(actor);
  const m = await loadOne(school.id, d.id);
  assertParty(m, a);
  if (m.toOffice === a.officeType && m.status === 'sent') {
    m.status = 'seen'; m.seenAt = Date.now(); m.seenBy = a.fullName; m.updatedAt = m.seenAt;
    await db.ref(`officeMessages/${school.id}/${m.id}`).update({ status: m.status, seenAt: m.seenAt, seenBy: m.seenBy, updatedAt: m.updatedAt });
  }
  const ts = await db.ref(`officeMessageThreads/${school.id}/${m.id}`).once('value');
  const thread = []; if (ts.exists()) ts.forEach((c) => thread.push(c.val()));
  thread.sort((x, y) => Number(x.at) - Number(y.at));
  const side = m.toOffice === a.officeType ? 'recipient' : 'sender';
  const actions = [];
  if (side === 'recipient') Object.keys(RECIPIENT_ACTIONS[m.kind] || {}).forEach((k) => { if (RECIPIENT_ACTIONS[m.kind][k].from.includes(m.status)) actions.push({ action: k, noteRequired: !!RECIPIENT_ACTIONS[m.kind][k].noteRequired }); });
  if (side === 'sender' && ['sent', 'seen'].includes(m.status)) actions.push({ action: 'withdraw', noteRequired: false });
  return { success: true, message: publicMessage(m, a.officeType), thread, side, actions, canReply: !isTerminal(m) };
}

async function act(school, actor, d = {}) {
  const a = actorOf(actor);
  const m = await loadOne(school.id, d.id);
  assertParty(m, a);
  const action = clean(d.action, 20), note = clean(d.note, 1000);
  let to, noteRequired = false;
  if (action === 'withdraw') {
    if (m.fromOffice !== a.officeType) throw new Error('Only the sending office can withdraw a message.');
    if (!['sent', 'seen'].includes(m.status)) throw new Error('This message has already been acted on and can no longer be withdrawn.');
    to = 'withdrawn';
  } else {
    if (m.toOffice !== a.officeType) throw new Error('Only the receiving office can do that.');
    const def = (RECIPIENT_ACTIONS[m.kind] || {})[action];
    if (!def) throw new Error('That action is not available for this type of message.');
    if (!def.from.includes(m.status)) throw new Error(`This message is already ${m.status.replace('_final', '')}.`);
    to = def.to; noteRequired = !!def.noteRequired;
  }
  if (noteRequired && note.length < 3) throw new Error('Please add a short note explaining your decision.');
  const now = Date.now();
  const patch = { status: to, updatedAt: now };
  if (TERMINAL.has(to)) { patch.resolvedAt = now; patch.resolvedBy = a.fullName; patch.resolutionNote = note; }
  if (!m.seenAt && m.toOffice === a.officeType) { patch.seenAt = now; patch.seenBy = a.fullName; }
  await db.ref(`officeMessages/${school.id}/${m.id}`).update(patch);
  const merged = { ...m, ...patch };
  await addThread(school.id, m.id, { type: 'status', action, status: to, by: a.fullName, office: a.officeType, note });
  await audit(school, `Office message ${action}`, `${OFFICE_LABELS[a.officeType]}: ${action}`, a, merged);
  return { success: true, message: publicMessage(merged, a.officeType) };
}

async function reply(school, actor, d = {}) {
  const a = actorOf(actor);
  const m = await loadOne(school.id, d.id);
  assertParty(m, a);
  if (isTerminal(m)) throw new Error('This item is closed. Send a new message if you need to follow up.');
  const body = clean(d.body, 2000);
  if (body.length < 2) throw new Error('Please write a reply.');
  await addThread(school.id, m.id, { type: 'reply', by: a.fullName, office: a.officeType, body });
  await audit(school, 'Office message reply', `${OFFICE_LABELS[a.officeType]} replied`, a, m);
  return { success: true };
}

/* ───────── Central Admin tracking (school admin session) ───────── */
async function adminTracker(school, d = {}) {
  const all = await loadAll(school.id);
  const now = Date.now();
  const f = { kind: clean(d.kind, 20), office: clean(d.office, 40), state: clean(d.state, 20) };
  let rows = all;
  if (KINDS.includes(f.kind)) rows = rows.filter((m) => m.kind === f.kind);
  if (f.office && OFFICE_LABELS[f.office]) rows = rows.filter((m) => m.toOffice === f.office || m.fromOffice === f.office);
  if (f.state === 'pending') rows = rows.filter((m) => !isTerminal(m));
  else if (f.state === 'overdue') rows = rows.filter((m) => isOverdue(m, now));
  else if (f.state === 'unacknowledged') rows = rows.filter((m) => ['sent', 'seen'].includes(m.status) && m.kind !== 'request');
  else if (f.state === 'approvals') rows = rows.filter((m) => m.kind === 'request' && !isTerminal(m));
  else if (f.state === 'closed') rows = rows.filter((m) => isTerminal(m));
  const stats = {
    total: all.length,
    pending: all.filter((m) => !isTerminal(m)).length,
    unacknowledged: all.filter((m) => ['sent', 'seen'].includes(m.status) && m.kind !== 'request').length,
    awaitingApproval: all.filter((m) => m.kind === 'request' && !isTerminal(m)).length,
    overdue: all.filter((m) => isOverdue(m, now)).length,
    instructions: all.filter((m) => m.kind === 'instruction' && !isTerminal(m)).length,
    reports: all.filter((m) => m.kind === 'report' && !isTerminal(m)).length,
  };
  const byOffice = ALL.map((o) => {
    const inc = all.filter((m) => m.toOffice === o && !isTerminal(m));
    return { office: o, label: OFFICE_LABELS[o], pendingIncoming: inc.length, overdue: inc.filter((m) => isOverdue(m, now)).length };
  }).filter((x) => x.pendingIncoming > 0);
  rows = rows.slice().sort((x, y) => (isOverdue(y, now) - isOverdue(x, now)) || (isTerminal(x) - isTerminal(y)) || (Number(y.createdAt) - Number(x.createdAt)));
  return { success: true, stats, byOffice, messages: rows.slice(0, 200).map((m) => publicMessage(m)), offices: OFFICE_LABELS };
}

async function adminNudge(school, d = {}, adminName = 'Central Admin', source = 'school_admin') {
  const m = await loadOne(school.id, d.id);
  if (isTerminal(m)) throw new Error('This item is already closed — no reminder needed.');
  const now = Date.now();
  await db.ref(`officeMessages/${school.id}/${m.id}`).update({ lastRemindedAt: now, remindCount: Number(m.remindCount || 0) + 1, updatedAt: now });
  await addThread(school.id, m.id, { type: 'reminder', by: clean(adminName, 120) || 'Central Admin', office: 'central_admin', body: 'Central Admin sent a reminder. Please attend to this item.' });
  const aiConfirmed = source === 'trustrecord_ai';
  await logAudit(school.id, aiConfirmed ? 'AI coordination reminder sent' : 'Office message reminder', `${aiConfirmed ? 'TrustRecord AI follow-up' : 'Reminder'} sent to ${OFFICE_LABELS[m.toOffice]}`, clean(adminName, 120), {
    office: m.toOffice, officeName: OFFICE_LABELS[m.toOffice], actorName: clean(adminName, 120), actorRole: 'school_admin', entityId: m.id,
    metadata: { kind: m.kind, to: m.toOffice, status: m.status, source: aiConfirmed ? 'trustrecord_ai' : 'school_admin' },
  });
  return { success: true };
}



/**
 * AI Phase 5 — read-only coordination monitoring, grounded in the canonical
 * Office Communication Centre and the School Admin's existing activity history.
 */
async function monitorCoordination(school, d = {}) {
  const now = Date.now();
  const all = await loadAll(school.id);
  const coordination = all.filter(m => String(m.subject || '').startsWith('TrustRecord AI coordination:'));
  const messages = all.map(m => {
    const overdue = isOverdue(m, now);
    const ageHours = Math.max(0, (now - Number(m.createdAt || now)) / 3600000);
    const awaitingAcknowledgement = ['sent', 'seen'].includes(m.status) && m.kind !== 'request';
    const awaitingProgress = m.kind === 'instruction' && m.status === 'acknowledged';
    const stalled = (awaitingAcknowledgement && ageHours >= 24) || (awaitingProgress && ageHours >= 72);
    const dueSoon = !!m.dueAt && m.dueAt >= now && m.dueAt <= now + 24 * 3600000 && !isTerminal(m);
    return {
      ...publicMessage(m),
      ageHours: Math.round(ageHours * 10) / 10,
      awaitingAcknowledgement,
      awaitingProgress,
      stalled,
      dueSoon,
      coordinationTask: String(m.subject || '').startsWith('TrustRecord AI coordination:'),
    };
  });
  const pending = messages.filter(m => !m.terminal);
  const overdue = pending.filter(m => m.overdue);
  const unacknowledged = pending.filter(m => m.awaitingAcknowledgement);
  const stalled = pending.filter(m => m.stalled);
  const awaitingProgress = pending.filter(m => m.awaitingProgress);
  const dueSoon = pending.filter(m => m.dueSoon);

  // Read the same audit sources used by getSchoolAuditLog. These entries are
  // surfaced as evidence, not copied into a parallel AI activity log.
  const [auditSnap, legacySnap] = await Promise.all([
    db.ref('auditLogs').orderByChild('schoolId').equalTo(school.id).limitToLast(40).once('value'),
    db.ref(`auditLog/${school.id}`).orderByChild('timestamp').limitToLast(40).once('value'),
  ]);
  const activity = [];
  if (auditSnap.exists()) auditSnap.forEach(c => { const v = c.val() || {}; activity.push({ id: c.key, ...v }); });
  if (legacySnap.exists()) legacySnap.forEach(c => { const v = c.val() || {}; activity.push({ id: c.key, ...v, source: 'legacy' }); });
  const seen = new Set();
  const recentActivities = activity.filter(x => {
    const k = `${x.action || ''}|${x.detail || ''}|${x.timestamp || 0}`;
    if (seen.has(k)) return false; seen.add(k); return true;
  }).sort((a,b) => Number(b.timestamp || 0) - Number(a.timestamp || 0)).slice(0, 25).map(x => ({
    id: x.id, action: clean(x.action, 120), detail: clean(x.detail, 240),
    actorName: clean(x.actorName || x.userEmail || x.user || '', 120),
    office: clean(x.officeName || x.office || '', 80), timestamp: Number(x.timestamp || 0),
  }));

  const sortUrgency = (a,b) => Number(b.overdue) - Number(a.overdue) || Number(b.stalled) - Number(a.stalled) || Number(a.dueAt || Infinity) - Number(b.dueAt || Infinity) || Number(b.createdAt || 0) - Number(a.createdAt || 0);
  const items = pending.slice().sort(sortUrgency).slice(0, 100);
  return {
    success: true, generatedAt: now,
    stats: {
      totalMessages: all.length, coordinationTasks: coordination.length,
      pending: pending.length, overdue: overdue.length,
      unacknowledged: unacknowledged.length, stalled: stalled.length,
      awaitingProgress: awaitingProgress.length, dueSoon: dueSoon.length,
      completed: messages.filter(m => m.terminal).length,
    },
    items, recentActivities,
    policy: { acknowledgementAfterHours: 24, progressAfterHours: 72, remindersRequireConfirmation: true },
  };
}

/** Send explicit, School-Admin-confirmed reminders; never auto-remind or close work. */
async function followupCoordination(school, d = {}, adminName = 'School Admin') {
  if (d.confirm !== true) throw new Error('Please confirm before sending follow-up reminders.');
  const ids = Array.isArray(d.messageIds) ? [...new Set(d.messageIds.map(x => clean(x, 80)).filter(Boolean))].slice(0, 5) : [];
  if (!ids.length || ids.length !== d.messageIds.length) throw new Error('Select between one and five valid office messages.');
  // Resolve every selected message before sending any reminder so an invalid
  // later ID cannot cause an avoidable partial follow-up batch.
  const selected = await Promise.all(ids.map(async id => ({ id, message: await loadOne(school.id, id) })));
  const results = [];
  for (const { id, message: m } of selected) {
    if (isTerminal(m)) { results.push({ id, sent: false, reason: 'This item is already closed.' }); continue; }
    const last = Number(m.lastRemindedAt || 0);
    if (last && Date.now() - last < 4 * 3600000) { results.push({ id, sent: false, reason: 'A reminder was already sent within the last four hours.' }); continue; }
    await adminNudge(school, { id }, clean(adminName, 120) || 'School Admin', 'trustrecord_ai');
    results.push({ id, sent: true, office: m.toOffice, officeLabel: OFFICE_LABELS[m.toOffice] || m.toOffice });
  }
  return { success: true, results, sent: results.filter(x => x.sent).length, skipped: results.filter(x => !x.sent).length };
}

/**
 * AI Phase 4 — dispatch a leadership-approved coordination plan through the
 * existing office communication service. The AI never supplies the sender
 * identity; the caller must pass the server-resolved office actor.
 */
async function dispatchCoordinationPlan(school, actor, d = {}) {
  const centralAdmin = !!(actor && actor.role === 'school_admin');
  const a = actorOf(centralAdmin ? { officeType: 'school_administration', officeId: 'CENTRAL_ADMIN', fullName: actor.fullName || 'School Administration' } : actor);
  const leaders = new Set(['principal', 'vice_principal', 'vice_principal_academics', 'vice_principal_admin', 'head_teacher', 'school_administration']);
  if (!leaders.has(a.officeType)) throw new Error('Only school leadership or School Admin can dispatch AI coordination plans.');
  if (d.confirm !== true) throw new Error('Explicit confirmation is required before sending office instructions.');
  const key = clean(d.confirmationKey, 80);
  if (!/^[A-Za-z0-9_-]{12,80}$/.test(key)) throw new Error('This confirmation has expired. Please prepare the plan again.');
  const tasks = Array.isArray(d.tasks) ? d.tasks.slice(0, 6) : [];
  if (!tasks.length || tasks.length !== d.tasks.length) throw new Error('The coordination plan is empty or too large.');
  const normalized = tasks.map((t, i) => {
    const officeType = clean(t.officeType, 50).toLowerCase().replace(/[ -]+/g, '_');
    const objective = clean(t.objective, 240);
    const deliverable = clean(t.expectedDeliverable, 240);
    const priority = PRIORITIES.includes(String(t.priority || '').toLowerCase()) ? String(t.priority).toLowerCase() : 'normal';
    const dueDate = t.dueDate ? clean(t.dueDate, 30) : '';
    if (dueDate && (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || new Date(`${dueDate}T00:00:00.000Z`).toISOString().slice(0, 10) !== dueDate)) throw new Error(`Task ${i + 1} has an invalid due date.`);
    if (!officeType || !objective || objective.length < 8 || !deliverable || deliverable.length < 8) throw new Error(`Task ${i + 1} is incomplete.`);
    const allowed = (ROUTES[a.officeType] || {}).instruction || [];
    if (!allowed.includes(officeType)) throw new Error(`${OFFICE_LABELS[a.officeType]} is not allowed to instruct ${OFFICE_LABELS[officeType] || 'that office'}.`);
    return { officeType, objective, deliverable, priority, dueDate, index: i };
  });
  // Validate every recipient before creating any messages, avoiding avoidable partial dispatch.
  for (const task of normalized) {
    if (!(await hasActiveAccount(school.id, task.officeType))) throw new Error(`${OFFICE_LABELS[task.officeType] || task.officeType} has no active account and cannot receive instructions yet.`);
  }
  const dispatchRef = db.ref(`aiCoordinationDispatches/${school.id}/${key}`);
  const claim = await dispatchRef.transaction(current => {
    if (current && (current.status === 'processing' || current.status === 'completed')) return undefined;
    return { ...(current || {}), key, status: 'processing', actorOffice: a.officeType, actorOfficeId: a.officeId, actorName: a.fullName, createdAt: (current && current.createdAt) || Date.now(), updatedAt: Date.now(), messages: (current && current.messages) || [] };
  });
  const claimed = claim && claim.snapshot && claim.snapshot.val ? (claim.snapshot.val() || {}) : {};
  if (!claim || !claim.committed) {
    if (claimed.status === 'completed') return { success: true, reused: true, status: 'completed', messages: claimed.messages || [], message: 'This coordination plan was already dispatched.' };
    throw new Error('This coordination plan is already being dispatched. Please check the Office Communication Centre shortly.');
  }
  const sent = Array.isArray(claimed.messages) ? claimed.messages.slice() : [];
  try {
    for (const task of normalized) {
      const stableId = `AI-${crypto.createHash('sha256').update(`${school.id}|${key}|${task.index}`).digest('hex').slice(0, 28).toUpperCase()}`;
      const already = sent.find(x => x.taskIndex === task.index);
      if (already) continue;
      const body = `This instruction was approved and dispatched by ${a.fullName} through TrustRecord AI.\n\nObjective:\n${task.objective}\n\nExpected deliverable:\n${task.deliverable}\n\nPlease acknowledge this instruction and provide progress through the Office Communication Centre.`;
      const result = await send(school, a, { kind: 'instruction', toOffice: task.officeType, subject: `TrustRecord AI coordination: ${task.objective}`.slice(0, 140), body, priority: task.priority, dueDate: task.dueDate || undefined, messageId: stableId });
      sent.push({ taskIndex: task.index, officeType: task.officeType, officeLabel: OFFICE_LABELS[task.officeType], messageId: result.message.id, status: result.message.status });
      await dispatchRef.update({ messages: sent, updatedAt: Date.now() });
    }
    await dispatchRef.update({ status: 'completed', messages: sent, completedAt: Date.now(), updatedAt: Date.now() });
    await logAudit(school.id, 'AI coordination plan dispatched', `${sent.length} office instruction(s) dispatched by ${a.fullName}`, a.fullName, { office: a.officeType, officeName: OFFICE_LABELS[a.officeType], actorName: a.fullName, actorRole: a.officeType, entityId: key, metadata: { dispatchKey: key, messageCount: sent.length } });
    return { success: true, status: 'completed', messages: sent, message: `${sent.length} office instruction(s) sent successfully.` };
  } catch (err) {
    await dispatchRef.update({ status: 'partial', messages: sent, error: clean(err.message, 240), updatedAt: Date.now() });
    throw new Error(sent.length ? `Some instructions were sent, but dispatch stopped: ${err.message}. You can safely retry this same confirmation.` : err.message);
  }
}

module.exports = { OFFICE_LABELS, ROUTES, options, send, inbox, outbox, open, act, reply, adminTracker, adminNudge, monitorCoordination, followupCoordination, dispatchCoordinationPlan };
