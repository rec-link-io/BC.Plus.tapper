'use strict';

/**
 * LIVE PRESENCE
 * ────────────────────────────────────────────────────────────────
 * Every page of the platform sends a small heartbeat (js/presence.js).
 * Heartbeats are stored under presence/{clientId} so the Super Admin can
 * see who is online right now and which page they are on.
 *
 * Identity is only trusted when it can be verified server-side:
 *   student      → session token (sessions/{token})
 *   school admin → Firebase ID token → adminAccounts/{uid}
 *   teacher      → teacherId + access key
 *   bursar       → bursarId + access key
 * Anything else is recorded as an anonymous "visitor".
 *
 * Nothing here is readable from the browser: database rules deny client
 * access, and only getLivePresence (Super Admin route) returns the data.
 */

const crypto = require('crypto');
const { db } = require('../utils/firebase');
const { verifyToken, verifySession } = require('../utils/auth');

const LIVE_MS = 100 * 1000;          // heartbeat every ~45s, so 100s tolerates one miss
const IDLE_MS = 5 * 60 * 1000;       // tab hidden / quiet but recently seen
const KEEP_MS = 24 * 60 * 60 * 1000; // list entries seen within the last day
const PURGE_MS = 2 * KEEP_MS;        // live table cleanup only; visit history is retained separately
const HISTORY_KEEP_MS = 180 * 24 * 60 * 60 * 1000;
const MAX_HISTORY = 300;
const REVERIFY_MS = 10 * 60 * 1000;

const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const ID_RE = /^[A-Za-z0-9_-]{8,48}$/;

async function schoolNameOf(schoolId) {
  if (!schoolId) return '';
  try {
    const snap = await db.ref(`schools/${schoolId}/schoolName`).once('value');
    return snap.exists() ? clip(snap.val(), 80) : '';
  } catch (_) { return ''; }
}

/** Returns { role, name, userId, schoolId, schoolName, verified } — falls back to visitor. */
async function resolveIdentity(body) {
  const visitor = { role: 'visitor', name: 'Visitor', userId: '', schoolId: '', schoolName: '', verified: false };
  const claimed = clip(body.role, 20);
  try {
    if (claimed === 'student' && body.token) {
      const session = await verifySession(String(body.token));
      if (session && session.kind === 'student' && session.studentId) {
        const stu = await db.ref(`students/${session.studentId}/name`).once('value');
        return {
          role: 'student', name: clip(stu.val() || 'Student', 80), userId: clip(session.studentId, 80),
          schoolId: clip(session.schoolId, 60), schoolName: await schoolNameOf(session.schoolId), verified: true
        };
      }
    } else if (claimed === 'school_admin' && body.idToken) {
      const decoded = await verifyToken(String(body.idToken));
      const acc = await db.ref(`adminAccounts/${decoded.uid}`).once('value');
      if (acc.exists()) {
        const schoolId = clip(acc.val().schoolId, 60);
        return {
          role: 'school_admin', name: clip(decoded.email || 'School Admin', 80), userId: decoded.uid,
          schoolId, schoolName: await schoolNameOf(schoolId), verified: true
        };
      }
    } else if (claimed === 'teacher' && body.schoolId && body.userId && body.accessKey) {
      const schoolId = clip(body.schoolId, 60), teacherId = clip(body.userId, 80);
      const snap = await db.ref(`teachers/${schoolId}/${teacherId}`).once('value');
      const t = snap.exists() ? snap.val() : null;
      if (t && t.status !== 'deleted' && t.status !== 'suspended' &&
          String(t.accessKey || '').trim().toUpperCase() === String(body.accessKey).trim().toUpperCase()) {
        return {
          role: 'teacher', name: clip(t.fullName || t.name || 'Teacher', 80), userId: teacherId,
          schoolId, schoolName: await schoolNameOf(schoolId), verified: true
        };
      }
    } else if (claimed === 'bursar' && body.schoolId && body.userId && body.accessKey) {
      const schoolId = clip(body.schoolId, 60), bursarId = clip(body.userId, 80);
      const snap = await db.ref(`bursars/${schoolId}/${bursarId}`).once('value');
      const b = snap.exists() ? snap.val() : null;
      if (b && String(b.accessKey || '').trim().toUpperCase() === String(body.accessKey).trim().toUpperCase()) {
        return {
          role: 'bursar', name: clip(b.fullName || b.name || 'Bursar', 80), userId: bursarId,
          schoolId, schoolName: await schoolNameOf(schoolId), verified: true
        };
      }
    }
  } catch (_) { /* unverifiable claims simply become visitors */ }
  return visitor;
}

async function ping(body = {}, location = {}) {
  const id = String(body.id || '');
  if (!ID_RE.test(id)) throw new Error('Invalid presence id.');
  const now = Date.now();
  const ref = db.ref(`presence/${id}`);

  if (body.type === 'leave') {
    // Only mark an existing record; never create one just to say goodbye.
    const snap = await ref.once('value');
    if (snap.exists()) {
      const prior = snap.val() || {};
      await ref.update({ state: 'left', lastSeen: now, leftAt: now });
      if (prior.profileKey && prior.visitId) {
        const patch = { lastSeen: now, state: 'left' };
        await db.ref(`presenceProfiles/${prior.profileKey}`).update(patch).catch(() => {});
        await db.ref(`presenceHistory/${prior.profileKey}/${prior.visitId}`).update(patch).catch(() => {});
      }
    }
    return { success: true };
  }

  const existingSnap = await ref.once('value');
  const existing = existingSnap.exists() ? existingSnap.val() : null;
  const hint = clip(body.userId || body.role || '', 80);

  let identity;
  if (existing && existing.verified && existing.role === clip(body.role, 20) &&
      existing.hint === hint && now - (existing.verifiedAt || 0) < REVERIFY_MS) {
    identity = {
      role: existing.role, name: existing.name, userId: existing.userId,
      schoolId: existing.schoolId, schoolName: existing.schoolName, verified: true, reused: true
    };
  } else {
    identity = await resolveIdentity(body);
  }

  const state = body.state === 'idle' ? 'idle' : 'active';
  const visitId = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.visitId || '')) ? String(body.visitId) : String(Math.floor(Number(body.since) || now));
  const profileKey = identity.verified
    ? crypto.createHash('sha256').update(`${identity.role}:${identity.userId}`).digest('hex').slice(0, 40)
    : id;
  const city = clip(location.city, 80), region = clip(location.region, 80), country = clip(location.country, 80);
  const locationLabel = [city, region, country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ') || 'Location unavailable';
  const profileRef = db.ref(`presenceProfiles/${profileKey}`);
  const profileSnap = await profileRef.once('value');
  const profile = profileSnap.exists() ? (profileSnap.val() || {}) : {};
  const isNewVisit = profile.lastVisitId !== visitId;
  const firstSeen = Number(profile.firstSeen) || now;
  const visitCount = Math.max(0, Number(profile.visitCount) || 0) + (isNewVisit ? 1 : 0);
  const historyRef = db.ref(`presenceHistory/${profileKey}/${visitId}`);
  const historySnap = await historyRef.once('value');
  const historyExisting = historySnap.exists() ? (historySnap.val() || {}) : {};
  const record = {
    id, profileKey, visitId,
    role: identity.role, name: identity.name, userId: identity.userId,
    schoolId: identity.schoolId, schoolName: identity.schoolName, verified: identity.verified,
    hint: identity.verified ? hint : '',
    verifiedAt: identity.verified ? (identity.reused ? (existing.verifiedAt || now) : now) : 0,
    page: clip(body.page, 60) || 'Unknown page',
    path: clip(body.path, 120),
    device: body.device === 'mobile' ? 'mobile' : 'desktop',
    state,
    location: locationLabel, city, region, country, countryCode: clip(location.countryCode, 8), host: clip(body.host, 120),
    returning: visitCount > 1, visitCount,
    lastSeen: now,
    since: existing && existing.visitId === visitId && existing.since ? existing.since : (Number(body.since) > 0 && Number(body.since) <= now ? Number(body.since) : now),
    leftAt: null
  };
  await ref.set(record);
  const profileUpdate = {
    role: identity.role, name: identity.verified ? identity.name : `Visitor ${id.slice(0, 4).toUpperCase()}`,
    verified: identity.verified, schoolId: identity.schoolId || '', schoolName: identity.schoolName || '',
    firstSeen, lastSeen: now, visitCount, lastVisitId: visitId,
    location: locationLabel, city, region, country, countryCode: clip(location.countryCode, 8), host: record.host,
    lastPage: record.page, device: record.device, state,
    returning: visitCount > 1
  };
  await profileRef.update(profileUpdate);
  await historyRef.update({
    visitId, startedAt: Number(historyExisting.startedAt) || record.since, lastSeen: now,
    role: identity.role, name: profileUpdate.name, verified: identity.verified,
    schoolName: identity.schoolName || '', page: record.page, path: record.path, host: record.host,
    device: record.device, location: locationLabel, city, region, country, countryCode: clip(location.countryCode, 8),
    state: 'active'
  });
  return { success: true };
}

function statusOf(entry, now) {
  if (entry.state === 'left') return 'offline';
  const age = now - (entry.lastSeen || 0);
  if (entry.state === 'active' && age <= LIVE_MS) return 'live';
  if (age <= IDLE_MS) return 'idle';
  return 'offline';
}

/** Super Admin: everyone seen in the last 24h with a computed live/idle/offline status. */
async function getLivePresence() {
  const now = Date.now();
  const snap = await db.ref('presence').orderByChild('lastSeen').startAt(now - KEEP_MS).limitToLast(600).once('value');
  const entries = [];
  if (snap.exists()) snap.forEach(child => {
    const v = child.val() || {};
    entries.push({
      id: child.key, role: v.role || 'visitor', name: v.name || 'Visitor', schoolId: v.schoolId || '',
      schoolName: v.schoolName || '', verified: !!v.verified, page: v.page || 'Unknown page', path: v.path || '',
      location: v.location || 'Location unavailable', host: v.host || '',
      device: v.device || 'desktop', status: statusOf(v, now), lastSeen: v.lastSeen || 0, since: v.since || 0
    });
  });
  entries.sort((a, b) => b.lastSeen - a.lastSeen);

  // Housekeeping: drop records nobody has touched for two days.
  try {
    const old = await db.ref('presence').orderByChild('lastSeen').endAt(now - PURGE_MS).limitToFirst(200).once('value');
    if (old.exists()) {
      const rm = {};
      old.forEach(c => { rm[`presence/${c.key}`] = null; });
      await db.ref().update(rm);
    }
  } catch (_) { /* best effort */ }

  const history = [];
  try {
    const profilesSnap = await db.ref('presenceProfiles').orderByChild('lastSeen').limitToLast(MAX_HISTORY).once('value');
    if (profilesSnap.exists()) profilesSnap.forEach(child => {
      const v = child.val() || {};
      history.push({
        id: child.key, role: v.role || 'visitor', name: v.name || 'Visitor',
        schoolName: v.schoolName || '', verified: !!v.verified,
        firstSeen: Number(v.firstSeen) || 0, lastSeen: Number(v.lastSeen) || 0,
        visitCount: Number(v.visitCount) || 1, returning: !!v.returning,
        location: v.location || 'Location unavailable', page: v.lastPage || 'Unknown page', host: v.host || '',
        device: v.device || 'desktop', state: v.state || 'offline'
      });
    });
    history.sort((a, b) => b.lastSeen - a.lastSeen);
    // Remove detailed visit rows older than six months in small batches;
    // compact visitor profiles remain for returning-visitor recognition.
    const cutoff = now - HISTORY_KEEP_MS;
    const staleProfiles = await db.ref('presenceProfiles').orderByChild('lastSeen').endAt(cutoff).limitToFirst(100).once('value');
    if (staleProfiles.exists()) {
      const staleIds = [];
      staleProfiles.forEach(child => staleIds.push(child.key));
      for (const staleId of staleIds) await db.ref(`presenceHistory/${staleId}`).remove().catch(() => {});
    }
  } catch (_) { /* history is supplemental; live activity must still load */ }

  return { success: true, now, entries, history };
}

module.exports = { ping, getLivePresence, LIVE_MS, IDLE_MS };
