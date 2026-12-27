const admin = require('../utils/firebase');
const { requireFields, validateEmail, validatePassword, validatePhone, sanitizeString } = require('../utils/validators');
const { generateSchoolId, generateSlug, validateAndDecodeLogo } = require('../utils/helpers');
const { verifyReferralCode } = require('./partners');
const { logAudit } = require("./audit");
const { AppError, classifyError } = require('../utils/errors');
const crypto = require('crypto');
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const RECOVERY_TTL = 10 * 60 * 1000;
const MAX_RECOVERY_ATTEMPTS = 6;

const SECRET_QUESTIONS = [
  { id: 'q1', text: 'What was the name of your first school?' },
  { id: 'q2', text: 'What is your favorite food?' },
  { id: 'q3', text: 'What was the name of your childhood friend?' },
  { id: 'q4', text: 'What city were you born in?' },
  { id: 'q5', text: 'What was the name of your first teacher?' },
  { id: 'q6', text: 'What is the name of the street you grew up on?' },
  { id: 'q7', text: 'What was the make of your first car?' },
  { id: 'q8', text: "What is your mother's maiden name?" }
];

async function hashSecret(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) throw new Error('A recovery answer is required.');
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(normalized, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 32 * 1024 * 1024
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${Buffer.from(derived).toString('base64')}`;
}

async function verifySecret(value, encoded) {
  try {
    const [, n, r, p, saltB64, hashB64] = String(encoded || '').split('$');
    const normalized = String(value || '').trim().toLowerCase();
    if (!normalized || !saltB64 || !hashB64) return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = await scryptAsync(normalized, Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(n) || SCRYPT_N, r: Number(r) || SCRYPT_R, p: Number(p) || SCRYPT_P,
      maxmem: 32 * 1024 * 1024
    });
    return crypto.timingSafeEqual(Buffer.from(actual), expected);
  } catch {
    return false;
  }
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/**
 * Look up a school by an exact-match field under /schools.
 * Realtime Database doesn't do arbitrary WHERE queries, so this relies
 * on orderByChild against indexed fields (see database.rules.json —
 * "schools" should have .indexOn: ["phone", "email", "slug", "schoolNameLower"]).
 */
async function findSchoolByField(field, value) {
  if (!value) return null;
  const snap = await admin.db.ref('schools')
    .orderByChild(field)
    .equalTo(value)
    .limitToFirst(1)
    .once('value');

  if (!snap.exists()) return null;

  const val = snap.val();
  const key = Object.keys(val)[0];
  return { id: key, ...val[key] };
}

/**
 * Find all schools sharing a (lowercased) name, regardless of state.
 * Used to distinguish "same name, same state" (warn) from
 * "same name, different state" (allowed).
 */
async function findSchoolsByNameLower(schoolNameLower) {
  const snap = await admin.db.ref('schools')
    .orderByChild('schoolNameLower')
    .equalTo(schoolNameLower)
    .once('value');

  if (!snap.exists()) return [];

  const val = snap.val();
  return Object.keys(val).map(key => ({ id: key, ...val[key] }));
}

/**
 * Generate a unique slug for a school name by appending -2, -3, etc.
 * if the base slug is already taken. Different schools in different
 * states are still expected to have distinguishable slugs since the
 * slug is a global identifier (used in URLs).
 */
async function generateUniqueSlug(schoolName) {
  const base = generateSlug(schoolName) || 'school';
  let candidate = base;
  let suffix = 2;

  while (await findSchoolByField('slug', candidate)) {
    candidate = `${base}-${suffix}`;
    suffix++;
    if (suffix > 200) {
      // Extremely unlikely, but don't loop forever
      candidate = `${base}-${Date.now()}`;
      break;
    }
  }

  return candidate;
}

// ---------------------------------------------------------------------------
// School-admin password hashing
//
// Historically hashSecret() (which trims + lower-cases, correct for recovery
// answers) was also used for admin PASSWORDS, so existing hashes are
// case-insensitive. To avoid locking anyone out:
//   * new/reset/migrated passwords are stored as  pw2$scrypt$...  (exact case)
//   * hashes without the pw2$ prefix are "legacy": accepted when the typed
//     password matches exactly OR matches the old trimmed/lower-cased form.
// No stored hash is rewritten at login, so existing passwords keep working
// exactly as before until the owner next changes or resets them.
// ---------------------------------------------------------------------------
const PW_V2_PREFIX = 'pw2$';

async function scryptMatches(candidate, encoded) {
  try {
    const [tag, n, r, p, saltB64, hashB64] = String(encoded || '').split('$');
    if (tag !== 'scrypt' || !saltB64 || !hashB64) return false;
    const expected = Buffer.from(hashB64, 'base64');
    if (!expected.length) return false;
    const actual = await scryptAsync(String(candidate), Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(n) || SCRYPT_N, r: Number(r) || SCRYPT_R, p: Number(p) || SCRYPT_P,
      maxmem: 32 * 1024 * 1024
    });
    return crypto.timingSafeEqual(Buffer.from(actual), expected);
  } catch {
    return false;
  }
}

async function hashAdminPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(String(password), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 32 * 1024 * 1024
  });
  return `${PW_V2_PREFIX}scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${Buffer.from(derived).toString('base64')}`;
}

async function verifyAdminPassword(password, encoded) {
  if (typeof encoded !== 'string' || !encoded || password === undefined || password === null) return false;
  const pw = String(password);
  if (encoded.startsWith(PW_V2_PREFIX)) return scryptMatches(pw, encoded.slice(PW_V2_PREFIX.length));
  if (await scryptMatches(pw, encoded)) return true;          // exact (e.g. utils/passwords.js hashes)
  const legacy = pw.trim().toLowerCase();                     // original hashSecret() behaviour
  return legacy !== pw && legacy.length > 0 && scryptMatches(legacy, encoded);
}

/**
 * Find schoolAdminAuth records for an email. Uses the indexed emailNormalized field
 * first and only falls back to the older `email` field when nothing matched.
 * Returns EVERY match (not limitToFirst(1)) so a stale/duplicate record cannot
 * shadow the real one.
 */
async function findAdminAuthRecords(emailNormalized, rawEmail) {
  const attempts = [
    ['emailNormalized', emailNormalized],
    ['email', emailNormalized],
    ['email', String(rawEmail || '').trim()]
  ];
  for (const [field, value] of attempts) {
    if (!value) continue;
    const snap = await admin.db.ref('schoolAdminAuth').orderByChild(field).equalTo(value).once('value');
    if (snap.exists()) {
      const val = snap.val() || {};
      const rows = Object.keys(val).map((uid) => ({ ...val[uid], uid }));
      if (rows.length) return rows;
    }
  }
  return [];
}

const BLOCKED_SCHOOL_STATUSES = {
  suspended: ['This school account is currently suspended.', 'SCHOOL_SUSPENDED'],
  expired: ['This school account has expired. Please contact support.', 'SCHOOL_EXPIRED'],
  pending: ['This school account has not been approved yet.', 'SCHOOL_NOT_APPROVED'],
  rejected: ['This school registration was not approved.', 'SCHOOL_NOT_APPROVED'],
  cancelled: ['This school registration was cancelled.', 'SCHOOL_NOT_APPROVED'],
  deleted: ['This school account is no longer available.', 'SCHOOL_NOT_ACTIVE'],
  inactive: ['This school account is not active. Please contact support.', 'SCHOOL_NOT_ACTIVE'],
  disabled: ['This school account is not active. Please contact support.', 'SCHOOL_NOT_ACTIVE']
};

/** One approval gate shared by password login and Google login. */
function assertAdminMayAccess(account, school) {
  const accountStatus = String((account && account.status) || 'active').toLowerCase();
  if (accountStatus !== 'active') {
    throw new AppError('This school admin account is currently unavailable. Please contact support.', 403, 'ACCOUNT_INACTIVE');
  }
  if (!school) {
    throw new AppError('We could not find your school account. Please contact support.', 404, 'SCHOOL_NOT_FOUND');
  }
  const blocked = BLOCKED_SCHOOL_STATUSES[String(school.status || 'active').toLowerCase()];
  if (blocked) throw new AppError(blocked[0], 403, blocked[1]);
}

async function loadSchoolOrThrow(schoolId) {
  if (!schoolId) throw new AppError('We could not find your school account. Please contact support.', 404, 'SCHOOL_NOT_FOUND');
  const snap = await admin.db.ref(`schools/${schoolId}`).once('value');
  return snap.exists() ? (snap.val() || {}) : null;
}

/** Mint the Firebase custom token. Failures here are server problems, never "bad password". */
async function issueAdminToken(uid, schoolId) {
  try {
    const user = await admin.auth.getUser(uid);
    if (user && user.disabled) {
      throw new AppError('This sign-in has been disabled. Please contact support.', 403, 'AUTH_USER_DISABLED');
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    // Custom-only accounts may have no Firebase Auth user; that is not an error.
    if (!(e && e.code === 'auth/user-not-found')) throw e;
  }
  try {
    return await admin.auth.createCustomToken(uid, { role: 'school_admin', schoolId });
  } catch (e) {
    const c = classifyError(e);
    if (c.expected) {
      throw new AppError('We could not start your sign-in session. Please try again; if it continues, contact support.', 502, 'TOKEN_MINT_FAILED');
    }
    throw e; // already a classified backend problem (credentials, network, ...)
  }
}

/** Resolve which school-admin account a verified Google identity belongs to. */
async function resolveGoogleAdmin(decoded, emailNormalized) {
  const sameEmail = (rec) => {
    const on = normalizeEmail(rec && (rec.emailNormalized || rec.email));
    return !!on && on === emailNormalized;
  };

  // 1. Same Firebase UID (account was linked to Google already).
  const byUid = await admin.db.ref(`schoolAdminAuth/${decoded.uid}`).once('value');
  if (byUid.exists()) {
    const rec = { ...(byUid.val() || {}), uid: decoded.uid };
    if (!sameEmail(rec)) {
      throw new AppError('This Google account\'s email does not match the school administrator email on file.', 403, 'GOOGLE_EMAIL_MISMATCH');
    }
    return rec;
  }

  // 2. Verified Google email == administrator email on file (UID differs because
  //    the school registered with a password, or the Google user was created separately).
  const byEmail = await findAdminAuthRecords(emailNormalized, emailNormalized);
  if (byEmail.length) {
    const active = byEmail.find((r) => String(r.status || 'active').toLowerCase() === 'active');
    return active || byEmail[0];
  }

  // 3. Legacy Firebase-Auth-only admin (adminAccounts/{uid}, never migrated).
  const legacy = await admin.db.ref(`adminAccounts/${decoded.uid}`).once('value');
  if (legacy.exists()) {
    const rec = legacy.val() || {};
    if (rec.schoolId && sameEmail(rec)) return { uid: decoded.uid, schoolId: rec.schoolId, email: rec.email, status: 'active', legacy: true };
  }
  return null;
}

module.exports = {
  getPublicSchoolVerifications: async ({ schoolIds } = {}) => {
    const ids=[...new Set((Array.isArray(schoolIds)?schoolIds:[]).map(v=>String(v||'').trim().toUpperCase()).filter(v=>/^SCH-[A-Z0-9]{4,20}$/i.test(v)))].slice(0,50);
    if(!ids.length) return {success:true,verifications:{}};
    const snapshots=await Promise.all(ids.map(id=>admin.db.ref(`schoolVerification/${id}`).once('value')));
    const verifications={};
    snapshots.forEach((snap,index)=>{if(snap.exists()){const v=snap.val()||{};verifications[ids[index]]={verified:v.verified===true||v.status==='verified',status:v.status==='verified'?'verified':'pending',score:Number(v.score)||0,verifiedAt:v.verifiedAt||v.updatedAt||null};}});
    return {success:true,verifications};
  },
  getSecretQuestions: async () => ({ success: true, questions: SECRET_QUESTIONS }),
  findSchoolByField,
  findSchoolsByNameLower,
  generateUniqueSlug,

  createSchoolRecord: (schoolId, uid, formData, now, trialExpiry) => {
    return {
      schoolId,
      uid,
      schoolName: sanitizeString(formData.schoolName),
      schoolNameLower: sanitizeString(formData.schoolName).toLowerCase(),
      schoolType: formData.schoolType || "Primary",
      slug: formData.slug || null,
      phone: formData.phone, // already normalized to +234XXXXXXXXXX by validatePhone
      state: formData.state,
      address: sanitizeString(formData.address),
      principalName: sanitizeString(formData.principalName),
      yearFounded: formData.yearFounded || null,
      email: formData.adminEmail,
      motto: sanitizeString(formData.motto || ""),
      logoBase64: formData.logoBase64 || "",
      primaryColor: formData.primaryColor,
      secondaryColor: formData.secondaryColor,
      marketerId: formData.marketerId || null,
      schoolTier: formData.schoolTier || "direct",
      publicPortalUrl: null,
      publicPortalEnabled: false,
      customDomain: null,
      customDomainEnabled: false,
      plan: "trial",
      status: "active",
      createdAt: now,
      activatedAt: now,
      expiryDate: trialExpiry,
      suspendedAt: null,
      suspendedReason: null,
      studentLimit: 100,
      teacherLimit: 10,
      pinLimitPerTerm: 100,
      studentsCount: 0,
      teachersCount: 0,
      resultsCount: 0,
      pinsPurchased: 0,
      pinsUsed: 0,
      pinsRemaining: 100,
      totalPinsBought: 0,
      totalAmountPaid: 0,
      adminName: sanitizeString(formData.adminName),
      adminEmail: formData.adminEmail,
      nextTermBegins: "",
      teacherRemark: "Keep up the good work!",
      principalRemark: "Excellent performance. We are proud of you!",
      subscriptionExpiry: null,
      premiumModules: {
        parentPortal: false,
        attendance: false,
        fees: false,
        sms: false,
        cbt: false,
        customDomain: false,
        analytics: false
      },
      modules: {
        results: true,
        attendance: false,
        fees: false,
        cbt: false,
        timetable: false,
        sms: false,
        parentPortal: false
      }
    };
  },

  /**
   * Public action: checkSchoolSlug
   * Frontend calls this as the user types the school name, to preview
   * what slug they'd get and whether it's available.
   */
  checkSchoolSlug: async ({ schoolName, slug }) => {
    const candidateBase = slug ? generateSlug(slug) : generateSlug(schoolName);

    if (!candidateBase) {
      return { available: false, slug: "", reason: "Enter a school name first" };
    }

    const existing = await module.exports.findSchoolByField('slug', candidateBase);

    return {
      available: !existing,
      slug: candidateBase
    };
  },

  /**
   * Public action: verifyReferral
   * Frontend calls this as the user types a partner referral code, to
   * show a live valid/invalid indicator before registration submits.
   */
  verifyReferral: async ({ code }) => {
    return await verifyReferralCode(code);
  },

  registerSchool: async (rawFormData) => {
    const formData = { ...rawFormData };
    requireFields(formData, ['schoolName', 'state', 'address', 'principalName', 'adminName']);
    formData.phone = validatePhone(formData.phone);
    formData.adminEmail = validateEmail(formData.adminEmail);
    validatePassword(formData.password);
    let googleIdentity = null;
    if (formData.googleIdToken) {
      try {
        googleIdentity = await admin.auth.verifyIdToken(String(formData.googleIdToken));
        if (!googleIdentity.email || normalizeEmail(googleIdentity.email) !== normalizeEmail(formData.adminEmail) || !googleIdentity.email_verified) {
          throw new Error('Google account email must be verified and match the Admin Email Address.');
        }
      } catch (e) {
        if (/Google account email/.test(String(e.message))) throw e;
        throw new Error('Google identity verification failed. Please try Google sign-in again.');
      }
    }
    delete formData.googleIdToken;
    if (formData.logoBase64) validateAndDecodeLogo(formData.logoBase64);

    const schoolNameLower = sanitizeString(formData.schoolName).toLowerCase();
    const existingByEmail = await module.exports.findSchoolByField('email', formData.adminEmail);
    if (existingByEmail) throw new Error('This email is already registered.');
    const pendingSnap = await admin.db.ref('schoolRegistrationApplications').orderByChild('adminEmail').equalTo(formData.adminEmail).once('value');
    if (pendingSnap.exists()) {
      const pending = Object.values(pendingSnap.val()).find(a => ['pending','more_information_required','approved'].includes(a.status));
      if (pending) throw new Error('An application already exists for this email. Use the application status page or contact support.');
    }
    const pendingPhoneSnap = await admin.db.ref('schoolRegistrationApplications').orderByChild('phone').equalTo(formData.phone).once('value');
    if (pendingPhoneSnap.exists() && Object.values(pendingPhoneSnap.val()).some(a => ['pending','more_information_required','approved'].includes(a.status))) throw new Error('This phone number is already associated with a school registration application.');
    const existingByPhone = await module.exports.findSchoolByField('phone', formData.phone);
    if (existingByPhone) throw new Error(existingByPhone.schoolNameLower === schoolNameLower ? 'A school with this name and phone number is already registered.' : 'This phone number is already registered to another school.');
    const sameNameSchools = await module.exports.findSchoolsByNameLower(schoolNameLower);
    const sameNameSameState = sameNameSchools.find(s => s.state === formData.state);
    if (sameNameSameState && !formData.confirmDuplicateName) return { success:false, requiresConfirmation:true, error:`A school named "${formData.schoolName}" already exists in ${formData.state}. If this is a different school, please confirm to continue.` };

    const recoveryQuestions = Array.isArray(formData.recoveryQuestions) ? formData.recoveryQuestions.slice(0,5) : [];
    if (recoveryQuestions.length !== 5 || new Set(recoveryQuestions.map(q => String(q.questionId || '').trim())).size !== 5) throw new Error('Please set five different account recovery questions.');
    const questionRecords = {};
    for (const q of recoveryQuestions) {
      if (!q.questionId || !q.question || !q.answer || String(q.answer).trim().length < 2) throw new Error('Please provide an answer for every recovery question.');
      questionRecords[q.questionId] = { question:sanitizeString(q.question,200), answerHash:await hashSecret(q.answer) };
    }


    const referralResult = await verifyReferralCode(formData.referralCode);
    const now = Date.now();
    const applicationId = admin.db.ref('schoolRegistrationApplications').push().key;
    const slug = await module.exports.generateUniqueSlug(formData.schoolName);
    const passwordHash = await hashAdminPassword(formData.password);
    const applicant = {
      applicationId, status:'pending', stage:'submitted', submittedAt:now, updatedAt:now,
      schoolName:sanitizeString(formData.schoolName), schoolNameLower, schoolType:formData.schoolType || 'Primary',
      phone:formData.phone, state:sanitizeString(formData.state), address:sanitizeString(formData.address),
      principalName:sanitizeString(formData.principalName), yearFounded:formData.yearFounded || null,
      motto:sanitizeString(formData.motto || ''), logoBase64:formData.logoBase64 || '',
      primaryColor:formData.primaryColor || '#5B6EF5', secondaryColor:formData.secondaryColor || '#F0C040',
      adminEmail:formData.adminEmail, adminName:sanitizeString(formData.adminName),
      googleUid:googleIdentity?.uid || null, authProvider:googleIdentity ? 'google' : 'password',
      passwordHash, secretQuestions:questionRecords, slug,
      marketerId:referralResult.marketerId || null, schoolTier:referralResult.valid ? 'marketer' : 'direct',
      organisation:{ registrationNumber:sanitizeString(formData.organisationRegistrationNumber || ''), legalName:sanitizeString(formData.legalName || '') },
      educationAuthority:{ authorityName:sanitizeString(formData.authorityName || ''), registrationNumber:sanitizeString(formData.authorityRegistrationNumber || '') },
      applicantIdentity:{ idType:sanitizeString(formData.applicantIdType || ''), applicantRole:sanitizeString(formData.applicantRole || '') },
      scores:{ organisation:0, authority:0, identity:0, total:0, threshold:75 },
      verification:{ organisation:'pending', authority:'pending', identity:'pending', authorisation:'pending' },
      review:{ notes:'', history:[{action:'submitted',by:'applicant',at:now}] }
    };
    await admin.db.ref(`schoolRegistrationApplications/${applicationId}`).set(applicant);
    return { success:true, applicationId, status:'pending', email:formData.adminEmail, createdAt:now, message:'Your application has been created. Upload the four required evidence files to complete submission.' };
  },

  uploadRegistrationDocument: async ({ applicationId, email, document }) => {
    if (!applicationId || !email || !document) throw new Error('Application, email and document are required.');
    const ref=admin.db.ref(`schoolRegistrationApplications/${applicationId}`);
    const snap=await ref.once('value');
    if (!snap.exists() || normalizeEmail(snap.val().adminEmail)!==normalizeEmail(email)) throw new Error('Application not found.');
    const app=snap.val();
    if (!['pending','more_information_required'].includes(app.status)) throw new Error('This application is not accepting documents.');
    const category=String(document.category||'');
    if (!['organisation','authority','identity','authorisation'].includes(category)) throw new Error('Invalid verification document category.');
    const mimeType=String(document.mimeType||'');
    const validImage=['image/jpeg','image/png'].includes(mimeType) && /^data:image\/(jpeg|png);base64,/i.test(document.base64||'');
    const validPdf=mimeType==='application/pdf' && /^data:application\/pdf;base64,/i.test(document.base64||'');
    if ((!validImage && !validPdf) || typeof document.base64!=='string') throw new Error('Upload a valid JPG, PNG or PDF document.');
    const sizeBytes=Buffer.byteLength(document.base64.split(',')[1]||'','base64');
    if (!sizeBytes || sizeBytes>4*1024*1024) throw new Error('Each decoded document must be no larger than 4 MB.');
    const record={category,fileName:sanitizeString(document.fileName||`${category}.${validPdf?'pdf':'jpg'}`,180),mimeType,documentType:validPdf?'pdf':'image',base64:document.base64,sizeBytes,uploadedAt:Date.now(),reviewStatus:'pending'};
    await ref.child(`documents/${category}`).set(record);
    const now=Date.now();
    await ref.update({updatedAt:now});
    await ref.child('review/history').push().set({action:'document_uploaded',by:'applicant',detail:category,at:now});
    return {success:true,category,sizeBytes};
  },

  getRegistrationStatus: async ({ applicationId, email }) => {
    if (!applicationId || !email) throw new Error('Application reference and email are required.');
    const snap = await admin.db.ref(`schoolRegistrationApplications/${applicationId}`).once('value');
    if (!snap.exists() || normalizeEmail(snap.val().adminEmail) !== normalizeEmail(email)) throw new Error('Application not found. Check your details.');
    const a = snap.val();
    return { success:true, applicationId, status:a.status, stage:a.stage, adminNote:a.adminNote || '', submittedAt:a.submittedAt, updatedAt:a.updatedAt, schoolId:a.schoolId || null };
  },

  cancelRegistration: async ({ applicationId, email }) => {
    if (!applicationId || !email) throw new Error('Application reference and email are required.');
    const ref = admin.db.ref(`schoolRegistrationApplications/${applicationId}`);
    const snap = await ref.once('value');
    if (!snap.exists() || normalizeEmail(snap.val().adminEmail) !== normalizeEmail(email)) throw new Error('Application not found.');
    const a = snap.val();
    if (!['pending','more_information_required'].includes(a.status)) throw new Error('This application can no longer be cancelled.');
    await ref.update({ status:'cancelled', updatedAt:Date.now(), review:{ ...(a.review || {}), history:[...((a.review || {}).history || []),{action:'cancelled',by:'applicant',at:Date.now()}] } });
    return { success:true, message:'Application cancelled. The record is retained for audit purposes.' };
  },

  googleSchoolLogin: async ({ idToken }) => {
    if (!idToken) throw new AppError('Google sign-in token is required.', 400, 'GOOGLE_TOKEN_MISSING');

    let decoded;
    try {
      decoded = await admin.auth.verifyIdToken(String(idToken));
    } catch (e) {
      const code = String((e && e.code) || '');
      const msg = String((e && e.message) || '');
      if (code === 'auth/id-token-expired') {
        throw new AppError('Your Google sign-in expired before it could be checked. Please try again.', 401, 'GOOGLE_TOKEN_EXPIRED');
      }
      if (/incorrect "(aud|iss)"/i.test(msg)) {
        throw new AppError('This Google sign-in was issued for a different Firebase project than the server is using. Please contact support.', 500, 'GOOGLE_WRONG_PROJECT');
      }
      if (code === 'auth/user-disabled') {
        throw new AppError('This sign-in has been disabled. Please contact support.', 403, 'AUTH_USER_DISABLED');
      }
      if (/^auth\/(argument-error|invalid-id-token|invalid-argument|id-token-revoked)$/.test(code)) {
        throw new AppError('Google sign-in could not be verified. Please try again.', 401, 'GOOGLE_TOKEN_INVALID');
      }
      throw e; // server-side problem: let it be classified honestly
    }

    const emailNormalized = normalizeEmail(decoded.email);
    if (!emailNormalized) {
      throw new AppError('Your Google account did not share an email address.', 403, 'GOOGLE_EMAIL_MISSING');
    }
    if (decoded.email_verified !== true) {
      throw new AppError('Your Google email address is not verified, so it cannot be matched to a school account.', 403, 'GOOGLE_EMAIL_UNVERIFIED');
    }

    const account = await resolveGoogleAdmin(decoded, emailNormalized);
    if (!account) {
      throw new AppError('This Google account is not linked to an approved school administrator account. Pending applications cannot access school administration.', 403, 'GOOGLE_NOT_APPROVED');
    }

    const school = await loadSchoolOrThrow(account.schoolId);
    assertAdminMayAccess(account, school);

    // Token is minted for the ACCOUNT's uid (which owns adminAccounts/{uid}), not
    // necessarily the uid of the Google popup user.
    const customToken = await issueAdminToken(account.uid, account.schoolId);
    return { success: true, customToken, schoolId: account.schoolId, authProvider: 'google' };
  },

  schoolLogin: async ({ email, password }) => {
    const emailNormalized = normalizeEmail(email);
    if (!emailNormalized || !password) {
      throw new AppError('Please enter your email and password.', 400, 'MISSING_FIELDS');
    }

    const candidates = await findAdminAuthRecords(emailNormalized, email);

    // Same answer for "no such email" and "wrong password" (no account enumeration),
    // and the password is checked BEFORE any status is revealed.
    let account = null;
    for (const candidate of candidates) {
      if (await verifyAdminPassword(password, candidate.passwordHash)) { account = candidate; break; }
    }
    if (!account) {
      throw new AppError('Unable to sign in. Please check your email and password and try again.', 401, 'INVALID_CREDENTIALS');
    }

    const school = await loadSchoolOrThrow(account.schoolId);
    assertAdminMayAccess(account, school);

    const customToken = await issueAdminToken(account.uid, account.schoolId);
    return { success: true, customToken, schoolId: account.schoolId };
  },

  startPasswordRecovery: async ({ email }) => {
    const emailNormalized = normalizeEmail(email);
    if (!emailNormalized) throw new Error('Please enter your email address.');

    const now = Date.now();
    const lockKey = crypto.createHash('sha256').update(emailNormalized).digest('hex');
    const lockRef = admin.db.ref(`schoolAdminRecoveryLocks/${lockKey}`);
    const lockSnap = await lockRef.once('value');
    const lock = lockSnap.val() || {};
    if (lock.lockedUntil && lock.lockedUntil > now) {
      throw new Error('Too many recovery attempts. Please wait a while and try again.');
    }

    const snap = await admin.db.ref('schoolAdminAuth')
      .orderByChild('emailNormalized')
      .equalTo(emailNormalized)
      .limitToFirst(1)
      .once('value');

    if (!snap.exists()) {
      throw new Error('If that email belongs to a School Admin account, recovery can continue. Please check the email and try again.');
    }

    const values = snap.val();
    const uid = Object.keys(values)[0];
    const account = values[uid];

    const questions = Object.entries(account.secretQuestions || {}).map(([questionId, q]) => ({
      questionId,
      question: q.question
    }));

    if (questions.length < 4) {
      throw new Error('Password recovery is not available for this account. Please contact support.');
    }

    const shuffled = questions.sort(() => Math.random() - 0.5).slice(0, 3);
    const challengeToken = crypto.randomBytes(32).toString('hex');

    await admin.db.ref(`schoolAdminRecovery/${challengeToken}`).set({
      uid,
      schoolId: account.schoolId,
      emailNormalized,
      questionIds: shuffled.map(q => q.questionId),
      currentIndex: 0,
      correctCount: 0,
      attempts: 0,
      expiresAt: now + RECOVERY_TTL,
      createdAt: now
    });

    return {
      success: true,
      recoveryToken: challengeToken,
      question: shuffled[0].question,
      questionNumber: 1,
      totalQuestions: 3
    };
  },

  verifyPasswordRecoveryAnswer: async ({ recoveryToken, answer }) => {
    if (!recoveryToken || !answer) throw new Error('Please provide your answer.');

    const ref = admin.db.ref(`schoolAdminRecovery/${recoveryToken}`);
    const snap = await ref.once('value');
    if (!snap.exists()) throw new Error('This recovery session has expired. Please start again.');

    const challenge = snap.val();
    if (challenge.expiresAt < Date.now()) {
      await ref.remove();
      throw new Error('This recovery session has expired. Please start again.');
    }

    if (challenge.attempts >= MAX_RECOVERY_ATTEMPTS) {
      await ref.remove();
      throw new Error('Too many incorrect attempts. Please start the recovery process again later.');
    }

    const accountSnap = await admin.db.ref(`schoolAdminAuth/${challenge.uid}`).once('value');
    if (!accountSnap.exists()) throw new Error('We could not verify this account. Please contact support.');
    const account = accountSnap.val();

    const questionId = challenge.questionIds[challenge.currentIndex];
    const question = account.secretQuestions?.[questionId];
    if (!question) throw new Error('This recovery session is no longer valid. Please start again.');

    const valid = await verifySecret(answer, question.answerHash);
    const attempts = Number(challenge.attempts || 0) + 1;

    if (!valid) {
      await ref.update({ attempts });
      if (attempts >= MAX_RECOVERY_ATTEMPTS) {
        const lockKey = crypto.createHash('sha256').update(challenge.emailNormalized).digest('hex');
        await admin.db.ref(`schoolAdminRecoveryLocks/${lockKey}`).set({
          lockedUntil: Date.now() + (15 * 60 * 1000),
          createdAt: Date.now()
        });
        await ref.remove();
        throw new Error('Too many incorrect answers. Please wait and try again later.');
      }
      throw new Error('That answer does not match. Please try again.');
    }

    const nextIndex = Number(challenge.currentIndex || 0) + 1;
    const correctCount = Number(challenge.correctCount || 0) + 1;

    if (correctCount >= 3) {
      const resetToken = crypto.randomBytes(32).toString('hex');
      await admin.db.ref(`schoolAdminPasswordResets/${resetToken}`).set({
        uid: challenge.uid,
        schoolId: challenge.schoolId,
        expiresAt: Date.now() + RECOVERY_TTL,
        createdAt: Date.now()
      });
      await ref.remove();
      return { success: true, verified: true, resetToken };
    }

    await ref.update({
      currentIndex: nextIndex,
      correctCount,
      attempts
    });

    const nextQuestionId = challenge.questionIds[nextIndex];
    const nextQuestion = account.secretQuestions?.[nextQuestionId];
    return {
      success: true,
      verified: false,
      question: nextQuestion.question,
      questionNumber: correctCount + 1,
      totalQuestions: 3
    };
  },

  migrateLegacySchoolAdmin: async (uid, { password, recoveryQuestions }) => {
    if (!uid || !password) throw new Error('Please sign in again to complete account setup.');
    validatePassword(password);

    const mappingSnap = await admin.db.ref(`adminAccounts/${uid}`).once('value');
    if (!mappingSnap.exists()) throw new Error('School admin account could not be found.');

    const mapping = mappingSnap.val();
    const existing = await admin.db.ref(`schoolAdminAuth/${uid}`).once('value');
    if (existing.exists()) return { success: true, alreadyConfigured: true };

    if (!Array.isArray(recoveryQuestions) || recoveryQuestions.length !== 5) {
      throw new Error('Please set all five account recovery questions.');
    }

    const ids = recoveryQuestions.map(q => String(q.questionId || '').trim());
    if (new Set(ids).size !== 5 || recoveryQuestions.some(q => !q.questionId || !q.question || !q.answer || String(q.answer).trim().length < 2)) {
      throw new Error('Please choose five different recovery questions and answer each one.');
    }

    const secretQuestions = {};
    for (const q of recoveryQuestions) {
      secretQuestions[q.questionId] = {
        question: sanitizeString(q.question, 200),
        answerHash: await hashSecret(q.answer)
      };
    }

    await admin.db.ref(`schoolAdminAuth/${uid}`).set({
      uid,
      schoolId: mapping.schoolId,
      email: normalizeEmail(mapping.email),
      emailNormalized: normalizeEmail(mapping.email),
      passwordHash: await hashAdminPassword(password),
      secretQuestions,
      createdAt: mapping.createdAt || Date.now(),
      updatedAt: Date.now(),
      status: 'active',
      migratedFromFirebaseAuth: true
    });

    return { success: true, migrated: true };
  },

  resetSchoolPassword: async ({ resetToken, newPassword }) => {
    if (!resetToken || !newPassword) throw new Error('Please enter a new password.');
    validatePassword(newPassword);

    const resetRef = admin.db.ref(`schoolAdminPasswordResets/${resetToken}`);
    const snap = await resetRef.once('value');
    if (!snap.exists() || snap.val().expiresAt < Date.now()) {
      if (snap.exists()) await resetRef.remove();
      throw new Error('This password reset session has expired. Please start again.');
    }

    const data = snap.val();
    const passwordHash = await hashAdminPassword(newPassword);

    await admin.db.ref(`schoolAdminAuth/${data.uid}`).update({
      passwordHash,
      updatedAt: Date.now()
    });

    await resetRef.remove();

    // Revoke any Firebase sessions issued for this custom admin identity.
    // The next login will receive a fresh signed token.
    try { await admin.auth.revokeRefreshTokens(data.uid); } catch {}

    return { success: true, message: 'Password reset successfully.' };
  }
};

module.exports.hashAdminPassword = hashAdminPassword;
module.exports.verifyAdminPassword = verifyAdminPassword;
