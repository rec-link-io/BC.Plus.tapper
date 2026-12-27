'use strict';

/**
 * School Communication Centre.
 *
 * Structured one-to-many notices from management to staff, with delivery and acknowledgement
 * tracking. (One-to-one instructions, reports and approval requests between offices stay in
 * officeComms.js; record-bound approvals live in approvals.js.)
 *
 *   schoolNotices/{school}/{noticeId}                      the notice
 *   schoolNoticeRecipients/{school}/{noticeId}/{recipient} delivered / seen / acknowledged per person
 *   schoolNoticeInbox/{school}/{recipient}/{noticeId}      quick lookup for each recipient's inbox
 *
 * Recipients are keyed office_{officeId}, teacher_{teacherId} or bursar_{bursarId}. A notice for "students" is published to
 * the school's existing announcement board (visible to students and parents) — that board has no
 * per-recipient tracking, so the sender is told so rather than shown invented delivery numbers.
 */

const { db } = require('../utils/firebase');
const { sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');
const announcements = require('./announcements');
const { OFFICE_TYPES, SUPERVISORS } = require('./officeCatalog');
const { rowsOf, ensureFreshIndex } = require('./directory');

const clean = (v, n) => sanitizeString(v == null ? '' : v, n);
const PRIORITIES = ['normal', 'important', 'urgent'];
const AUDIENCES = {
  all_staff: { label: 'All staff (offices, teachers and bursars)' },
  teachers: { label: 'All teachers' },
  offices: { label: 'All office staff' },
  students: { label: 'Students (individual delivery tracking)' },
};
const SENDERS = {
  principal: ['all_staff', 'teachers', 'offices', 'students'],
  vice_principal: ['all_staff', 'teachers', 'offices'],
  vice_principal_academics: ['teachers'],
  vice_principal_admin: ['all_staff', 'offices'],
  head_teacher: ['teachers'],
  school_administration: ['all_staff', 'offices'],
  human_resources: ['all_staff', 'teachers', 'offices'],
  academic_coordinator: ['teachers'],
  examination: ['teachers'],
  student_affairs: ['students'],
  registrar: ['students'],
};
const SEE_ALL_SENT = [...SUPERVISORS, 'school_administration', 'human_resources'];

const actorKey = (a) => a.officeType === 'student' ? `student_${a.studentId || a.id}` : (a.officeType === 'teacher' ? `teacher_${a.teacherId || a.id}` : a.officeType === 'bursar' ? `bursar_${a.officeId || a.id}` : `office_${a.officeId || a.id}`);

async function options(school, actor) {
  const allowed = SENDERS[actor.officeType] || [];
  if (allowed.includes('students')) await ensureFreshIndex(school);
  const [classesSnap, armsSnap, studentsSnap] = allowed.includes('students') ? await Promise.all([db.ref(`classes/${school.id}`).once('value'), db.ref(`arms/${school.id}`).once('value'), db.ref(`schoolStudents/${school.id}`).once('value')]) : [];
  const classes = classesSnap ? rowsOf(classesSnap).map((x) => ({ id: x.id, name: x.name || x.title || x.id })) : [];
  const arms = armsSnap ? rowsOf(armsSnap).map((x) => ({ id: x.id, name: x.name || x.title || x.id, classId: x.classId || x.parentClassId || '' })) : [];
  const students = studentsSnap ? rowsOf(studentsSnap).filter((x) => String(x.status || 'active').toLowerCase() === 'active').map((x) => ({ id: x.id, name: x.name || x.fullName || x.id, classId: x.classId || '', armId: x.armId || '' })) : [];
  return { success: true, canSend: allowed.length > 0, audiences: allowed.map((k) => ({ key: k, label: AUDIENCES[k].label, board: !!AUDIENCES[k].board })), priorities: PRIORITIES, studentTargets: allowed.includes('students') ? [{ key: 'school', label: 'All students' }, { key: 'class', label: 'A class' }, { key: 'class_arm', label: 'A class and arm' }, { key: 'individual', label: 'Selected students' }] : [], classes, arms, students };
}

async function resolveRecipients(school, audience) {
  const out = [];
  if (['all_staff', 'offices'].includes(audience)) {
    const snap = await db.ref(`schoolOffices/${school.id}`).once('value');
    if (snap.exists()) snap.forEach((g) => g.forEach((c) => { const o = c.val() || {}; if (o.status === 'active') out.push({ key: `office_${c.key}`, name: o.fullName || 'Staff', role: OFFICE_TYPES[o.officeType || g.key] || g.key }); }));
  }
  if (['all_staff', 'teachers'].includes(audience)) {
    rowsOf(await db.ref(`teachers/${school.id}`).once('value')).forEach((t) => { if (String(t.status || 'active').toLowerCase() === 'active') out.push({ key: `teacher_${t.id}`, name: t.name || t.fullName || 'Teacher', role: 'Teacher' }); });
  }
  if (audience === 'all_staff') {
    rowsOf(await db.ref(`bursars/${school.id}`).once('value')).forEach((b) => { if (String(b.status || 'active').toLowerCase() === 'active') out.push({ key: `bursar_${b.id}`, name: b.fullName || b.name || 'Bursar', role: 'Bursar' }); });
  }
  return out;
}

async function resolveStudentRecipients(school, d) {
  const targetType = clean(d.targetType || 'school', 20);
  const snap = await db.ref(`schoolStudents/${school.id}`).once('value');
  const all = rowsOf(snap).filter((s) => String(s.status || 'active').toLowerCase() === 'active');
  let selected = all;
  if (targetType === 'class' || targetType === 'class_arm') {
    const classId = clean(d.classId, 100);
    if (!classId) throw new Error('Select a class for this notice.');
    selected = selected.filter((s) => String(s.classId || s.currentClassId || '') === classId);
    if (targetType === 'class_arm') {
      const armId = clean(d.armId, 100);
      if (!armId) throw new Error('Select an arm for this notice.');
      selected = selected.filter((s) => String(s.armId || s.currentArmId || '') === armId);
    }
  } else if (targetType === 'individual') {
    const ids = [...new Set((Array.isArray(d.studentIds) ? d.studentIds : []).map((x) => clean(x, 100)).filter(Boolean))].slice(0, 500);
    if (!ids.length) throw new Error('Select at least one student.');
    const byId = new Map(all.map((s) => [s.id, s]));
    selected = ids.map((id) => byId.get(id)).filter(Boolean);
    if (selected.length !== ids.length) throw new Error('One or more selected students are not active in this school. Refresh the student list and try again.');
  } else if (targetType !== 'school') throw new Error('Invalid student targeting option.');
  return selected.map((s) => ({ key: `student_${s.id}`, name: s.name || s.fullName || 'Student', role: 'Student', studentId: s.id, classId: s.classId || '', armId: s.armId || '' }));
}

async function send(school, actor, d = {}) {
  const allowed = SENDERS[actor.officeType] || [];
  const audience = clean(d.audience, 20);
  if (!allowed.includes(audience)) throw new Error('Your office cannot send to that audience.');
  const title = clean(d.title, 150), body = clean(d.body, 3000);
  if (!title || !body) throw new Error('A notice needs a title and a message.');
  const priority = PRIORITIES.includes(d.priority) ? d.priority : 'normal';
  const requireAck = !!d.requireAck;
  const days = Math.max(1, Math.min(Number(d.expiresInDays) || 30, 365));
  const now = Date.now();
  const ref = db.ref(`schoolNotices/${school.id}`).push();
  const targetType = audience === 'students' ? clean(d.targetType || 'school', 20) : '';
  if (audience === 'students') await ensureFreshIndex(school);
  let recipients = audience === 'students' ? await resolveStudentRecipients(school, d) : await resolveRecipients(school, audience);
  const me = actorKey(actor);
  recipients = recipients.filter((r) => r.key !== me);
  if (!recipients.length) throw new Error('There are no active recipients matching this notice.');
  const targetLabels = { school: 'All students', class: 'Selected class', class_arm: 'Selected class and arm', individual: 'Selected students' };
  const notice = { id: ref.key, title, body, audience, audienceLabel: audience === 'students' ? `${targetLabels[targetType]} (${recipients.length})` : AUDIENCES[audience].label, targetType: targetType || null, classId: targetType === 'class' || targetType === 'class_arm' ? clean(d.classId, 100) : null, armId: targetType === 'class_arm' ? clean(d.armId, 100) : null, priority, requireAck, createdAt: now, expiresAt: now + days * 86400000, createdBy: { officeType: actor.officeType, officeId: String(actor.officeId || actor.id || ''), name: actor.fullName || OFFICE_TYPES[actor.officeType] } };
  const updates = {};
  recipients.forEach((r) => {
    updates[`schoolNoticeRecipients/${school.id}/${ref.key}/${r.key}`] = { name: r.name, role: r.role, studentId: r.studentId || null, classId: r.classId || null, armId: r.armId || null, deliveredAt: now, seenAt: null, ackAt: null };
    updates[`schoolNoticeInbox/${school.id}/${r.key}/${ref.key}`] = now;
  });
  notice.recipientCount = recipients.length; notice.tracked = true;
  updates[`schoolNotices/${school.id}/${ref.key}`] = notice;
  await db.ref().update(updates);
  await logAudit(school.id, 'School notice sent', `${title} → ${notice.audienceLabel}`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: ref.key, officeAccountId: actor.officeId, metadata: { audience, targetType, priority, recipients: notice.recipientCount } });
  return { success: true, notice };
}

function tally(receipts) {
  const list = Object.entries(receipts || {}).map(([key, v]) => ({ key, ...v }));
  return { delivered: list.length, seen: list.filter((r) => r.seenAt).length, acknowledged: list.filter((r) => r.ackAt).length, list };
}

async function sent(school, actor) {
  const snap = await db.ref(`schoolNotices/${school.id}`).once('value');
  const mine = rowsOf(snap).filter((n) => SEE_ALL_SENT.includes(actor.officeType) || (n.createdBy && n.createdBy.officeType === actor.officeType && String(n.createdBy.officeId) === String(actor.officeId || actor.id || '')));
  mine.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const top = mine.slice(0, 40);
  const withTrack = await Promise.all(top.map(async (n) => {
    if (!n.tracked) return { ...n, delivered: 0, seen: 0, acknowledged: 0, pending: [] };
    const t = tally((await db.ref(`schoolNoticeRecipients/${school.id}/${n.id}`).once('value')).val());
    return { ...n, delivered: t.delivered, seen: t.seen, acknowledged: t.acknowledged, pending: n.requireAck ? t.list.filter((r) => !r.ackAt).map((r) => ({ name: r.name, role: r.role })).slice(0, 60) : t.list.filter((r) => !r.seenAt).map((r) => ({ name: r.name, role: r.role })).slice(0, 60) };
  }));
  return { success: true, notices: withTrack };
}

async function inbox(school, actor) {
  const key = actorKey(actor);
  const idx = (await db.ref(`schoolNoticeInbox/${school.id}/${key}`).once('value')).val() || {};
  const idsList = Object.keys(idx).sort((a, b) => idx[b] - idx[a]).slice(0, 60);
  const rows = (await Promise.all(idsList.map(async (id) => {
    const [n, r] = await Promise.all([db.ref(`schoolNotices/${school.id}/${id}`).once('value'), db.ref(`schoolNoticeRecipients/${school.id}/${id}/${key}`).once('value')]);
    if (!n.exists()) return null;
    const notice = n.val(), rc = r.val() || {};
    return { id, title: notice.title, body: notice.body, audienceLabel: notice.audienceLabel, priority: notice.priority, requireAck: !!notice.requireAck, from: notice.createdBy && notice.createdBy.name, fromOffice: notice.createdBy && OFFICE_TYPES[notice.createdBy.officeType], createdAt: notice.createdAt, expiresAt: notice.expiresAt, seenAt: rc.seenAt || null, ackAt: rc.ackAt || null, expired: !!(notice.expiresAt && notice.expiresAt < Date.now()) };
  }))).filter(Boolean);
  return { success: true, notices: rows, unread: rows.filter((x) => !x.seenAt && !x.expired).length, needsAck: rows.filter((x) => x.requireAck && !x.ackAt && !x.expired).length };
}

async function receiptRef(school, actor, id) {
  const key = actorKey(actor), ref = db.ref(`schoolNoticeRecipients/${school.id}/${clean(id, 60)}/${key}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('This notice was not sent to you.');
  return { ref, row: snap.val() };
}
async function open(school, actor, d = {}) { const { ref, row } = await receiptRef(school, actor, d.id); if (!row.seenAt) await ref.update({ seenAt: Date.now() }); return { success: true }; }
async function acknowledge(school, actor, d = {}) {
  const { ref, row } = await receiptRef(school, actor, d.id);
  const now = Date.now();
  await ref.update({ seenAt: row.seenAt || now, ackAt: row.ackAt || now });
  return { success: true };
}

module.exports = { options, send, sent, inbox, open, acknowledge, AUDIENCES, SENDERS };
