'use strict';

// School newsletters are permanent institutional publications. This service
// intentionally exposes no update or delete operation.
const { db } = require('../utils/firebase');
const { requireFields, sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');

async function createNewsletter(school, data, userEmail) {
  requireFields(data, ['title', 'content']);
  const title = sanitizeString(data.title, 180).trim();
  const content = String(data.content || '').trim();
  if (!title || !content) throw new Error('Newsletter title and content are required.');
  if (content.length > 20000) throw new Error('Newsletter content must not exceed 20,000 characters.');

  const ref = db.ref(`newsletters/${school.id}`).push();
  const now = Date.now();
  const newsletter = {
    id: ref.key,
    schoolId: school.id,
    title,
    content,
    session: sanitizeString(data.session || '', 80),
    term: sanitizeString(data.term || '', 80),
    createdBy: sanitizeString(userEmail || 'School Admin', 160),
    createdAt: now,
    publishedAt: now,
    status: 'published',
    immutable: true
  };
  await ref.set(newsletter);
  await logAudit(school.id, 'Newsletter published', title, userEmail);
  return { success: true, newsletterId: ref.key, message: 'Newsletter published. It is now available to all students and cannot be deleted.' };
}

async function listNewsletters(school) {
  const snap = await db.ref(`newsletters/${school.id}`).once('value');
  const newsletters = [];
  if (snap.exists()) snap.forEach(child => {
    const item = child.val() || {};
    if (item.status === 'published') newsletters.push({ id: child.key, ...item });
  });
  newsletters.sort((a, b) => Number(b.publishedAt || b.createdAt || 0) - Number(a.publishedAt || a.createdAt || 0));
  return { success: true, newsletters };
}

module.exports = { createNewsletter, listNewsletters };
