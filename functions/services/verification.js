'use strict';

/**
 * Academic verification
 *
 *  • Single verification (Result ID or Certificate ID) — FREE, public,
 *    read-only, no PIN, no payment, no Payment Core. Returns a clear status
 *    (verified | not_found | invalid | revoked) and a MINIMAL summary only.
 *
 *  • Bulk verification — PAID per record through the existing Payment Core.
 *    createBulkBatch → user pays → confirmBulkBatch (backend verifies the
 *    payment with Payment Core; the frontend is never trusted) → records are
 *    processed exactly once → report (downloadable on the client).
 *
 * Result IDs and Certificate IDs are separate identifiers and separate
 * verification processes. A Result ID is the verification code printed on a
 * result slip (SC-XXXX-XXXX-XXXX). A Certificate ID is a digital-certificate
 * ID (TRC-…) or its verification code (TRC-XXXX-XXXX-XXXX).
 */

const crypto = require('crypto');
const { db } = require('../utils/firebase');
const monetization = require('./monetization');
const paymentCoreAdapter = require('./paymentCoreAdapter');

const RESULT_RE = /^SC-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const CERT_CODE_RE = /^TRC-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const CERT_ID_RE = /^TRC-[A-Z0-9]{3,12}-[A-Z0-9]{4,12}$/;
const TRANSCRIPT_RE = /^TRN-[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{4}$/;
const REVOKED_STATES = new Set(['revoked', 'withdrawn', 'unpublished', 'cancelled', 'canceled', 'recalled', 'void', 'voided']);

const now = () => Date.now();
const norm = (v) => String(v == null ? '' : v).trim().toUpperCase();

function classify(raw) {
  const id = norm(raw);
  if (RESULT_RE.test(id)) return { kind: 'result', id };
  if (CERT_CODE_RE.test(id) || CERT_ID_RE.test(id)) return { kind: 'certificate', id };
  return { kind: null, id };
}

function isRevoked(rec) {
  if (!rec) return false;
  if (rec.revoked === true) return true;
  return REVOKED_STATES.has(String(rec.status || '').toLowerCase());
}

/* ───────────────────────── single record ───────────────────────── */

async function verifyResultId(rawId) {
  const id = norm(rawId);
  if (!RESULT_RE.test(id)) return { id, kind: 'result', status: 'invalid', message: 'This is not a valid Result ID format (SC-XXXX-XXXX-XXXX).' };
  const vcSnap = await db.ref(`verificationCodes/${id}`).once('value');
  if (!vcSnap.exists()) return { id, kind: 'result', status: 'not_found', message: 'No result was found for this Result ID.' };
  const vc = vcSnap.val() || {};
  if (isRevoked(vc)) return { id, kind: 'result', status: 'revoked', message: 'This result has been revoked by the issuer.' };

  // Manual / uploaded results
  if (vc.source === 'manual_upload' || vc.resultId) {
    const snap = await db.ref(`manualResults/${vc.resultId}`).once('value');
    if (!snap.exists()) return { id, kind: 'result', status: 'invalid', message: 'The record behind this Result ID no longer exists.' };
    const m = snap.val() || {};
    if (isRevoked(m)) return { id, kind: 'result', status: 'revoked', message: 'This result has been revoked by the issuer.' };
    if (m.verificationCode && norm(m.verificationCode) !== id) return { id, kind: 'result', status: 'invalid', message: 'This Result ID does not match the original published record.' };
    return {
      id, kind: 'result', status: 'verified', message: 'This result matches the original published record.',
      summary: {
        studentName: m.studentName || m.name || vc.studentName || '',
        school: m.schoolName || '',
        classLevel: m.className || '',
        session: m.session || '',
        term: m.term || '',
        issuedAt: vc.issuedAt || m.publishedAt || null,
      },
    };
  }

  // School-issued results
  const [rSnap, schoolSnap, stuSnap, sessSnap, termSnap] = await Promise.all([
    db.ref(`processedResults/${vc.schoolId}/${vc.resultKey}`).once('value'),
    db.ref(`schools/${vc.schoolId}`).once('value'),
    db.ref(`students/${vc.studentId}`).once('value'),
    db.ref(`sessions/${vc.schoolId}`).once('value'),
    db.ref(`terms/${vc.schoolId}`).once('value'),
  ]);
  if (!rSnap.exists()) return { id, kind: 'result', status: 'invalid', message: 'The record behind this Result ID no longer exists.' };
  const r = rSnap.val() || {};
  if (isRevoked(r)) return { id, kind: 'result', status: 'revoked', message: 'This result has been revoked by the issuer.' };
  if (r.status !== 'published') return { id, kind: 'result', status: 'invalid', message: 'This result is not currently published.' };
  if (vc.studentId && r.studentId && vc.studentId !== r.studentId) return { id, kind: 'result', status: 'invalid', message: 'This Result ID does not match the original published record.' };
  if (r.verificationCode && norm(r.verificationCode) !== id) return { id, kind: 'result', status: 'invalid', message: 'This Result ID does not match the original published record.' };
  const stu = stuSnap.exists() ? (stuSnap.val() || {}) : {};
  const sessions = sessSnap.exists() ? sessSnap.val() : {};
  const terms = termSnap.exists() ? termSnap.val() : {};
  return {
    id, kind: 'result', status: 'verified', message: 'This result matches the original published record.',
    summary: {
      studentName: stu.name || stu.fullName || vc.studentName || '',
      school: schoolSnap.exists() ? (schoolSnap.val().schoolName || '') : '',
      session: (sessions[r.sessionId] && sessions[r.sessionId].name) || '',
      term: (terms[r.termId] && terms[r.termId].name) || '',
      issuedAt: vc.issuedAt || r.publishedAt || r.processedAt || null,
    },
  };
}

async function verifyCertificateId(rawId) {
  const id = norm(rawId);
  if (!(CERT_CODE_RE.test(id) || CERT_ID_RE.test(id))) {
    return { id, kind: 'certificate', status: 'invalid', message: 'This is not a valid Certificate ID format.' };
  }
  let certId = id;
  if (CERT_CODE_RE.test(id)) {
    const codeSnap = await db.ref(`certificateVerificationCodes/${id}`).once('value');
    if (!codeSnap.exists()) return { id, kind: 'certificate', status: 'not_found', message: 'No certificate was found for this Certificate ID.' };
    certId = (codeSnap.val() || {}).certificateId;
  }
  const snap = await db.ref(`generalCertificates/${certId}`).once('value');
  if (!snap.exists()) return { id, kind: 'certificate', status: 'not_found', message: 'No certificate was found for this Certificate ID.' };
  const rec = snap.val() || {};
  if (isRevoked(rec)) return { id, kind: 'certificate', status: 'revoked', message: 'This certificate has been revoked by the issuer.' };
  if (rec.status !== 'issued') return { id, kind: 'certificate', status: 'invalid', message: 'This certificate is not currently valid.' };
  const c = rec.certificate || {};
  return {
    id, kind: 'certificate', status: 'verified', message: 'This certificate matches the original issued record.',
    summary: {
      recipient: c.recipient || '',
      issuer: c.issuer || '',
      programme: c.programme || '',
      issueDate: c.issueDate || null,
      issuedAt: rec.issuedAt || null,
    },
  };
}

async function verifyTranscriptId(rawId) {
  const id=norm(rawId);
  if(!TRANSCRIPT_RE.test(id))return {id,kind:'transcript',status:'invalid',message:'This is not a valid Transcript Serial Number format.'};
  const snap=await db.ref(`academicTranscripts/${id}`).once('value');
  if(!snap.exists())return {id,kind:'transcript',status:'not_found',message:'No transcript was found for this serial number.'};
  const r=snap.val()||{};
  if(isRevoked(r)||r.status!=='issued')return {id,kind:'transcript',status:'revoked',message:'This transcript is no longer valid.'};
  return {id,kind:'transcript',status:'verified',message:'This serial number matches an issued academic transcript.',summary:{studentName:r.studentName||'',school:r.schoolName||'',session:r.session||'',classLevel:r.classLevel||'',issuedAt:r.issuedAt||null}};
}

/** Free single verification. kind: 'result' | 'certificate' */
async function verifySingle({ kind, id }) {
  const k = String(kind || '').toLowerCase();
  if (k === 'result') return verifyResultId(id);
  if (k === 'certificate') return verifyCertificateId(id);
  if (k === 'transcript') return verifyTranscriptId(id);
  return { id: norm(id), kind: k || null, status: 'invalid', message: 'Choose Result ID or Certificate ID.' };
}

/* ───────────────────────── bulk: parsing & quote ───────────────────────── */

/** Split pasted text / arrays into unique, classified IDs. */
function parseIds(input) {
  const raw = Array.isArray(input) ? input.join('\n') : String(input || '');
  const tokens = raw.split(/[\s,;|]+/).map(norm).filter(Boolean);
  const seen = new Set();
  const valid = [];
  const invalid = [];
  let duplicates = 0;
  for (const t of tokens) {
    if (seen.has(t)) { duplicates += 1; continue; }
    seen.add(t);
    const c = classify(t);
    if (c.kind) valid.push({ id: c.id, kind: c.kind });
    else invalid.push(t);
  }
  return { valid, invalid, duplicates, totalSubmitted: tokens.length };
}

/** Run the free status check for many IDs with limited concurrency. */
async function checkMany(items, concurrency = 40) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const idx = i++;
      const it = items[idx];
      try { out[idx] = await verifySingle({ kind: it.kind, id: it.id }); }
      catch (e) { out[idx] = { id: it.id, kind: it.kind, status: 'error', message: 'Could not be checked right now.' }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

/**
 * Quote for bulk verification. BILLING RULE: the customer pays ONLY for
 * records that verify successfully (status "verified") at ₦/record.
 * Not found / invalid / revoked / unrecognised IDs are free.
 * With {check:true} every ID is checked first (statuses only — no record
 * details are revealed before payment) so the exact total is known.
 */
async function quoteBulk(input, opts = {}) {
  const pricing = await monetization.getVerificationPricing();
  const p = parseIds(input);
  const base = {
    success: true,
    bulkEnabled: pricing.bulkEnabled,
    maxBatchSize: pricing.maxBatchSize,
    pricePerRecord: pricing.pricePerRecord,
    currency: pricing.currency,
    totalSubmitted: p.totalSubmitted,
    validCount: p.valid.length,
    resultCount: p.valid.filter((x) => x.kind === 'result').length,
    certificateCount: p.valid.filter((x) => x.kind === 'certificate').length,
    invalidIds: p.invalid.slice(0, 200),
    invalidCount: p.invalid.length,
    duplicatesRemoved: p.duplicates,
    overLimit: p.valid.length > pricing.maxBatchSize,
    checked: false,
    billingRule: 'You only pay for records that verify successfully.',
  };
  if (!opts.check || base.overLimit || !p.valid.length) {
    return { ...base, verifiedCount: null, totalAmount: null, parsed: p };
  }
  const checked = await checkMany(p.valid);
  const verified = [];
  const notVerified = [];
  checked.forEach((r, idx) => {
    const it = p.valid[idx];
    if (r.status === 'verified') verified.push({ id: it.id, kind: it.kind });
    else notVerified.push({ id: it.id, kind: it.kind, status: r.status, message: r.message || '' });
  });
  return {
    ...base,
    checked: true,
    verifiedCount: verified.length,
    notVerifiedCount: notVerified.length,
    notVerified: notVerified.slice(0, 500),
    totalAmount: verified.length * pricing.pricePerRecord,
    parsed: p, verified, notVerifiedAll: notVerified,
  };
}

/* ───────────────────────── bulk: batch lifecycle ───────────────────────── */

const emailOk = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '').trim());
const clean = (v, max) => String(v == null ? '' : v).replace(/[<>]/g, '').trim().slice(0, max);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

async function auditBatch(batchId, event, detail) {
  try { await db.ref(`bulkVerificationAudit/${batchId}`).push({ event, detail: detail || '', at: now() }); } catch (_) {}
}

async function createBulkBatch(data = {}, ctx = {}) {
  const q = await quoteBulk(data.ids, { check: true });
  if (!q.bulkEnabled) throw new Error('Bulk verification is temporarily unavailable.');
  if (!q.validCount) throw new Error('Add at least one valid Result ID or Certificate ID.');
  if (q.overLimit) throw new Error(`You can verify up to ${q.maxBatchSize} records per batch.`);
  if (!q.verifiedCount) throw new Error('None of these records could be verified, so there is nothing to pay for.');
  const email = clean(data.email, 160);
  if (!emailOk(email)) throw new Error('Enter a valid email address for the payment receipt.');

  const batchId = `BV-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const txRef = paymentCoreAdapter.genTxRef('VRF');
  const accessToken = crypto.randomBytes(24).toString('hex');
  const ts = now();

  const batch = {
    batchId, txRef,
    status: 'awaiting_payment',
    accessTokenHash: sha(accessToken),
    requester: { name: clean(data.name, 120), organization: clean(data.organization, 160), email },
    items: q.verified,                    // ONLY the records that verified — these are the billable ones
    notVerified: q.notVerifiedAll.map((r) => ({ id: r.id, kind: r.kind, status: r.status, message: r.message })), // free
    count: q.verifiedCount,               // billable records
    submittedCount: q.validCount,
    unitPrice: q.pricePerRecord,
    totalAmount: q.totalAmount,
    currency: q.currency,
    billingRule: 'verified_only',
    invalidIdsIgnored: q.invalidCount,
    duplicatesRemoved: q.duplicatesRemoved,
    createdAt: ts, updatedAt: ts,
    paidAt: null, processedAt: null,
  };

  const baseUrl = String(data.returnUrl || '').trim();
  const redirectUrl = /^https:\/\/[^\s]+$/.test(baseUrl) ? `${baseUrl.split('?')[0]}?batch=${encodeURIComponent(batchId)}&token=${accessToken}&tab=bulk` : '';

  await db.ref(`bulkVerifications/${batchId}`).set(batch);
  await db.ref(`paymentCoreCheckouts/${txRef}`).set({ txRef, purpose: 'bulk_verification', refId: batchId, amount: batch.totalAmount, currency: batch.currency, status: 'pending', createdAt: ts, updatedAt: ts });
  await auditBatch(batchId, 'created', `${batch.count} verified of ${batch.submittedCount} submitted · ${batch.totalAmount} ${batch.currency}`);

  let pay;
  try {
    pay = await paymentCoreAdapter.createCheckoutPayment({
      txRef, amount: batch.totalAmount, currency: batch.currency,
      customerName: batch.requester.name || batch.requester.organization || 'Verification customer',
      customerEmail: email, redirectUrl,
      metadata: { purpose: 'bulk_verification', batchId, records: batch.count, billing: 'verified_only' },
    });
  } catch (err) {
    await db.ref(`bulkVerifications/${batchId}`).update({ status: 'payment_init_failed', updatedAt: now(), error: String(err.message || err).slice(0, 300) });
    await auditBatch(batchId, 'payment_init_failed', err.message);
    throw new Error(`Could not start payment: ${err.message}`);
  }
  await db.ref(`paymentCoreCheckouts/${txRef}`).update({ paymentLink: pay.paymentLink || null, paymentId: pay.paymentId || null, updatedAt: now() });
  await db.ref(`bulkVerifications/${batchId}`).update({ paymentLink: pay.paymentLink || null, updatedAt: now() });
  await auditBatch(batchId, 'payment_started', txRef);

  return {
    success: true, batchId, txRef, accessToken,
    paymentLink: pay.paymentLink || null,
    count: batch.count, submittedCount: batch.submittedCount, unitPrice: batch.unitPrice, totalAmount: batch.totalAmount, currency: batch.currency,
  };
}

async function loadBatchForRequester(batchId, accessToken) {
  const id = String(batchId || '').trim();
  if (!id) throw new Error('Batch reference is required.');
  const snap = await db.ref(`bulkVerifications/${id}`).once('value');
  if (!snap.exists()) throw new Error('Verification batch not found.');
  const batch = snap.val();
  const a = Buffer.from(sha(accessToken || '')), b = Buffer.from(String(batch.accessTokenHash || ''));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('Access denied for this verification batch.');
  return batch;
}

/** Run every item of a PAID batch exactly once. Safe to call repeatedly. */
async function processPaidBatch(batchId) {
  const ref = db.ref(`bulkVerifications/${batchId}`);
  // Claim: paid → processing (only one caller wins; stale claims >3 min can be retaken, payment is never re-taken).
  const claim = await ref.transaction((cur) => {
    if (!cur) return cur;
    if (cur.status === 'paid') return { ...cur, status: 'processing', processingStartedAt: now(), updatedAt: now() };
    if (cur.status === 'processing' && now() - Number(cur.processingStartedAt || 0) > 180000) return { ...cur, processingStartedAt: now(), updatedAt: now() };
    return; // abort: nothing to do
  });
  if (!claim.committed) {
    const cur = (await ref.once('value')).val() || {};
    return { status: cur.status, alreadyProcessed: cur.status === 'completed' };
  }
  const batch = claim.snapshot.val();
  const fresh = await checkMany(batch.items || []);
  const rows = (batch.items || []).map((it, idx) => ({ id: it.id, kind: it.kind, status: fresh[idx].status, message: fresh[idx].message || '', summary: fresh[idx].summary || null, billed: fresh[idx].status === 'verified' }));
  // Records that were free at quote time (not found / invalid / revoked) are listed, never billed.
  (batch.notVerified || []).forEach((r) => rows.push({ id: r.id, kind: r.kind, status: r.status, message: r.message || '', summary: null, billed: false }));
  // Safety: if a record stopped verifying between quote and payment, the customer must not pay for it.
  const stillVerified = rows.filter((r) => r.billed).length;
  const creditCount = Math.max(0, Number(batch.count || 0) - stillVerified);
  const creditDue = creditCount * Number(batch.unitPrice || 0);
  const tally = rows.reduce((t, r) => { t[r.status] = (t[r.status] || 0) + 1; return t; }, {});
  await ref.update({ status: 'completed', results: rows, tally, billedCount: stillVerified, creditDue, creditCount, processedAt: now(), updatedAt: now() });
  await auditBatch(batchId, 'completed', JSON.stringify(tally) + (creditDue ? ` · credit due ${creditDue}` : ''));
  return { status: 'completed', alreadyProcessed: false };
}

/**
 * Called by the requester's browser after Payment Core redirects back, AND by
 * the Payment Core webhook. The payment is verified with Payment Core on the
 * backend — a frontend "I paid" claim is never trusted.
 */
async function settleBatchPayment(batchId, opts = {}) {
  const ref = db.ref(`bulkVerifications/${batchId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Verification batch not found.');
  let batch = snap.val();
  if (batch.status === 'completed') return { status: 'completed', alreadyProcessed: true };
  if (batch.status === 'processing') return processPaidBatch(batchId);

  if (batch.status === 'awaiting_payment' || batch.status === 'payment_init_failed') {
    const ver = await paymentCoreAdapter.verifyDeposit(batch.txRef);
    if (!ver.verified) {
      return { status: 'awaiting_payment', paymentCoreStatus: ver.status || 'pending', message: 'Payment not confirmed yet.' };
    }
    const paid = Number(ver.amount);
    const cur = String(ver.currency || batch.currency).toUpperCase();
    if (!Number.isFinite(paid) || paid + 0.0001 < Number(batch.totalAmount) || cur !== String(batch.currency).toUpperCase()) {
      await auditBatch(batchId, 'payment_amount_mismatch', `paid ${ver.amount} ${ver.currency} expected ${batch.totalAmount} ${batch.currency}`);
      throw new Error('The amount paid does not match the batch total. Contact support with your batch reference.');
    }
    // Mark paid exactly once (transaction guards duplicate webhook + browser race).
    const mark = await ref.transaction((cur2) => {
      if (!cur2) return cur2;
      if (cur2.status === 'awaiting_payment' || cur2.status === 'payment_init_failed') return { ...cur2, status: 'paid', paidAt: now(), updatedAt: now(), paymentCoreStatus: ver.status || 'successful' };
      return;
    });
    if (mark.committed) {
      await db.ref(`paymentCoreCheckouts/${batch.txRef}`).update({ status: 'paid', paidAt: now(), updatedAt: now() });
      await auditBatch(batchId, 'payment_confirmed', batch.txRef);
      // Revenue record in the platform wallet (NGN only; best effort, never blocks the paid service).
      if (String(batch.currency).toUpperCase() === 'NGN') {
        try {
          const walletEngine = require('./walletEngine');
          await walletEngine.creditWallet({
            accountType: 'platform', ownerId: 'PLATFORM', amount: Number(batch.totalAmount),
            category: 'verification_revenue', description: `Bulk academic verification ${batchId} (${batch.count} records)`,
            reference: batch.txRef, actor: opts.actor || 'system', source: 'verification', currency: 'NGN',
          });
          await ref.update({ revenueRecorded: true });
        } catch (e) { await ref.update({ revenueRecorded: false, revenueError: String(e.message || e).slice(0, 200) }); }
      }
    }
  }
  return processPaidBatch(batchId);
}

async function confirmBulkBatch({ batchId, accessToken }) {
  await loadBatchForRequester(batchId, accessToken); // auth
  const r = await settleBatchPayment(batchId, { actor: 'requester' });
  return { success: true, ...r };
}

async function getBulkReport({ batchId, accessToken }) {
  const batch = await loadBatchForRequester(batchId, accessToken);
  const base = {
    success: true, batchId: batch.batchId, status: batch.status, count: batch.count,
    unitPrice: batch.unitPrice, totalAmount: batch.totalAmount, currency: batch.currency, submittedCount: batch.submittedCount || batch.count,
    txRef: batch.txRef, createdAt: batch.createdAt, paidAt: batch.paidAt || null, processedAt: batch.processedAt || null,
    paymentLink: batch.status === 'awaiting_payment' ? (batch.paymentLink || null) : null,
  };
  if (batch.status !== 'completed') return base;
  return { ...base, tally: batch.tally || {}, results: batch.results || [], billedCount: batch.billedCount != null ? batch.billedCount : batch.count, creditDue: batch.creditDue || 0, creditCount: batch.creditCount || 0 };
}

module.exports = {
  classify, parseIds, verifySingle, verifyResultId, verifyCertificateId,
  quoteBulk, createBulkBatch, confirmBulkBatch, getBulkReport, settleBatchPayment, processPaidBatch,
};
