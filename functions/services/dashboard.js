'use strict';

const { feeDue, classIdFor, dueStructure } = require('./feeDue');
const { db } = require('../utils/firebase');

async function safeVal(path, fallback = {}) {
  try {
    const snap = await db.ref(path).once('value');
    return snap.exists() ? snap.val() : fallback;
  } catch (_) {
    return fallback;
  }
}

function stripTeacher(teacher = {}) {
  const out = {};
  for (const [k, v] of Object.entries(teacher || {})) {
    if (/photo|image|signature|base64|avatar/i.test(k)) continue;
    if (typeof v === 'string' && v.length > 5000) continue;
    out[k] = v;
  }
  return out;
}

function countPendingRaw(rawResults) {
  let n = 0;
  for (const row of Object.values(rawResults || {})) {
    if (row && !row.processed) n++;
  }
  return n;
}

function countPublished(processedResults) {
  let n = 0;
  for (const row of Object.values(processedResults || {})) {
    if (row && String(row.status || '').toLowerCase() === 'published') n++;
  }
  return n;
}

function countUnusedPins(pins) {
  let n = 0;
  for (const row of Object.values(pins || {})) {
    if (row && !row.used) n++;
  }
  return n;
}

/**
 * Lightweight debtor count for the active session:
 * active schoolStudents where totalPaid < feeStructure.totalAmount.
 * Returns 0 when there is no active session or no fee structure.
 */
async function countDebtors(schoolId, sessionId, schoolStudents) {
  if (!sessionId) return 0;
  const fee = await safeVal(`feeStructure/${schoolId}/${sessionId}`, null);
  const defaultDue = Number(fee && fee.totalAmount) || 0;
  const classFees = fee && fee.classFees && typeof fee.classFees === 'object' ? fee.classFees : {};

  const activeIds = [];
  for (const [sid, row] of Object.entries(schoolStudents || {})) {
    const status = String(row?.status || row?._enrollment?.status || '').toLowerCase();
    if (['alumni', 'deleted', 'rejected', 'inactive', 'transferred'].includes(status)) continue;
    activeIds.push(sid);
  }
  if (!activeIds.length) return 0;

  // Batch in chunks to avoid overwhelming RTDB on large schools
  const CHUNK = 40;
  let debtors = 0;
  for (let i = 0; i < activeIds.length; i += CHUNK) {
    const slice = activeIds.slice(i, i + CHUNK);
    const feeSnaps = await Promise.all(
      slice.map((sid) => db.ref(`studentFees/${sid}/${schoolId}/${sessionId}`).once('value'))
    );
    for (let j = 0; j < slice.length; j++) {
      const feeRecord = feeSnaps[j].exists() ? (feeSnaps[j].val() || {}) : {};
      const classId = schoolStudents[slice[j]]?.classId || null;
      const totalDue = feeDue(await dueStructure(db, schoolId, sessionId, fee), classId, feeRecord);
      const paid = Number(feeRecord.totalPaid || 0) || 0;
      if (totalDue > 0 && paid < totalDue) debtors++;
    }
  }
  return debtors;
}

async function loadDashboardData(school) {
  const id = school.id;
  const [
    sessions,
    terms,
    classes,
    arms,
    subjects,
    teachersRaw,
    gradingConfig,
    context,
    announcementsRaw,
    indexRaw,
    rawResults,
    processedResults,
    pins
  ] = await Promise.all([
    safeVal(`sessions/${id}`),
    safeVal(`terms/${id}`),
    safeVal(`classes/${id}`),
    safeVal(`arms/${id}`),
    safeVal(`subjects/${id}`),
    safeVal(`teachers/${id}`),
    safeVal(`gradingConfig/${id}`),
    safeVal(`context/${id}`),
    safeVal(`announcements/${id}`),
    safeVal(`schoolStudents/${id}`),
    safeVal(`rawResults/${id}`),
    safeVal(`processedResults/${id}`),
    safeVal(`pins/${id}`)
  ]);

  const students = indexRaw && typeof indexRaw === 'object' ? indexRaw : {};
  let studentCount = 0;
  let alumniCount = 0;
  for (const row of Object.values(students)) {
    const status = String(row?.status || row?._enrollment?.status || '').toLowerCase();
    if (status === 'alumni') alumniCount++;
    else if (!['deleted', 'rejected'].includes(status)) studentCount++;
  }

  const teachers = {};
  for (const [teacherId, teacher] of Object.entries(teachersRaw || {})) {
    teachers[teacherId] = stripTeacher(teacher);
  }

  const announcements = {};
  for (const [key, item] of Object.entries(announcementsRaw || {})) {
    const a = item || {};
    announcements[key] = {
      title: a.title || a.subject || '',
      message: typeof a.message === 'string' ? a.message.slice(0, 500) : '',
      createdAt: a.createdAt || a.updatedAt || 0,
      updatedAt: a.updatedAt || a.createdAt || 0,
      status: a.status || 'published'
    };
  }

  const pendingCount = countPendingRaw(rawResults);
  const publishedCount = countPublished(processedResults);
  const unusedPinsCount = countUnusedPins(pins);

  const sessionId = (context && context.sessionId) || null;
  let debtorsCount = 0;
  try {
    debtorsCount = await countDebtors(id, sessionId, students);
  } catch (e) {
    console.warn('[dashboard] debtorsCount failed:', e.message);
  }

  // Keep heavy collections empty on purpose (lazy-load when those pages open).
  // Only expose *counts* for the home dashboard tiles.
  return {
    success: true,
    sessions: sessions || {},
    terms: terms || {},
    classes: classes || {},
    arms: arms || {},
    subjects: subjects || {},
    teachers,
    gradingConfig: gradingConfig || {},
    context: context || {},
    announcements,
    studentCount,
    alumniCount,
    teacherCount: Object.keys(teachers).length,
    pendingCount,
    publishedCount,
    unusedPinsCount,
    debtorsCount,
    students: {},
    alumni: {},
    rawResults: {},
    processedResults: {},
    pins: {},
    syncedAt: Date.now()
  };
}

module.exports = { loadDashboardData };
