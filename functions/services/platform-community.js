'use strict';

const { db, auth } = require('../utils/firebase');

function clean(value, max = 500) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function requireText(value, label, max = 500) {
  const v = clean(value, max);
  if (!v) throw new Error(`${label} is required.`);
  return v;
}

function now() { return Date.now(); }

async function submitTeacherApplication(data = {}) {
  const email = requireText(data.email, 'Email', 160).toLowerCase();
  const password = requireText(data.password, 'Password', 128);
  if (password.length < 6) throw new Error('Password must be at least 6 characters.');

  const applicationRef = db.ref('teacherNetwork/applications').push();
  let uid = '';
  let accountStatus = 'pending';

  try {
    const user = await auth.createUser({
      email,
      password,
      displayName: clean(data.fullName, 160),
    });
    uid = user.uid;
  } catch (err) {
    if (err && err.code === 'auth/email-already-exists') {
      const user = await auth.getUserByEmail(email);
      uid = user.uid;
      accountStatus = 'existing';
    } else {
      throw err;
    }
  }

  const profile = {
    applicationId: applicationRef.key,
    uid,
    accountStatus,
    status: 'pending',
    fullName: requireText(data.fullName, 'Full name', 160),
    email,
    phone: clean(data.phone, 40),
    gender: clean(data.gender, 40),
    location: clean(data.location, 160),
    qualification: clean(data.qualification, 200),
    institution: clean(data.institution, 220),
    experienceYears: clean(data.experienceYears, 20),
    subjects: clean(data.subjects, 300),
    levels: clean(data.levels, 220),
    employmentType: clean(data.employmentType, 80),
    expectedSalary: clean(data.expectedSalary, 80),
    availability: clean(data.availability, 120),
    bio: clean(data.bio, 1200),
    cvUrl: clean(data.cvUrl, 500),
    createdAt: now(),
    updatedAt: now(),
  };

  await applicationRef.set(profile);
  await db.ref(`teacherNetwork/byUser/${uid}`).set({ applicationId: applicationRef.key, updatedAt: now() });
  return { applicationId: applicationRef.key, uid, status: 'pending' };
}

async function submitSchoolRequest(data = {}) {
  const ref = db.ref('teacherNetwork/schoolRequests').push();
  const item = {
    requestId: ref.key,
    schoolName: requireText(data.schoolName, 'School name', 220),
    contactName: requireText(data.contactName, 'Contact name', 160),
    email: requireText(data.email, 'Email', 160).toLowerCase(),
    phone: clean(data.phone, 40),
    location: requireText(data.location, 'School location', 220),
    teacherCount: clean(data.teacherCount, 20),
    qualification: clean(data.qualification, 220),
    subjects: clean(data.subjects, 400),
    levels: clean(data.levels, 240),
    experience: clean(data.experience, 120),
    salaryBudget: clean(data.salaryBudget, 120),
    startDate: clean(data.startDate, 40),
    employmentType: clean(data.employmentType, 80),
    details: clean(data.details, 1600),
    status: 'pending',
    createdAt: now(),
    updatedAt: now(),
  };
  await ref.set(item);
  return { requestId: ref.key, status: 'pending' };
}

async function listTeacherApplications() {
  const snap = await db.ref('teacherNetwork/applications').once('value');
  const list = [];
  if (snap.exists()) snap.forEach(c => list.push({ id: c.key, ...c.val() }));
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list;
}

async function listSchoolRequests() {
  const snap = await db.ref('teacherNetwork/schoolRequests').once('value');
  const list = [];
  if (snap.exists()) snap.forEach(c => list.push({ id: c.key, ...c.val() }));
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list;
}

async function updateTeacherApplication(data = {}, actor = '') {
  const id = requireText(data.applicationId, 'Application ID', 120);
  const status = requireText(data.status, 'Status', 40);
  const allowed = new Set(['pending', 'approved', 'rejected', 'placed']);
  if (!allowed.has(status)) throw new Error('Invalid teacher application status.');
  const ref = db.ref(`teacherNetwork/applications/${id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Teacher application not found.');
  await ref.update({ status, adminNote: clean(data.adminNote, 1000), updatedAt: now(), updatedBy: actor || 'super-admin' });
  return { applicationId: id, status };
}

async function updateSchoolRequest(data = {}, actor = '') {
  const id = requireText(data.requestId, 'Request ID', 120);
  const status = requireText(data.status, 'Status', 40);
  const allowed = new Set(['pending', 'reviewing', 'matched', 'fulfilled', 'closed']);
  if (!allowed.has(status)) throw new Error('Invalid school request status.');
  const ref = db.ref(`teacherNetwork/schoolRequests/${id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Teacher request not found.');
  await ref.update({ status, adminNote: clean(data.adminNote, 1000), updatedAt: now(), updatedBy: actor || 'super-admin' });
  return { requestId: id, status };
}

async function createPlacement(data = {}, actor = '') {
  const ref = db.ref('teacherNetwork/placements').push();
  const item = {
    placementId: ref.key,
    applicationId: requireText(data.applicationId, 'Teacher application ID', 120),
    requestId: requireText(data.requestId, 'School request ID', 120),
    schoolName: clean(data.schoolName, 220),
    teacherName: clean(data.teacherName, 160),
    salary: clean(data.salary, 100),
    startDate: clean(data.startDate, 40),
    status: 'active',
    createdAt: now(),
    createdBy: actor || 'super-admin',
  };
  await ref.set(item);
  await db.ref(`teacherNetwork/applications/${item.applicationId}`).update({ status: 'placed', updatedAt: now() });
  await db.ref(`teacherNetwork/schoolRequests/${item.requestId}`).update({ status: 'matched', updatedAt: now() });
  return item;
}

async function createSupportTicket(data = {}) {
  const ref = db.ref('platformSupport/tickets').push();
  const messageRef = ref.child('messages').push();
  const ticket = {
    ticketId: ref.key,
    name: requireText(data.name, 'Name', 160),
    email: requireText(data.email, 'Email', 160).toLowerCase(),
    phone: clean(data.phone, 40),
    subject: requireText(data.subject, 'Subject', 220),
    status: 'open',
    createdAt: now(),
    updatedAt: now(),
    messages: {
      [messageRef.key]: {
        messageId: messageRef.key,
        sender: 'user',
        name: clean(data.name, 160),
        email: clean(data.email, 160).toLowerCase(),
        body: requireText(data.message, 'Message', 3000),
        createdAt: now(),
      }
    }
  };
  await ref.set(ticket);
  return { ticketId: ref.key, status: 'open' };
}

async function getSupportTicket(data = {}) {
  const id = requireText(data.ticketId, 'Ticket ID', 120);
  const email = requireText(data.email, 'Email', 160).toLowerCase();
  const snap = await db.ref(`platformSupport/tickets/${id}`).once('value');
  if (!snap.exists()) throw new Error('Support ticket not found.');
  const ticket = snap.val();
  if (String(ticket.email || '').toLowerCase() !== email) throw new Error('Ticket access denied.');
  return { id, ...ticket };
}

async function sendSupportMessage(data = {}) {
  const id = requireText(data.ticketId, 'Ticket ID', 120);
  const email = requireText(data.email, 'Email', 160).toLowerCase();
  const body = requireText(data.message, 'Message', 3000);
  const ref = db.ref(`platformSupport/tickets/${id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Support ticket not found.');
  const ticket = snap.val();
  if (String(ticket.email || '').toLowerCase() !== email) throw new Error('Ticket access denied.');
  const msg = ref.child('messages').push();
  await msg.set({ messageId: msg.key, sender: 'user', name: clean(data.name, 160), email, body, createdAt: now() });
  await ref.update({ status: 'open', updatedAt: now() });
  return { messageId: msg.key };
}

async function listSupportTickets() {
  const snap = await db.ref('platformSupport/tickets').once('value');
  const list = [];
  if (snap.exists()) snap.forEach(c => list.push({ id: c.key, ...c.val() }));
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return list;
}

async function replySupportTicket(data = {}, actor = '') {
  const id = requireText(data.ticketId, 'Ticket ID', 120);
  const body = requireText(data.message, 'Message', 3000);
  const ref = db.ref(`platformSupport/tickets/${id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Support ticket not found.');
  const msg = ref.child('messages').push();
  await msg.set({ messageId: msg.key, sender: 'support', name: actor || 'TrustRecord Support', body, createdAt: now() });
  await ref.update({ status: data.status || 'waiting-user', updatedAt: now() });
  return { messageId: msg.key };
}

async function closeSupportTicket(data = {}) {
  const id = requireText(data.ticketId, 'Ticket ID', 120);
  await db.ref(`platformSupport/tickets/${id}`).update({ status: 'closed', updatedAt: now() });
  return { ticketId: id, status: 'closed' };
}

async function submitFeedback(data = {}) {
  const ref = db.ref('platformFeedback').push();
  const item = {
    feedbackId: ref.key,
    name: clean(data.name, 160),
    email: clean(data.email, 160).toLowerCase(),
    category: clean(data.category, 80) || 'general',
    rating: Number.isFinite(Number(data.rating)) ? Number(data.rating) : null,
    message: requireText(data.message, 'Feedback', 3000),
    createdAt: now(),
    status: 'new',
  };
  await ref.set(item);
  return { feedbackId: ref.key };
}

async function listFeedback() {
  const snap = await db.ref('platformFeedback').once('value');
  const list = [];
  if (snap.exists()) snap.forEach(c => list.push({ id: c.key, ...c.val() }));
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return list;
}

async function updateFeedback(data = {}, actor = '') {
  const id = requireText(data.feedbackId, 'Feedback ID', 120);
  const status = requireText(data.status, 'Status', 40);
  if (!new Set(['new', 'reviewed', 'resolved']).has(status)) throw new Error('Invalid feedback status.');
  await db.ref(`platformFeedback/${id}`).update({ status, adminNote: clean(data.adminNote, 1000), updatedAt: now(), updatedBy: actor || 'super-admin' });
  return { feedbackId: id, status };
}

/**
 * Public: list active platform notifications (written by Super Admin at
 * `platformNotifications`). Returns newest first.
 */
async function listPlatformNotifications(data = {}) {
  const limit = Math.min(Math.max(parseInt(data.limit, 10) || 20, 1), 100);
  const snap = await db.ref('platformNotifications').once('value');
  const val = snap.val() || {};
  const notifications = Object.keys(val)
    .map(id => ({
      id,
      title: clean(val[id] && val[id].title, 150),
      body: clean(val[id] && val[id].body, 2000),
      link: clean(val[id] && val[id].link, 500),
      active: !(val[id] && val[id].active === false),
      createdAt: Number(val[id] && val[id].createdAt) || 0,
    }))
    .filter(n => n.active && n.title)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit);
  return { notifications };
}

module.exports = {
  listPlatformNotifications,
  submitTeacherApplication,
  submitSchoolRequest,
  listTeacherApplications,
  listSchoolRequests,
  updateTeacherApplication,
  updateSchoolRequest,
  createPlacement,
  createSupportTicket,
  getSupportTicket,
  sendSupportMessage,
  listSupportTickets,
  replySupportTicket,
  closeSupportTicket,
  submitFeedback,
  listFeedback,
  updateFeedback,
};
