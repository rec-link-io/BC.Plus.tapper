'use strict';

const { db, auth: fbAuth } = require('./utils/firebase');
const { success, error, badRequest, unauthorized, cors } = require('./utils/responses');
const {
  verifyToken,
  verifySession,
  getSchoolFromUid,
  getTeacherFromUid,
  isSuperAdmin
} = require('./utils/auth');

// ═══════════════════════════════════════════════════════
// COMMUNITY — public channels + private 1:1 chat, embedded
// into the main platform. No separate community account:
// identity is resolved from whatever My School session the
// visitor already has.
//
//   Student        → sc_student_session in localStorage,
//                     sent as body.studentSessionToken.
//                     Verified via the SAME sessions/{token}
//                     mechanism student-portal.js uses.
//   Teacher /
//   School Admin /
//   Super Admin    → Firebase ID token in Authorization header
//                     (these roles already use Firebase Auth,
//                     so nothing new is needed client-side —
//                     just read auth.currentUser and send its
//                     ID token like every other admin/teacher
//                     call already does).
//   Partner        → sc_partner_session in localStorage (already
//                     persisted by the partner dashboard today),
//                     sent as body.partnerSessionToken. Verified
//                     via the same partnerSessions/{token} scheme
//                     netlify/functions/partner.js already uses.
//   Nobody matches → Guest. Read/post public channels only.
//
// PERMISSIONS:
//   Guest                         → read + post PUBLIC channels only
//   Student/Teacher/Admin/(Partner) → read + post PUBLIC channels,
//                                     AND private 1:1 chat
// ═══════════════════════════════════════════════════════

const PUBLIC_CHANNELS = [
  { id: 'official',      name: 'Official',       readOnly: true  },
  { id: 'general',       name: 'General',        readOnly: false },
  { id: 'waec-neco',     name: 'WAEC / NECO',    readOnly: false },
  { id: 'jamb',          name: 'JAMB Talk',      readOnly: false },
  { id: 'scholarships',  name: 'Scholarships',   readOnly: false },
  { id: 'school-reviews',name: 'School Reviews', readOnly: false },
  { id: 'parent-zone',   name: 'Parent Zone',    readOnly: false },
];
const PUBLIC_CHANNEL_IDS = new Set(PUBLIC_CHANNELS.map(c => c.id));

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return badRequest('Invalid request body.');
  }

  try {
    const identity = await resolveIdentity(event, body);

    switch (body.type) {
      case 'whoami':             return success({ identity: publicIdentity(identity) });
      case 'getChannels':        return success({ channels: PUBLIC_CHANNELS });
      case 'getPublicMessages':  return await getPublicMessages(body);
      case 'postPublicMessage':  return await postPublicMessage(body, identity);
      case 'getPrivateChatList': return await getPrivateChatList(identity);
      case 'getPrivateMessages': return await getPrivateMessages(body, identity);
      case 'sendPrivateMessage': return await sendPrivateMessage(body, identity);
      case 'findStudentForChat': return await findStudentForChat(body, identity);
      case 'getBannedWords':     return await getBannedWords(identity);
      case 'setBannedWords':     return await setBannedWords(body, identity);
      case 'postOfficial':       return await postOfficial(body, identity);
      default: return badRequest('Invalid request type');
    }
  } catch (err) {
    console.error('Community error:', err);
    return error(err.message || 'An error occurred. Please try again.', 400);
  }
};

// ─────────────────────────────────────────────
// IDENTITY RESOLUTION
// ─────────────────────────────────────────────

// Partner — its own separate session scheme (partnerSessions/{token}),
// distinct from the student sessions/{token} mechanism. Mirrors
// verifyPartnerSession() in netlify/functions/partner.js exactly.
async function verifyPartnerSession(token) {
  if (!token) return null;
  const snap = await db.ref(`partnerSessions/${token}`).once('value');
  if (!snap.exists()) return null;
  const session = snap.val();
  if (session.expiresAt < Date.now()) {
    await db.ref(`partnerSessions/${token}`).remove();
    return null;
  }
  const partnerSnap = await db.ref(`partners/${session.partnerId}`).once('value');
  if (!partnerSnap.exists()) return null;
  return { id: session.partnerId, ...partnerSnap.val() };
}

async function resolveIdentity(event, body) {
  const authHeader = (event.headers.authorization || event.headers.Authorization || '').trim();
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  // Firebase-Auth-based roles (teacher, school admin, super admin)
  if (bearer) {
    let decoded;
    try {
      decoded = await verifyToken(bearer);
    } catch {
      decoded = null; // fall through to guest rather than hard-fail
    }
    if (decoded) {
      const uid = decoded.uid;

      if (await isSuperAdmin(uid)) {
        return { role: 'superadmin', uid, name: decoded.email || 'Super Admin' };
      }
      try {
        const school = await getSchoolFromUid(uid);
        return {
          role: 'schooladmin',
          uid,
          schoolId: school.schoolId,
          name: decoded.email || 'School Admin'
        };
      } catch { /* not a school admin, keep checking */ }

      try {
        const t = await getTeacherFromUid(uid); // { uid, schoolId, teacherId, role, loginAt }
        return { role: 'teacher', uid, schoolId: t.schoolId, teacherId: t.teacherId, name: t.teacherId };
      } catch { /* not a teacher either */ }
    }
  }

  // Student — custom session token (sessions/{token}), same mechanism
  // student-portal.js already uses. Sent in the body, not a header,
  // because the student portal never had a Firebase ID token to begin with.
  if (body.studentSessionToken) {
    const session = await verifySession(body.studentSessionToken);
    if (session && session.kind === 'student') {
      return { role: 'student', schoolId: session.schoolId, studentId: session.studentId, name: session.studentId };
    }
  }

  // Partner — sc_partner_session token, same as partner.js expects.
  if (body.partnerSessionToken) {
    const partner = await verifyPartnerSession(body.partnerSessionToken);
    if (partner) {
      return { role: 'partner', partnerId: partner.id, name: partner.name || partner.id };
    }
  }

  return { role: 'guest', guestName: (body.guestName || '').trim().slice(0, 40) || 'Guest' };
}

function publicIdentity(identity) {
  // Never leak raw uid/session internals to the client beyond what it needs to render itself.
  const { role, name, schoolId } = identity;
  return { role, name, schoolId: schoolId || null, canPrivateChat: role !== 'guest', chatId: chatUserId(identity) };
}

function chatUserId(identity) {
  if (identity.role === 'student') return `student_${identity.studentId}`;
  if (identity.role === 'teacher') return `teacher_${identity.schoolId}_${identity.teacherId}`;
  if (identity.role === 'schooladmin') return `admin_${identity.schoolId}`;
  if (identity.role === 'superadmin') return `super_${identity.uid}`;
  if (identity.role === 'partner') return `partner_${identity.partnerId}`;
  return null; // guests never get a stable chat id — no private chat for guests
}

// ─────────────────────────────────────────────
// PUBLIC CHANNELS
// ─────────────────────────────────────────────

async function getPublicMessages({ channelId, limit, before }) {
  if (!PUBLIC_CHANNEL_IDS.has(channelId)) return badRequest('Unknown channel.');
  const cap = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
  let query = db.ref(`community/messages/${channelId}`).orderByChild('timestamp');
  query = before ? query.endBefore(before).limitToLast(cap) : query.limitToLast(cap);
  const snap = await query.once('value');
  const messages = [];
  snap.forEach(child => { messages.push({ id: child.key, ...child.val() }); });
  return success({ messages, hasMore: messages.length === cap });
}

async function postPublicMessage({ channelId, text }, identity) {
  if (!PUBLIC_CHANNEL_IDS.has(channelId)) return badRequest('Unknown channel.');
  const channel = PUBLIC_CHANNELS.find(c => c.id === channelId);
  if (channel.readOnly) return unauthorized('This channel is announcements-only.');

  const clean = await filterBanned((text || '').trim().slice(0, 1000));
  if (!clean) return badRequest('Message cannot be empty.');
  if (clean === '__BANNED__') return badRequest('Message blocked: contains restricted language.');

  const senderName = identity.role === 'guest' ? identity.guestName : identity.name;
  const senderType = identity.role;
  // senderKey lets the client match "is this my own message" reliably —
  // two guests can share a display name, so senderName alone isn't enough.
  // Guests don't get one (no stable identity to key on); that's fine, a
  // guest's own messages just won't get the "mine" right-alignment.
  const senderKey = chatUserId(identity);

  const ref = db.ref(`community/messages/${channelId}`).push();
  await ref.set({
    senderType,
    senderName,
    senderKey: senderKey || null,
    text: clean,
    timestamp: Date.now()
  });
  return success({ id: ref.key });
}

// ─────────────────────────────────────────────
// PRIVATE CHAT — authenticated identities only
// ─────────────────────────────────────────────

async function requirePrivateChatIdentity(identity) {
  const chatId = chatUserId(identity);
  if (!chatId) {
    const err = new Error('Private chat requires an account. Sign in as a student, teacher, or admin.');
    err.code = 'FORBIDDEN';
    throw err;
  }
  return chatId;
}

function pairKey(a, b) {
  // Deterministic path regardless of who initiated the chat.
  return [a, b].sort().join('__');
}

async function getPrivateChatList(identity) {
  const myId = await requirePrivateChatIdentity(identity);
  const snap = await db.ref('community/privateChatIndex/' + myId).once('value');
  return success({ chats: snap.exists() ? snap.val() : {} });
}

async function getPrivateMessages({ otherUserId, limit, before }, identity) {
  const myId = await requirePrivateChatIdentity(identity);
  if (!otherUserId) return badRequest('Missing otherUserId.');
  const cap = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
  const key = pairKey(myId, otherUserId);
  let query = db.ref(`community/privateChats/${key}`).orderByChild('timestamp');
  query = before ? query.endBefore(before).limitToLast(cap) : query.limitToLast(cap);
  const snap = await query.once('value');
  const messages = [];
  snap.forEach(child => { messages.push({ id: child.key, ...child.val() }); });
  return success({ messages, hasMore: messages.length === cap });
}

async function sendPrivateMessage({ otherUserId, text }, identity) {
  const myId = await requirePrivateChatIdentity(identity);
  if (!otherUserId) return badRequest('Missing otherUserId.');
  const clean = await filterBanned((text || '').trim().slice(0, 1000));
  if (!clean) return badRequest('Message cannot be empty.');
  if (clean === '__BANNED__') return badRequest('Message blocked: contains restricted language.');

  const key = pairKey(myId, otherUserId);
  const msgRef = db.ref(`community/privateChats/${key}`).push();
  const payload = { senderId: myId, senderName: identity.name, text: clean, timestamp: Date.now(), read: false };
  await msgRef.set(payload);

  // Denormalized index so each side can list their conversations without a full scan.
  const now = Date.now();
  await Promise.all([
    db.ref(`community/privateChatIndex/${myId}/${otherUserId}`).update({ lastMessage: clean, lastActivity: now }),
    db.ref(`community/privateChatIndex/${otherUserId}/${myId}`).update({ lastMessage: clean, lastActivity: now }),
  ]);

  return success({ id: msgRef.key });
}


// ─────────────────────────────────────────────
// BANNED WORDS + STUDENT LOOKUP + OFFICIAL
// ─────────────────────────────────────────────

async function loadBannedList() {
  const snap = await db.ref('community/bannedWords').once('value');
  if (!snap.exists()) return [];
  const val = snap.val();
  if (Array.isArray(val)) return val.map(w => String(w).toLowerCase()).filter(Boolean);
  return Object.keys(val).filter(k => val[k]).map(k => String(k).toLowerCase());
}

async function filterBanned(text) {
  if (!text) return text;
  const list = await loadBannedList();
  if (!list.length) return text;
  const lower = text.toLowerCase();
  for (const w of list) {
    if (!w) continue;
    if (lower.includes(w)) return '__BANNED__';
  }
  return text;
}

async function getBannedWords(identity) {
  if (identity.role !== 'superadmin') {
    const err = new Error('Super admin only.');
    err.code = 'FORBIDDEN';
    throw err;
  }
  const list = await loadBannedList();
  return success({ words: list });
}

async function setBannedWords({ words }, identity) {
  if (identity.role !== 'superadmin') {
    const err = new Error('Super admin only.');
    err.code = 'FORBIDDEN';
    throw err;
  }
  const arr = Array.isArray(words) ? words : String(words || '').split(/[,\n]+/);
  const cleaned = [...new Set(arr.map(w => String(w).trim().toLowerCase()).filter(Boolean))];
  const obj = {};
  cleaned.forEach(w => { obj[w] = true; });
  await db.ref('community/bannedWords').set(obj);
  return success({ words: cleaned });
}

async function postOfficial({ text }, identity) {
  if (identity.role !== 'superadmin') {
    const err = new Error('Super admin only.');
    err.code = 'FORBIDDEN';
    throw err;
  }
  const clean = await filterBanned((text || '').trim().slice(0, 2000));
  if (!clean || clean === '__BANNED__') return badRequest('Invalid message.');
  const ref = db.ref('community/messages/official').push();
  await ref.set({
    senderType: 'superadmin',
    senderName: identity.name || 'My School',
    senderKey: chatUserId(identity),
    text: clean,
    timestamp: Date.now(),
    official: true
  });
  return success({ id: ref.key });
}

/**
 * Find a student for private chat by schoolId + studentId.
 * Only authenticated users (non-guest) may start private chats.
 */
async function findStudentForChat({ schoolId, studentId }, identity) {
  const myId = await requirePrivateChatIdentity(identity);
  const sid = String(studentId || '').trim();
  const sch = String(schoolId || identity.schoolId || '').trim();
  if (!sid) return badRequest('Student ID is required.');
  if (!sch) return badRequest('School ID is required (students need their school context).');

  // Try common student paths
  let student = null;
  const paths = [
    `schools/${sch}/students/${sid}`,
    `students/${sch}/${sid}`,
    `schoolStudents/${sch}/${sid}`
  ];
  for (const path of paths) {
    const snap = await db.ref(path).once('value');
    if (snap.exists()) {
      student = { id: sid, schoolId: sch, ...snap.val() };
      break;
    }
  }
  if (!student) {
    // Soft allow: still open chat by ID if school matches caller's school (same school directory)
    if (identity.schoolId && identity.schoolId === sch) {
      student = { id: sid, schoolId: sch, name: sid };
    } else {
      return error('Student not found for that school.', 404, 'NOT_FOUND');
    }
  }
  const otherUserId = `student_${sid}`;
  const displayName = student.name || student.studentName || student.fullName || sid;
  return success({
    otherUserId,
    displayName,
    schoolId: sch,
    studentId: sid,
    myChatId: myId
  });
}

