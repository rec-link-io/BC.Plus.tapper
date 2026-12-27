'use strict';

/**
 * Approval & responsibility framework.
 *
 * Three kinds of responsibility (see officeCatalog.RESPONSIBILITIES):
 *   direct      the officer performs the task
 *   review      an officer reviews/approves before it completes
 *   supervise   an officer monitors without changing records
 *
 * A request is raised by one office, decided by another, optionally finalised by a third, and always
 * visible to the supervising offices. Separation of duties: the office that raises a request can never
 * approve it, and every step is written to the central audit trail.
 *
 * Data: approvalRequests/{schoolId}/{requestId}
 */

const { db } = require('../utils/firebase');
const { sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');
const { OFFICE_TYPES, SUPERVISORS } = require('./officeCatalog');

const ANY = '*';
const TYPES = {
  student_transfer:   { label: 'Student transfer', category: 'review', initiators: ['student_affairs', 'registrar', 'school_administration', 'head_teacher'], approvers: ['principal'], finaliser: 'registrar', help: 'The Principal approves; the Registrar then updates the official record.' },
  disciplinary_action:{ label: 'Disciplinary decision', category: 'review', initiators: ['student_affairs', 'head_teacher', 'vice_principal_admin', 'vice_principal'], approvers: ['principal'], help: 'Needs the Principal’s approval before it is applied.' },
  admission_registration:{ label: 'Admission awaiting registration', category: 'review', initiators: ['admissions'], approvers: [], autoApprove: true, finaliser: 'registrar', help: 'Admissions has approved the applicant; the Registrar completes the official registration.' },
  staff_leave:        { label: 'Staff leave', category: 'review', initiators: [ANY], approvers: ['principal', 'vice_principal_admin', 'vice_principal'], help: 'Principal or the Vice Principal (Administration) approves leave.' },
  purchase_request:   { label: 'Purchase request', category: 'review', initiators: ['procurement', 'facilities', 'library', 'ict', 'health', 'transport', 'sports', 'security', 'school_administration', 'academic_coordinator'], approvers: ['principal', 'school_administration'], help: 'The Principal or School Administration approves purchases.' },
  asset_disposal:     { label: 'Asset write-off / disposal', category: 'review', initiators: ['facilities', 'ict', 'library', 'transport'], approvers: ['principal', 'school_administration'], help: 'Needs approval before an asset is retired.' },
};
const FINAL = new Set(['approved_final', 'declined', 'withdrawn', 'finalised']);
const clean = (v, n) => sanitizeString(v == null ? '' : v, n);

function typeFor(type) { const t = TYPES[type]; if (!t) throw new Error('Unknown request type.'); return t; }
const canRaise = (def, office) => def.initiators.includes(ANY) || def.initiators.includes(office);
const canDecideType = (def, office) => def.approvers.includes(office);
const sees = (office) => SUPERVISORS.includes(office) || office === 'school_administration' || office === 'head_teacher' || office === 'human_resources';

function describe(row, actor) {
  const def = TYPES[row.type] || {};
  const me = actor.officeType;
  const mine = row.requestedBy && row.requestedBy.officeType === me && String(row.requestedBy.officeId) === String(actor.officeId || actor.id || '');
  const pending = row.status === 'pending';
  const awaitingFinal = row.status === 'approved' && def.finaliser && !row.finalisedAt;
  const roles = [];
  if (mine) roles.push('requester');
  if (canDecideType(def, me)) roles.push('approver');
  if (def.finaliser === me) roles.push('finaliser');
  if (!roles.length && sees(me)) roles.push('supervisor');
  return {
    ...row,
    typeLabel: def.label || row.type, category: def.category || 'review', help: def.help || '',
    finaliserLabel: def.finaliser ? OFFICE_TYPES[def.finaliser] : '',
    approverLabels: (def.approvers || []).map((x) => OFFICE_TYPES[x] || x),
    yourRole: roles[0] || 'supervisor',
    canDecide: pending && canDecideType(def, me) && !mine,
    canFinalise: !!awaitingFinal && def.finaliser === me,
    canWithdraw: pending && mine,
    stage: pending ? 'Awaiting approval' : awaitingFinal ? `Awaiting ${OFFICE_TYPES[def.finaliser] || 'finalisation'}` : ({ approved: 'Approved', finalised: 'Completed', declined: 'Declined', withdrawn: 'Withdrawn' }[row.status] || row.status),
  };
}

function visibleTo(row, actor) {
  const def = TYPES[row.type]; if (!def) return false;
  const me = actor.officeType;
  if (row.requestedBy && row.requestedBy.officeType === me && String(row.requestedBy.officeId) === String(actor.officeId || actor.id || '')) return true;
  if (canDecideType(def, me) || def.finaliser === me) return true;
  return sees(me);
}

async function options(school, actor) {
  const raisable = Object.entries(TYPES).filter(([, d]) => canRaise(d, actor.officeType)).map(([type, d]) => ({ type, label: d.label, help: d.help, approvers: d.approvers.map((x) => OFFICE_TYPES[x] || x), finaliser: d.finaliser ? OFFICE_TYPES[d.finaliser] : '' }))
    .filter((x) => !TYPES[x.type].autoApprove);
  return { success: true, types: raisable };
}

async function create(school, actor, data = {}) {
  const def = typeFor(String(data.type || ''));
  if (def.autoApprove) throw new Error('This request is created automatically.');
  if (!canRaise(def, actor.officeType)) throw new Error('Your office cannot raise this kind of request.');
  const title = clean(data.title, 160); if (!title) throw new Error('Give the request a short title.');
  const purchase = data.type === 'purchase_request' ? {
    category: clean(data.category, 60), quantity: Math.max(1, Math.floor(Number(data.quantity) || 1)),
    supplier: clean(data.supplier, 120), estimatedAmount: Number(data.estimatedAmount), approvedAmount: Number(data.estimatedAmount),
    neededBy: clean(data.neededBy, 20), justification: clean(data.justification || data.detail, 800),
    totalPaid: 0, paymentStatus: 'awaiting_approval', payments: {}
  } : null;
  if (data.type === 'purchase_request' && (!Number.isFinite(purchase.estimatedAmount) || purchase.estimatedAmount <= 0 || purchase.estimatedAmount > 1000000000)) throw new Error('Enter a valid estimated purchase amount.');
  return insert(school, actor, def, data.type, { title, detail: clean(data.detail, 800), subject: subjectOf(data), ref: refOf(data), purchase });
}

function subjectOf(data) { const s = data.subject || {}; return { kind: clean(s.kind, 20), id: clean(s.id, 80), name: clean(s.name, 120) }; }
function refOf(data) { const r = data.ref || {}; return r.kind ? { kind: clean(r.kind, 20), id: clean(r.id, 100) } : null; }

async function insert(school, actor, def, type, body) {
  const ref = db.ref(`approvalRequests/${school.id}`).push();
  const now = Date.now();
  const row = {
    id: ref.key, type, title: body.title, detail: body.detail || '', subject: body.subject || {}, ref: body.ref || null, ...(body.purchase ? { purchase: body.purchase } : {}),
    requestedBy: { officeType: actor.officeType, officeId: String(actor.officeId || actor.id || ''), name: actor.fullName || OFFICE_TYPES[actor.officeType] },
    status: def.autoApprove ? 'approved' : 'pending', createdAt: now, updatedAt: now,
    history: [{ at: now, by: actor.fullName || '', officeType: actor.officeType, action: def.autoApprove ? 'approved' : 'raised', note: '' }],
  };
  await ref.set(row);
  await logAudit(school.id, 'Approval requested', `${def.label}: ${row.title}`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: row.id, officeAccountId: actor.officeId, metadata: { requestType: type } });
  return { success: true, request: describe(row, actor) };
}

/** Called by other services (e.g. Admissions) to raise a request on behalf of an office. */
async function raiseSystem(school, actor, type, body) {
  const def = typeFor(type);
  return insert(school, actor, def, type, { title: clean(body.title, 160), detail: clean(body.detail, 800), subject: body.subject || {}, ref: body.ref || null, purchase: body.purchase || null });
}

async function list(school, actor) {
  const snap = await db.ref(`approvalRequests/${school.id}`).once('value');
  const rows = [];
  if (snap.exists()) snap.forEach((c) => { const r = { id: c.key, ...(c.val() || {}) }; if (visibleTo(r, actor)) rows.push(describe(r, actor)); });
  rows.sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
  const counts = {
    needsMe: rows.filter((r) => r.canDecide || r.canFinalise).length,
    pending: rows.filter((r) => r.status === 'pending').length,
    mine: rows.filter((r) => r.yourRole === 'requester').length,
    completed: rows.filter((r) => ['finalised', 'declined', 'withdrawn'].includes(r.status) || (r.status === 'approved' && !TYPES[r.type]?.finaliser)).length,
  };
  return { success: true, requests: rows.slice(0, 300), counts };
}

async function load(school, id) {
  const ref = db.ref(`approvalRequests/${school.id}/${clean(id, 60)}`);
  const snap = await ref.once('value'); if (!snap.exists()) throw new Error('Request not found.');
  return { ref, row: { id: snap.key, ...snap.val() } };
}
function stamp(row, actor, action, note) { const now = Date.now(); return { updatedAt: now, history: [...(row.history || []), { at: now, by: actor.fullName || '', officeType: actor.officeType, action, note: note || '' }].slice(-30) }; }

const hooks = {
  // Keeps the leave record in step with its approval request.
  async staff_leave(school, row, status, actor, note) {
    if (!row.ref || row.ref.kind !== 'leave') return;
    const ref = db.ref(`staffLeave/${school.id}/${row.ref.id}`);
    if (!(await ref.once('value')).exists()) return;
    await ref.update({ status: status === 'approved' ? 'approved' : status === 'declined' ? 'declined' : 'cancelled', decidedBy: actor.fullName || '', decidedAt: Date.now(), decisionNote: note || '' });
  },
};

async function decide(school, actor, data = {}) {
  const { ref, row } = await load(school, data.id);
  const def = typeFor(row.type);
  if (row.status !== 'pending') throw new Error('This request has already been handled.');
  if (!canDecideType(def, actor.officeType)) throw new Error('Your office cannot decide this request.');
  if (row.requestedBy.officeType === actor.officeType && String(row.requestedBy.officeId) === String(actor.officeId || actor.id || '')) throw new Error('You cannot approve a request you raised. Another office must decide it.');
  const decision = String(data.decision || '');
  if (!['approve', 'decline'].includes(decision)) throw new Error('Choose approve or decline.');
  const note = clean(data.note, 400);
  if (decision === 'decline' && !note) throw new Error('Please give a reason when declining.');
  const status = decision === 'approve' ? 'approved' : 'declined';
  const patch = { status, ...(row.type === 'purchase_request' && decision === 'approve' ? { purchase: { ...(row.purchase || {}), paymentStatus: 'pending_payment', approvedAmount: Number(row.purchase?.estimatedAmount || 0) } } : {}), decidedBy: actor.fullName || '', decidedByOffice: actor.officeType, decidedAt: Date.now(), decisionNote: note, ...stamp(row, actor, status, note) };
  await ref.update(patch);
  if (hooks[row.type]) { try { await hooks[row.type](school, row, status, actor, note); } catch (e) { console.error('[Approvals] hook failed:', e && e.message); } }
  await logAudit(school.id, `Request ${status}`, `${def.label}: ${row.title}`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: row.id, officeAccountId: actor.officeId, metadata: { requestType: row.type, decision: status } });
  return { success: true, request: describe({ ...row, ...patch }, actor) };
}

async function finalise(school, actor, data = {}) {
  const { ref, row } = await load(school, data.id);
  const def = typeFor(row.type);
  if (row.status !== 'approved' || !def.finaliser) throw new Error('This request is not waiting to be finalised.');
  if (def.finaliser !== actor.officeType) throw new Error(`Only the ${OFFICE_TYPES[def.finaliser]} can finalise this request.`);
  if (row.finalisedAt) throw new Error('This request has already been finalised.');
  const note = clean(data.note, 400);
  let registration = null;
  if (row.type === 'admission_registration') {
    // The Registrar's finalise action performs the actual student creation
    // before the approval request is marked complete.
    registration = await require('./officeWorkflows').finaliseAdmissionRegistration(school, actor, row);
  }
  const patch = {
    status: 'finalised', finalisedAt: Date.now(), finalisedBy: actor.fullName || '',
    finalisedByOffice: actor.officeType, finalNote: note,
    ...(registration ? { registeredStudentId: registration.studentId, registeredGlobalStudentId: registration.globalStudentId, admissionApplicationId: registration.applicationId } : {}),
    ...stamp(row, actor, 'finalised', note)
  };
  await ref.update(patch);
  await logAudit(school.id, 'Request finalised', `${def.label}: ${row.title}`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: row.id, officeAccountId: actor.officeId, metadata: { requestType: row.type } });
  return { success: true, request: describe({ ...row, ...patch }, actor), ...(registration ? { registration } : {}) };
}

async function withdraw(school, actor, data = {}) {
  const { ref, row } = await load(school, data.id);
  if (row.status !== 'pending') throw new Error('Only a pending request can be withdrawn.');
  if (!(row.requestedBy.officeType === actor.officeType && String(row.requestedBy.officeId) === String(actor.officeId || actor.id || ''))) throw new Error('Only the office that raised a request can withdraw it.');
  const patch = { status: 'withdrawn', ...stamp(row, actor, 'withdrawn', '') };
  await ref.update(patch);
  if (hooks[row.type]) { try { await hooks[row.type](school, row, 'withdrawn', actor, ''); } catch (_) { /* non-fatal */ } }
  await logAudit(school.id, 'Request withdrawn', row.title, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: row.id, officeAccountId: actor.officeId, metadata: { requestType: row.type } });
  return { success: true };
}

module.exports = { TYPES, options, create, raiseSystem, list, decide, finalise, withdraw, FINAL };
