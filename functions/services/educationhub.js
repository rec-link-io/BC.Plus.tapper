'use strict';

/**
 * Education Hub Service
 *
 * Public content consumed by /education_hub (Public Hub) and the widget:
 * news articles and the university directory. Written exclusively by
 * super admins through the Admin Panel (see api.js SUPER_ADMIN_ROUTES).
 *
 * Data lives at:
 *   /educationHub/news/{id}
 *   /educationHub/universities/{id}
 *
 * Images are stored inline as base64 data URLs directly on the record
 * (same pattern as schoolProfile/{id}/gallery in services/settings.js) —
 * there is no separate image-store collection or serving function.
 */

const { db } = require('../utils/firebase');
const { requireFields, sanitizeString } = require('../utils/validators');
const { logPlatformAudit } = require('./audit');

const CATEGORIES = [
  { key: 'waec',          label: 'WAEC News',              emoji: '📝' },
  { key: 'neco',          label: 'NECO News',              emoji: '📋' },
  { key: 'jamb',          label: 'JAMB / UTME News',       emoji: '🎯' },
  { key: 'nabteb',        label: 'NABTEB News',            emoji: '📊' },
  { key: 'entrance',      label: 'Common Entrance News',   emoji: '🏫' },
  { key: 'admissions',    label: 'University Admissions',  emoji: '🎓' },
  { key: 'scholarships',  label: 'Scholarships',           emoji: '💰' },
  { key: 'calendar',      label: 'School Calendar',        emoji: '📅' },
  { key: 'ministry',      label: 'Ministry of Education',  emoji: '🏛' },
];

// Base64 images stored inline — capped the same as gallery images in
// settings.js (~375KB decoded) so one huge upload can't bloat a read of
// the whole /educationHub/news list.
const MAX_IMAGE_CHARS = 500000;

function formatDate(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
}

// ─────────────────────────────
// NEWS — PUBLIC READS
// ─────────────────────────────

async function _allNews() {
  const snap = await db.ref('educationHub/news').once('value');
  const out = [];
  if (snap.exists()) snap.forEach(c => out.push({ id: c.key, ...c.val() }));
  return out;
}

function _formatPublicArticle(a) {
  return {
    id: a.id,
    title: a.title || '',
    summary: a.summary || '',
    source: a.source || 'My School',
    date: formatDate(a.createdAt),
    url: a.externalLink || '',
    category: a.category || 'general',
    importance: a.importance || 'medium',
    featured: !!a.featured,
    imageUrl: a.imageUrl || '',
  };
}

async function getNews({ category = 'all', limit = 20 } = {}) {
  const all = await _allNews();
  const published = all
    .filter(a => a.status === 'published' && (category === 'all' || a.category === category))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, Math.min(parseInt(limit, 10) || 20, 50));

  return {
    articles: published.map(_formatPublicArticle),
    total: published.length,
    updatedAt: published[0]?.createdAt ? new Date(published[0].createdAt).toISOString() : new Date().toISOString(),
  };
}

async function searchNews({ q = '' } = {}) {
  const term = String(q || '').trim().toLowerCase();
  if (!term) return { articles: [], total: 0 };

  const all = await _allNews();
  const results = all
    .filter(a => a.status === 'published')
    .filter(a => (a.title || '').toLowerCase().includes(term) || (a.summary || '').toLowerCase().includes(term))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 30)
    .map(_formatPublicArticle);

  return { articles: results, total: results.length };
}

async function getFeaturedNews({ limit = 5 } = {}) {
  const all = await _allNews();
  const featured = all
    .filter(a => a.status === 'published' && a.featured)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, Math.min(parseInt(limit, 10) || 5, 20))
    .map(a => ({
      id: a.id,
      title: a.title || '',
      summary: a.summary || '',
      imageUrl: a.imageUrl || '',
      category: a.category || 'general',
      date: formatDate(a.createdAt),
      url: a.externalLink || '',
    }));

  return { articles: featured, total: featured.length };
}

async function getCategories() {
  const all = await _allNews();
  const published = all.filter(a => a.status === 'published');
  const withCounts = CATEGORIES.map(c => ({
    ...c,
    count: published.filter(a => a.category === c.key).length,
  }));
  return { categories: withCounts };
}

// ─────────────────────────────
// NEWS — ADMIN (super admin only)
// ─────────────────────────────

async function eduListNewsAdmin() {
  const all = await _allNews();
  all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return {
    articles: all.map(a => ({
      id: a.id,
      title: a.title || '',
      summary: a.summary || '',
      content: a.content || '',
      source: a.source || '',
      category: a.category || 'general',
      externalLink: a.externalLink || '',
      imageUrl: a.imageUrl || '',
      importance: a.importance || 'medium',
      featured: !!a.featured,
      status: a.status || 'draft',
      date: formatDate(a.createdAt),
    })),
  };
}

async function eduCreateNews(data, userEmail) {
  requireFields(data, ['title', 'summary', 'category']);

  const ref = db.ref('educationHub/news').push();
  const now = Date.now();
  const article = {
    title: sanitizeString(data.title, 200),
    summary: sanitizeString(data.summary, 600),
    content: sanitizeString(data.content, 20000),
    source: sanitizeString(data.source || 'My School', 100),
    category: sanitizeString(data.category, 30),
    externalLink: sanitizeString(data.externalLink, 500),
    imageUrl: sanitizeString(data.imageUrl, MAX_IMAGE_CHARS),
    importance: ['high', 'medium', 'low'].includes(data.importance) ? data.importance : 'medium',
    featured: Boolean(data.featured),
    status: data.status === 'draft' ? 'draft' : 'published',
    createdAt: now,
    updatedAt: now,
    createdBy: userEmail,
  };

  await ref.set(article);
  await logPlatformAudit('education_news_created', { id: ref.key, title: article.title, by: userEmail });

  return { id: ref.key, message: 'Article created' };
}

async function eduUpdateNews(data, userEmail) {
  requireFields(data, ['id']);

  const ref = db.ref(`educationHub/news/${data.id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Article not found.');

  const updates = { updatedAt: Date.now() };
  if (data.title !== undefined) updates.title = sanitizeString(data.title, 200);
  if (data.summary !== undefined) updates.summary = sanitizeString(data.summary, 600);
  if (data.content !== undefined) updates.content = sanitizeString(data.content, 20000);
  if (data.source !== undefined) updates.source = sanitizeString(data.source, 100);
  if (data.category !== undefined) updates.category = sanitizeString(data.category, 30);
  if (data.externalLink !== undefined) updates.externalLink = sanitizeString(data.externalLink, 500);
  if (data.imageUrl !== undefined) updates.imageUrl = sanitizeString(data.imageUrl, MAX_IMAGE_CHARS);
  if (data.importance !== undefined) updates.importance = ['high', 'medium', 'low'].includes(data.importance) ? data.importance : 'medium';
  if (data.featured !== undefined) updates.featured = Boolean(data.featured);
  if (data.status !== undefined) updates.status = data.status === 'draft' ? 'draft' : 'published';

  await ref.update(updates);
  await logPlatformAudit('education_news_updated', { id: data.id, by: userEmail });

  return { message: 'Article updated' };
}

async function eduDeleteNews(data, userEmail) {
  requireFields(data, ['id']);

  const ref = db.ref(`educationHub/news/${data.id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Article not found.');

  const title = snap.val().title;
  await ref.remove();
  await logPlatformAudit('education_news_deleted', { id: data.id, title, by: userEmail });

  return { message: 'Article deleted' };
}

// ─────────────────────────────
// UNIVERSITIES — PUBLIC READS
// ─────────────────────────────

async function _allUniversities() {
  const snap = await db.ref('educationHub/universities').once('value');
  const out = [];
  if (snap.exists()) snap.forEach(c => out.push({ id: c.key, ...c.val() }));
  return out;
}

async function getUniversityList({ state = '', limit = 200 } = {}) {
  let list = await _allUniversities();
  if (state) list = list.filter(u => (u.state || '').toLowerCase() === String(state).toLowerCase());
  list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  list = list.slice(0, Math.min(parseInt(limit, 10) || 200, 300));

  return {
    universities: list.map(u => ({
      id: u.id, name: u.name || '', logo: u.logo || '', state: u.state || '',
      ownership: u.ownership || '', establishedYear: u.establishedYear || '',
    })),
    total: list.length,
  };
}

async function getUniversityDetails({ id } = {}) {
  if (!id) throw new Error('Missing id parameter.');
  const snap = await db.ref(`educationHub/universities/${id}`).once('value');
  if (!snap.exists()) throw new Error('University not found.');
  return { university: { id, ...snap.val() } };
}

async function searchUniversities({ q = '' } = {}) {
  const term = String(q || '').trim().toLowerCase();
  if (!term) return { universities: [], total: 0 };

  const all = await _allUniversities();
  const results = all
    .filter(u =>
      (u.name || '').toLowerCase().includes(term) ||
      (u.state || '').toLowerCase().includes(term) ||
      (u.description || '').toLowerCase().includes(term)
    )
    .slice(0, 30)
    .map(u => ({ id: u.id, name: u.name || '', logo: u.logo || '', state: u.state || '', ownership: u.ownership || '' }));

  return { universities: results, total: results.length };
}

// ─────────────────────────────
// UNIVERSITIES — ADMIN
// ─────────────────────────────

const UNI_FIELDS = ['name', 'logo', 'banner', 'state', 'ownership', 'establishedYear', 'website', 'description', 'admissionRequirements', 'coursesOffered', 'faculties', 'tuitionInfo', 'contactInfo', 'address'];
const UNI_TEXT_MAX = { name: 200, state: 100, ownership: 30, establishedYear: 10, website: 300, description: 3000, admissionRequirements: 3000, coursesOffered: 2000, faculties: 2000, tuitionInfo: 2000, contactInfo: 300, address: 300 };

function _uniFieldValue(field, raw) {
  if (field === 'logo' || field === 'banner') return sanitizeString(raw, MAX_IMAGE_CHARS);
  return sanitizeString(raw, UNI_TEXT_MAX[field] || 500);
}

async function eduCreateUniversity(data, userEmail) {
  requireFields(data, ['name']);

  const ref = db.ref('educationHub/universities').push();
  const now = Date.now();
  const uni = { createdAt: now, updatedAt: now, createdBy: userEmail };
  UNI_FIELDS.forEach(f => { uni[f] = _uniFieldValue(f, data[f]); });

  await ref.set(uni);
  await logPlatformAudit('education_university_created', { id: ref.key, name: uni.name, by: userEmail });

  return { id: ref.key, message: 'University created' };
}

async function eduUpdateUniversity(data, userEmail) {
  requireFields(data, ['id']);

  const ref = db.ref(`educationHub/universities/${data.id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('University not found.');

  const updates = { updatedAt: Date.now() };
  UNI_FIELDS.forEach(f => { if (data[f] !== undefined) updates[f] = _uniFieldValue(f, data[f]); });

  await ref.update(updates);
  await logPlatformAudit('education_university_updated', { id: data.id, by: userEmail });

  return { message: 'University updated' };
}

async function eduDeleteUniversity(data, userEmail) {
  requireFields(data, ['id']);

  const ref = db.ref(`educationHub/universities/${data.id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('University not found.');

  const name = snap.val().name;
  await ref.remove();
  await logPlatformAudit('education_university_deleted', { id: data.id, name, by: userEmail });

  return { message: 'University deleted' };
}

module.exports = {
  CATEGORIES,
  getNews, searchNews, getFeaturedNews, getCategories,
  eduListNewsAdmin, eduCreateNews, eduUpdateNews, eduDeleteNews,
  getUniversityList, getUniversityDetails, searchUniversities,
  eduCreateUniversity, eduUpdateUniversity, eduDeleteUniversity,
};
