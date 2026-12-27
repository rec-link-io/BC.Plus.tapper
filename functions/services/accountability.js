'use strict';

/**
 * Accountability & Intelligence (layer 6).
 *
 * A read-only picture of how the school is being run: what each office has done, what is waiting for a
 * decision, what is overdue, and the central audit trail itself. Used by the Principal, the Vice
 * Principals, Internal Audit and School Administration. Nothing here changes a record.
 */

const { db } = require('../utils/firebase');
const { OFFICE_TYPES, ACCOUNTABILITY_VIEWERS } = require('./officeCatalog');
const { rowsOf } = require('./directory');

const VIEWERS = ACCOUNTABILITY_VIEWERS;
const DAY = 86400000;
const TERMINAL = new Set(['completed', 'approved', 'rejected', 'returned', 'withdrawn', 'acknowledged_final']);

async function overview(school, actor) {
  if (!VIEWERS.includes(actor.officeType)) throw new Error('This operation is not available to your office.');
  const id = school.id, now = Date.now(), today = new Date().toISOString().slice(0, 10);
  const [auditSnap, approvalSnap, messageSnap, attSnap, officeSnap] = await Promise.all([
    db.ref('auditLogs').orderByChild('schoolId').equalTo(id).once('value'),
    db.ref(`approvalRequests/${id}`).once('value'),
    db.ref(`officeMessages/${id}`).once('value'),
    db.ref(`officeAttendance/${id}/${today}`).once('value'),
    db.ref(`schoolOffices/${id}`).once('value'),
  ]);
  const audit = rowsOf(auditSnap).sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
  const since = now - 30 * DAY;
  const byOfficeMap = {};
  audit.forEach((r) => { const k = r.office || r.actorRole; if (!k || Number(r.timestamp || 0) < since || !OFFICE_TYPES[k]) return; byOfficeMap[k] = (byOfficeMap[k] || 0) + 1; });
  const byOffice = Object.keys(byOfficeMap).map((type) => ({ type, label: OFFICE_TYPES[type], actions: byOfficeMap[type] })).sort((a, b) => b.actions - a.actions);

  const approvals = rowsOf(approvalSnap);
  const pending = approvals.filter((a) => a.status === 'pending');
  const stale = pending.filter((a) => now - Number(a.createdAt || 0) > 3 * DAY).map((a) => ({ id: a.id, title: a.title, type: a.type, requestedBy: a.requestedBy && a.requestedBy.name, office: a.requestedBy && OFFICE_TYPES[a.requestedBy.officeType], ageDays: Math.floor((now - Number(a.createdAt || 0)) / DAY) }));
  const awaitingFinal = approvals.filter((a) => a.status === 'approved' && !a.finalisedAt && (a.type === 'student_transfer' || a.type === 'admission_registration')).length;

  const messages = rowsOf(messageSnap);
  const open = messages.filter((m) => !TERMINAL.has(m.status));
  const overdue = open.filter((m) => m.dueAt && m.dueAt < now).length;

  let accounts = 0, inactive = 0, neverSignedIn = 0;
  if (officeSnap.exists()) officeSnap.forEach((g) => g.forEach((c) => { const o = c.val() || {}; if (o.status !== 'active') return; accounts++; if (!o.lastLoginAt) neverSignedIn++; else if (now - Number(o.lastLoginAt) > 14 * DAY) inactive++; }));
  const att = rowsOf(attSnap);

  return {
    success: true,
    counts: {
      actions30d: Object.values(byOfficeMap).reduce((s, n) => s + n, 0), pendingApprovals: pending.length, staleApprovals: stale.length, awaitingFinalisation: awaitingFinal,
      openMessages: open.length, overdueMessages: overdue, activeAccounts: accounts, neverSignedIn, inactive14d: inactive, clockedInToday: att.filter((x) => x.clockIn && !x.clockOut).length,
    },
    byOffice, staleApprovals: stale.slice(0, 20),
    offices: Object.keys(OFFICE_TYPES).map((t) => ({ type: t, label: OFFICE_TYPES[t] })),
    trail: audit.slice(0, 150).map((r) => ({ id: r.id, action: r.action || 'Activity', detail: r.detail || '', office: r.office || r.actorRole || '', officeName: r.officeName || OFFICE_TYPES[r.office] || r.actorRole || '', actorName: r.actorName || r.userEmail || '', timestamp: Number(r.timestamp || 0) })),
  };
}

module.exports = { overview, VIEWERS };
