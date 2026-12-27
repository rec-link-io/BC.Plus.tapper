'use strict';

/**
 * My School — Education Hub API
 * Netlify Function: /.netlify/functions/hub
 *
 * All public read operations for the Education Hub and Widget.
 * No API keys are exposed to the browser.
 * Only POST requests accepted.
 *
 * Actions:
 *   getNews           — list published articles (optionally by category)
 *   getFeatured       — get featured article(s)
 *   getCategories     — get categories with article counts
 *   searchNews        — full-text search across articles
 *   getUniversities   — list universities (optionally filtered)
 *   getUniversity     — get one university by ID
 *   searchUniversities — search universities by name/state
 */

const { db } = require('./utils/firebase');

const CORS = {
  'Content-Type':                'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':'Content-Type',
  'Access-Control-Allow-Methods':'POST, OPTIONS',
};

const ok  = data     => ({ statusCode: 200, headers: CORS, body: JSON.stringify({ success: true,  ...data }) });
const err = (msg, c=400) => ({ statusCode: c,   headers: CORS, body: JSON.stringify({ success: false, error: msg }) });
const cors = ()       => ({ statusCode: 200, headers: CORS, body: '' });

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST')   return err('Only POST requests are accepted.', 405);

  let action, data;
  try {
    const body = JSON.parse(event.body || '{}');
    action = typeof body.action === 'string' ? body.action.trim() : '';
    data   = (body.data && typeof body.data === 'object') ? body.data : {};
  } catch {
    return err('Request body must be valid JSON.');
  }

  try {
    switch (action) {
      case 'getNews':             return await getNews(data);
      case 'getFeatured':         return await getFeatured();
      case 'getCategories':       return await getCategories();
      case 'searchNews':          return await searchNews(data);
      case 'getUniversities':     return await getUniversities(data);
      case 'getUniversity':       return await getUniversity(data);
      case 'searchUniversities':  return await searchUniversities(data);
      default: return err(`Unknown action: "${action}"`);
    }
  } catch (e) {
    console.error(`[Hub] ${action}:`, e.message);
    return err(e.message || 'An unexpected error occurred.', 500);
  }
};

// ─── GET NEWS ─────────────────────────────────────────────────────────────────
async function getNews(data) {
  const category = data.category || 'all';
  const limit    = Math.min(parseInt(data.limit) || 20, 50);

  const snap = await db.ref('educationHub/articles').once('value');
  if (!snap.exists()) return ok({ articles: [], total: 0 });

  const articles = [];
  snap.forEach(c => {
    const v = c.val();
    if (v.status !== 'published') return;
    if (category !== 'all' && v.category !== category) return;
    // Strip body from list view to keep response small
    const { body: _body, ...rest } = v;
    articles.push({ id: c.key, ...rest });
  });

  articles.sort((a, b) => (b.publishedAt || b.createdAt || 0) - (a.publishedAt || a.createdAt || 0));

  return ok({ articles: articles.slice(0, limit), total: articles.length });
}

// ─── GET FEATURED ──────────────────────────────────────────────────────────────
async function getFeatured() {
  const snap = await db.ref('educationHub/articles').once('value');
  if (!snap.exists()) return ok({ featured: null, highlights: [] });

  const featured = [];
  snap.forEach(c => {
    const v = c.val();
    if (v.status === 'published' && v.featured) {
      const { body: _body, ...rest } = v;
      featured.push({ id: c.key, ...rest });
    }
  });

  featured.sort((a, b) => (b.publishedAt || b.createdAt || 0) - (a.publishedAt || a.createdAt || 0));

  return ok({ featured: featured[0] || null, highlights: featured.slice(0, 5) });
}

// ─── GET CATEGORIES ────────────────────────────────────────────────────────────
async function getCategories() {
  const snap = await db.ref('educationHub/articles').once('value');
  const counts = { all: 0 };

  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val();
      if (v.status !== 'published') return;
      const cat = v.category || 'general';
      counts[cat] = (counts[cat] || 0) + 1;
      counts.all++;
    });
  }

  return ok({ counts });
}

// ─── SEARCH NEWS ───────────────────────────────────────────────────────────────
async function searchNews(data) {
  const q = (data.query || '').toLowerCase().trim();
  if (!q || q.length < 2) return ok({ articles: [], total: 0 });

  const snap = await db.ref('educationHub/articles').once('value');
  const results = [];

  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val();
      if (v.status !== 'published') return;
      const text = `${v.title || ''} ${v.summary || ''} ${v.body || ''}`.toLowerCase();
      if (text.includes(q)) {
        const { body: _body, ...rest } = v;
        results.push({ id: c.key, ...rest });
      }
    });
  }

  results.sort((a, b) => (b.publishedAt || b.createdAt || 0) - (a.publishedAt || a.createdAt || 0));

  return ok({ articles: results.slice(0, 20), total: results.length, query: data.query });
}

// ─── GET ARTICLE (full — with body) ───────────────────────────────────────────
async function getArticle(data) {
  if (!data.id) return err('Article ID required.');
  const snap = await db.ref(`educationHub/articles/${data.id}`).once('value');
  if (!snap.exists()) return err('Article not found.', 404);
  const v = snap.val();
  if (v.status !== 'published') return err('Article not available.', 404);

  // Increment view count (fire and forget)
  db.ref(`educationHub/articles/${data.id}/views`).transaction(n => (n || 0) + 1);

  return ok({ article: { id: data.id, ...v } });
}

// ─── GET UNIVERSITIES ──────────────────────────────────────────────────────────
async function getUniversities(data) {
  const state     = data.state     || null;
  const ownership = data.ownership || null;

  const snap = await db.ref('educationHub/universities').once('value');
  const universities = [];

  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val();
      if (state     && v.state     !== state)     return;
      if (ownership && v.ownership !== ownership) return;
      // Return list fields only (exclude heavy fields for list view)
      universities.push({
        id:          c.key,
        name:        v.name,
        logo:        v.logo        || null,
        state:       v.state,
        ownership:   v.ownership,
        established: v.established || null,
        website:     v.website     || null,
        description: (v.description || '').substring(0, 200),
      });
    });
  }

  universities.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  return ok({ universities, total: universities.length });
}

// ─── GET UNIVERSITY (full) ──────────────────────────────────────────────────────
async function getUniversity(data) {
  if (!data.id) return err('University ID required.');
  const snap = await db.ref(`educationHub/universities/${data.id}`).once('value');
  if (!snap.exists()) return err('University not found.', 404);
  return ok({ university: { id: data.id, ...snap.val() } });
}

// ─── SEARCH UNIVERSITIES ────────────────────────────────────────────────────────
async function searchUniversities(data) {
  const q = (data.query || '').toLowerCase().trim();
  if (!q) return getUniversities({});

  const snap = await db.ref('educationHub/universities').once('value');
  const results = [];

  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val();
      const text = `${v.name || ''} ${v.state || ''} ${v.ownership || ''} ${v.description || ''}`.toLowerCase();
      if (text.includes(q)) {
        results.push({
          id:          c.key,
          name:        v.name,
          logo:        v.logo        || null,
          state:       v.state,
          ownership:   v.ownership,
          established: v.established || null,
          website:     v.website     || null,
          description: (v.description || '').substring(0, 200),
        });
      }
    });
  }

  results.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  return ok({ universities: results, total: results.length, query: data.query });
}
