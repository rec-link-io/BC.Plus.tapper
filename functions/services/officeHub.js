'use strict';

/**
 * Office Hub — one dispatch table for every office-session action added by the School Operations
 * Framework. Each function receives (school, actor, data); role checks live in the services, never in the
 * portal. The API layer resolves `actor` from the signed-in office session.
 */

const workflows = require('./officeWorkflows');
const approvals = require('./approvals');
const staffHr = require('./staffHr');
const notices = require('./schoolNotices');
const accountability = require('./accountability');
const procurementFinance = require('./procurementFinance');

const HANDLERS = {
  officeStudentDirectory: (s, a, d) => workflows.studentDirectoryAction(s, a, d),
  officeTeacherDirectory: (s, a, d) => workflows.teacherDirectoryAction(s, a, d),
  officeResetStudentPassword: (s, a, d) => workflows.resetStudentPasswordAction(s, a, d),
  officeResponsibilities: (s, a) => workflows.ownResponsibilities(s, a),

  approvalOptions: (s, a) => approvals.options(s, a),
  approvalList: (s, a) => approvals.list(s, a),
  approvalCreate: (s, a, d) => approvals.create(s, a, d),
  approvalDecide: (s, a, d) => approvals.decide(s, a, d),
  approvalFinalise: (s, a, d) => approvals.finalise(s, a, d),
  approvalWithdraw: (s, a, d) => approvals.withdraw(s, a, d),

  staffOverview: (s, a) => staffHr.overview(s, a),
  staffProfileSave: (s, a, d) => staffHr.saveProfile(s, a, d),
  staffDocumentUpload: (s, a, d) => staffHr.documentUpload(s, a, d),
  staffDocumentDownload: (s, a, d) => staffHr.documentDownload(s, a, d),
  staffLeaveList: (s, a) => staffHr.leaveList(s, a),
  staffLeaveApply: (s, a, d) => staffHr.leaveApply(s, a, d),
  staffReviewList: (s, a) => staffHr.reviewList(s, a),
  staffReviewSave: (s, a, d) => staffHr.reviewSave(s, a, d),
  staffAttendanceSummary: (s, a, d) => staffHr.attendanceSummary(s, a, d),

  noticeOptions: (s, a) => notices.options(s, a),
  noticeSend: (s, a, d) => notices.send(s, a, d),
  noticeSent: (s, a) => notices.sent(s, a),
  noticeInbox: (s, a) => notices.inbox(s, a),
  noticeOpen: (s, a, d) => notices.open(s, a, d),
  noticeAck: (s, a, d) => notices.acknowledge(s, a, d),

  accountabilityOverview: (s, a) => accountability.overview(s, a),
  procurementPaymentHistory: (s, a) => procurementFinance.listObligations(s, a),
  procurementRecordPayment: (s, a, d) => procurementFinance.recordPayment(s, a, d),
};

const ACTIONS = Object.keys(HANDLERS);
// Teachers and the Bursar are not office accounts; they reach the same services through their own sessions (see api.js).
const SELF_SERVICE = {
  teacherNoticeInbox: ['teacher', 'noticeInbox'], teacherNoticeOpen: ['teacher', 'noticeOpen'], teacherNoticeAck: ['teacher', 'noticeAck'],
  teacherLeaveList: ['teacher', 'staffLeaveList'], teacherLeaveApply: ['teacher', 'staffLeaveApply'],
  bursarNoticeInbox: ['bursar', 'noticeInbox'], bursarNoticeOpen: ['bursar', 'noticeOpen'], bursarNoticeAck: ['bursar', 'noticeAck'],
  bursarLeaveList: ['bursar', 'staffLeaveList'], bursarLeaveApply: ['bursar', 'staffLeaveApply'],
  bursarPurchaseObligations: ['bursar', 'procurementPaymentHistory'],
  bursarRecordPurchasePayment: ['bursar', 'procurementRecordPayment'],
};

async function handle(action, school, actor, data = {}) {
  const fn = HANDLERS[action];
  if (!fn) throw new Error('Unknown office action.');
  return fn(school, actor, data || {});
}

module.exports = { ACTIONS, handle, SELF_SERVICE };
