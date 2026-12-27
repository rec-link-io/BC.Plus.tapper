'use strict';

/**
 * Admissions Service
 * ────────────────────────────────────────────────────────────────
 * Public applicants submit via admissions.html, which writes DIRECTLY
 * to Firebase (client SDK, no backend function) at:
 *
 *   admissions/{schoolId}/{pushId}
 *
 * This service is the School Admin side of that same data — listing,
 * updating status on, and deleting submissions. It intentionally reads
 * and writes the exact same path admissions.html already pushes to.
 */

const { db } = require('../utils/firebase');
const { logAudit } = require('./audit');

async function listAdmissions(school) {
  const snap = await db.ref(`admissions/${school.id}`).once('value');
  const val = snap.val() || {};
  const applications = Object.entries(val)
    .map(([id, a]) => ({ ...a, id }))
    .sort((a, b) => String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));
  return { success: true, applications };
}

async function updateAdmissionStatus(school, data, userEmail) {
  const actorName = userEmail && typeof userEmail === 'object' ? (userEmail.fullName || 'Office User') : (userEmail || 'admin');
  const actorMeta = userEmail && typeof userEmail === 'object' ? { office: userEmail.officeType, officeName: userEmail.officeName, actorName, actorRole: userEmail.officeType, officeAccountId: userEmail.officeId || null, entityId: String(data?.id || '') } : {}; 
  const id = String(data?.id || '').trim();
  const status = String(data?.status || '').trim();
  if (!id) throw new Error('Missing application id.');
  const allowed = new Set(['pending', 'reviewed', 'contacted', 'enrolled', 'declined']);
  if (!allowed.has(status)) throw new Error('Invalid status.');

  const ref = db.ref(`admissions/${school.id}/${id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Application not found.');

  await ref.update({ status, statusUpdatedAt: new Date().toISOString() });
  await logAudit(school.id, 'Admission application status updated', `${id} → ${status}`, actorName, actorMeta);
  return { success: true, message: 'Status updated.' };
}

async function deleteAdmission(school, data, userEmail) {
  const id = String(data?.id || '').trim();
  if (!id) throw new Error('Missing application id.');
  const ref = db.ref(`admissions/${school.id}/${id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Application not found.');
  await ref.remove();
  await logAudit(school.id, 'Admission application deleted', id, userEmail);
  return { success: true, message: 'Application deleted.' };
}

module.exports = {
  listAdmissions,
  updateAdmissionStatus,
  deleteAdmission,
};
