'use strict';

/**
 * Bursar (Bursary) Service
 * ────────────────────────────────────────────────────────────────
 * Dedicated role for school fees, pins, debt lists, and manual
 * payment approval. Created by school admin; logs in via bursar portal.
 *
 * Storage:
 *   bursars/{schoolId}/{bursarId}
 *   bursarSessions/{uid}
 *   schoolBankAccounts/{schoolId}
 *   pendingFeePayments/{schoolId}/{paymentId}
 *   studentFees/{studentId}/{schoolId}/{sessionId}
 */

const { feeDue, classIdFor, dueStructure, termBreakdown } = require('./feeDue');
const { db } = require('../utils/firebase');
const { schoolEnrollmentSnap } = require('./schoolEnrollments');   // verified per-school read; falls back to the full read unless proven safe
const { requireFields, sanitizeString } = require('../utils/validators');
const { logAudit } = require('./audit');
const pinsService = require('./pins');
const paymentCoreAdapter = require('./paymentCoreAdapter');
const studentsService = require('./students');

// ────────────────────────────────────────────────
// AUTH HELPERS
// ────────────────────────────────────────────────

async function verifyBursar(school, bursarId) {
  const snap = await db.ref(`bursars/${school.id}/${bursarId}`).once('value');
  if (!snap.exists()) throw new Error('Bursar record not found.');
  const bursar = { id: bursarId, ...snap.val() };
  if (bursar.status === 'deleted' || bursar.status === 'suspended') {
    throw new Error('Bursar account is inactive.');
  }
  return bursar;
}

function assertAccessKey(bursar, data) {
  const supplied = String(data?.accessKey || '').trim().toUpperCase();
  const actual = String(bursar.accessKey || '').trim().toUpperCase();
  // Session already proven via bursarSessions; key mismatch is soft-warn only when empty
  if (!actual) return;
  if (supplied && supplied !== actual) {
    throw new Error('Session invalid. Please sign in again.');
  }
}

async function bursarLogin(uid, data) {
  requireFields(data, ['schoolId', 'bursarId', 'accessKey']);
  const schoolId = sanitizeString(data.schoolId, 40).toUpperCase();
  const bursarId = sanitizeString(data.bursarId, 40).toUpperCase();
  const accessKey = sanitizeString(data.accessKey, 30).toUpperCase();

  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
  if (!schoolSnap.exists()) throw new Error('School not found.');

  const snap = await db.ref(`bursars/${schoolId}/${bursarId}`).once('value');
  if (!snap.exists()) throw new Error('Bursar account not found.');

  const bursar = snap.val();
  if ((bursar.status || '').toLowerCase() !== 'active') {
    throw new Error('Bursar account is inactive.');
  }
  if ((bursar.accessKey || '').toUpperCase() !== accessKey) {
    throw new Error('Invalid access key.');
  }

  const loginAt = Date.now();
  await db.ref(`bursarSessions/${uid}`).set({ uid, schoolId, bursarId, role: 'bursar', loginAt });
  await db.ref(`bursars/${schoolId}/${bursarId}`).update({ lastLoginAt: loginAt });
  await logAudit(schoolId, 'Office signed in', `${bursar.fullName || bursar.name || bursarId} signed in`, bursar.fullName || bursar.name || bursarId, {
    office: 'bursar', officeName: "Bursar's Office", actorName: bursar.fullName || bursar.name || bursarId,
    actorRole: 'bursar', entityId: bursarId, officeAccountId: bursarId
  });

  return {
    success: true,
    bursarId,
    schoolId,
    bursarName: bursar.fullName || bursar.name,
    message: 'Login successful.'
  };
}

// ────────────────────────────────────────────────
// ADMIN: CREATE / LIST / UPDATE BURSARS
// ────────────────────────────────────────────────

function genAccessKey() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let key = '';
  for (let i = 0; i < 8; i++) key += chars[Math.floor(Math.random() * chars.length)];
  return key;
}

async function createBursar(school, data, userEmail) {
  requireFields(data, ['fullName']);
  const fullName = sanitizeString(data.fullName, 120);
  const phone = sanitizeString(data.phone || '', 30);
  const accessKey = data.accessKey
    ? sanitizeString(data.accessKey, 30).toUpperCase()
    : genAccessKey();

  const bursarId = `BUR${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;

  const bursar = {
    id: bursarId,
    schoolId: school.id,
    name: fullName,
    fullName,
    phone,
    accessKey,
    status: 'active',
    permissions: {
      generatePins: true,
      viewDebts: true,
      collectPayments: true,
      approveManualPayments: true
    },
    createdBy: userEmail,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  await db.ref(`bursars/${school.id}/${bursarId}`).set(bursar);
  await logAudit(school.id, 'Bursar created', fullName, userEmail);

  return {
    success: true,
    bursarId,
    accessKey,
    bursar,
    message: `${fullName} created. Share the Bursar ID and Access Key securely.`
  };
}

async function listBursars(school) {
  const snap = await db.ref(`bursars/${school.id}`).once('value');
  const list = [];
  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val();
      if (v.status !== 'deleted') {
        list.push({
          id: c.key,
          fullName: v.fullName || v.name,
          phone: v.phone || '',
          status: v.status || 'active',
          accessKey: v.accessKey,
          createdAt: v.createdAt
        });
      }
    });
  }
  return { success: true, bursars: list };
}

async function updateBursar(school, data, userEmail) {
  requireFields(data, ['bursarId']);
  const ref = db.ref(`bursars/${school.id}/${data.bursarId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Bursar not found.');

  const updates = { updatedAt: Date.now() };
  if (data.fullName !== undefined) {
    updates.fullName = sanitizeString(data.fullName, 120);
    updates.name = updates.fullName;
  }
  if (data.phone !== undefined) updates.phone = sanitizeString(data.phone, 30);
  if (data.status !== undefined) updates.status = sanitizeString(data.status, 20);
  if (data.regenerateKey) updates.accessKey = genAccessKey();

  await ref.update(updates);
  await logAudit(school.id, 'Bursar updated', data.bursarId, userEmail);

  const updated = (await ref.once('value')).val();
  return {
    success: true,
    bursar: { id: data.bursarId, ...updated },
    message: 'Bursar updated.'
  };
}

// ────────────────────────────────────────────────
// BANK ACCOUNT CONFIG (shown on public fees page)
// ────────────────────────────────────────────────

async function saveSchoolBankAccount(school, data, userEmail) {
  requireFields(data, ['accountName', 'accountNumber', 'bankName']);
  const payload = {
    accountName: sanitizeString(data.accountName, 120),
    accountNumber: sanitizeString(data.accountNumber, 20),
    bankName: sanitizeString(data.bankName, 80),
    bankCode: sanitizeString(data.bankCode || '', 20),
    instructions: sanitizeString(data.instructions || '', 500),
    updatedAt: Date.now(),
    updatedBy: userEmail
  };
  await db.ref(`schoolBankAccounts/${school.id}`).set(payload);
  await logAudit(school.id, 'Bank account updated', payload.accountNumber, userEmail);
  return { success: true, bankAccount: payload, message: 'Bank account saved.' };
}

async function getSchoolBankAccount(school) {
  const snap = await db.ref(`schoolBankAccounts/${school.id}`).once('value');
  return {
    success: true,
    bankAccount: snap.exists() ? snap.val() : null
  };
}

async function deleteSchoolBankAccount(school, data, userEmail) {
  await db.ref(`schoolBankAccounts/${school.id}`).remove();
  await logAudit(school.id, 'Bank account deleted', '', userEmail);
  return { success: true, message: 'Bank account deleted.' };
}

// Public (no auth) – used by fees payment page
async function getPublicBankAccount(schoolId) {
  const id = sanitizeString(schoolId, 40).toUpperCase();
  const [schoolSnap, bankSnap] = await Promise.all([
    db.ref(`schools/${id}`).once('value'),
    db.ref(`schoolBankAccounts/${id}`).once('value')
  ]);
  if (!schoolSnap.exists()) throw new Error('School not found.');
  const school = schoolSnap.val();
  return {
    success: true,
    schoolName: school.name || school.schoolName || id,
    bankAccount: bankSnap.exists() ? bankSnap.val() : null
  };
}

// ────────────────────────────────────────────────
// FEE DEBT LISTS
// ────────────────────────────────────────────────

async function listStudentDebts(school, data) {
  const sessionId = data?.sessionId || null;
  const filter = (data?.filter || 'all').toLowerCase(); // all | debt | paid

  // Resolve session
  let sid = sessionId;
  if (!sid) {
    const ctx = await db.ref(`context/${school.id}`).once('value');
    if (ctx.exists()) sid = ctx.val().sessionId;
  }
  if (!sid) {
    const struct = await db.ref(`feeStructure/${school.id}`).once('value');
    if (struct.exists()) {
      const keys = Object.keys(struct.val());
      sid = keys[keys.length - 1];
    }
  }
  if (!sid) return { success: true, students: [], sessionId: null };

  const feeStructSnap = await db.ref(`feeStructure/${school.id}/${sid}`).once('value');
  const feeStructure = feeStructSnap.exists() ? feeStructSnap.val() : {};
  const defaultTotalDue = Number(feeStructure.totalAmount) || 0;
  const classFeesMap = (feeStructure.classFees && typeof feeStructure.classFees === 'object')
    ? feeStructure.classFees
    : {};
  const dueNow = await dueStructure(db, school.id, sid, feeStructure);
  const resolveDue = (classId, record) => feeDue(dueNow, classId, record);

  // Active enrollments
  const enrollSnap = await schoolEnrollmentSnap(db, school.id);
  const studentIds = [];
  if (enrollSnap.exists()) {
    enrollSnap.forEach(stuNode => {
      const se = stuNode.child(school.id);
      if (se.exists() && se.val().status === 'active') {
        studentIds.push(stuNode.key);
      }
    });
  }

  const students = [];
  await Promise.all(
    studentIds.map(async studentId => {
      const [stuSnap, feeSnap] = await Promise.all([
        db.ref(`students/${studentId}`).once('value'),
        db.ref(`studentFees/${studentId}/${school.id}/${sid}`).once('value')
      ]);
      if (!stuSnap.exists()) return;
      const stu = stuSnap.val();
      const fee = feeSnap.exists() ? feeSnap.val() : {};
      const enrollClass = (() => {
        try {
          const se = enrollSnap.child(studentId).child(school.id).val();
          return se && se.classId ? se.classId : null;
        } catch (_) { return null; }
      })();
      const classId = fee.classId || enrollClass || stu.classId || null;
      const paid = Number(fee.totalPaid) || 0;
      const due = resolveDue(classId, fee);
      const balance = Math.max(0, due - paid);
      const status = balance <= 0 ? 'paid' : paid > 0 ? 'partial' : 'debt';

      if (filter === 'debt' && status === 'paid') return;
      if (filter === 'paid' && status !== 'paid') return;

      students.push({
        studentId,
        name: stu.name || stu.fullName || studentId,
        classId,
        totalDue: due,
        totalPaid: paid,
        balance,
        status,
        sessionId: sid
      });
    })
  );

  students.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  return { success: true, sessionId: sid, totalDue: defaultTotalDue, students };
}

// ────────────────────────────────────────────────
// PIN GENERATION (delegates to pins service)
// ────────────────────────────────────────────────

async function bursarGenerateResultPins(school, bursar, data) {
  assertAccessKey(bursar, data);
  return pinsService.generateResultPins(school, data, bursar.fullName || bursar.id);
}

async function bursarGenerateFeePins(school, bursar, data) {
  assertAccessKey(bursar, data);
  return pinsService.generateFeePins(school, data, bursar.fullName || bursar.id);
}

async function bursarGetWallet(school, bursar, data) {
  assertAccessKey(bursar, data);
  const walletService = require('./wallet');
  const result = await walletService.getWallet(school);
  // Deliberately expose read-only wallet information only. No funding route is
  // registered for the bursar actor.
  return {
    success: true,
    wallet: result.wallet || {balance:0,totalDeposited:0,totalSpent:0,pendingDeposit:0},
    pinPrice: result.pinPrice || 850
  };
}

async function bursarGetResultPins(school, bursar, data) {
  assertAccessKey(bursar, data);
  return pinsService.getResultPins(school);
}

async function bursarGetFeePins(school, bursar, data) {
  assertAccessKey(bursar, data);
  return pinsService.getFeePins(school);
}

// ────────────────────────────────────────────────
// MANUAL / PUBLIC FEE PAYMENTS
// ────────────────────────────────────────────────

/**
 * Public: look up student fee balance by schoolId + studentId
 */
async function lookupStudentFees(data) {
  requireFields(data, ['schoolId', 'studentId']);
  const schoolId = sanitizeString(data.schoolId, 40).toUpperCase();
  const suppliedStudentId = sanitizeString(data.studentId, 100).toUpperCase();
  const identity = await studentsService.resolveStudentIdentity(suppliedStudentId);
  const studentId = identity.canonicalStudentId;
  const currentStudentId = String(identity.student.currentStudentId || identity.student.studentId || studentId).toUpperCase();

  const schoolSnap = await db.ref(`schools/${schoolId}`).once('value');
  if (!schoolSnap.exists()) throw new Error('School not found.');
  const school = schoolSnap.val();

  const stuSnap = await db.ref(`students/${studentId}`).once('value');
  if (!stuSnap.exists()) throw new Error('Student not found.');
  const student = stuSnap.val();

  // Confirm enrollment in this school
  const enrollSnap = await db
    .ref(`studentEnrollments/${studentId}/${schoolId}`)
    .once('value');
  if (!enrollSnap.exists() || enrollSnap.val().status !== 'active') {
    throw new Error('Student is not actively enrolled in this school.');
  }

  let sessionId = null;
  const ctx = await db.ref(`context/${schoolId}`).once('value');
  if (ctx.exists()) sessionId = ctx.val().sessionId;
  if (!sessionId) {
    const struct = await db.ref(`feeStructure/${schoolId}`).once('value');
    if (struct.exists()) {
      const keys = Object.keys(struct.val());
      sessionId = keys[keys.length - 1];
    }
  }

  let totalDue = 0;
  let totalPaid = 0;
  let balance = 0;
  if (sessionId) {
    const [feeStruct, enrollment] = await Promise.all([
      db.ref(`feeStructure/${schoolId}/${sessionId}`).once('value'),
      db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value')
    ]);
    const structure = feeStruct.exists() ? feeStruct.val() : {};
    totalDue = feeDue(await dueStructure(db, schoolId, sessionId, structure), await classIdFor(db, studentId, enrollSnap.val()), null);
    const feeSnap = await db
      .ref(`studentFees/${studentId}/${schoolId}/${sessionId}`)
      .once('value');
    if (feeSnap.exists()) {
      const f = feeSnap.val();
      totalPaid = Number(f.totalPaid) || 0;
      totalDue = feeDue(await dueStructure(db, schoolId, sessionId, structure), await classIdFor(db, studentId, enrollSnap.val()), f);
    }
    balance = Math.max(0, totalDue - totalPaid);
  }

  const bankSnap = await db.ref(`schoolBankAccounts/${schoolId}`).once('value');

  return {
    success: true,
    schoolId,
    schoolName: school.name || school.schoolName || schoolId,
    studentId: currentStudentId,
    canonicalStudentId: studentId,
    studentName: student.name || student.fullName || currentStudentId,
    classId: student.classId || enrollSnap.val()?.classId || null,
    sessionId,
    totalDue,
    totalPaid,
    balance,
    terms: sessionId ? termBreakdown(
      await dueStructure(db, schoolId, sessionId, (await db.ref(`feeStructure/${schoolId}/${sessionId}`).once('value')).val()),
      await classIdFor(db, studentId, enrollSnap.val()), totalPaid) : null,
    bankAccount: bankSnap.exists() ? bankSnap.val() : null
  };
}

/**
 * Public: submit manual bank-transfer payment with receipt (base64).
 * Marked pending until admin/bursar approves.
 * Rejects duplicate transaction references.
 */
async function submitManualFeePayment(data) {
  requireFields(data, ['schoolId', 'studentId', 'amount', 'transactionRef', 'paymentDate']);
  const schoolId = sanitizeString(data.schoolId, 40).toUpperCase();
  const identity = await studentsService.resolveStudentIdentity(sanitizeString(data.studentId, 100).toUpperCase());
  const studentId = identity.canonicalStudentId;
  const amount = Number(data.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Amount must be a positive number.');
  }

  const transactionRef = sanitizeString(data.transactionRef, 80).toUpperCase();
  const paymentDate = sanitizeString(data.paymentDate, 20);
  const payerName = sanitizeString(data.payerName || '', 120);
  const note = sanitizeString(data.note || '', 300);
  // Receipt image as base64 (optional but recommended)
  let receiptBase64 = data.receiptBase64 || null;
  if (receiptBase64 && typeof receiptBase64 === 'string') {
    // Cap size ~1.5MB base64
    if (receiptBase64.length > 2_000_000) {
      throw new Error('Receipt image is too large. Please upload a smaller screenshot.');
    }
  }

  // Duplicate reference guard (across whole school)
  const pendingSnap = await db.ref(`pendingFeePayments/${schoolId}`).once('value');
  if (pendingSnap.exists()) {
    let dup = false;
    pendingSnap.forEach(c => {
      const v = c.val();
      if ((v.transactionRef || '').toUpperCase() === transactionRef) dup = true;
    });
    if (dup) throw new Error('This transaction reference has already been submitted.');
  }

  // Also check approved payments history
  const histSnap = await db.ref(`feePaymentHistory/${schoolId}`).once('value');
  if (histSnap.exists()) {
    let dup = false;
    histSnap.forEach(c => {
      if ((c.val().transactionRef || '').toUpperCase() === transactionRef) dup = true;
    });
    if (dup) throw new Error('This transaction reference was already used and approved.');
  }

  // Resolve session
  let sessionId = data.sessionId || null;
  if (!sessionId) {
    const ctx = await db.ref(`context/${schoolId}`).once('value');
    if (ctx.exists()) sessionId = ctx.val().sessionId;
  }

  const paymentId = `MFP${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  const payload = {
    paymentId,
    schoolId,
    studentId,
    sessionId,
    amount,
    transactionRef,
    paymentDate,
    payerName,
    note,
    receiptBase64: receiptBase64 || null,
    method: 'manual_transfer',
    status: 'pending',
    submittedAt: Date.now()
  };

  await db.ref(`pendingFeePayments/${schoolId}/${paymentId}`).set(payload);

  return {
    success: true,
    paymentId,
    message: 'Payment submitted. Awaiting school verification. You will be credited once approved.'
  };
}

async function listPendingFeePayments(school) {
  const snap = await db.ref(`pendingFeePayments/${school.id}`).once('value');
  const list = [];
  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val();
      if (v.status === 'pending') {
        // Don't send full base64 in list – just a flag
        list.push({
          paymentId: c.key,
          studentId: v.studentId,
          sessionId: v.sessionId,
          amount: v.amount,
          transactionRef: v.transactionRef,
          paymentDate: v.paymentDate,
          payerName: v.payerName,
          note: v.note,
          hasReceipt: !!v.receiptBase64,
          submittedAt: v.submittedAt
        });
      }
    });
  }
  list.sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
  return { success: true, payments: list };
}

async function getPendingPaymentDetail(school, data) {
  requireFields(data, ['paymentId']);
  const snap = await db
    .ref(`pendingFeePayments/${school.id}/${data.paymentId}`)
    .once('value');
  if (!snap.exists()) throw new Error('Payment not found.');
  return { success: true, payment: { paymentId: data.paymentId, ...snap.val() } };
}

/**
 * Approve manual payment → credit studentFees, move to history, remove pending.
 */
async function approveManualFeePayment(school, data, actorName) {
  requireFields(data, ['paymentId']);
  const ref = db.ref(`pendingFeePayments/${school.id}/${data.paymentId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Payment not found.');
  const payment = snap.val();
  if (payment.status !== 'pending') throw new Error('Payment is not pending.');

  const studentId = payment.studentId;
  const sessionId = payment.sessionId;
  const amount = Number(payment.amount) || 0;
  if (!sessionId) throw new Error('Payment has no session. Cannot apply.');

  const feeRef = db.ref(`studentFees/${studentId}/${school.id}/${sessionId}`);
  const feeSnap = await feeRef.once('value');
  const fee = feeSnap.exists() ? feeSnap.val() : {};

  // Resolve totalDue from structure if missing
  const [fs, enrollment] = await Promise.all([
    db.ref(`feeStructure/${school.id}/${sessionId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value')
  ]);
  const totalDue = feeDue(await dueStructure(db, school.id, sessionId, fs.val()), await classIdFor(db, studentId, enrollment.val()), fee);

  const totalPaid = (Number(fee.totalPaid) || 0) + amount;
  const balance = Math.max(0, totalDue - totalPaid);
  const now = Date.now();

  const updates = {};
  updates[`studentFees/${studentId}/${school.id}/${sessionId}`] = {
    ...fee,
    totalDue,
    totalPaid,
    balance,
    lastPaymentAt: now,
    lastPaymentMethod: 'manual_transfer',
    lastPaymentRef: payment.transactionRef
  };
  updates[`feePaymentHistory/${school.id}/${data.paymentId}`] = {
    ...payment,
    status: 'approved',
    approvedAt: now,
    approvedBy: actorName || 'admin',
    receiptBase64: null // drop heavy image from history
  };
  updates[`pendingFeePayments/${school.id}/${data.paymentId}`] = null;

  await db.ref().update(updates);
  await logAudit(
    school.id,
    'Manual fee payment approved',
    `${studentId} · ₦${amount} · ${payment.transactionRef}`,
    actorName || 'admin'
  );

  return {
    success: true,
    message: `Payment of ₦${amount.toLocaleString()} approved for ${studentId}.`,
    totalPaid,
    balance
  };
}

async function rejectManualFeePayment(school, data, actorName) {
  requireFields(data, ['paymentId']);
  const ref = db.ref(`pendingFeePayments/${school.id}/${data.paymentId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Payment not found.');
  const payment = snap.val();
  if (payment.status !== 'pending') throw new Error('Payment is not pending.');

  const reason = sanitizeString(data.reason || 'Rejected by school', 200);
  await ref.update({
    status: 'rejected',
    rejectedAt: Date.now(),
    rejectedBy: actorName || 'admin',
    rejectReason: reason
  });
  // Move to history and clear pending
  await db.ref(`feePaymentHistory/${school.id}/${data.paymentId}`).set({
    ...payment,
    status: 'rejected',
    rejectedAt: Date.now(),
    rejectedBy: actorName || 'admin',
    rejectReason: reason,
    receiptBase64: null
  });
  await ref.remove();

  await logAudit(
    school.id,
    'Manual fee payment rejected',
    `${payment.studentId} · ${payment.transactionRef}`,
    actorName || 'admin'
  );
  return { success: true, message: 'Payment rejected.' };
}

// ────────────────────────────────────────────────
// BURSAR DASHBOARD SUMMARY
// ────────────────────────────────────────────────


// ────────────────────────────────────────────────
// MESSAGING — BURSAR INBOX
// ────────────────────────────────────────────────
function isOwnBursarChat(bursarId, chatId) {
  return chatId.startsWith('BROADCAST') || chatId.split('_').includes(bursarId);
}

async function getBursarMessages(school, bursar, data) {
  assertAccessKey(bursar, data);
  const snap=await db.ref(`messages/${school.id}`).once('value');
  const conversations={};
  if(snap.exists())snap.forEach(chatSnap=>{
    const chatId=chatSnap.key;if(!isOwnBursarChat(bursar.id,chatId))return;
    const msgs=Object.values(chatSnap.val()||{});
    const last=[...msgs].sort((a,b)=>(b.timestamp||0)-(a.timestamp||0))[0];
    conversations[chatId]={chatId,lastMessage:last?.text?.substring(0,80)||null,lastTimestamp:last?.timestamp||null,unread:msgs.filter(m=>!m.read&&m.senderId!==bursar.id).length};
  });
  return {success:true,conversations};
}

async function getBursarChatMessages(school,bursar,data){
  assertAccessKey(bursar,data);requireFields(data,['chatId']);
  const chatId=String(data.chatId);if(!isOwnBursarChat(bursar.id,chatId))throw new Error('Access denied');
  const snap=await db.ref(`messages/${school.id}/${chatId}`).once('value');const messages=[];const updates={};
  if(snap.exists())snap.forEach(c=>{const v=c.val();messages.push({id:c.key,...v});if(!v.read&&v.senderId!==bursar.id)updates[`messages/${school.id}/${chatId}/${c.key}/read`]=true;});
  if(Object.keys(updates).length)await db.ref().update(updates);
  messages.sort((a,b)=>(a.timestamp||0)-(b.timestamp||0));return {success:true,messages};
}

async function sendBursarMessage(school,bursar,data){
  assertAccessKey(bursar,data);requireFields(data,['chatId','text']);
  const chatId=String(data.chatId);if(!isOwnBursarChat(bursar.id,chatId)||chatId.startsWith('BROADCAST'))throw new Error('Unauthorized conversation');
  const text=sanitizeString(data.text,5000);if(!text)throw new Error('Message cannot be empty.');
  await db.ref(`messages/${school.id}/${chatId}`).push({text,senderId:bursar.id,senderName:bursar.fullName||bursar.name||bursar.id,senderRole:'bursar',timestamp:Date.now(),read:false});
  await logAudit(school.id,'Message sent',chatId,bursar.fullName||bursar.id);
  return {success:true,message:'Message sent.'};
}

async function loadBursarDashboard(school, bursar, data) {
  assertAccessKey(bursar, data);
  const [debts, pending, bank, contextSnap, sessionsSnap, termsSnap, classesSnap, armsSnap, pendingStudents] = await Promise.all([
    listStudentDebts(school, { filter: 'debt' }),
    listPendingFeePayments(school),
    getSchoolBankAccount(school),
    db.ref(`context/${school.id}`).once('value'),
    db.ref(`sessions/${school.id}`).once('value'),
    db.ref(`terms/${school.id}`).once('value'),
    db.ref(`classes/${school.id}`).once('value'),
    db.ref(`arms/${school.id}`).once('value'),
    studentsService.listPendingStudents(school)
  ]);
  const context = contextSnap.exists() ? contextSnap.val() : {};
  return {
    success: true,
    bursarName: bursar.fullName || bursar.name,
    schoolId: school.id,
    schoolName: school.name || school.schoolName,
    debtCount: debts.students?.length || 0,
    pendingCount: pending.payments?.length || 0,
    pendingStudentCount: pendingStudents.students?.length || 0,
    bankConfigured: !!bank.bankAccount,
    context,
    sessions: sessionsSnap.exists() ? sessionsSnap.val() : {},
    terms: termsSnap.exists() ? termsSnap.val() : {},
    classes: classesSnap.exists() ? classesSnap.val() : {},
    arms: armsSnap.exists() ? armsSnap.val() : {}
  };
}



/**
 * Public: start instant fee payment via PaymentCore.
 * On successful webhook/resolve, studentFees is credited (see applyFeeDepositCredit).
 */
async function initiateStudentFeePayment(data) {
  requireFields(data, ['schoolId', 'studentId', 'amount', 'customerEmail']);
  const schoolId = sanitizeString(data.schoolId, 40).toUpperCase();
  const studentId = sanitizeString(data.studentId, 40).toUpperCase();
  const amount = Number(data.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Amount must be positive.');

  // Validate student belongs to school
  const lookup = await lookupStudentFees({ schoolId, studentId });
  const canonicalStudentId = lookup.canonicalStudentId || studentId;
  if (amount > (lookup.balance || amount)) {
    // Allow paying up to balance; if balance is 0 still allow if they insist? cap to balance when >0
    if (lookup.balance > 0 && amount > lookup.balance) {
      throw new Error(`Amount exceeds outstanding balance of ₦${lookup.balance.toLocaleString()}.`);
    }
  }

  const redirectUrl = data.redirectUrl || null;
  const deposit = await paymentCoreAdapter.createDeposit({
    accountType: 'student',
    ownerId: canonicalStudentId,
    amount,
    customerEmail: data.customerEmail,
    customerName: data.customerName || lookup.studentName,
    customerPhone: data.customerPhone || '',
    redirectUrl,
    actor: 'school-fees-page',
    feeIntent: { purpose: 'student_fee', schoolId, studentId: canonicalStudentId, sessionId: lookup.sessionId || null, amount },
    metadata: {
      purpose: 'student_fee',
      schoolId,
      studentId: canonicalStudentId,
      sessionId: lookup.sessionId || null
    }
  });

  // Store fee intent alongside deposit for credit step
  if (deposit.txRef) {
    await db.ref(`paymentCoreDeposits/${deposit.txRef}/feeIntent`).set({
      schoolId,
      studentId: canonicalStudentId,
      sessionId: lookup.sessionId || null,
      amount,
      purpose: 'student_fee',
      createdAt: Date.now()
    });
  }

  return {
    success: true,
    ...deposit,
    studentName: lookup.studentName,
    schoolName: lookup.schoolName,
    balanceBefore: lookup.balance
  };
}

/**
 * Called after a deposit is credited — apply to studentFees if feeIntent present.
 */
async function applyFeeDepositCredit(txRef) {
  const snap = await db.ref(`paymentCoreDeposits/${txRef}`).once('value');
  if (!snap.exists()) return { applied: false, reason: 'deposit_not_found' };
  const dep = snap.val();
  if (dep.feeApplied) return { applied: false, reason: 'already_applied' };
  const intent = dep.feeIntent || dep.metadata;
  if (!intent || (intent.purpose !== 'student_fee' && dep.metadata?.purpose !== 'student_fee')) {
    return { applied: false, reason: 'not_fee_payment' };
  }
  const schoolId = intent.schoolId || dep.metadata?.schoolId;
  const studentId = intent.studentId || dep.ownerId;
  const sessionId = intent.sessionId || dep.metadata?.sessionId;
  const amount = Number(intent.amount || dep.amount) || 0;
  if (!schoolId || !studentId || !sessionId || amount <= 0) {
    return { applied: false, reason: 'incomplete_intent' };
  }

  const feeRef = db.ref(`studentFees/${studentId}/${schoolId}/${sessionId}`);
  const feeSnap = await feeRef.once('value');
  const fee = feeSnap.exists() ? feeSnap.val() : {};
  const [fs, enrollment] = await Promise.all([
    db.ref(`feeStructure/${schoolId}/${sessionId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value')
  ]);
  const totalDue = feeDue(await dueStructure(db, schoolId, sessionId, fs.val()), await classIdFor(db, studentId, enrollment.val()), fee);
  const now = Date.now();
  let totalPaid = 0;
  let balance = 0;

  // Atomic and once per txRef: webhook and browser can both arrive here.
  const tx = await feeRef.transaction((current) => {
    const cur = current || {};
    const due = totalDue;
    if (cur.appliedRefs && cur.appliedRefs[txRef]) {
      totalPaid = Number(cur.totalPaid) || 0;
      balance = Number(cur.balance) || 0;
      return cur;
    }
    totalPaid = (Number(cur.totalPaid) || 0) + amount;
    balance = Math.max(0, due - totalPaid);
    return {
      ...cur,
      totalDue: due,
      totalPaid,
      balance,
      lastPaymentAt: now,
      lastPaymentMethod: 'instant',
      lastPaymentRef: txRef,
      appliedRefs: { ...(cur.appliedRefs || {}), [txRef]: true }
    };
  });
  if (!tx.committed) throw new Error('Fee record update was not committed.');
  await db.ref(`paymentCoreDeposits/${txRef}/feeApplied`).set(true);
  await db.ref(`feePaymentHistory/${schoolId}/${txRef}`).set({
    paymentId: txRef,
    schoolId,
    studentId,
    sessionId,
    amount,
    method: 'instant',
    status: 'approved',
    transactionRef: txRef,
    approvedAt: now,
    approvedBy: 'paymentcore'
  });
  return { applied: true, totalPaid, balance };
}


module.exports = {
  verifyBursar,
  bursarLogin,
  createBursar,
  listBursars,
  updateBursar,
  saveSchoolBankAccount,
  getSchoolBankAccount,
  deleteSchoolBankAccount,
  getPublicBankAccount,
  listStudentDebts,
  bursarGenerateResultPins,
  bursarGenerateFeePins,
  bursarGetWallet,
  bursarGetResultPins,
  bursarGetFeePins,
  lookupStudentFees,
  submitManualFeePayment,
  listPendingFeePayments,
  getPendingPaymentDetail,
  approveManualFeePayment,
  rejectManualFeePayment,
  loadBursarDashboard,
  getBursarMessages,
  getBursarChatMessages,
  sendBursarMessage,
  initiateStudentFeePayment,
  applyFeeDepositCredit
};
