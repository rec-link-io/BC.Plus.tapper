'use strict';

/**
 * Verified, per-school enrollment reads (Phase 22).
 *
 * PROBLEM  `studentEnrollments` is keyed student → school, so finding ONE school's students meant downloading the
 *          enrollments of EVERY school (12 call sites). Cost grows with every school added.
 * SOLUTION The per-school index `schoolStudents/{schoolId}` already exists. A call site may read through it ONLY when
 *          all of these are true — otherwise it silently uses the original full read, so accuracy never depends on luck:
 *            1. the super admin switched the mode to "indexed"            (platform/enrollmentIndex/mode)
 *            2. an audit proved the index complete for THAT school        (platform/enrollmentIndex/verified/{id})
 *            3. that proof is recent (default 8 days; the weekly job renews it)
 *            4. the site's own needs are covered (sites needing rejected/deleted rows require none missing)
 *          The read through the index still fetches each student's REAL enrollment node, so stale class/status copies
 *          inside the index can never leak into results.
 * Nothing here deletes or restructures data. The only writes are the small proof records under platform/enrollmentIndex.
 */
const budget = require('./dataBudget');
const EXCLUDED = new Set(['deleted', 'rejected']);          // mirrors rebuildSchoolStudentIndex()
const lc = (v) => String(v || '').toLowerCase();
const P = { mode: 'platform/enrollmentIndex/mode', verified: (id) => `platform/enrollmentIndex/verified/${id}`, health: 'platform/enrollmentIndex/health' };
const MAX_PROOF_AGE_MS = 8 * 24 * 3600e3;
const validId = (id) => /^[A-Za-z0-9_-]{2,120}$/.test(String(id || ''));

/* ───────────── judging one school (pure) ───────────── */
function judge(schoolId, enrollMap, idxMap) {
  const missingActive = [], missingExcluded = [], ghosts = [], status = {};
  for (const [id, st] of enrollMap) { status[st || 'unknown'] = (status[st || 'unknown'] || 0) + 1; if (!idxMap.has(id)) (EXCLUDED.has(st) ? missingExcluded : missingActive).push(id); }
  for (const [id, st] of idxMap) if (!enrollMap.has(id) && !EXCLUDED.has(st)) ghosts.push(id);
  const safe = missingActive.length === 0;
  return {
    schoolId, enrollmentCount: enrollMap.size, indexCount: idxMap.size, statusBreakdown: status,
    missingActive: missingActive.length, missingActiveSample: missingActive.slice(0, 25),
    missingExcluded: missingExcluded.length, ghostIndexEntries: ghosts.length, ghostSample: ghosts.slice(0, 25),
    safeToSwitch: safe,
    advice: !safe ? `${missingActive.length} enrolled student(s) are NOT in the index. Rebuild it (open the school's student list, or run rebuildSchoolStudentIndex) and audit again. Reads stay on the full path until then.`
      : ghosts.length ? `Index is complete. ${ghosts.length} index entr${ghosts.length === 1 ? 'y has' : 'ies have'} no enrollment (harmless to reads; worth cleaning).` : 'The index is complete for this school.'
  };
}
async function recordProof(db, result, now) {
  if (result.safeToSwitch) await db.ref(P.verified(result.schoolId)).set({ verifiedAt: now, indexCount: result.indexCount, enrollmentCount: result.enrollmentCount, missingExcluded: result.missingExcluded });
  else await db.ref(P.verified(result.schoolId)).remove();
  budget.store('enrollTrust').delete(result.schoolId);
}

/* ───────────── audits ───────────── */
async function auditSchoolIndex(db, schoolId, { now = Date.now(), record = true } = {}) {
  schoolId = String(schoolId || '').trim(); if (!validId(schoolId)) throw new Error('A valid school id is required.');
  if (!budget.take(`enrollAudit:${schoolId}`, 4, 3600e3, now).ok) throw new Error('This audit downloads the full enrollment collection, so it is limited to 4 runs per school per hour.');
  const [fullSnap, idxSnap] = await Promise.all([db.ref('studentEnrollments').once('value'), db.ref(`schoolStudents/${schoolId}`).once('value')]);
  const enrollMap = new Map(), idxMap = new Map();
  if (fullSnap.exists()) fullSnap.forEach((stu) => { const e = stu.child(schoolId); if (e.exists()) enrollMap.set(stu.key, lc((e.val() || {}).status)); });
  if (idxSnap.exists()) idxSnap.forEach((c) => { idxMap.set(c.key, lc((c.val() || {}).status)); });
  const result = judge(schoolId, enrollMap, idxMap);
  if (record) await recordProof(db, result, now);
  return result;
}
/** ONE download of each collection verifies EVERY school — this is what the weekly job runs. */
async function auditAllSchools(db, { now = Date.now() } = {}) {
  if (!budget.take('enrollAuditAll', 6, 24 * 3600e3, now).ok) throw new Error('The all-schools audit is limited to 6 runs per day.');
  const [fullSnap, idxRoot] = await Promise.all([db.ref('studentEnrollments').once('value'), db.ref('schoolStudents').once('value')]);
  const per = new Map(); const bucket = (sid) => { if (!per.has(sid)) per.set(sid, { e: new Map(), i: new Map() }); return per.get(sid); };
  if (fullSnap.exists()) fullSnap.forEach((stu) => { stu.forEach((sch) => { bucket(sch.key).e.set(stu.key, lc((sch.val() || {}).status)); }); });
  if (idxRoot.exists()) idxRoot.forEach((sch) => { if (!validId(sch.key)) return; const b = bucket(sch.key); sch.forEach((c) => { b.i.set(c.key, lc((c.val() || {}).status)); }); });
  const results = []; for (const [sid, b] of per) if (validId(sid)) results.push(judge(sid, b.e, b.i));
  for (const r of results) await recordProof(db, r, now);
  const unsafe = results.filter((r) => !r.safeToSwitch).sort((a, b) => b.missingActive - a.missingActive);
  const health = { at: now, schools: results.length, safe: results.length - unsafe.length, unsafe: unsafe.length, unsafeSchools: unsafe.slice(0, 20).map((r) => ({ schoolId: r.schoolId, missingActive: r.missingActive, enrollmentCount: r.enrollmentCount, indexCount: r.indexCount })) };
  await db.ref(P.health).set(health);
  return { ...health, results: results.map((r) => ({ schoolId: r.schoolId, safeToSwitch: r.safeToSwitch, enrollmentCount: r.enrollmentCount, indexCount: r.indexCount, missingActive: r.missingActive, missingExcluded: r.missingExcluded, ghostIndexEntries: r.ghostIndexEntries })) };
}

/* ───────────── mode + trust gate ───────────── */
async function getMode(db) { const v = (await db.ref(P.mode).once('value')).val(); return v === 'indexed' ? 'indexed' : 'full'; }
async function setMode(db, mode, actor) {
  if (!['full', 'indexed'].includes(mode)) throw new Error('Mode must be "full" or "indexed".');
  await db.ref(P.mode).set(mode); await db.ref('platform/enrollmentIndex/modeChangedBy').set({ by: String(actor || 'super-admin').slice(0, 120), at: Date.now() }); budget.store('enrollTrust').clear();
  return { mode };
}
async function trustInfo(db, schoolId, now) {
  return budget.cached(budget.store('enrollTrust'), schoolId, 5 * 60e3, async () => {
    const [mode, proof] = await Promise.all([getMode(db), db.ref(P.verified(schoolId)).once('value')]);
    const p = proof.exists() ? proof.val() || {} : null;
    return { mode, proof: p && Number(p.verifiedAt) ? p : null };
  }, 500).then((t) => ({ ...t, fresh: !!(t.proof && now - Number(t.proof.verifiedAt) < MAX_PROOF_AGE_MS) }));
}
async function indexTrusted(db, schoolId, { needsExcluded = false, now = Date.now() } = {}) {
  try { const t = await trustInfo(db, schoolId, now); return t.mode === 'indexed' && t.fresh && (!needsExcluded || Number(t.proof.missingExcluded || 0) === 0); }
  catch (_) { return false; }     // anything unexpected → original behaviour
}

/* ───────────── reads ───────────── */
async function idsFromIndex(db, schoolId) { const s = await db.ref(`schoolStudents/${schoolId}`).once('value'); const ids = []; if (s.exists()) s.forEach((c) => { ids.push(c.key); }); return ids; }
async function enrollmentsViaIndex(db, schoolId, { concurrency = 25 } = {}) {
  const ids = await idsFromIndex(db, schoolId); const out = [];
  for (let i = 0; i < ids.length; i += concurrency) {
    const rows = await Promise.all(ids.slice(i, i + concurrency).map(async (id) => { const e = await db.ref(`studentEnrollments/${id}/${schoolId}`).once('value'); return e.exists() ? { studentId: id, enrollment: e.val() || {} } : null; }));
    rows.forEach((r) => { if (r) out.push(r); });
  }
  return out;
}
/** A snapshot look-alike with exactly what the existing call sites use: exists(), forEach(node → node.key/child(schoolId)/val()). */
function asSnapshot(schoolId, rows) {
  const leaf = (key, v) => ({ key, exists: () => v !== undefined, val: () => (v === undefined ? null : JSON.parse(JSON.stringify(v))), child: () => leaf(undefined, undefined), forEach: () => {} });
  const node = (r) => ({ key: r.studentId, exists: () => true, val: () => ({ [schoolId]: JSON.parse(JSON.stringify(r.enrollment)) }), child: (k) => leaf(k, k === schoolId ? r.enrollment : undefined), hasChild: (k) => k === schoolId, forEach: (cb) => cb(leaf(schoolId, r.enrollment)) });
  return { exists: () => rows.length > 0, numChildren: () => rows.length, val: () => Object.fromEntries(rows.map((r) => [r.studentId, { [schoolId]: r.enrollment }])), forEach: (cb) => { for (const r of rows) if (cb(node(r)) === true) return true; return false; }, __viaIndex: true };
}
/** Drop-in for `db.ref('studentEnrollments').once('value')` at call sites that only care about ONE school. */
async function schoolEnrollmentSnap(db, schoolId, opts = {}) {
  if (validId(schoolId) && await indexTrusted(db, schoolId, opts)) return asSnapshot(schoolId, await enrollmentsViaIndex(db, schoolId));
  return db.ref('studentEnrollments').once('value');
}

module.exports = { auditSchoolIndex, auditAllSchools, schoolEnrollmentSnap, indexTrusted, getMode, setMode, idsFromIndex, enrollmentsViaIndex, judge, MAX_PROOF_AGE_MS, __internals: { asSnapshot, P } };
