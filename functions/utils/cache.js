'use strict';
/**
 * Shared backend cache (Netlify Blobs) for school reference lists that rarely change.
 * Firebase stays the source of truth. Any problem with the cache means: read Firebase.
 * Never cache money, PINs, results, students or anything used to decide access.
 */
const crypto = require('crypto');

const ENABLED = true;               // set false to switch caching off
const TTL_MS = 5 * 60 * 1000;       // upper limit on staleness (e.g. edits made in the Firebase console)
const NODES = ['sessions', 'terms', 'classes', 'arms', 'subjects', 'teachers', 'bursars', 'gradingConfig', 'announcements', 'newsletters', 'awards'];

let store = null;

/** Call at the start of every function invocation (classic Netlify functions need this). */
function init(event) {
  store = null;
  if (!ENABLED || !event || !event.blobs) return;
  try {
    const { connectLambda, getStore } = require('@netlify/blobs');
    connectLambda(event);
    const info = JSON.parse(Buffer.from(event.blobs, 'base64').toString('utf8'));
    // Strong reads are required so an edit is visible at once. Without them, do not cache.
    if (!info.url_uncached) return;
    store = getStore({ name: 'trustrecord-cache', consistency: 'strong', uncachedEdgeURL: info.url_uncached });
  } catch (e) {
    console.warn('[cache] off:', e.message);
  }
}

const limit = (p) => {
  let timer;
  return Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('cache timeout')), 1500); })])
    .finally(() => clearTimeout(timer));
};

/** The school's reference lists. loader() reads them from Firebase and must return only safe fields. */
async function reference(schoolId, loader) {
  const s = store;
  if (!s) return loader();
  let stamp;
  try {
    stamp = (await limit(s.get(`stamp/${schoolId}`))) || '0';
    const hit = await limit(s.get(`ref/${schoolId}`, { type: 'json' }));
    if (hit && hit.stamp === stamp && hit.exp > Date.now()) {
      console.log(`[cache] hit ${schoolId}: ${JSON.stringify(hit.data).length} characters not downloaded from Firebase`);
      return hit.data;
    }
  } catch (e) {
    console.warn('[cache] read failed, using Firebase:', e.message);
    return loader();
  }
  const data = await loader();
  // Saved under the stamp read BEFORE loading, so an edit made meanwhile makes this copy invalid.
  try { await limit(s.setJSON(`ref/${schoolId}`, { stamp, exp: Date.now() + TTL_MS, data })); }
  catch (e) { console.warn('[cache] save failed:', e.message); }
  console.log(`[cache] miss ${schoolId}`);
  return data;
}

async function invalidate(schoolId) {
  if (!store) return;
  try { await limit(store.set(`stamp/${schoolId}`, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`)); }
  catch (e) { console.warn(`[cache] could not invalidate ${schoolId}: ${e.message}`); }
}

function affected(path, method, args) {
  const paths = [path];
  if (method === 'update' && args[0] && typeof args[0] === 'object') {
    paths.length = 0;
    for (const key of Object.keys(args[0])) paths.push(`${path}/${key}`);
  }
  const schools = new Set();
  for (const p of paths) {
    const [node, school] = p.split('/').filter(Boolean);
    if (NODES.includes(node) && school) schools.add(school);
  }
  return [...schools];
}

/** Every backend write to a cached list invalidates it, whichever service makes the write. */
function watch(ref, path) {
  for (const method of ['set', 'update', 'remove', 'transaction']) {
    const original = ref[method];
    if (typeof original !== 'function') continue;
    ref[method] = async (...args) => {
      const schools = affected(path, method, args);
      await Promise.all(schools.map(invalidate));
      try { return await original.apply(ref, args); }
      finally { await Promise.all(schools.map(invalidate)); }
    };
  }
  const child = ref.child;
  if (typeof child === 'function') ref.child = (key) => watch(child.call(ref, key), `${path}/${key}`);
  const push = ref.push;
  if (typeof push === 'function') {
    ref.push = (value, ...rest) => {
      const made = push.call(ref);
      const key = made.key;
      const watched = watch(made, `${path}/${key}`);
      // push() alone returns a plain ref; push(value) stays awaitable, as in Firebase.
      if (value === undefined) { watched.then = undefined; return watched; }
      const saved = watched.set(value, ...rest);
      watched.then = (ok, fail) => saved.then(() => child.call(ref, key)).then(ok, fail);
      return watched;
    };
  }
  return ref;
}

const watchDatabase = (db) => ({ ref: (path = '') => watch(path ? db.ref(path) : db.ref(), String(path)) });

module.exports = { init, reference, invalidate, watchDatabase, NODES, _setStoreForTests: (s) => { store = s; } };
