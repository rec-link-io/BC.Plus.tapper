'use strict';

/**

Settings Service

Handles:

• School settings

• Branding

• Contact details

• Portal configuration

• Directory profile
*/

const { feeDue, classIdFor, dueStructure, termBreakdown } = require('./feeDue');
const { db } = require('../utils/firebase');
const { schoolEnrollmentSnap } = require('./schoolEnrollments');   // verified per-school read; falls back to the full read unless proven safe
const {
requireFields,
sanitizeString,
validateColor
} = require('../utils/validators');
const { logAudit } = require('./audit');

/**

Save general school settings.
*/
async function saveSettings(school, data, userEmail) {
requireFields(data, [
'schoolName'
]);

const update = {};

//──────────────────────────────────────────
// Basic Information
//──────────────────────────────────────────

update.schoolName = sanitizeString(data.schoolName,120);

if (data.schoolShortName !== undefined)
update.schoolShortName =
sanitizeString(data.schoolShortName,30);

if (data.schoolMotto !== undefined)
update.schoolMotto =
sanitizeString(data.schoolMotto,150);

if (data.motto !== undefined)
update.motto =
sanitizeString(data.motto,150);

if (data.email !== undefined)
update.email =
sanitizeString(data.email,120);

if (data.phone !== undefined)
update.phone =
sanitizeString(data.phone,40);

if (data.altPhone !== undefined)
update.altPhone =
sanitizeString(data.altPhone,40);

if (data.website !== undefined)
update.website =
sanitizeString(data.website,150);

if (data.address !== undefined)
update.address =
sanitizeString(data.address,300);

if (data.city !== undefined)
update.city =
sanitizeString(data.city,80);

if (data.state !== undefined)
update.state =
sanitizeString(data.state,80);

if (data.country !== undefined)
update.country =
sanitizeString(data.country,80);

if (data.principalName !== undefined)
update.principalName =
sanitizeString(data.principalName, 120);


if (data.teacherRemark !== undefined)
update.teacherRemark =
sanitizeString(data.teacherRemark, 1000);

if (data.principalRemark !== undefined)
update.principalRemark =
sanitizeString(data.principalRemark, 1000);

if (data.nextTermBegins !== undefined)
update.nextTermBegins =
sanitizeString(data.nextTermBegins, 50);

if (data.schoolType !== undefined)
update.schoolType =
sanitizeString(data.schoolType, 60);

if (data.academicSystem !== undefined) {
const allowedSystems = ['terms3', 'terms', 'quarters'];
const system = sanitizeString(data.academicSystem, 20);
if (!allowedSystems.includes(system)) throw new Error('Invalid academic system.');
update.academicSystem = system;
}
//──────────────────────────────────────────
// Branding
//──────────────────────────────────────────

if (data.logo !== undefined)
update.logo = sanitizeString(data.logo,500);

if (data.banner !== undefined)
update.banner = sanitizeString(data.banner,500);

if (data.primaryColor)
update.primaryColor =
validateColor(data.primaryColor);

if (data.secondaryColor)
update.secondaryColor =
validateColor(data.secondaryColor);

//──────────────────────────────────────────
// Portal Configuration
//──────────────────────────────────────────

if (data.portalEnabled !== undefined)
update.portalEnabled =
Boolean(data.portalEnabled);

if (data.allowParentAccess !== undefined)
update.allowParentAccess =
Boolean(data.allowParentAccess);

if (data.allowStudentAccess !== undefined)
update.allowStudentAccess =
Boolean(data.allowStudentAccess);

if (data.allowTeacherAccess !== undefined)
update.allowTeacherAccess =
Boolean(data.allowTeacherAccess);

if (data.allowOnlinePayment !== undefined)
update.allowOnlinePayment =
Boolean(data.allowOnlinePayment);

update.updatedAt = Date.now();

await db.ref(`schools/${school.id}`).update(update);

await logAudit(
school.id,
'School settings updated',
update.schoolName,
userEmail
);

return {
success: true,
schoolName: update.schoolName,
message: 'School settings saved successfully.'
};
}
/**

Save the school's public directory profile.

This information is shown in the My School public school directory.
*/
async function saveDirectoryProfile(school, data, userEmail) {
requireFields(data, ['description']);

const profile = {};

profile.schoolId = school.id;

//──────────────────────────────────────────
// Public Description
//──────────────────────────────────────────

profile.description =
sanitizeString(data.description, 3000);

if (data.established !== undefined)
profile.established =
sanitizeString(data.established, 20);

// yearsOfOperation, admissionStatus, contactMessage — the actual
// fields the school admin UI collects and the public directory
// (directory/index.html) reads and filters/sorts on. Previously
// silently dropped, which meant admissionStatus always fell back to
// "open" everywhere and yearsOfOperation/contactMessage never
// rendered, regardless of what a school admin entered.
if (data.yearsOfOperation !== undefined)
profile.yearsOfOperation =
sanitizeString(data.yearsOfOperation, 60);

if (data.admissionStatus !== undefined)
profile.admissionStatus =
sanitizeString(data.admissionStatus, 20);

if (data.contactMessage !== undefined)
profile.contactMessage =
sanitizeString(data.contactMessage, 500);

if (data.schoolType !== undefined)
profile.schoolType =
sanitizeString(data.schoolType, 50);

if (data.category !== undefined)
profile.category =
sanitizeString(data.category, 50);

if (data.curriculum !== undefined)
profile.curriculum =
sanitizeString(data.curriculum, 120);

if (data.gender !== undefined)
profile.gender =
sanitizeString(data.gender, 30);

if (data.hostel !== undefined)
profile.hostel =
Boolean(data.hostel);

if (data.daySchool !== undefined)
profile.daySchool =
Boolean(data.daySchool);

// Denormalized from /schools, mirrored here so the public directory
// page doesn't need a second lookup per school.
if (data.schoolName !== undefined)
profile.schoolName =
sanitizeString(data.schoolName, 150);

if (data.state !== undefined)
profile.state =
sanitizeString(data.state, 80);

if (data.country !== undefined)
profile.country =
sanitizeString(data.country, 80);

if (data.primaryColor !== undefined)
profile.primaryColor =
sanitizeString(data.primaryColor, 20);

//──────────────────────────────────────────
// Contact Information
//──────────────────────────────────────────

if (data.email !== undefined)
profile.email =
sanitizeString(data.email, 120);

if (data.phone !== undefined)
profile.phone =
sanitizeString(data.phone, 40);

if (data.website !== undefined)
profile.website =
sanitizeString(data.website, 150);

if (data.address !== undefined)
profile.address =
sanitizeString(data.address, 300);

if (data.city !== undefined)
profile.city =
sanitizeString(data.city, 80);

//──────────────────────────────────────────
// Social Links
//──────────────────────────────────────────

if (data.facebook !== undefined)
profile.facebook =
sanitizeString(data.facebook, 200);

if (data.instagram !== undefined)
profile.instagram =
sanitizeString(data.instagram, 200);

if (data.twitter !== undefined)
profile.twitter =
sanitizeString(data.twitter, 200);

if (data.linkedin !== undefined)
profile.linkedin =
sanitizeString(data.linkedin, 200);

if (data.youtube !== undefined)
profile.youtube =
sanitizeString(data.youtube, 200);

//──────────────────────────────────────────
// Media
//──────────────────────────────────────────

// Accept either `logo` (what the school settings form actually
// sends) or `logoUrl` (the doc's name for it) so neither caller
// convention silently loses data.
if (data.logo !== undefined)
profile.logoUrl =
sanitizeString(data.logo, 500);
else if (data.logoUrl !== undefined)
profile.logoUrl =
sanitizeString(data.logoUrl, 500);

if (data.coverImage !== undefined)
profile.coverImage =
sanitizeString(data.coverImage, 500);

if (Array.isArray(data.gallery)) {
profile.gallery = data.gallery
.slice(0, 20)
.map(img => sanitizeString(img, 500));
}

//──────────────────────────────────────────
// Visibility
//──────────────────────────────────────────

// `listed` is the field name school-directory.js (the public,
// unauthenticated reader every prospective parent actually hits)
// filters on. The previous `directoryVisible` field was never read
// by anything — this toggle has never actually published a school
// to the public directory.
profile.listed =
data.listed === true;

profile.updatedAt = Date.now();

// Path fixed to match school-directory.js's actual read path and
// the documentation (`schoolProfile`, not `schoolDirectory` — that
// was a different, never-read path with no other writers/readers
// anywhere else in the project).
await db.ref(`schoolProfile/${school.id}`).update(profile);

await logAudit(
school.id,
'Directory profile updated',
'School profile updated',
userEmail
);

return {
success: true,
message: 'School directory profile saved successfully.'
};
}

async function getDirectoryProfile(school) {

const snap = await db.ref(`schoolProfile/${school.id}`).once('value');

return {
success: true,
profile: snap.exists() ? snap.val() : {}
};

}async function addGalleryImage(
school,
data,
userEmail
) {

requireFields(data, ['image']);

const ref = db.ref(`schoolProfile/${school.id}/gallery`);

const snap = await ref.once('value');

const gallery = snap.exists()
? snap.val()
: [];

if (gallery.length >= 20) {
throw new Error(
'Maximum gallery size reached.'
);
}

gallery.push(
sanitizeString(data.image, 500000)
);

await ref.set(gallery);

await logAudit(
school.id,
'Gallery image added',
'',
userEmail
);

return {
success: true,
gallery
};

}async function removeGalleryImage(
school,
data,
userEmail
) {

requireFields(data, ['index']);

const ref = db.ref(`schoolProfile/${school.id}/gallery`);

const snap = await ref.once('value');

if (!snap.exists()) {
throw new Error(
'Gallery is empty.'
);
}

const gallery = snap.val();

if (
data.index < 0 ||
data.index >= gallery.length
) {
throw new Error(
'Invalid gallery image.'
);
}

gallery.splice(data.index, 1);

await ref.set(gallery);

await logAudit(
school.id,
'Gallery image removed',
'',
userEmail
);

return {
success: true,
gallery
};

}
async function getSchoolProfile(school) {

const snap = await db.ref(`schools/${school.id}`).once("value");

if (!snap.exists()) {
throw new Error("School not found.");
}

return {
success: true,
school: {
id: school.id,
...snap.val()
}
};

}

/**
 * Save school fee structure.
 */

async function saveFeeStructure(
  school,
  data,
  userEmail
) {

  requireFields(data, ["sessionId"]);

  const sessionId = sanitizeString(data.sessionId, 60);
  const feeStructure = {
    sessionId,
    updatedAt: Date.now(),
    totalAmount: 0, // there is no general/default fee any more
  };

  if (data.currency !== undefined)
    feeStructure.currency = sanitizeString(data.currency, 20);
  if (data.dueDate !== undefined)
    feeStructure.dueDate = sanitizeString(data.dueDate, 50);
  if (data.notes !== undefined)
    feeStructure.notes = sanitizeString(data.notes, 1000);

  // Each class has its own fee for each term: { classId: { term1, term2, term3 } }
  const classTermFees = {};
  const classFees = {}; // session totals
  for (const [cid, row] of Object.entries(data.classTermFees || {})) {
    const id = sanitizeString(cid, 60);
    if (!id) continue;
    const amounts = {};
    for (const key of ['term1', 'term2', 'term3']) {
      const n = Number((row && row[key]) || 0);
      if (!Number.isFinite(n) || n < 0) throw new Error('Fees must be zero or a positive amount.');
      amounts[key] = n;
    }
    classTermFees[id] = amounts;
    classFees[id] = amounts.term1 + amounts.term2 + amounts.term3;
  }
  if (!Object.values(classFees).some(v => v > 0)) {
    throw new Error('Enter a term fee for at least one class.');
  }
  feeStructure.classTermFees = classTermFees;
  feeStructure.classFees = classFees;

  const ref = db.ref(`feeStructure/${school.id}/${sessionId}`);
  const snap = await ref.once('value');
  if (snap.exists()) {
    await ref.update(feeStructure);
  } else {
    await ref.set(feeStructure);
  }

  await logAudit(
    school.id,
    snap.exists() ? 'Fee structure updated' : 'Fee structure saved',
    sessionId,
    userEmail
  );

  return {
    success: true,
    feeStructure,
    message: snap.exists()
      ? 'Fee structure updated successfully.'
      : 'Fee structure saved successfully.',
  };
}

async function getFeeStructure(
  school,
  data
) {

  requireFields(data, [
    "sessionId"
  ]);

  const snap = await db.ref(
    `feeStructure/${school.id}/${data.sessionId}`
  ).once("value");

  return {
    success: true,
    feeStructure: snap.exists()
      ? snap.val()
      : null
  };

}

/**
 * Update school fee structure.
 */
async function updateFeeStructure(school, data, userEmail) {
  return saveFeeStructure(school, data, userEmail);
}

/**
 * Delete school fee structure.
 */
async function deleteFeeStructure(
  school,
  data,
  userEmail
) {

  requireFields(data, [
    "sessionId"
  ]);

  const ref = db.ref(
    `feeStructure/${school.id}/${data.sessionId}`
  );

  const snap = await ref.once("value");

  if (!snap.exists()) {
    throw new Error(
      "Fee structure not found."
    );
  }

  await ref.remove();

  await logAudit(
    school.id,
    "Fee structure deleted",
    data.sessionId,
    userEmail
  );

  return {
    success: true,
    message: "Fee structure deleted successfully."
  };

}

/**
 * Get school debtors.
 */
async function getDebtors(school, data) {

  requireFields(data, ["sessionId"]);

  const sessionId = sanitizeString(data.sessionId, 60);
  const classId = data.classId
    ? sanitizeString(data.classId, 60)
    : null;

  // Load fee structure
  const feeSnap = await db.ref(
    `feeStructure/${school.id}/${sessionId}`
  ).once("value");

  const feeStructure = feeSnap.exists()
    ? feeSnap.val()
    : {};

  const defaultTotalDue = Number(feeStructure.totalAmount) || 0;
  const classFeesMap = (feeStructure.classFees && typeof feeStructure.classFees === 'object')
    ? feeStructure.classFees
    : {};
  const currency = feeStructure.currency || "NGN";
  const dueNow = await dueStructure(db, school.id, sessionId, feeStructure);
  const resolveDue = (classId, record) => feeDue(dueNow, classId, record);

  // Each term has its own debtor list (defaults to the current term).
  const hasTerms = !!feeStructure.classTermFees;
  const term = hasTerms ? (Math.min(3, Math.max(0, Math.floor(Number(data.term) || 0))) || dueNow.dueTerm) : null;

  // Load this school's active student enrollments (students are stored
  // globally by studentId; school membership + classId live here)
  const enrollSnap = await schoolEnrollmentSnap(db, school.id);

  const rows = [];

  let paidStudents = 0;
  let partialStudents = 0;
  let unpaidStudents = 0;
  let totalCollected = 0;
  let totalDebt = 0;

  const tasks = [];

  if (enrollSnap.exists()) {
    enrollSnap.forEach(studentNode => {

      const schoolEnroll = studentNode.child(school.id);
      if (!schoolEnroll.exists()) return;

      const enrollment = schoolEnroll.val();
      if (enrollment.status !== 'active') return;

      if (classId && enrollment.classId !== classId) return;

      const studentId = studentNode.key;

      tasks.push((async () => {

        const [studentSnap, classSnap] = await Promise.all([
          db.ref(`students/${studentId}`).once('value'),
          enrollment.classId
            ? db.ref(`classes/${school.id}/${enrollment.classId}`).once('value')
            : Promise.resolve(null)
        ]);

        const student = studentSnap.exists() ? studentSnap.val() : {};
        const className = classSnap && classSnap.exists() ? classSnap.val().name : '';

        const paymentSnap = await db.ref(
          `studentFees/${studentId}/${school.id}/${sessionId}`
        ).once('value');

        const payment = paymentSnap.exists() ? paymentSnap.val() : {};

        let totalDue = resolveDue(enrollment.classId, payment);
        let totalPaid = Number(payment.totalPaid) || 0;
        if (hasTerms) {
          // This term only. A term that has not started has no debtors.
          const row = termBreakdown(dueNow, enrollment.classId, totalPaid)[term - 1];
          totalDue = row.due ? row.fee : 0;
          totalPaid = row.paid;
        }
        const balance = Math.max(0, totalDue - totalPaid);

        const percentPaid = totalDue > 0
          ? Math.round((totalPaid / totalDue) * 100)
          : 0;

        let status = 'unpaid';

        if (balance <= 0) {
          status = 'paid';
          paidStudents++;
        } else if (totalPaid > 0) {
          status = 'partial';
          partialStudents++;
        } else {
          unpaidStudents++;
        }

        totalCollected += totalPaid;
        totalDebt += balance;

        rows.push({
          studentId,
          studentName: student.name || studentId,
          classId: enrollment.classId || null,
          className,
          totalDue,
          totalPaid,
          balance,
          percentPaid,
          status
        });

      })());
    });
  }

  await Promise.all(tasks);

  // Attach whether this school has already reported each student
  // to the global debtor registry (blocks cross-school enrollment).
  const reportTasks = rows.map(async (row) => {
    if (row.balance <= 0) {
      row.reported = false;
      return;
    }
    const repSnap = await db
      .ref(`reportedDebtors/${row.studentId}/${school.id}`)
      .once('value');
    const rep = repSnap.exists() ? repSnap.val() : null;
    row.reported = !!(rep && rep.status === 'active');
  });
  await Promise.all(reportTasks);

  rows.sort((a, b) => b.balance - a.balance);

  return {
    success: true,
    students: rows,
    debtors: partialStudents + unpaidStudents,
    paidStudents,
    partialStudents,
    unpaidStudents,
    totalCollected,
    totalDebt,
    currency,
    term,
    note: !hasTerms
      ? 'This session has no term fees yet, so the whole-session balance is shown. Save term fees to separate terms.'
      : (term > dueNow.dueTerm ? 'This term has not started, so nobody owes for it yet.' : '')
  };

}

/**
 * Report a student to the global debtor registry.
 * Only reported students are blocked from enrolling in other schools.
 * Unreported debt still shows as a warning but does not block enrollment.
 */
async function reportDebtor(school, data, userEmail) {
  requireFields(data, ['studentId', 'sessionId']);

  const studentId = sanitizeString(data.studentId, 80).toUpperCase();
  const sessionId = sanitizeString(data.sessionId, 60);

  const enrollSnap = await db
    .ref(`studentEnrollments/${studentId}/${school.id}`)
    .once('value');
  if (!enrollSnap.exists()) {
    throw new Error('Student is not enrolled in your school.');
  }

  const feeStructSnap = await db
    .ref(`feeStructure/${school.id}/${sessionId}`)
    .once('value');
  const feeStructure = feeStructSnap.exists() ? feeStructSnap.val() : {};
  const classId = await classIdFor(db, studentId, enrollSnap.val());
  const currency = feeStructure.currency || 'NGN';

  const paymentSnap = await db
    .ref(`studentFees/${studentId}/${school.id}/${sessionId}`)
    .once('value');
  const payment = paymentSnap.exists() ? paymentSnap.val() : {};
  const totalPaid = Number(payment.totalPaid) || 0;
  const totalDue = feeDue(await dueStructure(db, school.id, sessionId, feeStructure), classId, payment);
  const balance = Math.max(0, totalDue - totalPaid);

  if (balance <= 0) {
    throw new Error('Student has no outstanding balance for this session.');
  }

  const schoolSnap = await db.ref(`schools/${school.id}`).once('value');
  const schoolProfile = schoolSnap.exists() ? schoolSnap.val() : {};
  const studentSnap = await db.ref(`students/${studentId}`).once('value');
  const student = studentSnap.exists() ? studentSnap.val() : {};

  const report = {
    studentId,
    studentName: student.name || studentId,
    schoolId: school.id,
    schoolName: schoolProfile.schoolName || school.schoolName || school.id,
    schoolPhone: schoolProfile.phone || null,
    schoolState: schoolProfile.state || null,
    schoolType: schoolProfile.schoolType || null,
    sessionId,
    amount: balance,
    totalDue,
    totalPaid,
    currency,
    status: 'active',
    reportedAt: Date.now(),
    reportedBy: userEmail || 'admin',
  };

  await db.ref(`reportedDebtors/${studentId}/${school.id}`).set(report);

  await logAudit(
    school.id,
    'Debtor reported',
    `${studentId} · ₦${balance.toLocaleString()} · session ${sessionId}`,
    userEmail
  );

  return {
    success: true,
    message: 'Student reported to the global debtor list. Other schools cannot enroll them until this debt is cleared.',
    report,
  };
}

/**
 * Manually remove a report (e.g. admin error). Prefer automatic clear on payment.
 */
async function unreportDebtor(school, data, userEmail) {
  requireFields(data, ['studentId']);
  const studentId = sanitizeString(data.studentId, 80).toUpperCase();

  const ref = db.ref(`reportedDebtors/${studentId}/${school.id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) {
    throw new Error('No active report found for this student.');
  }

  await ref.update({
    status: 'cleared',
    clearedAt: Date.now(),
    clearedBy: userEmail || 'admin',
    clearedReason: sanitizeString(data.reason || 'Manually cleared by school admin', 200),
  });

  await logAudit(school.id, 'Debtor report cleared', studentId, userEmail);

  return { success: true, message: 'Debtor report cleared.' };
}

/**
 * Clear global report when fees for a school are fully paid.
 * Called from fee payment flows (pin redeem / wallet).
 */
async function clearDebtorReportIfPaid(studentId, schoolId, balance) {
  if (!studentId || !schoolId) return false;
  if (Number(balance) > 0) return false;

  const ref = db.ref(`reportedDebtors/${studentId}/${schoolId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) return false;
  const val = snap.val();
  if (val.status !== 'active') return false;

  await ref.update({
    status: 'cleared',
    clearedAt: Date.now(),
    clearedReason: 'Fees fully paid',
    amount: 0,
  });
  return true;
}

/**
 * Collect debt info for a student across all schools (for transfer warnings / blocks).
 * - reported: active global reports (BLOCK enrollment elsewhere)
 * - outstanding: any unpaid balance found (WARN only if not reported)
 */
async function getStudentCrossSchoolDebts(studentId) {
  const id = String(studentId || '').toUpperCase();
  if (!id) return { reported: [], outstanding: [] };

  const [reportSnap, enrollSnap] = await Promise.all([
    db.ref(`reportedDebtors/${id}`).once('value'),
    db.ref(`studentEnrollments/${id}`).once('value'),
  ]);

  const reported = [];
  if (reportSnap.exists()) {
    reportSnap.forEach((c) => {
      const v = c.val();
      if (v && v.status === 'active') {
        reported.push({
          schoolId: c.key,
          schoolName: v.schoolName || c.key,
          schoolPhone: v.schoolPhone || null,
          schoolState: v.schoolState || null,
          amount: Number(v.amount) || 0,
          currency: v.currency || 'NGN',
          sessionId: v.sessionId || null,
          reportedAt: v.reportedAt || null,
          studentName: v.studentName || null,
        });
      }
    });
  }

  const schoolIds = new Set();
  reported.forEach((r) => schoolIds.add(r.schoolId));
  if (enrollSnap.exists()) {
    enrollSnap.forEach((c) => schoolIds.add(c.key));
  }

  const outstanding = [];
  await Promise.all(
    [...schoolIds].map(async (sid) => {
      // Prefer active academic context session; fall back to any feeStructure node
      const ctxSnap = await db.ref(`context/${sid}`).once('value');
      const ctx = ctxSnap.exists() ? ctxSnap.val() : {};
      let sessionId = ctx.sessionId || null;

      if (!sessionId) {
        const structRoot = await db.ref(`feeStructure/${sid}`).once('value');
        if (structRoot.exists()) {
          const keys = [];
          structRoot.forEach((c) => keys.push(c.key));
          sessionId = keys[keys.length - 1] || null;
        }
      }
      if (!sessionId) return;

      const [structSnap, feeSnap, schoolSnap, enrollmentSnap] = await Promise.all([
        db.ref(`feeStructure/${sid}/${sessionId}`).once('value'),
        db.ref(`studentFees/${id}/${sid}/${sessionId}`).once('value'),
        db.ref(`schools/${sid}`).once('value'),
        db.ref(`studentEnrollments/${id}/${sid}`).once('value'),
      ]);
      const struct = structSnap.exists() ? structSnap.val() : {};
      const fee = feeSnap.exists() ? feeSnap.val() : {};
      const classId = enrollmentSnap.exists() ? (enrollmentSnap.val() || {}).classId : null;
      const totalDue = feeDue(await dueStructure(db, sid, sessionId, struct), classId, fee);
      const totalPaid = Number(fee.totalPaid) || 0;
      const balance = Math.max(0, totalDue - totalPaid);
      if (balance <= 0) return;

      const schoolProfile = schoolSnap.exists() ? schoolSnap.val() : {};
      const alreadyReported = reported.some((r) => r.schoolId === sid);
      outstanding.push({
        schoolId: sid,
        schoolName: schoolProfile.schoolName || sid,
        schoolPhone: schoolProfile.phone || null,
        schoolState: schoolProfile.state || null,
        amount: balance,
        totalDue,
        totalPaid,
        currency: struct.currency || fee.currency || 'NGN',
        sessionId,
        reported: alreadyReported,
      });
    })
  );

  return { reported, outstanding };
}


/**
 * School Admin / Bursar: confirm that a student has paid school fees
 * for a session (full settlement or a partial amount).
 * This is the manual "Approve" path on the debtors list — not automatic.
 */
async function confirmStudentFeePayment(school, data, userEmail) {
  requireFields(data, ['studentId', 'sessionId']);
  const studentId = sanitizeString(data.studentId, 80).toUpperCase();
  const sessionId = sanitizeString(data.sessionId, 60);

  const enrollSnap = await db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value');
  if (!enrollSnap.exists()) {
    throw new Error('Student is not enrolled in this school.');
  }
  const enrollment = enrollSnap.val() || {};
  const classId = enrollment.classId || null;

  const feeStructSnap = await db.ref(`feeStructure/${school.id}/${sessionId}`).once('value');
  const feeStructure = feeStructSnap.exists() ? feeStructSnap.val() : {};
  const classFeesMap = (feeStructure.classFees && typeof feeStructure.classFees === 'object')
    ? feeStructure.classFees
    : {};
  const totalDue = feeDue(await dueStructure(db, school.id, sessionId, feeStructure), classId, null);

  const feeRef = db.ref(`studentFees/${studentId}/${school.id}/${sessionId}`);
  const feeSnap = await feeRef.once('value');
  const existing = feeSnap.exists() ? feeSnap.val() : {};
  const prevPaid = Number(existing.totalPaid) || 0;

  let newPaid;
  if (data.markFullyPaid === true || data.markFullyPaid === 'true') {
    newPaid = totalDue;
  } else if (data.amount != null && data.amount !== '') {
    const add = Number(data.amount);
    if (!Number.isFinite(add) || add <= 0) throw new Error('Enter a valid payment amount.');
    newPaid = prevPaid + add;
  } else {
    // Default Approve action = mark fully paid for this session
    newPaid = totalDue;
  }
  // Approving from a term's list settles up to that term only, and never lowers what was paid.
  let cap = totalDue;
  const term = Number(data.term) || 0;
  const full = data.amount == null || data.amount === '' || data.markFullyPaid === true || data.markFullyPaid === 'true';
  if (term && full && feeStructure.classTermFees) {
    const current = (await dueStructure(db, school.id, sessionId, feeStructure)).dueTerm;
    cap = feeDue({ ...feeStructure, dueTerm: Math.min(term, current) }, classId, null);
    newPaid = cap;
  }
  if (totalDue > 0) newPaid = Math.max(prevPaid, Math.min(newPaid, cap));
  const balance = Math.max(0, totalDue - newPaid);
  const now = Date.now();

  const payments = Object.values(existing.payments || {}); // keep earlier history
  payments.push({
    amount: Math.max(0, newPaid - prevPaid),
    method: 'manual_admin_confirm',
    confirmedBy: userEmail || 'admin',
    confirmedAt: now,
    note: sanitizeString(data.note || 'Confirmed paid by school staff', 300),
  });

  await feeRef.set({
    ...existing,
    studentId,
    schoolId: school.id,
    sessionId,
    classId,
    totalDue,
    totalPaid: newPaid,
    balance,
    currency: feeStructure.currency || existing.currency || 'NGN',
    payments,
    updatedAt: now,
    lastConfirmedAt: now,
    lastConfirmedBy: userEmail || 'admin',
  });

  // Clear global debtor report when fully paid
  if (balance <= 0) {
    try {
      await clearDebtorReportIfPaid(studentId, school.id, balance);
    } catch (_) { /* non-fatal */ }
  }

  await logAudit(
    school.id,
    'Student fee payment confirmed',
    `${studentId} · paid ₦${newPaid.toLocaleString()} / ₦${totalDue.toLocaleString()} · session ${sessionId}`,
    userEmail
  );

  return {
    success: true,
    studentId,
    sessionId,
    totalDue,
    totalPaid: newPaid,
    balance,
    message: balance <= 0
      ? 'Student marked as fully paid for this session.'
      : `Payment recorded. Outstanding balance: ₦${balance.toLocaleString()}.`,
  };
}

module.exports = {
  saveSettings,
  saveDirectoryProfile,
  getDirectoryProfile,
  addGalleryImage,
  removeGalleryImage,
  getSchoolProfile,
  saveFeeStructure,
  getFeeStructure,
  updateFeeStructure,
  deleteFeeStructure,
  getDebtors,
  reportDebtor,
  unreportDebtor,
  confirmStudentFeePayment,
  clearDebtorReportIfPaid,
  getStudentCrossSchoolDebts,
};