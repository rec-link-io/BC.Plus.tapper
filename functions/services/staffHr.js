'use strict';

/**
 * Staff Management (Human Resources).
 *
 * One staff register for teaching AND non-teaching employees. Accounts remain where they are
 * (teachers/{school}, schoolOffices/{school}, bursars/{school}); this service layers an employment
 * profile on top and joins today's clock-in/clock-out (officeAttendance — unchanged, no location data).
 *
 *   staffProfiles/{school}/{kind}_{id}   employment profile (HR edits)
 *   staffLeave/{school}/{leaveId}        leave applications (approval via approvals.js)
 *   staffReviews/{school}/{reviewId}     performance reviews
 */

const { db, bucket } = require('../utils/firebase');
const crypto = require('crypto');
const { sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');
const approvals = require('./approvals');
const { DIRECTORY_ACCESS, OFFICE_TYPES } = require('./officeCatalog');
const { ids, rowsOf } = require('./directory');

const clean = (v, n) => sanitizeString(v == null ? '' : v, n);
const today = () => new Date().toISOString().slice(0, 10);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'contract', 'volunteer'];
const EMPLOYMENT_STATUS = ['active', 'on_leave', 'suspended', 'resigned', 'retired'];
const LEAVE_TYPES = ['annual', 'sick', 'maternity', 'paternity', 'study', 'compassionate', 'other'];
const REVIEWERS = ['human_resources', 'principal', 'vice_principal', 'vice_principal_admin'];
const DOCUMENT_TYPES = ['employment_letter', 'appointment_letter', 'qualification', 'certificate', 'identification', 'other'];
const DOCUMENT_MIME = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx', 'application/msword': '.doc' };
const DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;

const selfOf = (actor) => (actor.officeType === 'teacher' ? { kind: 'teacher', id: actor.teacherId || actor.id } : actor.officeType === 'bursar' ? { kind: 'bursar', id: actor.officeId || actor.id } : { kind: 'office', id: actor.officeId || actor.id });
const staffKey = (kind, id) => `${kind}_${String(id).replace(/[^A-Za-z0-9_-]/g, '')}`;

function accessLevel(actor) {
  const p = DIRECTORY_ACCESS.staff, t = actor && actor.officeType;
  if (p.full.includes(t)) return 'all';
  if (p.teachingOnly.includes(t)) return 'teaching';
  return null;
}
function assertRead(actor) { const l = accessLevel(actor); if (!l) throw new Error('This operation is not available to your office.'); return l; }
function assertEdit(actor) { if (!DIRECTORY_ACCESS.staff.edit.includes(actor.officeType)) throw new Error('Only Human Resources can change staff records.'); }

async function attendanceFor(schoolId, date) {
  const snap = await db.ref(`officeAttendance/${schoolId}/${date}`).once('value');
  const map = {}; if (snap.exists()) snap.forEach((c) => { map[c.key] = c.val() || {}; });
  return map;
}

async function register(school) {
  const [teachersSnap, officesSnap, bursarsSnap, profilesSnap, leaveSnap, documentsSnap] = await Promise.all([
    db.ref(`teachers/${school.id}`).once('value'), db.ref(`schoolOffices/${school.id}`).once('value'),
    db.ref(`bursars/${school.id}`).once('value'), db.ref(`staffProfiles/${school.id}`).once('value'),
    db.ref(`staffLeave/${school.id}`).once('value'), db.ref(`staffDocuments/${school.id}`).once('value'),
  ]);
  const profiles = {}; if (profilesSnap.exists()) profilesSnap.forEach((c) => { profiles[c.key] = c.val() || {}; });
  const documentMap = {}; if (documentsSnap.exists()) documentsSnap.forEach((staffNode) => { documentMap[staffNode.key] = rowsOf(staffNode).filter((d) => d.status !== 'deleted').map((d) => ({ id: d.id, title: d.title, type: d.type, note: d.note || '', fileName: d.fileName, size: d.size, mimeType: d.mimeType, uploadedAt: d.uploadedAt, uploadedBy: d.uploadedBy })); });
  const now = today();
  const onLeave = new Set();
  if (leaveSnap.exists()) leaveSnap.forEach((c) => { const l = c.val() || {}; if (l.status === 'approved' && l.from <= now && l.to >= now) onLeave.add(l.staffKey); });
  const people = [];
  rowsOf(teachersSnap).forEach((t) => { if (String(t.status || 'active').toLowerCase() === 'deleted') return; people.push({ kind: 'teacher', id: t.id, name: t.name || t.fullName || 'Teacher', role: 'Teacher', teaching: true, accountStatus: t.status || 'active', phone: t.phone || '', lastLoginAt: t.lastLoginAt || null, dept: t.departmentName || t.department || '' }); });
  if (officesSnap.exists()) officesSnap.forEach((g) => g.forEach((c) => { const o = c.val() || {}; if (o.status === 'deleted') return; people.push({ kind: 'office', id: c.key, name: o.fullName || 'Staff', role: OFFICE_TYPES[o.officeType || g.key] || g.key, officeType: o.officeType || g.key, teaching: ['head_teacher', 'hod', 'academic_coordinator'].includes(o.officeType || g.key), accountStatus: o.status || 'active', phone: o.phone || '', lastLoginAt: o.lastLoginAt || null, dept: o.departmentName || '' }); }));
  rowsOf(bursarsSnap).forEach((b) => { if (String(b.status || 'active').toLowerCase() === 'deleted') return; people.push({ kind: 'bursar', id: b.id, name: b.fullName || b.name || 'Bursar', role: 'Bursar', teaching: false, accountStatus: b.status || 'active', phone: b.phone || '', lastLoginAt: b.lastLoginAt || null, dept: '' }); });
  return people.map((p) => {
    const key = staffKey(p.kind, p.id), pr = profiles[key] || {};
    return { ...p, key, designation: pr.designation || p.role, department: pr.department || p.dept || '', employmentType: pr.employmentType || '', employmentStatus: onLeave.has(key) ? 'on_leave' : (pr.employmentStatus || 'active'), startDate: pr.startDate || '', qualifications: pr.qualifications || '', email: pr.email || '', phone: pr.phone || p.phone, emergencyName: pr.emergencyName || '', emergencyPhone: pr.emergencyPhone || '', notes: pr.notes || '', documents: documentMap[key] || pr.documents || [], hasProfile: !!profiles[key], onLeaveToday: onLeave.has(key), updatedAt: pr.updatedAt || null };
  });
}

async function overview(school, actor) {
  const level = assertRead(actor);
  let people = await register(school);
  if (level === 'teaching') people = people.filter((p) => p.teaching);
  const att = await attendanceFor(school.id, today());
  people = people.map((p) => { const a = att[p.id]; return { ...p, clockedIn: !!(a && a.clockIn && !a.clockOut), clockInAt: a ? a.clockIn || null : null, clockOutAt: a ? a.clockOut || null : null }; });
  people.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const counts = {
    total: people.length, teaching: people.filter((p) => p.teaching).length, nonTeaching: people.filter((p) => !p.teaching).length,
    clockedIn: people.filter((p) => p.clockedIn).length, onLeave: people.filter((p) => p.onLeaveToday).length, withoutProfile: people.filter((p) => !p.hasProfile).length,
  };
  const canEdit = DIRECTORY_ACCESS.staff.edit.includes(actor.officeType);
  return { success: true, level, canEdit, counts, staff: people.map((p) => (canEdit || ['principal', 'vice_principal', 'vice_principal_admin', 'school_administration'].includes(actor.officeType) ? p : { ...p, emergencyName: '', emergencyPhone: '', notes: '', documents: [] })), employmentTypes: EMPLOYMENT_TYPES, employmentStatuses: EMPLOYMENT_STATUS };
}

async function saveProfile(school, actor, data = {}) {
  assertEdit(actor);
  const kind = clean(data.kind, 10), id = clean(data.id, 60);
  if (!['teacher', 'office', 'bursar'].includes(kind) || !id) throw new Error('Choose a staff member first.');
  const people = await register(school);
  const person = people.find((p) => p.kind === kind && String(p.id) === id);
  if (!person) throw new Error('Staff member not found.');
  const row = { staffKey: person.key, kind, refId: id, fullName: person.name, updatedAt: Date.now(), updatedBy: actor.fullName || '' };
  const set = (k, n) => { if (data[k] !== undefined) row[k] = clean(data[k], n); };
  set('designation', 100); set('department', 100); set('qualifications', 300); set('email', 120); set('phone', 30); set('emergencyName', 120); set('emergencyPhone', 30); set('notes', 400);
  if (data.employmentType !== undefined) { if (data.employmentType && !EMPLOYMENT_TYPES.includes(data.employmentType)) throw new Error('Invalid employment type.'); row.employmentType = data.employmentType || ''; }
  if (data.employmentStatus !== undefined) { if (!EMPLOYMENT_STATUS.includes(data.employmentStatus)) throw new Error('Invalid employment status.'); row.employmentStatus = data.employmentStatus; }
  if (data.startDate !== undefined) { if (data.startDate && !DATE.test(data.startDate)) throw new Error('Start date must be a valid date.'); row.startDate = data.startDate || ''; }
  await db.ref(`staffProfiles/${school.id}/${person.key}`).update(row);
  await logAudit(school.id, 'Staff profile updated', person.name, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: person.key, officeAccountId: actor.officeId });
  return { success: true, key: person.key };
}

function canManageDocuments(actor) { return actor && actor.officeType === 'human_resources'; }
function canViewDocuments(actor) { return actor && ['human_resources', 'principal', 'vice_principal', 'vice_principal_admin', 'school_administration'].includes(actor.officeType); }

async function documentUpload(school, actor, data = {}) {
  if (!canManageDocuments(actor)) throw new Error('Only Human Resources can upload staff documents.');
  const kind = clean(data.kind, 10), id = clean(data.id, 60), title = clean(data.title, 100), type = clean(data.type, 40), note = clean(data.note, 200);
  if (!['teacher', 'office', 'bursar'].includes(kind) || !id) throw new Error('Choose a staff member first.');
  if (!title) throw new Error('Enter a document title.');
  if (!DOCUMENT_TYPES.includes(type)) throw new Error('Choose a valid document category.');
  const person = (await register(school)).find((p) => p.kind === kind && String(p.id) === id);
  if (!person) throw new Error('Staff member not found.');
  const mimeType = String(data.mimeType || '').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(DOCUMENT_MIME, mimeType)) throw new Error('Unsupported file type. Upload PDF, JPG, PNG, DOC or DOCX files.');
  const base64 = String(data.base64 || '').replace(/^data:[^;]+;base64,/, '');
  if (!base64 || base64.length > Math.ceil(DOCUMENT_MAX_BYTES * 4 / 3) + 8) throw new Error('Choose a file smaller than 4 MB.');
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length || buffer.length > DOCUMENT_MAX_BYTES) throw new Error('Choose a file smaller than 4 MB.');
  // Reject malformed base64 instead of silently storing a truncated/empty file.
  if (buffer.toString('base64').replace(/=+$/, '') !== base64.replace(/=+$/, '')) throw new Error('The uploaded file could not be read. Please try again.');
  const signatures = {
    'application/pdf': buffer.subarray(0, 5).toString() === '%PDF-',
    'image/jpeg': buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
    'image/png': buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': buffer[0] === 0x50 && buffer[1] === 0x4b,
    'application/msword': buffer.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])),
  };
  if (!signatures[mimeType]) throw new Error('The file content does not match its selected file type.');
  const originalName = String(data.fileName || 'document').replace(/[\\/]/g, '_').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120);
  const ext = DOCUMENT_MIME[mimeType];
  const docId = crypto.randomBytes(16).toString('hex');
  const path = `schoolHR/${school.id}/${person.key}/${docId}${ext}`;
  const file = bucket().file(path);
  await file.save(buffer, { resumable: false, metadata: { contentType: mimeType, cacheControl: 'private, no-store', metadata: { schoolId: String(school.id), staffKey: person.key, documentId: docId } } });
  const row = { id: docId, staffKey: person.key, kind, staffId: id, staffName: person.name, title, type, note, fileName: originalName, mimeType, size: buffer.length, storagePath: path, status: 'active', uploadedAt: Date.now(), uploadedBy: actor.fullName || '', uploadedByOffice: actor.officeType };
  try {
    await db.ref(`staffDocuments/${school.id}/${person.key}/${docId}`).set(row);
    await logAudit(school.id, 'Staff document uploaded', `${person.name}: ${title}`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: docId, officeAccountId: actor.officeId });
  } catch (e) {
    await file.delete().catch(() => {});
    throw e;
  }
  const { storagePath, ...safe } = row;
  return { success: true, document: safe };
}

async function documentDownload(school, actor, data = {}) {
  if (!canViewDocuments(actor)) throw new Error('Your office is not permitted to access staff documents.');
  const staffKeyValue = clean(data.staffKey, 80), documentId = clean(data.documentId, 80);
  if (!staffKeyValue || !documentId) throw new Error('Choose a document first.');
  const snap = await db.ref(`staffDocuments/${school.id}/${staffKeyValue}/${documentId}`).once('value');
  if (!snap.exists()) throw new Error('Document not found.');
  const row = snap.val() || {};
  if (row.status !== 'active' || !row.storagePath || !row.storagePath.startsWith(`schoolHR/${school.id}/${staffKeyValue}/`)) throw new Error('This document is unavailable.');
  const file = bucket().file(row.storagePath);
  const [exists] = await file.exists(); if (!exists) throw new Error('The stored file could not be found.');
  const [url] = await file.getSignedUrl({ action: 'read', expires: Date.now() + 5 * 60 * 1000, responseDisposition: `attachment; filename="${String(row.fileName || 'document').replace(/["\\\r\n]/g, '_')}"` });
  await logAudit(school.id, 'Staff document accessed', `${row.staffName || staffKeyValue}: ${row.title || row.fileName}`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: documentId, officeAccountId: actor.officeId });
  return { success: true, url, expiresIn: 300 };
}

async function leaveList(school, actor) {
  const level = accessLevel(actor);
  const snap = await db.ref(`staffLeave/${school.id}`).once('value');
  const all = rowsOf(snap).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const me = selfOf(actor), mineKey = staffKey(me.kind, me.id || '');
  const rows = level === 'all' ? all : all.filter((l) => l.staffKey === mineKey);
  return { success: true, level: level || 'self', leave: rows.slice(0, 300), types: LEAVE_TYPES, counts: { pending: rows.filter((l) => l.status === 'pending').length, approved: rows.filter((l) => l.status === 'approved').length } };
}

async function leaveApply(school, actor, data = {}) {
  const isHr = actor.officeType === 'human_resources';
  let target;
  const people = await register(school);
  if (data.kind && data.id && isHr) target = people.find((p) => p.kind === clean(data.kind, 10) && String(p.id) === clean(data.id, 60));
  else { const me = selfOf(actor); target = people.find((p) => p.kind === me.kind && String(p.id) === String(me.id || '')); }
  if (!target) throw new Error(isHr ? 'Choose the staff member this leave is for.' : 'Your staff record could not be found.');
  const type = clean(data.type, 20); if (!LEAVE_TYPES.includes(type)) throw new Error('Choose a leave type.');
  const from = clean(data.from, 10), to = clean(data.to, 10);
  if (!DATE.test(from) || !DATE.test(to)) throw new Error('Enter valid start and end dates.');
  if (to < from) throw new Error('The end date cannot be before the start date.');
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  if (days > 366) throw new Error('Leave cannot exceed one year.');
  const ref = db.ref(`staffLeave/${school.id}`).push();
  const row = { id: ref.key, staffKey: target.key, staffName: target.name, staffRole: target.role, type, from, to, days, reason: clean(data.reason, 300), status: 'pending', createdAt: Date.now(), recordedBy: actor.fullName || '', recordedByOffice: actor.officeType };
  await ref.set(row);
  const request = await approvals.raiseSystem(school, actor, 'staff_leave', { title: `${target.name} — ${type.replace(/_/g, ' ')} leave (${days} day${days === 1 ? '' : 's'})`, detail: `${from} to ${to}`, subject: { kind: 'staff', id: target.key, name: target.name }, ref: { kind: 'leave', id: ref.key } });
  await ref.update({ approvalId: request.request.id });
  await logAudit(school.id, 'Leave application recorded', `${target.name}: ${from} to ${to}`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: ref.key, officeAccountId: actor.officeId });
  return { success: true, leave: { ...row, approvalId: request.request.id } };
}

async function reviewList(school, actor) {
  if (!REVIEWERS.includes(actor.officeType)) throw new Error('This operation is not available to your office.');
  const rows = rowsOf(await db.ref(`staffReviews/${school.id}`).once('value')).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return { success: true, reviews: rows.slice(0, 300) };
}

async function reviewSave(school, actor, data = {}) {
  if (!REVIEWERS.includes(actor.officeType)) throw new Error('This operation is not available to your office.');
  const people = await register(school);
  const person = people.find((p) => p.key === clean(data.staffKey, 80));
  if (!person) throw new Error('Choose a staff member.');
  const rating = Number(data.rating); if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new Error('Rating must be a whole number from 1 to 5.');
  const period = clean(data.period, 40); if (!period) throw new Error('Enter the review period, e.g. "2026/2027 First Term".');
  const ref = db.ref(`staffReviews/${school.id}`).push();
  const row = { id: ref.key, staffKey: person.key, staffName: person.name, period, rating, strengths: clean(data.strengths, 300), improvement: clean(data.improvement, 300), reviewer: actor.fullName || '', reviewerOffice: actor.officeType, createdAt: Date.now() };
  await ref.set(row);
  await logAudit(school.id, 'Staff review recorded', `${person.name} · ${period}`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: ref.key, officeAccountId: actor.officeId });
  return { success: true, review: row };
}

/** Days present per staff member over the last N days (clock-in records only; no location data). */
async function attendanceSummary(school, actor, data = {}) {
  const level = assertRead(actor);
  const span = Math.max(1, Math.min(Number(data.days) || 14, 31));
  const dates = []; for (let i = 0; i < span; i++) dates.push(new Date(Date.now() - i * 86400000).toISOString().slice(0, 10));
  const maps = await Promise.all(dates.map((d) => attendanceFor(school.id, d)));
  let people = await register(school); if (level === 'teaching') people = people.filter((p) => p.teaching);
  const rows = people.map((p) => ({ key: p.key, name: p.name, role: p.role, daysPresent: maps.filter((m) => m[p.id] && m[p.id].clockIn).length })).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { success: true, days: span, dates, rows };
}

module.exports = { overview, saveProfile, documentUpload, documentDownload, leaveList, leaveApply, reviewList, reviewSave, attendanceSummary, register, accessLevel };
