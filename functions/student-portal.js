'use strict';

const { feeDue, classIdFor, dueStructure, termBreakdown } = require('./services/feeDue');
const { db } = require('./utils/firebase');
const { success, error, badRequest, cors } = require('./utils/responses');
const { createSession, verifySession } = require('./utils/auth');
const walletEngine = require('./services/walletEngine');
const billingService = require('./services/billing');
const shopService = require('./services/shop');
const paymentCoreAdapter = require('./services/paymentCoreAdapter');
const ledgerService = require('./services/ledger');
const walletPayments = require('./services/walletPayments');
const resultAccess = require('./services/resultAccess');
const pinsService = require('./services/pins');
const { verifyAgainstRecord, hashPassword } = require('./utils/passwords');
const { stripSecrets } = require('./utils/sanitize');
const scrubResult = r => (r && r.student ? { ...r, student: stripSecrets(r.student) } : r);
const { rateLimit } = require('./utils/rateLimit');
const studentsIdentity = require('./services/students');

// Public function — students authenticate with Student ID + password
// (not Firebase Auth / Bearer token like admins and teachers), so this
// does not go through api.js's verifyToken flow. Instead it uses the
// SAME session mechanism utils/auth.js already provides for everyone
// else: createSession() writes a random token to sessions/{token} with
// a 7-day expiresAt, verifySession() reads it back. No separate secret
// or signing scheme needed — this reuses what's already there.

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
    if (body.type === 'detect-school') {
      await rateLimit(event, 'student-detect', { max: 60, windowSec: 60 });
      return await handleDetectSchool(body);
    } else if (body.type === 'login') {
      const sid = String(body.studentId || '').trim().toUpperCase();
      await rateLimit(event, 'student-login-ip', { max: 30, windowSec: 600 });
      await rateLimit(event, 'student-login-id', { max: 8, windowSec: 600, extra: sid });
      return await handleLogin(body);
    } else if (body.type === 'apply-fee-pin') {
      return await handleApplyFeePin(body);
    } else if (body.type === 'cbt-list') {
      return await handleCbtList(body);
    } else if (body.type === 'cbt-start') {
      return await handleCbtStart(body);
    } else if (body.type === 'cbt-review') {
      return await handleCbtReview(body);
    } else if (body.type === 'cbt-save') {
      return await handleCbtSave(body);
    } else if (body.type === 'cbt-submit') {
      return await handleCbtSubmit(body);
    } else if (body.type === 'refresh-data') {
      return await handleRefreshData(body);
    } else if (body.type === 'list-transcripts') {
      return await handleListTranscripts(body);
    } else if (body.type === 'request-transcript') {
      await rateLimit(event, 'student-transcript-request', { max: 5, windowSec: 3600 });
      return await handleRequestTranscript(body);
    } else if (body.type === 'link-certificate') {
      await rateLimit(event, 'student-link-certificate', { max: 8, windowSec: 600 });
      return await handleLinkCertificate(body);
    } else if (body.type === 'get-fees') {
      return await handleGetFees(body);
    } else if (body.type === 'today-attendance') {
      return await handleTodayAttendance(body);
    } else if (body.type === 'notice-inbox') {
      return await handleStudentNoticeInbox(body);
    } else if (body.type === 'notice-open') {
      return await handleStudentNoticeReceipt(body, 'open');
    } else if (body.type === 'notice-ack') {
      return await handleStudentNoticeReceipt(body, 'ack');
    } else if (body.type === 'get-messages') {
      return await handleGetMessages(body);
    } else if (body.type === 'get-chat') {
      return await handleGetChat(body);
    } else if (body.type === 'send-message') {
      return await handleSendMessage(body);
    } else if (body.type === 'edit-message') {
      return await handleEditMessage(body);
    } else if (body.type === 'delete-message') {
      return await handleDeleteMessage(body);
    } else if (body.type === 'get-wallet') {
      return await handleGetWallet(body);
    } else if (body.type === 'get-ledger') {
      return await handleGetLedger(body);
    } else if (body.type === 'create-deposit') {
      return await handleCreateDeposit(body);
    } else if (body.type === 'resolve-deposit') {
      return await handleResolveDeposit(body);
    } else if (body.type === 'list-billings') {
      return await handleListBillings(body);
    } else if (body.type === 'pay-billing') {
      return await handlePayBilling(body);
    } else if (body.type === 'list-shop-products') {
      return await handleListShopProducts(body);
    } else if (body.type === 'shop-purchase') {
      return await handleShopPurchase(body);
    } else if (body.type === 'list-shop-orders') {
      return await handleListShopOrders(body);
    } else if (body.type === 'pay-school-fee') {
      return await handlePaySchoolFee(body);
    } else if (body.type === 'purchase-result') {
      return await handlePurchaseResult(body);
    } else if (body.type === 'create-result-checkout') {
      await rateLimit(event, 'student-result-checkout', { max: 10, windowSec: 600 });
      return await handleCreateResultCheckout(body);
    } else if (body.type === 'resolve-result-checkout') {
      return await handleResolveResultCheckout(body);
    } else if (body.type === 'eligible-results') {
      return await handleEligibleResults(body);
    } else if (body.type === 'outstanding-fee') {
      return await handleOutstandingFee(body);
    }
    return badRequest('Invalid request type');
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
    console.error('Student portal error:', err);
    return error(err.message || 'An error occurred. Please try again.', 400);
  }
};

// Resolve the authoritative current-session school-fee balance. A result is
// considered inaccessible while this balance is above zero. The fee structure
// supplies the total when a student fee record has not yet been initialized.
async function getCurrentFeeStatus(studentId, schoolId, context) {
  const sessionId = context?.sessionId;
  if (!sessionId) return { totalDue: 0, totalPaid: 0, balance: 0 };
  const [structSnap, feeSnap, enrollmentSnap] = await Promise.all([
    db.ref(`feeStructure/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentFees/${studentId}/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value')
  ]);
  const struct = structSnap.exists() ? (structSnap.val() || {}) : {};
  const fee = feeSnap.exists() ? (feeSnap.val() || {}) : {};
  const classId = enrollmentSnap.exists() ? enrollmentSnap.val()?.classId : null;
  const totalDue = feeDue(await dueStructure(db, schoolId, sessionId, struct), await classIdFor(db, studentId, { classId }), fee);
  const totalPaid = Number(fee.totalPaid || 0) || 0;
  return { totalDue, totalPaid, balance: Math.max(0, totalDue - totalPaid), sessionId };
}


// General certificates are linked to a student only when the issuer supplied
// that student's verified ID during publication. Return only certificates
// whose canonical record still says they are issued and linked to this student.
async function getStudentCertificates(studentId) {
  const linksSnap = await db.ref(`studentCertificates/${studentId}`).once('value');
  if (!linksSnap.exists()) return [];
  const ids = [];
  linksSnap.forEach(child => {
    const link = child.val() || {};
    if (link.status === 'issued' && link.certificateId) ids.push(String(link.certificateId));
  });
  const uniqueIds = [...new Set(ids)].slice(0, 200);
  const records = await Promise.all(uniqueIds.map(id => db.ref(`generalCertificates/${id}`).once('value')));
  return records.flatMap((snap, index) => {
    if (!snap.exists()) return [];
    const record = snap.val() || {};
    if (record.status !== 'issued' || record.recipientStudentId !== studentId || !record.certificate) return [];
    return [{
      certificateId: record.certificateId || uniqueIds[index],
      verificationCode: record.verificationCode || '',
      issuedAt: Number(record.issuedAt || 0),
      certificate: record.certificate
    }];
  }).sort((a, b) => b.issuedAt - a.issuedAt);
}

// ════ SCHOOL DETECT (read-only) ════
async function handleDetectSchool({ schoolId }) {
  const id = (schoolId || '').trim().toUpperCase();
  if (id.length < 8) return badRequest('Invalid school ID.');

  const snap = await db.ref(`schools/${id}`).once('value');
  if (!snap.exists()) return error('School not found.', 404, 'NOT_FOUND');
  const school = snap.val();
  if (school.status === 'suspended' || school.status === 'expired') {
    return error("This school's portal is currently unavailable.", 403, 'FORBIDDEN');
  }
  return success({ schoolId: id, school });
}

// ════ LOGIN ════
async function handleLogin({ schoolId, studentId, password }) {
  const schId = (schoolId || '').trim().toUpperCase();
  // Real studentIds look like "{SCHOOLID}-STD-{timestamp}" — trim only.
  const stuId = (studentId || '').trim();
  const pass = (password || '').trim();

  if (!schId) return badRequest('Enter and verify your School ID first.');
  if (!stuId || !pass) return badRequest('Enter Student ID and password.');

  const schoolSnap = await db.ref(`schools/${schId}`).once('value');
  if (!schoolSnap.exists()) return error('School not found.', 404, 'NOT_FOUND');
  const school = schoolSnap.val();
  if (school.status === 'suspended' || school.status === 'expired') {
    return error("This school's portal is currently unavailable.", 403, 'FORBIDDEN');
  }

  let identity;
  try { identity = await studentsIdentity.resolveStudentIdentity(stuId); }
  catch (_) { return error('Student ID not found.', 404, 'NOT_FOUND'); }
  const canonicalStudentId = identity.canonicalStudentId;
  const stu = identity.student || {};
  const currentStudentId = String(stu.currentStudentId || stu.studentId || canonicalStudentId).toUpperCase();

  const enrollSnap = await db.ref(`studentEnrollments/${canonicalStudentId}/${schId}`).once('value');
  if (!enrollSnap.exists() || enrollSnap.val().status !== 'active') {
    return error('You are not enrolled in this school, or your enrollment is inactive.', 403, 'FORBIDDEN');
  }
  const enrollment = enrollSnap.val();

  // Verify against passwordHash (scrypt). Legacy plain-text records are still
  // accepted once, then upgraded to a hash and the plain value is deleted.
  const check = await verifyAgainstRecord(pass, stu);
  if (!check.ok) {
    return error('Incorrect password. Contact your school admin.', 401, 'UNAUTHORIZED');
  }
  if (check.needsUpgrade) {
    try {
      await db.ref(`students/${canonicalStudentId}`).update({ passwordHash: await hashPassword(pass), password: null });
    } catch (e) { console.error('Password upgrade failed:', e.message); }
  }

  const keys = ['sessions', 'terms', 'classes', 'arms', 'subjects', 'teachers', 'bursars', 'gradingConfig', 'context', 'announcements', 'newsletters', 'awards'];
  const snaps = await Promise.all(keys.map(k => db.ref(`${k}/${schId}`).once('value')));
  const DATA = {};
  keys.forEach((k, i) => { DATA[k] = snaps[i].exists() ? snaps[i].val() : {}; });
  DATA.bursars = Object.fromEntries(Object.entries(DATA.bursars || {}).map(([id, v]) => [id, { id, fullName: v.fullName || v.name || id, status: v.status || 'active' }]));
  DATA.teachers = Object.fromEntries(Object.entries(DATA.teachers || {}).map(([id, v]) => [id, { id, fullName: v.fullName || v.name || id, status: v.status || 'active', assignedSubjects: v.assignedSubjects || [], classes: v.classes || [], formClasses: v.formClasses || [], classTeacherOf: v.classTeacherOf || null, signatureUrl: v.signatureUrl || null }]));

  // School-controlled PIN requirement: when OFF, published results are made available without a PIN.
  const freeStatus = await resultAccess.ensureFreeUnlocks(schId, canonicalStudentId).catch(e => { console.error('[free-unlock]', e.message); return { policies: { resultPinRequired: true, indebtedRestriction: true, transferDebtClearance: true } }; });
  const urSnap = await db.ref(`studentResults/${canonicalStudentId}`).once('value');
  let UNLOCKED_RESULTS = [];
  if (urSnap.exists()) {
    const tasks = [];
    urSnap.forEach(c => {
      const v = c.val();
      // Two shapes live under studentResults/{studentId}:
      //   1. School-issued (via student-result.js pin redemption):
      //      { schoolId: <real id>, resultKey, sessionId, termId, viewedAt }
      //      -> detail record lives at processedResults/{schoolId}/{resultKey}
      //   2. Manual upload (via publish-result.js):
      //      { schoolId: 'MANUAL', resultId, source:'manual_upload', ... }
      //      -> detail record lives at manualResults/{resultId}, and the
      //      write already includes the display fields directly, so no
      //      second read is needed.
      // Manual results show regardless of which real school the student
      // logs into — they aren't tied to any one school's data.
      if (v.schoolId === schId && v.resultKey) {
        tasks.push({ meta: v, kind: 'school' });
      } else if (v.schoolId === 'MANUAL' && v.source === 'manual_upload') {
        tasks.push({ meta: v, kind: 'manual' });
      }
    });
    const schoolTasks = tasks.filter(t => t.kind === 'school');
    const manualTasks = tasks.filter(t => t.kind === 'manual');

    const details = await Promise.all(schoolTasks.map(t => db.ref(`processedResults/${schId}/${t.meta.resultKey}`).once('value')));
    details.forEach((snap, i) => {
      if (!snap.exists()) return;
      const result = snap.val() || {};
      // Each published result retains the access rule captured at publication.
      // Never apply the current school-wide switch to historical terms.
      const requiresPin = resultAccess.requiresPinForResult(result, freeStatus.policies);
      if (requiresPin && !(result.access === 'pin' && Number(result.pinRedeemedAt || 0) > 0)) return;
      UNLOCKED_RESULTS.push(scrubResult({ ...result, key: schoolTasks[i].meta.resultKey, viewedAt: schoolTasks[i].meta.viewedAt }));
    });

    // manualResults/{resultId} has the full record (subjects, total, etc.);
    // studentResults/{studentId}/{key} only has a summary — fetch the full one.
    // Manual results use a different shape than school-issued ones
    // (subjects: array of {name,ca,exam,total,grade,remark} vs scoreDetails:
    // object keyed by subjectId; session/term/className as free text vs
    // sessionId/termId/classId as real lookup-table IDs). The frontend
    // renderer (student/index.html) expects scoreDetails + sessionId/termId/
    // classId everywhere, so normalize here rather than require frontend
    // changes. total/average/overallGrade/overallRemark/position are
    // already the same field names in both shapes.
    const manualDetails = await Promise.all(manualTasks.map(t => db.ref(`manualResults/${t.meta.resultId}`).once('value')));
    manualDetails.forEach((snap, i) => {
      if (snap.exists()) {
        const m = snap.val();
        const scoreDetails = {};
        (m.subjects || []).forEach((s, idx) => {
          // No real subjectId exists for manual entries — key by the
          // subject name itself so DATA.subjects[sid]?.name falls back
          // to sid (the name) when not found, which is exactly the name.
          scoreDetails[s.name || `subject_${idx}`] = { ca: s.ca, exam: s.exam, total: s.total, grade: s.grade, remark: s.remark };
        });
        UNLOCKED_RESULTS.push({
          ...stripSecrets(m),
          key: manualTasks[i].meta.resultId,
          viewedAt: manualTasks[i].meta.viewedAt,
          isManual: true,
          scoreDetails,
          // No real session/term/class IDs exist for a manual entry — use
          // the free-text values as pseudo-IDs so DATA.sessions[sessionId]?.name
          // etc. fall back to showing the raw text (see clsl()/stl() helpers).
          // KNOWN LIMITATION: stl()/clsl() in student/index.html look up
          // DATA.sessions[r.sessionId]?.name — since DATA.sessions is keyed
          // by real session IDs, not free text like "2025/2026", this will
          // miss and fall back to "—" instead of showing the actual session/
          // term/class text the manual-upload form collected. Fixing that
          // requires a frontend change (falling back to the raw sessionId/
          // termId/classId string when the lookup misses) — flagging rather
          // than making that change since it's outside backend/data scope.
          sessionId: m.session,
          termId: m.term,
          classId: m.className
        });
      }
    });

    UNLOCKED_RESULTS.sort((a, b) => (b.processedAt || b.publishedAt || 0) - (a.processedAt || a.publishedAt || 0));
  }

  // Include no-PIN publications even when the student has never redeemed a PIN
  // and therefore has no studentResults node.
  const alreadyListed = new Set(UNLOCKED_RESULTS.filter(r => !r.isManual).map(r => String(r.key)));
  const freeKeys = [...new Set(freeStatus.freeResultKeys || [])].filter(key => !alreadyListed.has(String(key)));
  const freeDetails = await Promise.all(freeKeys.map(key => db.ref(`processedResults/${schId}/${key}`).once('value')));
  freeDetails.forEach((snap, i) => {
    if (snap.exists()) UNLOCKED_RESULTS.push(scrubResult({ ...snap.val(), key: freeKeys[i] }));
  });
  UNLOCKED_RESULTS.sort((a, b) => (b.processedAt || b.publishedAt || 0) - (a.processedAt || a.publishedAt || 0));

  // TERM_RECORDS only applies to school-issued results — manual uploads have
  // no termRecords/{schoolId}/... entry since there's no real school/teacher
  // behind them (teacherRemark, if any, is already inline on the manual record).
  const TERM_RECORDS = {};
  await Promise.all(UNLOCKED_RESULTS.filter(r => !r.isManual).map(async r => {
    const trSnap = await db.ref(`termRecords/${schId}/${stuId}/${r.sessionId}/${r.termId}`).once('value');
    if (trSnap.exists()) TERM_RECORDS[`${r.sessionId}_${r.termId}`] = trSnap.val();
  }));

  // context/{schoolId} is a flat object (confirmed via services/academic.js
  // setContext + services/teacher.js reads). Kept defensive against a
  // legacy double-keyed shape just in case, same as before.
  const ctx = (DATA.context && DATA.context.sessionId)
    ? DATA.context
    : (DATA.context ? (DATA.context[schId] || Object.values(DATA.context)[0] || null) : null);
  let FEES = {};
  let RESULT_ACCESS_BLOCKED = false;
  if (ctx) {
    FEES = await getCurrentFeeStatus(canonicalStudentId, schId, ctx);
    RESULT_ACCESS_BLOCKED = FEES.balance > 0 && !!freeStatus.policies.indebtedRestriction;
    // Existing unlocked results remain available. Indebtedness is enforced
    // when a student attempts to unlock a new result (PIN redemption), not
    // when the portal loads results that were already unlocked.
  }

  // Real session mechanism from utils/auth.js — random token written to
  // sessions/{token}, 7-day expiry, verifySession() reads it back.
  const STUDENT_CERTIFICATES = await getStudentCertificates(canonicalStudentId);
  const transcriptLinksSnap = await db.ref(`studentTranscripts/${canonicalStudentId}`).once('value');
  const transcriptLinks = transcriptLinksSnap.exists() ? Object.values(transcriptLinksSnap.val() || {}).filter(x=>x.status==='issued' && x.schoolId===schId) : [];
  const transcriptSnaps = await Promise.all(transcriptLinks.map(x=>db.ref(`academicTranscripts/${x.transcriptId}`).once('value')));
  const STUDENT_TRANSCRIPTS = await require('./services/transcripts').enrichMany(transcriptSnaps.filter(x=>x.exists()).map(x=>x.val()).filter(x=>x.status==='issued' && x.schoolId===schId).sort((a,b)=>(b.issuedAt||0)-(a.issuedAt||0)));

  const { sessionToken } = await createSession({ kind: 'student', schoolId: schId, studentId: canonicalStudentId });

  return success({
    token: sessionToken,
    school,
    student: { ...stripSecrets(stu), studentId: currentStudentId, canonicalStudentId, _enrollment: enrollment },
    studentId: currentStudentId,
    canonicalStudentId,
    DATA,
    UNLOCKED_RESULTS,
    STUDENT_CERTIFICATES,
    STUDENT_TRANSCRIPTS,
    TERM_RECORDS,
    FEES,
    resultAccessBlocked: RESULT_ACCESS_BLOCKED,
    policies: { resultPinRequired: !!freeStatus.policies.resultPinRequired, indebtedRestriction: !!freeStatus.policies.indebtedRestriction },
    resultAccessMessage: RESULT_ACCESS_BLOCKED
      ? `INDEBTED: You are indebted to the school. Please clear your outstanding school fee of ₦${FEES.balance.toLocaleString('en-NG', { maximumFractionDigits: 2 })} before unlocking a new result.`
      : ''
  });
}

// Students share the sessions/{token} table with everyone else, so this
// checks kind === 'student' to make sure an admin/teacher session token
// (if one ever leaked into a student-facing request) can't be used here.
async function requireStudentSession(token) {
  const session = await verifySession(token);
  if (!session || session.kind !== 'student') {
    const err = new Error('Your session has expired. Please sign in again.');
    err.code = 'auth/expired';
    throw err;
  }
  return session;
}


const cbtService = require('./services/examinations');
async function getCbtStudentContext(token) {
  const session = await requireStudentSession(token);
  const enrollmentSnap = await db.ref(`studentEnrollments/${session.studentId}/${session.schoolId}`).once('value');
  if (!enrollmentSnap.exists() || enrollmentSnap.val().status !== 'active') throw new Error('Active school enrollment required.');
  return { session, enrollment: enrollmentSnap.val() };
}
async function handleCbtList(body) {
  const { session, enrollment } = await getCbtStudentContext(body.token || body.sessionToken);
  const examinations = await cbtService.listStudentCbts(session.schoolId, session.studentId, enrollment.classId);
  return success({ examinations });
}
async function handleCbtReview(body) {
  const { session, enrollment } = await getCbtStudentContext(body.token || body.sessionToken);
  const result = await cbtService.getStudentCbtReview(session.schoolId, session.studentId, enrollment.classId, body.examId);
  return success(result);
}
async function handleCbtStart(body) {
  const { session, enrollment } = await getCbtStudentContext(body.token || body.sessionToken);
  const result = await cbtService.startStudentCbt(session.schoolId, session.studentId, enrollment.classId, body.examId);
  return success(result);
}
async function handleCbtSave(body) {
  const { session } = await getCbtStudentContext(body.token || body.sessionToken);
  const result = await cbtService.saveStudentCbtAnswers(session.schoolId, session.studentId, body.examId, body.answers || {});
  return success(result);
}
async function handleCbtSubmit(body) {
  const { session } = await getCbtStudentContext(body.token || body.sessionToken);
  const result = await cbtService.submitStudentCbt(session.schoolId, session.studentId, body.examId, body.answers || {});
  return success(result);
}

// ════ LIVE PORTAL SNAPSHOT ════
// Re-reads all school/student data needed by the portal without requiring the
// student to log in again. This is used by the background live-sync loop.
async function handleRefreshData({ token }) {
  let session;
  try { session = await requireStudentSession(token); }
  catch (err) { return error(err.message, 401, 'UNAUTHORIZED'); }

  const { schoolId: schId, studentId: stuId } = session;
  const [schoolSnap, stuSnap, enrollSnap] = await Promise.all([
    db.ref(`schools/${schId}`).once('value'),
    db.ref(`students/${stuId}`).once('value'),
    db.ref(`studentEnrollments/${stuId}/${schId}`).once('value')
  ]);
  if(!schoolSnap.exists() || !stuSnap.exists() || !enrollSnap.exists() || enrollSnap.val().status !== 'active') {
    return error('Your student enrollment is no longer active.', 403, 'FORBIDDEN');
  }

  const school = schoolSnap.val();
  const enrollment = enrollSnap.val();
  // Rarely-changing school lists come from the shared backend cache.
  const cached = await require('./utils/cache').reference(schId, async () => {
    const keys = ['sessions','terms','classes','arms','subjects','teachers','bursars','gradingConfig','announcements','newsletters','awards'];
    const snaps = await Promise.all(keys.map(k=>db.ref(`${k}/${schId}`).once('value')));
    const DATA={};
    keys.forEach((k,i)=>{DATA[k]=snaps[i].exists()?snaps[i].val():{};});
    DATA.bursars = Object.fromEntries(Object.entries(DATA.bursars || {}).map(([id, v]) => [id, { id, fullName: v.fullName || v.name || id, status: v.status || 'active' }]));
    DATA.teachers = Object.fromEntries(Object.entries(DATA.teachers || {}).map(([id, v]) => [id, { id, fullName: v.fullName || v.name || id, status: v.status || 'active', assignedSubjects: v.assignedSubjects || [], classes: v.classes || [], formClasses: v.formClasses || [], classTeacherOf: v.classTeacherOf || null, signatureUrl: v.signatureUrl || null }]));
    return DATA;
  });
  const DATA = { ...cached };
  // Context decides the current term and fees, so it is always read fresh.
  const contextSnap = await db.ref(`context/${schId}`).once('value');
  DATA.context = contextSnap.exists() ? contextSnap.val() : {};

  // School-controlled PIN requirement: when OFF, published results are made available without a PIN.
  const freeStatus = await resultAccess.ensureFreeUnlocks(schId, stuId).catch(e => { console.error('[free-unlock]', e.message); return { policies: { resultPinRequired: true, indebtedRestriction: true, transferDebtClearance: true } }; });
  const urSnap = await db.ref(`studentResults/${stuId}`).once('value');
  const UNLOCKED_RESULTS=[];
  if(urSnap.exists()){
    const tasks=[];
    urSnap.forEach(c=>{
      const v=c.val()||{};
      if(v.schoolId===schId&&v.resultKey)tasks.push({meta:v,kind:'school'});
      else if(v.schoolId==='MANUAL'&&v.source==='manual_upload')tasks.push({meta:v,kind:'manual'});
    });
    const schoolTasks=tasks.filter(t=>t.kind==='school');
    const manualTasks=tasks.filter(t=>t.kind==='manual');
    const details=await Promise.all(schoolTasks.map(t=>db.ref(`processedResults/${schId}/${t.meta.resultKey}`).once('value')));
    details.forEach((snap,i)=>{
      if(!snap.exists())return;
      const result=snap.val()||{};
      const requiresPin=resultAccess.requiresPinForResult(result,freeStatus.policies);
       if(requiresPin&&!(result.access==='pin'&&Number(result.pinRedeemedAt||0)>0))return;
      UNLOCKED_RESULTS.push(scrubResult({...result,key:schoolTasks[i].meta.resultKey,viewedAt:schoolTasks[i].meta.viewedAt}));
    });
    const manualDetails=await Promise.all(manualTasks.map(t=>db.ref(`manualResults/${t.meta.resultId}`).once('value')));
    manualDetails.forEach((snap,i)=>{
      if(!snap.exists())return;
      const m=snap.val();const scoreDetails={};
      (m.subjects||[]).forEach((sub,idx)=>{scoreDetails[sub.name||`subject_${idx}`]={ca:sub.ca,exam:sub.exam,total:sub.total,grade:sub.grade,remark:sub.remark};});
      UNLOCKED_RESULTS.push({...stripSecrets(m),key:manualTasks[i].meta.resultId,viewedAt:manualTasks[i].meta.viewedAt,isManual:true,scoreDetails,sessionId:m.session,termId:m.term,classId:m.className});
    });
    UNLOCKED_RESULTS.sort((a,b)=>(b.processedAt||b.publishedAt||0)-(a.processedAt||a.publishedAt||0));
  }

  // Add no-PIN publications directly from their immutable publication policy,
  // including when no studentResults unlock node exists yet.
  const listedKeys=new Set(UNLOCKED_RESULTS.filter(r=>!r.isManual).map(r=>String(r.key)));
  const freeKeys=[...new Set(freeStatus.freeResultKeys||[])].filter(key=>!listedKeys.has(String(key)));
  const freeSnaps=await Promise.all(freeKeys.map(key=>db.ref(`processedResults/${schId}/${key}`).once('value')));
  freeSnaps.forEach((snap,i)=>{if(snap.exists())UNLOCKED_RESULTS.push(scrubResult({...snap.val(),key:freeKeys[i]}));});
  UNLOCKED_RESULTS.sort((a,b)=>(b.processedAt||b.publishedAt||0)-(a.processedAt||a.publishedAt||0));

  const TERM_RECORDS={};
  await Promise.all(UNLOCKED_RESULTS.filter(r=>!r.isManual).map(async r=>{
    const snap=await db.ref(`termRecords/${schId}/${stuId}/${r.sessionId}/${r.termId}`).once('value');
    if(snap.exists())TERM_RECORDS[`${r.sessionId}_${r.termId}`]=snap.val();
  }));

  const ctx=(DATA.context&&DATA.context.sessionId)?DATA.context:(DATA.context?(DATA.context[schId]||Object.values(DATA.context)[0]||null):null);
  let FEES={};
  let resultAccessBlocked=false;
  if(ctx?.sessionId){
    FEES=await getCurrentFeeStatus(stuId,schId,ctx);
    resultAccessBlocked=FEES.balance>0 && !!freeStatus.policies.indebtedRestriction;
    // Keep previously unlocked results visible while indebted. The PIN
    // redemption service remains responsible for blocking new unlocks.
  }

  const STUDENT_CERTIFICATES = await getStudentCertificates(stuId);
  const transcriptLinksSnap = await db.ref(`studentTranscripts/${stuId}`).once('value');
  const transcriptLinks = transcriptLinksSnap.exists() ? Object.values(transcriptLinksSnap.val() || {}).filter(x=>x.status==='issued' && x.schoolId===schId) : [];
  const transcriptSnaps = await Promise.all(transcriptLinks.map(x=>db.ref(`academicTranscripts/${x.transcriptId}`).once('value')));
  const STUDENT_TRANSCRIPTS = await require('./services/transcripts').enrichMany(transcriptSnaps.filter(x=>x.exists()).map(x=>x.val()).filter(x=>x.status==='issued' && x.schoolId===schId).sort((a,b)=>(b.issuedAt||0)-(a.issuedAt||0)));

  return success({
    school,
    student:{...stripSecrets(stuSnap.val()),_enrollment:enrollment},
    studentId:stuId,
    DATA,
    UNLOCKED_RESULTS,
    STUDENT_CERTIFICATES,
    STUDENT_TRANSCRIPTS,
    TERM_RECORDS,
    FEES,
    resultAccessBlocked,
    policies: { resultPinRequired: !!freeStatus.policies.resultPinRequired, indebtedRestriction: !!freeStatus.policies.indebtedRestriction },
    resultAccessMessage: resultAccessBlocked
      ? `INDEBTED: You are indebted to the school. Please clear your outstanding school fee of ₦${FEES.balance.toLocaleString('en-NG', { maximumFractionDigits: 2 })} before unlocking a new result.`
      : ''
  });
}

// Students can later claim a standalone general certificate using both
// its public Certificate ID and private verification code. The recipient
// name must match the authenticated student record, and a certificate can
// be linked to only one student identity.
async function handleListTranscripts({ token }) {
  const session = await requireStudentSession(token);
  const linksSnap = await db.ref(`studentTranscripts/${session.studentId}`).once('value');
  const links = linksSnap.exists() ? Object.values(linksSnap.val()||{}).filter(x=>x.status==='issued' && x.schoolId===session.schoolId) : [];
  const snaps = await Promise.all(links.map(x=>db.ref(`academicTranscripts/${x.transcriptId}`).once('value')));
  const requestsSnap=await db.ref(`transcriptRequests/${session.schoolId}`).once('value');
  const requests=requestsSnap.exists()?Object.values(requestsSnap.val()||{}).filter(x=>x.studentId===session.studentId).sort((a,b)=>(b.requestedAt||0)-(a.requestedAt||0)):[];
  return success({ transcripts: await require('./services/transcripts').enrichMany(snaps.filter(x=>x.exists()).map(x=>x.val()).filter(x=>x.status==='issued' && x.schoolId===session.schoolId)), requests });
}

async function handleRequestTranscript({token,purpose,destination,notes}) {
  const session=await requireStudentSession(token);
  const transcripts=require('./services/transcripts');
  const result=await transcripts.createRequest(session,{purpose,destination,notes});
  return success(result);
}

async function handleLinkCertificate({ token, certificateId, verificationCode }) {
  let session;
  try { session = await requireStudentSession(token); }
  catch (err) { return error(err.message, 401, 'UNAUTHORIZED'); }
  const id = String(certificateId || '').trim().toUpperCase();
  const code = String(verificationCode || '').trim().toUpperCase();
  if (!id || !code) return badRequest('Enter both the Certificate ID and verification code.');

  const [certificateSnap, studentSnap] = await Promise.all([
    db.ref(`generalCertificates/${id}`).once('value'),
    db.ref(`students/${session.studentId}`).once('value')
  ]);
  if (!certificateSnap.exists()) return error('Certificate not found.', 404, 'NOT_FOUND');
  if (!studentSnap.exists()) return error('Student record not found.', 404, 'STUDENT_NOT_FOUND');
  const record = certificateSnap.val() || {};
  if (record.status !== 'issued' || record.type !== 'general_certificate') return error('This certificate is not currently valid.', 400, 'INVALID_CERTIFICATE');
  if (String(record.verificationCode || '').toUpperCase() !== code) return error('The verification code does not match this certificate.', 403, 'INVALID_VERIFICATION_CODE');
  const student = studentSnap.val() || {};
  const studentName = String(student.name || student.fullName || student.studentName || [student.firstName, student.lastName].filter(Boolean).join(' ') || '').trim();
  const recipientName = String(record.certificate?.recipient || '').trim();
  const normalizeName = value => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!studentName || normalizeName(studentName) !== normalizeName(recipientName)) return error('The certificate recipient name does not match your student profile. Contact the issuer if the certificate name is incorrect.', 403, 'RECIPIENT_MISMATCH');
  if (record.recipientStudentId && record.recipientStudentId !== session.studentId) return error('This certificate is already linked to another student identity.', 409, 'ALREADY_LINKED');

  const now = Date.now();
  const linkRef = db.ref(`certificateStudentLinks/${id}`);
  const priorLinkSnap = await linkRef.once('value');
  const hadPriorLink = priorLinkSnap.exists();
  const claim = await linkRef.transaction(current => {
    if (!current) return { studentId: session.studentId, linkedAt: now, method: 'student_claim' };
    if (current.studentId === session.studentId) return current;
    return;
  });
  if (!claim.committed) return error('This certificate has already been linked to another student identity.', 409, 'ALREADY_LINKED');
  try {
    const updates = {};
    updates[`generalCertificates/${id}/recipientStudentId`] = session.studentId;
    updates[`generalCertificates/${id}/linkedToStudentAt`] = Number(claim.snapshot.val()?.linkedAt || now);
    updates[`studentCertificates/${session.studentId}/${id}`] = {
      certificateId: id, verificationCode: code, recipientStudentId: session.studentId,
      status: 'issued', issuedAt: Number(record.issuedAt || now),
      issuer: record.certificate?.issuer || '', heading: record.certificate?.heading || '',
      programme: record.certificate?.programme || ''
    };
    await db.ref().update(updates);
  } catch (err) {
    if (!hadPriorLink) {
      await linkRef.transaction(current => current?.studentId === session.studentId ? null : current).catch(() => {});
    }
    throw err;
  }
  return success({ linked: true, certificateId: id });
}

// ════ APPLY FEE PIN ════
async function handleApplyFeePin({ token, pin }) {
  let session;
  try {
    session = await requireStudentSession(token);
  } catch (err) {
    return error(err.message, 401, 'UNAUTHORIZED');
  }
  const { schoolId, studentId } = session;
  try {
    const result = await pinsService.redeemFeePin({
      schoolId,
      studentId,
      pinCode: pin,
      method: 'pin',
    });
    return success(result);
  } catch (err) {
    return error(err.message || 'Pin redemption failed.', 400);
  }
}

// ════ GET FEES ════
async function handleGetFees({ token }) {
  let session;
  try {
    session = await requireStudentSession(token);
  } catch (err) {
    return error(err.message, 401, 'UNAUTHORIZED');
  }
  const { schoolId, studentId } = session;

  const ctxSnap = await db.ref(`context/${schoolId}`).once('value');
  const ctx = ctxSnap.exists() ? ctxSnap.val() : null;
  if (!ctx || !ctx.sessionId) return error('No active session set by your school.', 404, 'NOT_FOUND');

  const [structSnap, feeSnap] = await Promise.all([
    db.ref(`feeStructure/${schoolId}/${ctx.sessionId}`).once('value'),
    db.ref(`studentFees/${studentId}/${schoolId}/${ctx.sessionId}`).once('value')
  ]);

  const struct = structSnap.exists() ? structSnap.val() : null;
  const record = feeSnap.exists() ? feeSnap.val() : {};
  const enrollSnap = await db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value');
  const classId = await classIdFor(db, studentId, enrollSnap.val());
  const dueNow = await dueStructure(db, schoolId, ctx.sessionId, struct);
  const totalDue = feeDue(dueNow, classId, record);
  const totalPaid = Number(record.totalPaid) || 0;
  return success({
    // totalAmount is this student's own fee, so every screen shows the same figure.
    struct: struct ? { ...struct, totalAmount: totalDue } : null,
    feeData: { ...record, totalDue, totalPaid, balance: Math.max(0, totalDue - totalPaid), terms: termBreakdown(dueNow, classId, totalPaid) }
  });
}

// ════ TODAY'S ATTENDANCE ════
// New shape: dailyAttendance/{schoolId}/{classId}/{date}/{session}/{studentId}
// session = morning | afternoon | evening
// Display rule:
//   – only one session marked  → treat as general "Daily attendance marked"
//   – two or three sessions    → show each session (Morning / Afternoon / Evening)
async function handleTodayAttendance({ token, classId }) {
  let session;
  try {
    session = await requireStudentSession(token);
  } catch (err) {
    return error(err.message, 401, 'UNAUTHORIZED');
  }
  const { schoolId, studentId } = session;

  if (!classId) return badRequest('Class not assigned.');

  const todayKey = new Date().toISOString().split('T')[0];
  const SESSION_ORDER = ['morning', 'afternoon', 'evening'];
  const SESSION_LABELS = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening' };

  const attSnap = await db.ref(`dailyAttendance/${schoolId}/${classId}/${todayKey}`).once('value');
  if (!attSnap.exists()) {
    return error('No attendance has been marked today yet. Check back later.', 404, 'NOT_FOUND');
  }

  const sessionRecords = [];
  let presentCount = 0;

  for (const sess of SESSION_ORDER) {
    const sessNode = attSnap.child(sess);
    if (!sessNode.exists()) continue;
    const myRecord = sessNode.child(studentId);
    if (!myRecord.exists()) continue;

    const v = myRecord.val();
    const st = (v.status || '').toLowerCase();
    if (st === 'present' || st === 'late') presentCount++;

    sessionRecords.push({
      session: sess,
      sessionLabel: SESSION_LABELS[sess] || sess,
      teacherName: v.markedByName || 'Teacher',
      marked: true,
      status: st,
      time: v.markedAt
        ? new Date(v.markedAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' })
        : null
    });
  }

  if (sessionRecords.length === 0) {
    return error('No attendance has been marked for you today yet. Check back later.', 404, 'NOT_FOUND');
  }

  const displayMode = sessionRecords.length === 1 ? 'general' : 'sessions';
  const generalLabel = displayMode === 'general' ? 'Daily attendance marked' : null;

  return success({
    records: sessionRecords,
    presentCount,
    totalCount: sessionRecords.length,
    displayMode,
    generalLabel,
    date: todayKey
  });
}


async function handleStudentNoticeInbox({ token }) {
  const session = await requireStudentSession(token);
  const enrollment = await db.ref(`studentEnrollments/${session.studentId}/${session.schoolId}`).once('value');
  if (!enrollment.exists() || String(enrollment.val()?.status || 'active').toLowerCase() !== 'active') return error('Active school enrollment required.', 403, 'FORBIDDEN');
  const notices = require('./services/schoolNotices');
  const result = await notices.inbox({ id: session.schoolId }, { officeType: 'student', studentId: session.studentId, id: session.studentId });
  return success(result);
}

async function handleStudentNoticeReceipt({ token, noticeId }, action) {
  const session = await requireStudentSession(token);
  const enrollment = await db.ref(`studentEnrollments/${session.studentId}/${session.schoolId}`).once('value');
  if (!enrollment.exists() || String(enrollment.val()?.status || 'active').toLowerCase() !== 'active') return error('Active school enrollment required.', 403, 'FORBIDDEN');
  const notices = require('./services/schoolNotices');
  const actor = { officeType: 'student', studentId: session.studentId, id: session.studentId };
  if (action === 'ack') await notices.acknowledge({ id: session.schoolId }, actor, { id: noticeId });
  else await notices.open({ id: session.schoolId }, actor, { id: noticeId });
  return success({ updated: true });
}

// ════ MESSAGES ════
// messages/{schoolId}/{chatId}/{messageId} — same path the school-admin
// and teacher portals already write to (functions/services/teacher.js).
// The frontend previously used the Firebase client SDK's onValue() for
// real-time updates; Netlify Functions can't push, so the frontend now
// polls these on an interval instead. See student/index.html comments.

// ════ LIST CHATS (chat list + unread counts) ════
async function handleGetMessages({ token }) {
  let session;
  try {
    session = await requireStudentSession(token);
  } catch (err) {
    return error(err.message, 401, 'UNAUTHORIZED');
  }
  const { schoolId, studentId } = session;

  const snap = await db.ref(`messages/${schoolId}`).once('value');
  const allMsgs = snap.exists() ? snap.val() : {};
  const messages = {};
  Object.entries(allMsgs || {}).forEach(([chatId, thread]) => {
    const isOwnConversation = chatId.split('_').includes(studentId);
    const isStudentBroadcast = chatId === 'BROADCAST_ALL' || chatId === 'BROADCAST_STUDENTS';
    if (isOwnConversation || isStudentBroadcast) messages[chatId] = thread;
  });

  return success({ messages });
}

// ════ OPEN A CHAT (full thread; also marks the other party's messages read) ════
async function handleGetChat({ token, chatId }) {
  let session;
  try {
    session = await requireStudentSession(token);
  } catch (err) {
    return error(err.message, 401, 'UNAUTHORIZED');
  }
  const { schoolId, studentId } = session;

  if (!chatId) return badRequest('Missing chat.');
  // A student may only open a chat that is theirs (their studentId must
  // appear in the chatId, e.g. "{studentId}_ADM") or a school broadcast.
  const isOwnConversation = chatId.split('_').includes(studentId);
  const isStudentBroadcast = chatId === 'BROADCAST_ALL' || chatId === 'BROADCAST_STUDENTS';
  if (!isOwnConversation && !isStudentBroadcast) {
    return error('You do not have access to this conversation.', 403, 'FORBIDDEN');
  }

  const snap = await db.ref(`messages/${schoolId}/${chatId}`).once('value');
  if (!snap.exists()) return success({ messages: [] });

  const messages = [];
  const updates = {};
  snap.forEach(c => {
    const v = c.val();
    messages.push({ key: c.key, ...v });
    if (!v.read && v.senderId !== studentId) {
      updates[`messages/${schoolId}/${chatId}/${c.key}/read`] = true;
    }
  });
  if (Object.keys(updates).length) await db.ref().update(updates);

  return success({ messages });
}

// ════ SEND A MESSAGE ════
async function handleSendMessage({ token, chatId, text }) {
  let session;
  try {
    session = await requireStudentSession(token);
  } catch (err) {
    return error(err.message, 401, 'UNAUTHORIZED');
  }
  const { schoolId, studentId } = session;

  if (!chatId) return badRequest('Missing chat.');
  if (!chatId.includes(studentId)) {
    return error('You do not have access to this conversation.', 403, 'FORBIDDEN');
  }
  const body = (text || '').trim();
  if (!body) return badRequest('Message cannot be empty.');
  if (body.length > 5000) return badRequest('Message is too long.');

  const stuSnap = await db.ref(`students/${studentId}`).once('value');
  const senderName = stuSnap.exists() ? (stuSnap.val().name || 'Student') : 'Student';

  const message = {
    text: body,
    senderId: studentId,
    senderName,
    senderRole: 'student',
    timestamp: Date.now(),
    read: false
  };
  await db.ref(`messages/${schoolId}/${chatId}`).push(message);

  return success({ sent: true });
}


async function handleEditMessage({ token, chatId, messageId, text }) {
  let session;
  try { session = await requireStudentSession(token); }
  catch (err) { return error(err.message, 401, 'UNAUTHORIZED'); }
  const { schoolId, studentId } = session;
  if (!chatId || !messageId || !chatId.split('_').includes(studentId) || chatId.startsWith('BROADCAST'))
    return error('You do not have access to this message.', 403, 'FORBIDDEN');
  const clean = String(text || '').trim();
  if (!clean) return badRequest('Message cannot be empty.');
  if (clean.length > 5000) return badRequest('Message is too long.');
  const ref = db.ref(`messages/${schoolId}/${chatId}/${messageId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) return error('Message not found.', 404, 'NOT_FOUND');
  if (String(snap.val().senderId) !== String(studentId)) return error('You can only edit your own messages.', 403, 'FORBIDDEN');
  await ref.update({ text: clean, editedAt: Date.now() });
  return success({ updated: true });
}

async function handleDeleteMessage({ token, chatId, messageId }) {
  let session;
  try { session = await requireStudentSession(token); }
  catch (err) { return error(err.message, 401, 'UNAUTHORIZED'); }
  const { schoolId, studentId } = session;
  if (!chatId || !messageId || !chatId.split('_').includes(studentId) || chatId.startsWith('BROADCAST'))
    return error('You do not have access to this message.', 403, 'FORBIDDEN');
  const ref = db.ref(`messages/${schoolId}/${chatId}/${messageId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) return error('Message not found.', 404, 'NOT_FOUND');
  if (String(snap.val().senderId) !== String(studentId)) return error('You can only delete your own messages.', 403, 'FORBIDDEN');
  await ref.remove();
  return success({ deleted: true });
}

// ── Phase 4 / 5 — Wallet, billing, shop (uses existing requireStudentSession(token)) ──

async function handleGetWallet(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const wallet = await walletEngine.getWalletBalance('student', session.studentId);
  return success({ wallet });
}

async function handleGetLedger(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const entries = await ledgerService.getEntriesForOwner('student', session.studentId, body.limit || 50);
  return success({ entries });
}

async function handleCreateDeposit(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const result = await paymentCoreAdapter.createDeposit({
    accountType: 'student',
    ownerId: session.studentId,
    amount: body.amount,
    customerEmail: body.customerEmail || `${session.studentId}@student.local`,
    customerName: body.customerName || '',
    customerPhone: body.customerPhone || '',
    currency: body.currency || 'NGN',
    redirectUrl: body.redirectUrl || '',
    actor: session.studentId,
  });
  return success(result);
}

async function handleResolveDeposit(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const result = await paymentCoreAdapter.resolvePayment(body.txRef || body.tx_ref, {
    actor: session.studentId,
  });
  return success(result);
}

async function handleListBillings(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const schoolId = body.schoolId || session.schoolId;
  const result = await billingService.listStudentBillings(session.studentId, schoolId);
  return success(result);
}

async function handlePayBilling(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const schoolId = body.schoolId || session.schoolId;
  if (!schoolId || !body.billingId) throw new Error('schoolId and billingId required.');
  const result = await billingService.payBillingFromWallet({
    studentId: session.studentId,
    schoolId,
    billingId: body.billingId,
    amount: body.amount,
    actor: session.studentId,
    idempotencyKey: body.idempotencyKey || body.clientRequestId || null,
  });
  return success(result);
}

async function handleListShopProducts(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const schoolId = body.schoolId || session.schoolId;
  if (!schoolId) throw new Error('schoolId required.');
  const result = await shopService.listProducts({ id: schoolId }, { activeOnly: true });
  return success(result);
}

async function handleShopPurchase(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const schoolId = body.schoolId || session.schoolId;
  if (!schoolId) throw new Error('schoolId required.');
  const result = await shopService.createOrderFromWallet({
    schoolId,
    studentId: session.studentId,
    items: body.items || [],
    actor: session.studentId,
  });
  return success(result);
}

async function handleListShopOrders(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const result = await shopService.listStudentOrders(session.studentId);
  return success(result);
}

async function handlePaySchoolFee(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const schoolId = body.schoolId || session.schoolId;
  const result = await walletPayments.paySchoolFeeFromWallet({
    schoolId,
    studentId: session.studentId,
    amount: body.amount,
    actor: session.studentId,
    idempotencyKey: body.idempotencyKey || body.clientRequestId || null,
  });
  return success(result);
}

async function handlePurchaseResult(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const schoolId = body.schoolId || session.schoolId;
  const result = await walletPayments.purchaseResultAccessFromWallet({
    schoolId,
    studentId: session.studentId,
    sessionId: body.sessionId,
    termId: body.termId,
    actor: session.studentId,
    idempotencyKey: body.idempotencyKey || body.clientRequestId || null,
  });
  return success(result);
}

// Pay for a result PIN directly through PaymentCore (no wallet top-up first).
async function handleCreateResultCheckout(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const out = await require('./services/resultPinCheckout').createCheckout({
    schoolId: body.schoolId || session.schoolId, studentId: session.studentId,
    sessionId: body.sessionId, termId: body.termId, resultKey: body.resultKey,
    email: body.customerEmail || body.email, name: body.customerName,
    returnUrl: body.returnUrl, source: 'student_portal',
  });
  return success(out);
}

async function handleResolveResultCheckout(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const out = await require('./services/resultPinCheckout').resolveForStudent({
    txRef: body.txRef || body.tx_ref, schoolId: body.schoolId || session.schoolId, studentId: session.studentId,
  });
  return success(out);
}

async function handleEligibleResults(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const schoolId = body.schoolId || session.schoolId;
  const result = await walletPayments.listEligibleResults({
    schoolId,
    studentId: session.studentId,
  });
  return success({ ...result, resultPinRequired: !!(result.results || []).length });
}

async function handleOutstandingFee(body) {
  const session = await requireStudentSession(body.token || body.sessionToken);
  const schoolId = body.schoolId || session.schoolId;
  const result = await walletPayments.getOutstandingFee({
    schoolId,
    studentId: session.studentId,
  });
  return success(result);
}
