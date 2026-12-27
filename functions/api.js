'use strict';

/**
 * My School Backend API - Single Entry Point
 */

const {
  verifyToken,
  getSchoolFromUid,
  getTeacherFromUid,
  getBursarFromUid,
  getOfficeFromUid,
  getSchool,
  isSuperAdmin
} = require('./utils/auth');

const {
  success,
  error,
  unauthorized,
  forbidden,
  badRequest,
  serverError,
  cors
} = require('./utils/responses');

// Service Imports
const walletService        = require('./services/wallet');
const pinsService          = require('./services/pins');
const resultsService       = require('./services/results');
const studentsService      = require('./services/students');
const teachersService      = require('./services/teachers');
const settingsService      = require('./services/settings');
const credentialsExport   = require('./services/credentialsExport');
const announcementsService = require('./services/announcements');
const newslettersService = require('./services/newsletters');
const admissionsService = require('./services/admissions');
const promotionsService = require('./services/promotions');
const awardsService        = require('./services/awards');
const academicService      = require('./services/academic');
const timetableService     = require('./services/timetable');
// commissionService intentionally not imported — see note near
// SCHOOL_ROUTES below on why "writeCommission" was removed as a route.
const calendarService      = require('./services/calendar');
const dashboardService     = require('./services/dashboard');
const historyService       = require('./services/history');
const teacherService       = require('./services/teacher'); // ← NEW
const bursarService        = require('./services/bursar');
const officesService       = require('./services/offices');
const officeCommsService   = require('./services/officeComms');
const officeHub            = require('./services/officeHub');
const subAccountsService   = require('./services/subAccounts');
const attendanceService    = require('./services/attendance');
const idCardsService       = require('./services/idCards');
const eduService           = require('./services/educationhub'); // ← NEW
const platformService      = require('./services/partners'); // ← NEW: super admin panel (schools, audit log, platform settings)
// ADD THIS ONE LINE at the end of your imports
const marketplaceService   = require('./services/marketplace');
const transcriptsService = require('./services/transcripts');
const pricingService       = require('./services/pricing'); // Financial Core Phase 2
const ledgerService        = require('./services/ledger');  // Financial Core Phase 2
const walletEngine         = require('./services/walletEngine'); // Financial Core Phase 2
const paymentCoreAdapter   = require('./services/paymentCoreAdapter'); // Financial Core Phase 3
const domainAliasesService = require('./services/domainAliases');
const billingService       = require('./services/billing'); // Phase 5
const shopService          = require('./services/shop'); // Phase 5
const withdrawalsService   = require('./services/withdrawals'); // Phase 4
const websiteSubscription  = require('./services/websiteSubscription'); // Phase 8
const walletPayments       = require('./services/walletPayments'); // Phase 6
const schoolPoliciesService = require('./services/schoolPolicies');
const monetizationService = require('./services/monetization');
const adCampaignsService = require('./services/adCampaigns');
const salaryService        = require('./services/salary');
const examinationsService  = require('./services/examinations');
const intelligenceService  = require('./services/intelligence');
const platformCommunityService = require('./services/platform-community');
const { rateLimit } = require('./utils/rateLimit');

// Compatibility bridge: every school API action that receives a Student ID
// accepts the current ID or any previously issued alias. Internally, existing
// records remain keyed by their stable canonical database ID.
async function canonicalizeStudentReferences(value, cache = new Map()) {
  if (Array.isArray(value)) {
    return Promise.all(value.map(item => canonicalizeStudentReferences(item, cache)));
  }
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'studentId' && typeof item === 'string' && item.trim()) {
      const supplied = item.trim().toUpperCase();
      if (!cache.has(supplied)) {
        cache.set(supplied, await studentsService.resolveStudentId(supplied));
      }
      out[key] = cache.get(supplied);
    } else if (key === 'studentIds' && Array.isArray(item)) {
      out[key] = await Promise.all(item.map(async id => {
        const supplied = String(id || '').trim().toUpperCase();
        if (!supplied) return id;
        if (!cache.has(supplied)) cache.set(supplied, await studentsService.resolveStudentId(supplied));
        return cache.get(supplied);
      }));
    } else {
      out[key] = await canonicalizeStudentReferences(item, cache);
    }
  }
  return out;
}

const SCHOOL_AI_ROUTES = {
  getSchoolAIConfig: (s,d,e) => intelligenceService.getSchoolAIConfig(s.id),
  saveSchoolAIProvider: (s,d,e) => intelligenceService.saveSchoolAIProvider(s.id,d||{}, e?.id||e),
  activateSchoolAIProvider: (s,d,e) => intelligenceService.setSchoolAIActive(s.id,d||{}, e?.id||e),
  removeSchoolAIProvider: (s,d,e) => intelligenceService.removeSchoolAIProvider(s.id,d||{}),
  testSchoolAIProvider: (s,d,e) => intelligenceService.testSchoolProvider(s.id,d||{}),
  saveSchoolAIMemory: (s,d,e) => intelligenceService.saveSchoolAIMemory(s.id,d||{}, e?.id||e),
  setSchoolBackgroundMonitoring: (s,d,e) => intelligenceService.setSchoolBackgroundMonitoring(s.id,d||{}, e?.id||e),
};

const SCHOOL_ROUTES = {
  createAcademicTranscript: (s,d,e) => transcriptsService.create(s,d,e),
  generateAutomaticTranscript: (s,d,e) => transcriptsService.createAutomatic(s,d,e),
  listAcademicTranscripts: (s,d,e) => transcriptsService.list(s,d||{}),
  getAcademicTranscript: (s,d,e) => transcriptsService.get(s,d||{}),
  listTranscriptRequests: (s,d,e) => transcriptsService.listRequests(s),
  updateTranscriptRequest: (s,d,e) => transcriptsService.updateRequest(s,d||{},e),
  revokeAcademicTranscript: (s,d,e) => transcriptsService.revoke(s,d||{},e),
  // === EXISTING ADMIN ROUTES ===
  loadDashboardData: (s, d, e) => dashboardService.loadDashboardData(s),
  // School-controlled optional policies (PIN requirement / indebtedness restriction / transfer debt clearance)
  getSchoolPolicies:  (s, d, e) => schoolPoliciesService.getSchoolPolicies(s),
  saveSchoolPolicies: (s, d, e) => schoolPoliciesService.saveSchoolPolicies(s, d || {}, e),
  getHistoryData:    (s, d, e) => historyService.getHistoryData(s, d, e),

  // Admissions inbox (applicants submit via admissions.html directly to
  // Firebase; this is the School Admin side of that same data).
  listAdmissions:          (s, d, e) => admissionsService.listAdmissions(s),
  updateAdmissionStatus:   (s, d, e) => admissionsService.updateAdmissionStatus(s, d, e),
  deleteAdmission:         (s, d, e) => admissionsService.deleteAdmission(s, d, e),

  // End-of-session class promotion (configurable automatic/manual, always
  // requires an explicit admin confirmation before anyone actually moves).
  getPromotionSettings:    (s, d, e) => promotionsService.getPromotionSettings(s),
  savePromotionSettings:   (s, d, e) => promotionsService.savePromotionSettings(s, d, e),
  setClassPromotionPath:   (s, d, e) => promotionsService.setClassPromotionPath(s, d, e),
  calculatePromotions:     (s, d, e) => promotionsService.calculatePromotions(s, d),
  applyPromotions:         (s, d, e) => promotionsService.applyPromotions(s, d, e),

  createCalendarEvent: (s, d, e) => calendarService.createCalendarEvent(s, d, e),
  getCalendarEvents:   (s, d, e) => calendarService.getCalendarEvents(s, d, e),
  deleteCalendarEvent: (s, d, e) => calendarService.deleteCalendarEvent(s, d, e),

  fundWallet: (s, d, e) => walletService.fundWallet(s, d, e),
  // PaymentCore deposits (auto-credit after verify — does not replace manual fundWallet)
  createWalletDeposit: async (s, d, e) => paymentCoreAdapter.createDeposit({
    accountType: 'school',
    ownerId: s.id,
    amount: d.amount,
    customerEmail: d.customerEmail || e,
    customerName: d.customerName || s.schoolName || '',
    customerPhone: d.customerPhone || '',
    currency: d.currency || 'NGN',
    redirectUrl: d.redirectUrl || '',
    actor: e,
    metadata: d.metadata || {},
  }),
  verifyWalletDeposit: async (s, d, e) => paymentCoreAdapter.verifyDeposit(d.txRef || d.tx_ref),
  resolveWalletDeposit: async (s, d, e) => paymentCoreAdapter.resolvePayment(d.txRef || d.tx_ref, { actor: e }),
  // Phase 5 — Billing
  createBilling:       (s, d, e) => billingService.createBilling(s, d, e),
  listSchoolBillings:  (s, d, e) => billingService.listSchoolBillings(s, d),
  cancelBilling:       (s, d, e) => billingService.cancelBilling(s, d, e),
  // Phase 5 — Shop
  createShopProduct:   (s, d, e) => shopService.createProduct(s, d, e),
  updateShopProduct:   (s, d, e) => shopService.updateProduct(s, d, e),
  listShopProducts:    (s, d, e) => shopService.listProducts(s, d),
  listShopOrders:      (s, d, e) => shopService.listSchoolOrders(s, d),
  // Teacher salaries (School Wallet → Teacher Wallet)
  upsertSalarySchedule: (s, d, e) => salaryService.upsertSalarySchedule(s, d, e),
  listSalarySchedules:  (s, d, e) => salaryService.listSalarySchedules(s),
  listSalaryPayments:   (s, d, e) => salaryService.listSalaryPayments(s, d),
  paySalaryNow:         (s, d, e) => salaryService.paySalaryNow(s, d, e),
  // School ledger (financial core)
  getSchoolLedger: async (s, d, e) => {
    const limit = Math.min(parseInt(d.limit, 10) || 50, 200);
    const entries = await ledgerService.getEntriesForOwner('school', s.id, limit);
    return { entries };
  },
  officeClockIn: (s,d,e) => officesService.clock(s,e,'in'),
  officeClockOut: (s,d,e) => officesService.clock(s,e,'out'),
  createSchoolOffice: (s,d,e) => officesService.create(s,d,(e&&e.fullName)||e||'School Admin'),
  listSchoolOffices: (s,d,e) => officesService.list(s),
  updateSchoolOffice: (s,d,e) => officesService.update(s,d,(e&&e.fullName)||e||'School Admin'),
  getOfficeAttendance: (s,d,e) => officesService.attendance(s,d),
  getOfficeSignInHistory: (s,d,e) => officesService.signIns(s),
  getOfficeOperationsOverview: (s,d,e) => officesService.operationsOverview(s),
  getOfficeStructure: (s,d,e) => officesService.structure(s),
  saveOfficeStructure: (s,d,e) => officesService.saveStructure(s,d||{},(e&&e.fullName)||(typeof e==='string'&&e)||'School Admin'),
  getOfficeCommsTracker: (s,d,e) => officeCommsService.adminTracker(s,d||{}),
  nudgeOfficeMessage: (s,d,e) => officeCommsService.adminNudge(s,d||{},(e&&e.fullName)||(typeof e==='string'&&e)||'Central Admin'),
  getSchoolAuditLog: async (s, d, e) => {
    const db = require('./utils/firebase').db;
    const [snap, legacySnap] = await Promise.all([
      db.ref('auditLogs').orderByChild('schoolId').equalTo(s.id).once('value'),
      db.ref(`auditLog/${s.id}`).once('value'),
    ]);
    const limit = Math.min(Math.max(parseInt(d && d.limit, 10) || 10, 1), 100);
    const offset = Math.max(0, parseInt(d && d.offset, 10) || 0);
    const entries = [];
    if (snap.exists()) snap.forEach(c => {
      const row = c.val() || {};
      entries.push({ id: c.key, ...row });
    });
    if (legacySnap.exists()) legacySnap.forEach(c => {
      const row = c.val() || {};
      entries.push({ id: c.key, ...row, source: 'legacy' });
    });
    const seen = new Set();
    const unique = entries.filter(row => {
      const key = `${row.action || ''}|${row.detail || ''}|${row.timestamp || 0}`;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
    unique.sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
    const page = unique.slice(offset, offset + limit + 1);
    const hasMore = page.length > limit;
    return { entries: page.slice(0, limit), hasMore, nextOffset: offset + Math.min(limit, page.length) };
  },
  getSchoolWalletBalance: async (s, d, e) => walletEngine.getWalletBalance('school', s.id),

  // Phase 4 — School withdrawal request
  requestSchoolWithdrawal: (s, d, e) => withdrawalsService.requestWithdrawal({
    accountType: 'school', ownerId: s.id, amount: d.amount,
    bankName: d.bankName, accountNumber: d.accountNumber, accountName: d.accountName,
    note: d.note, actor: e,
  }),
  listSchoolWithdrawals: (s, d, e) => withdrawalsService.listWithdrawals({ accountType: 'school', ownerId: s.id, status: d.status }),
  getSchoolEngineWallet: (s, d, e) => walletEngine.getWalletBalance('school', s.id),
  // Phase 8 — Website subscription
  getWebsiteSubscription: (s, d, e) => websiteSubscription.getSubscription(s.id),
  getWebsiteSchool: (s, d, e) => websiteSubscription.getWebsiteSchool(s.id),
  activateWebsiteSubscription: (s, d, e) => websiteSubscription.activateSubscription({
    schoolId: s.id,
    plan: d.plan,
    autoRenew: d.autoRenew,
    actor: e,
    websiteSlug: d.websiteSlug,
  }),
  setWebsiteAutoRenew: (s, d, e) => websiteSubscription.setAutoRenew(s.id, d.autoRenew, e),
  cancelWebsiteSubscription: (s, d, e) => websiteSubscription.cancelSubscription(s.id, e),
  upsertWebsiteSchool: (s, d, e) => websiteSubscription.upsertWebsiteSchool(s.id, d.website || d, e),
  listSchoolDomains: (s, d, e) => domainAliasesService.listSchoolDomains(s.id),
  addSchoolDomain: (s, d, e) => domainAliasesService.addSchoolDomain(s, d.domain),
  deleteSchoolDomain: (s, d, e) => domainAliasesService.deleteSchoolDomain(s, d.domain),
  // School Result PIN selling price (student pays this; platform gen fee is separate)
  getResultPinSellingPrice: async (s, d, e) => {
    const platformGenFee = (await pricingService.getPinPrice()).pricePerPin;
    const selling = await walletPayments.getSchoolResultSellingPrice(s.id, platformGenFee);
    return {
      resultPinSellingPrice: selling,
      platformGenerationFee: platformGenFee,
      schoolMargin: Math.max(0, selling - platformGenFee),
    };
  },
  setResultPinSellingPrice: (s, d, e) => walletPayments.setSchoolResultSellingPrice(s.id, d.price ?? d.resultPinSellingPrice, e),

  // School admin: what an issued transcript costs (charged to the school wallet) + current wallet balance.
  getTranscriptFee: async (s, d, e) => {
    const t = await pricingService.getTranscriptFee();
    let balance = null;
    try { balance = (await walletEngine.getWalletBalance('school', s.id)); } catch (_) {}
    return { fee: t.fee, currency: t.currency, walletBalance: balance && typeof balance === 'object' ? (balance.balance ?? balance.available ?? null) : balance };
  },

  getWebsitePricingQuote: async (s, d, e) => {
    const pricingService = require('./services/pricing');
    const plan = await pricingService.getWebsitePlanPriceUsd(d.plan || 'annual');
    const fx = await pricingService.convertUsdToNgn(plan.amountUsd);
    return { plan: plan.plan, amountUsd: plan.amountUsd, amountNgn: fx.ngn, rate: fx.rate };
  },



  getWallet:  (s, d, e) => walletService.getWallet(s),
  getPaymentDetails: (s, d, e) => walletService.getPaymentDetails(s),

  generateResultPins: (s, d, e) => pinsService.generateResultPins(s, d, e),
  generateFeePins:    (s, d, e) => pinsService.generateFeePins(s, d, e),
  getResultPins:      (s, d, e) => pinsService.getResultPins(s),
  getFeePins:         (s, d, e) => pinsService.getFeePins(s),


  // Attendance (admin register + config)
  getAttendanceConfig:              (s, d, e) => attendanceService.getAttendanceConfig(s),
  saveAttendanceConfig:             (s, d, e) => attendanceService.saveAttendanceConfig(s, d, e),
  adminGetWeeklyAttendance:         (s, d, e) => attendanceService.adminGetWeeklyAttendance(s, d),
  adminGetTermAttendanceRegister:   (s, d, e) => attendanceService.adminGetTermAttendanceRegister(s, d),
  adminRecomputeTermAttendanceRegister: (s, d, e) => attendanceService.adminRecomputeTermAttendanceRegister(s, d, e),
  adminGetTermAttendanceTotals:     (s, d, e) => attendanceService.adminGetTermAttendanceTotals(s, d || {}),
  adminSaveTermAttendanceTotals:    (s, d, e) => attendanceService.adminSaveTermAttendanceTotals(s, d || {}, e),

  // ID card templates
  getIDCardTemplate:  (s, d, e) => idCardsService.getIDCardTemplate(s),
  saveIDCardTemplate: (s, d, e) => idCardsService.saveIDCardTemplate(s, d, e),

  // Raw results listing for admin (API, not client Firebase)
  listRawResults: (s, d, e) => resultsService.listRawResults(s, d),
  adminGetRawScoreDraft: (s, d, e) => resultsService.adminGetRawScoreDraft(s, d || {}),
  adminSaveRawScoreDraft: (s, d, e) => resultsService.adminSaveRawScoreDraft(s, d || {}, e),
  adminSubmitRawScores: (s, d, e) => resultsService.adminSubmitRawScores(s, d || {}, e),
  listPublishedResults: (s, d, e) => resultsService.listPublishedResults(s, d || {}),
  getResultAssessment: (s, d, e) => resultsService.getResultAssessment(s, d || {}),
  bulkManualPublishResults: (s, d, e) => resultsService.bulkManualPublishResults(s, d || {}, e),
  adminUnlockPublishedResult: (s, d, e) => resultsService.adminUnlockPublishedResult(s, d || {}, e),

  processResults: (s, d, e) => resultsService.processResults(s, d, e),
  publishResults: (s, d, e) => resultsService.publishResults(s, d, e),
  // School-admin result control: one preview for raw / draft / published, edit raw scores,
  // undo drafts back to raw, and see where every class/term sits in the pipeline.
  getResultDetail:        (s, d, e) => require('./services/resultControl').getResultDetail(s, d || {}),
  updateRawResult:        (s, d, e) => require('./services/resultControl').updateRawResult(s, d || {}, e),
  removeRawSubject:      (s, d, e) => require('./services/resultControl').removeRawSubject(s, d || {}, e),
  undoDraftResults:       (s, d, e) => require('./services/resultControl').undoDraftResults(s, d || {}, e),
  undoPublishedResults:   (s, d, e) => require('./services/resultControl').undoPublishedResults(s, d || {}, e),
  deleteResultRecords:    (s, d, e) => require('./services/resultControl').deleteResultRecords(s, d || {}, e),
  getProcessingOverview:  (s, d, e) => require('./services/resultControl').getProcessingOverview(s),

  // Examinations — school admin review/approval/printing
  listExaminations:        (s, d, e) => examinationsService.listExaminations(s, d || {}),
  getExamination:          (s, d, e) => examinationsService.getExamination(s, d),
  adminUpdateExamination:  (s, d, e) => examinationsService.adminUpdateExamination(s, d, e),
  approveExamination:      (s, d, e) => examinationsService.approveExamination(s, d, e),
  rejectExamination:       (s, d, e) => examinationsService.rejectExamination(s, d, e),
  archiveExamination:      (s, d, e) => examinationsService.archiveExamination(s, d, e),
  publishCbt:              (s, d, e) => examinationsService.publishCbt(s, d, e),
  unpublishCbt:            (s, d, e) => examinationsService.unpublishCbt(s, d, e),
  getAdminCbtDashboard:    (s, d, e) => examinationsService.getAdminCbtDashboard(s),
  adminReleaseCbtResults:  (s, d, e) => examinationsService.adminReleaseCbtResults(s, d || {}, e),

  // Examinations — teacher authoring/review workflow
  createExamDraft:         (s, d, e) => examinationsService.createExamDraft(s, e, d),
  updateExamDraft:         (s, d, e) => examinationsService.updateExamDraft(s, e, d),
  submitExam:              (s, d, e) => examinationsService.submitExam(s, e, d),
  listTeacherExaminations: (s, d, e) => examinationsService.listTeacherExaminations(s, e, d || {}),
  getTeacherExamination:   (s, d, e) => examinationsService.getTeacherExamination(s, e, d),
  listTeacherCbtMarkingQueue: (s, d, e) => examinationsService.listTeacherCbtMarkingQueue(s, e),
  markTeacherCbtAttempt: (s, d, e) => examinationsService.markTeacherCbtAttempt(s, e, d),

  createStudent:     (s, d, e) => studentsService.createStudent(s, d, e),
  updateStudent:     (s, d, e) => studentsService.updateStudent(s, d, e),
  listPendingStudents: (s, d, e) => studentsService.listPendingStudents(s),
  approvePendingStudent: (s, d, e) => studentsService.approvePendingStudent(s, d, e),
  rejectPendingStudent: (s, d, e) => studentsService.rejectPendingStudent(s, d, e),
  transferStudent:   (s, d, e) => studentsService.transferStudent(s, d, e),
  searchStudentForTransfer: (s, d, e) => studentsService.searchStudentForTransfer(s, d, e),
  markAlumni:        (s, d, e) => studentsService.markAlumni(s, d, e),
  reactivateStudent: (s, d, e) => studentsService.reactivateStudent(s, d, e),
  deleteStudent:      (s, d, e) => studentsService.deleteStudent(s, d, e),
  getSchoolStudents:     (s, d, e) => studentsService.getSchoolStudents(s, d, e),
  exportPortalCredentials: (s, d, e) => credentialsExport.exportPortalCredentials(s, d),
  listSchoolClasses:      (s, d, e) => credentialsExport.listSchoolClasses(s),
  getStudentProfile:     (s, d, e) => studentsService.getStudentProfile(s, d, e),
  resetStudentPassword:  (s, d, e) => studentsService.resetStudentPassword(s, d, e),

  createTeacher:         (s, d, e) => teachersService.createTeacher(s, d, e),
  updateTeacher:         (s, d, e) => teachersService.updateTeacher(s, d, e),
  deleteTeacher:         (s, d, e) => teachersService.deleteTeacher(s, d, e),
  resetTeacherPassword:  (s, d, e) => teachersService.resetTeacherPassword(s, d, e),

  saveSettings:          (s, d, e) => settingsService.saveSettings(s, d, e),
  getSchoolProfile:      (s)       => settingsService.getSchoolProfile(s),
  migrateLegacySchoolAdmin: async (s, d, e) => require('./services/school').migrateLegacySchoolAdmin(s.uid, d || {}),

  saveDirectoryProfile:  (s, d, e) => settingsService.saveDirectoryProfile(s, d, e),
  getDirectoryProfile:   (s)       => settingsService.getDirectoryProfile(s),
  addGalleryImage:       (s, d, e) => settingsService.addGalleryImage(s, d, e),
  removeGalleryImage:    (s, d, e) => settingsService.removeGalleryImage(s, d, e),

  saveFeeStructure:      (s, d, e) => settingsService.saveFeeStructure(s, d, e),
  getFeeStructure:       (s, d)    => settingsService.getFeeStructure(s, d),
  updateFeeStructure:    (s, d, e) => settingsService.updateFeeStructure(s, d, e),
  deleteFeeStructure:    (s, d, e) => settingsService.deleteFeeStructure(s, d, e),
  getDebtors:            (s, d)    => settingsService.getDebtors(s, d),
  reportDebtor:          (s, d, e) => settingsService.reportDebtor(s, d, e),
  unreportDebtor:        (s, d, e) => settingsService.unreportDebtor(s, d, e),
  confirmStudentFeePayment: (s, d, e) => settingsService.confirmStudentFeePayment(s, d, e),

  createSession: (s, d, e) => academicService.createSession(s, d, e),
  deleteSession: (s, d, e) => academicService.deleteSession(s, d, e),
  createTerm: (s, d, e) => academicService.createTerm(s, d, e),
  deleteTerm: (s, d, e) => academicService.deleteTerm(s, d, e),
  createClass: (s, d, e) => academicService.createClass(s, d, e),
  updateClassResultDisplay: (s, d, e) => academicService.updateClassResultDisplay(s, d, e),
  deleteClass: (s, d, e) => academicService.deleteClass(s, d, e),
  createArm: (s, d, e) => academicService.createArm(s, d, e),
  deleteArm: (s, d, e) => academicService.deleteArm(s, d, e),
  createSubject: (s, d, e) => academicService.createSubject(s, d, e),
  deleteSubject: (s, d, e) => academicService.deleteSubject(s, d, e),
  saveContext: (s, d, e) => academicService.saveContext(s, d, e),
  saveGrading: (s, d, e) => academicService.saveGrading(s, d, e),

  saveTimetable: (s, d, e) => timetableService.saveTimetable(s, d, e),
  getTimetable:  (s, d, e) => timetableService.getTimetable(s, d, e),

  createNewsletter: (s, d, e) => newslettersService.createNewsletter(s, d, e),
  listNewsletters: (s, d, e) => newslettersService.listNewsletters(s),
  createAnnouncement: (s, d, e) => announcementsService.createAnnouncement(s, d, e),
  deleteAnnouncement: (s, d, e) => announcementsService.deleteAnnouncement(s, d, e),
  getAnnouncements:   (s, d, e) => announcementsService.getAnnouncements(s, d, e),
  createAward:        (s, d, e) => awardsService.createAward(s, d, e),
  deleteAward:        (s, d, e) => awardsService.deleteAward(s, d, e),
  getAwards:          (s, d, e) => awardsService.getAwards(s, d, e),
  // NOTE: "writeCommission" is intentionally NOT exposed as a callable
  // route. Commission is only ever written internally by
  // services/pins.js after a real wallet deduction + pin batch is
  // created (see services/partners.js → writeCommission()). Exposing
  // it directly let any authenticated school admin mint partner
  // commission with an arbitrary pinCount and no wallet debit or pin
  // records — a real financial exploit. Do not re-add this route
  // without also requiring a verified pin/transaction reference.
  
  // === TEACHER PORTAL ROUTES ===
  loadTeacherDashboard:     (s, d, e) => teacherService.loadTeacherDashboard(s, d, e),
  getExistingAttendance:    (s, d, e) => teacherService.getExistingAttendance(s, e, d),
  submitDailyAttendance:    (s, d, e) => teacherService.submitDailyAttendance(s, e, d),
  getTermRecordsForStudents:(s, d, e) => teacherService.getTermRecordsForStudents(s, e, d),
  submitTermAttendance:     (s, d, e) => teacherService.submitTermAttendance(s, e, d),
  materialiseTermAttendance:(s, d, e) => teacherService.materialiseTermAttendance(s, d, e),
  getScoreSubmissionStatus: (s, d, e) => teacherService.getScoreSubmissionStatus(s, e, d),
  saveScoreDraft:           (s, d, e) => teacherService.saveScoreDraft(s, e, d),
  getScoreDraft:            (s, d, e) => teacherService.getScoreDraft(s, e, d),
  submitRawScores:          (s, d, e) => teacherService.submitRawScores(s, e, d),
  submitConductAndRemarks:  (s, d, e) => teacherService.submitConductAndRemarks(s, e, d),
  getTeacherMessages:       (s, d, e) => teacherService.getTeacherMessages(s, e, d),
  sendMessage:              (s, d, e) => teacherService.sendMessage(s, e, d),
  getChatMessages:          (s, d, e) => teacherService.getChatMessages(s, e, d),
  editMessage:              (s, d, e) => teacherService.editMessage(s, e, d),
  deleteMessage:            (s, d, e) => teacherService.deleteMessage(s, e, d),
  uploadSignature:          (s, d, e) => teacherService.uploadSignature(s, e, d),
  getClassStudents: (s, d, e) => teacherService.getClassStudents(s, e, d),
  getTeacherAttendanceConfig: (s, d, e) => attendanceService.getTeacherAttendanceConfig(s, e, d),
  teacherGetTermAttendanceTotals:  (s, d, e) => attendanceService.teacherGetTermAttendanceTotals(s, e, d || {}),
  teacherSaveTermAttendanceTotals: (s, d, e) => attendanceService.teacherSaveTermAttendanceTotals(s, e, d || {}),
  teacherCreateStudent: async (s, d, e) => {
    // Teachers may only submit students into classes they are assigned to (or
    // are the form/class teacher of). The student remains pending until the
    // bursar or school admin explicitly approves the enrollment.
    const classId = String(d?.classId || '').trim();
    const normClass = value => String(value || '').trim().toLowerCase();
    const assigned = Array.isArray(e?.classes) ? e.classes.map(normClass) : [];
    let formClasses = Array.isArray(e?.formClasses) ? e.formClasses.map(normClass) : [];
    if (e?.formClasses && !Array.isArray(e.formClasses) && typeof e.formClasses === 'object') {
      formClasses = Object.keys(e.formClasses).filter(k => e.formClasses[k]).map(normClass);
    }
    if (e?.classTeacherOf) formClasses.push(normClass(e.classTeacherOf));
    if (!classId || !new Set([...assigned, ...formClasses]).has(normClass(classId))) {
      throw new Error('You can only add a student to a class assigned to you.');
    }
    return studentsService.createStudent(s, {
      ...d,
      pendingApproval: true,
      createdByRole: 'teacher'
    }, (e && e.fullName) || 'teacher');
  },
  bursarCreateStudent: (s, d, e) => {
    // Bursar uses the same student form as School Admin. By default a bursar
    // registration is active immediately; callers can explicitly request
    // pendingApproval when the workflow requires it.
    return studentsService.createStudent(s, {
      ...d,
      pendingApproval: !!d.pendingApproval,
      createdByRole: 'bursar'
    }, (e && e.fullName) || e || 'bursar');
  },
  bursarListStudents: (s, d, e) => studentsService.getSchoolStudents(s, d, e),
  getBursarMessages: (s,d,e) => bursarService.getBursarMessages(s,e,d),
  getBursarChatMessages: (s,d,e) => bursarService.getBursarChatMessages(s,e,d),
  sendBursarMessage: (s,d,e) => bursarService.sendBursarMessage(s,e,d),


  // === BURSAR / FEES ===
  createBursar:             (s, d, e) => bursarService.createBursar(s, d, e),
  listBursars:              (s, d, e) => bursarService.listBursars(s),
  updateBursar:             (s, d, e) => bursarService.updateBursar(s, d, e),
  saveSchoolBankAccount:    (s, d, e) => bursarService.saveSchoolBankAccount(s, d, (e && e.fullName) || e || "admin"),
  getSchoolBankAccount:     (s, d, e) => bursarService.getSchoolBankAccount(s),
  deleteSchoolBankAccount:  (s, d, e) => bursarService.deleteSchoolBankAccount(s, d, (e && e.fullName) || e || "admin"),
  listStudentDebts:         (s, d, e) => bursarService.listStudentDebts(s, d),
  listPendingFeePayments:   (s, d, e) => bursarService.listPendingFeePayments(s),
  getPendingPaymentDetail:  (s, d, e) => bursarService.getPendingPaymentDetail(s, d),
  approveManualFeePayment:  (s, d, e) => bursarService.approveManualFeePayment(s, d, (e && e.fullName) || e || 'admin'),
  rejectManualFeePayment:   (s, d, e) => bursarService.rejectManualFeePayment(s, d, (e && e.fullName) || e || 'admin'),
  // Bursar-authenticated actions (e = bursar record)
  loadBursarDashboard:      (s, d, e) => bursarService.loadBursarDashboard(s, e, d),
  bursarGenerateResultPins: (s, d, e) => bursarService.bursarGenerateResultPins(s, e, d),
  bursarGenerateFeePins:    (s, d, e) => bursarService.bursarGenerateFeePins(s, e, d),
  bursarGetWallet:         (s, d, e) => bursarService.bursarGetWallet(s, e, d),
  bursarGetResultPins:     (s, d, e) => bursarService.bursarGetResultPins(s, e, d),
  bursarGetFeePins:        (s, d, e) => bursarService.bursarGetFeePins(s, e, d),

  // === SUB-ACCOUNTS ===
  createSubAccount:         (s, d, e) => subAccountsService.createSubAccount(s, d, e),
  listSubAccounts:          (s, d, e) => subAccountsService.listSubAccounts(s),
  resetSubAccountPassword:  (s, d, e) => subAccountsService.resetSubAccountPassword(s, d, e),
  deleteSubAccount:         (s, d, e) => subAccountsService.deleteSubAccount(s, d, e),


  // Teacher financial routes MUST use the authenticated teacher id (e.id),
  // never a client-supplied teacherId, to prevent cross-account access.
  getTeacherWallet: (s, d, e) => {
    const teacherId = (e && e.id) ? e.id : null;
    if (!teacherId) throw new Error('Authenticated teacher required.');
    return walletEngine.getWalletBalance('teacher', teacherId);
  },
  requestTeacherWithdrawal: (s, d, e) => {
    const teacherId = (e && e.id) ? e.id : null;
    if (!teacherId) throw new Error('Authenticated teacher required.');
    return withdrawalsService.requestWithdrawal({
      accountType: 'teacher',
      ownerId: teacherId,
      amount: d.amount,
      bankName: d.bankName,
      accountNumber: d.accountNumber,
      accountName: d.accountName,
      note: d.note,
      actor: (e && e.id) || e,
    });
  },
  listTeacherWithdrawals: (s, d, e) => {
    const teacherId = (e && e.id) ? e.id : null;
    if (!teacherId) throw new Error('Authenticated teacher required.');
    return withdrawalsService.listWithdrawals({
      accountType: 'teacher', ownerId: teacherId, status: d.status,
    });
  },
  getTeacherSalaryView: (s, d, e) => {
    const teacherId = (e && e.id) ? e.id : null;
    if (!teacherId) throw new Error('Authenticated teacher required.');
    return salaryService.getTeacherSalaryView({
      schoolId: s.id, teacherId,
    });
  },
  getTeacherLedger: async (s, d, e) => {
    const teacherId = (e && e.id) ? e.id : null;
    if (!teacherId) throw new Error('Authenticated teacher required.');
    const limit = Math.min(parseInt(d.limit, 10) || 50, 200);
    const snap = await require('./utils/firebase').db
      .ref(`financialLedger/teacher/${teacherId}`)
      .orderByChild('createdAt')
      .limitToLast(limit)
      .once('value');
    const entries = [];
    if (snap.exists()) snap.forEach(c => entries.push({ id: c.key, ...c.val() }));
    entries.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { entries };
  },

};

const presenceService = require('./services/presence');

const schoolRegistrationReview = require('./services/schoolRegistrationReview');

const SUPER_ADMIN_ROUTES = {
  listSchoolRegistrationApplications: (d,e) => schoolRegistrationReview.list(d || {}),
  getSchoolRegistrationApplication: (d,e) => schoolRegistrationReview.get(d || {}),
  reviewSchoolRegistrationDocument: (d,e) => schoolRegistrationReview.setDocumentStatus(d || {}, e),
  updateSchoolRegistrationApplication: (d,e) => schoolRegistrationReview.updateStatus(d || {}, e),
  approveSchoolRegistrationApplication: (d,e) => schoolRegistrationReview.approve(d || {}, e),
  getLivePresence: (d,e) => presenceService.getLivePresence(),
  // Monetization controls (Super Admin) — bulk verification pricing, advert pricing/timing, campaigns
  getMonetizationSettings: async (d, e) => ({ verification: await monetizationService.getVerificationPricing(), ads: await monetizationService.getAdSettings() }),
  saveVerificationPricing: (d, e) => monetizationService.saveVerificationPricing(d || {}, e),
  saveAdSettings:          (d, e) => monetizationService.saveAdSettings(d || {}, e),
  adminListAdCampaigns:    (d, e) => adCampaignsService.adminListAds(),
  adminGetAdCreative:      (d, e) => adCampaignsService.adminGetAdCreative(d || {}),
  adminSaveAdCampaign:     (d, e) => adCampaignsService.adminSaveAd(d || {}, e),
  adminSetAdCampaignStatus:(d, e) => adCampaignsService.adminSetStatus(d || {}),
  adminDeleteAdCampaign:   (d, e) => adCampaignsService.adminDeleteAd(d || {}),
  adminListBulkVerifications: async (d, e) => {
    const snap = await require('./utils/firebase').db.ref('bulkVerifications').orderByChild('createdAt').limitToLast(200).once('value');
    const rows = [];
    if (snap.exists()) snap.forEach((c) => { const v = c.val() || {}; rows.push({ batchId: v.batchId, status: v.status, count: v.count, unitPrice: v.unitPrice, totalAmount: v.totalAmount, currency: v.currency, txRef: v.txRef, requester: v.requester || null, tally: v.tally || null, createdAt: v.createdAt, paidAt: v.paidAt || null, processedAt: v.processedAt || null }); });
    rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const paid = rows.filter((r) => ['paid', 'processing', 'completed'].includes(r.status));
    return { success: true, batches: rows, totalRecordsVerified: paid.reduce((n, r) => n + Number(r.count || 0), 0), revenue: paid.reduce((n, r) => n + Number(r.totalAmount || 0), 0) };
  },
  auditEnrollmentIndex: (d,e) => require('./services/schoolEnrollments').auditSchoolIndex(require('./utils/firebase').db, d && d.schoolId).then((r) => ({ success: true, ...r })),
  repairStudentIndex: async (d,e) => { const id = String((d && d.schoolId) || '').trim(); if (!/^[A-Za-z0-9_-]{2,120}$/.test(id)) throw new Error('A valid school id is required.'); await require('./services/students').rebuildSchoolStudentIndex(id); const r = await require('./services/schoolEnrollments').auditSchoolIndex(require('./utils/firebase').db, id); return { success: true, ...r }; },
  auditAllEnrollmentIndexes: () => require('./services/schoolEnrollments').auditAllSchools(require('./utils/firebase').db).then((r) => ({ success: true, ...r })),
  setEnrollmentIndexMode: (d,e) => require('./services/schoolEnrollments').setMode(require('./utils/firebase').db, d && d.mode, e).then((r) => ({ success: true, ...r })),
  getEnrollmentIndexMode: () => require('./services/schoolEnrollments').getMode(require('./utils/firebase').db).then((mode) => ({ success: true, mode })),
  getDataProtectionMode: () => require('./services/dataBudget').getMode(require('./utils/firebase').db).then((m) => ({ success: true, ...m })),
  setDataProtectionMode: (d,e) => require('./services/dataBudget').setMode(require('./utils/firebase').db, !!(d && d.enabled !== false && d.enabled !== 'false'), e).then((m) => ({ success: true, ...m })),
  getAIProviderSettings: (d,e) => intelligenceService.getPlatformAIConfig(),
  saveAIProviderSettings: (d,e) => intelligenceService.savePlatformProvider(d||{}, e),
  setAIActiveProvider: (d,e) => intelligenceService.setPlatformAIActive(d||{}, e),
  testAIProvider: (d,e) => intelligenceService.testPlatformProvider(d||{}),
  saveAIPlatformMemory: (d,e) => intelligenceService.savePlatformMemory(d||{}, e),

  getAIConfig: (d, e) => intelligenceService.getProviderConfig(),
  saveAIConfig: (d, e) => intelligenceService.saveProviderConfig(d || {}, e),

  approveDeposit: (d, e) => walletService.approveDeposit(d, e),
  rejectDeposit:  (d, e) => walletService.rejectDeposit(d, e),
  getWalletRequests: (d, e) => walletService.getWalletRequests(d, e),

  getAllSchools:        (d, e) => platformService.getAllSchools(),
  getPlatformAuditLog:  (d, e) => platformService.getPlatformAuditLog(),
  suspendSchool:        (d, e) => platformService.suspendSchool(d, e),
  activateSchool:       (d, e) => platformService.activateSchool(d, e),
  changeSchoolPlan:     (d, e) => platformService.changeSchoolPlan(d, e),
  savePinPricing:       (d, e) => platformService.savePinPricing(d, e),
  processDueSalaries:   (d, e) => salaryService.processDueSalaries(d || {}),
  saveTrialSettings:    (d, e) => platformService.saveTrialSettings(d, e),
  // Renamed from the school-facing "getPaymentDetails"/"savePaymentDetails"
  // names to avoid colliding with the SCHOOL_ROUTES entries of the same
  // name (that one is the redacted, school-facing read for the Fund Wallet
  // screen — this one is the full admin read/write including bankCode).
  // admin/index.html must call these exact action names.
  getPlatformPaymentDetails:  (d, e) => platformService.getPaymentDetails(),
  savePlatformPaymentDetails: (d, e) => platformService.savePaymentDetails(d, e),

  // Financial Core — Phase 2 (pricing + ledger read + multi-wallet balance)
  getFinancialPricing:     (d, e) => pricingService.getPricing(),
  listCommissionRecoveries: (d, e) => walletPayments.listCommissionRecoveries(d || {}),
  retryCommissionRecovery: (d, e) => {
    if (!d || !d.recoveryId) throw new Error('recoveryId required.');
    return walletPayments.retryCommissionRecovery(d.recoveryId);
  },

  updateWebsitePricing:    (d, e) => pricingService.updateWebsitePricing(d, e),
  updateFxRate:            (d, e) => pricingService.updateFxRate(d, e),
  updateWalletFees:        (d, e) => pricingService.updateWalletFees(d, e),
  updateTranscriptPricing: (d, e) => pricingService.updateTranscriptPricing(d || {}, e),
  getPlatformRevenueSummary: async (d, e) => {
    const [wallet, entries] = await Promise.all([
      walletEngine.getWalletBalance('platform', 'PLATFORM'),
      ledgerService.getEntriesForOwner('platform', 'PLATFORM', Math.min(Number(d.limit) || 200, 200)),
    ]);
    const credits = entries.filter(x => x.direction === 'credit');
    const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0,0,0,0);
    const monthCredits = credits.filter(x => Number(x.timestamp || 0) >= monthStart.getTime());
    const pinCredits = credits.filter(x => /pin/i.test(String(x.category || '')));
    const subscriptionCredits = credits.filter(x => /subscription/i.test(String(x.category || '')));
    return {
      wallet,
      entries,
      totalRevenue: Number(wallet.totalCredited || credits.reduce((n, x) => n + Number(x.amount || 0), 0)),
      pinRevenueRecent: pinCredits.reduce((n,x) => n + Number(x.amount || 0), 0),
      subscriptionRevenueRecent: subscriptionCredits.reduce((n,x) => n + Number(x.amount || 0), 0),
      monthRevenueRecent: monthCredits.reduce((n,x) => n + Number(x.amount || 0), 0),
      generatedAt: Date.now(),
    };
  },
  getFinancialLedger:      (d, e) => ledgerService.getEntriesForOwner(d.accountType, d.ownerId, d.limit),
  getEngineWalletBalance:  (d, e) => walletEngine.getWalletBalance(d.accountType, d.ownerId),
  resolvePaymentCoreDeposit: (d, e) => paymentCoreAdapter.resolvePayment(d.txRef || d.tx_ref, { actor: e }),
  verifyPaymentCoreDeposit:  (d, e) => paymentCoreAdapter.verifyDeposit(d.txRef || d.tx_ref),
  listWithdrawalRequests: (d, e) => withdrawalsService.listWithdrawals(d),
  approveWithdrawal:      (d, e) => withdrawalsService.approveWithdrawal(d, e),
  rejectWithdrawal:       (d, e) => withdrawalsService.rejectWithdrawal(d, e),
  processWebsiteExpirations: (d, e) => websiteSubscription.processExpirations(),
  processWebsiteAutoRenewals: (d, e) => websiteSubscription.processAutoRenewals(),
  syncPlatformDomains: (d, e) => domainAliasesService.syncPlatformDomains(),

  listTeacherNetworkApplications: async (d, e) => ({ applications: await platformCommunityService.listTeacherApplications() }),
  listTeacherNetworkRequests: async (d, e) => ({ requests: await platformCommunityService.listSchoolRequests() }),
  updateTeacherNetworkApplication: (d, e) => platformCommunityService.updateTeacherApplication(d, e),
  updateTeacherNetworkRequest: (d, e) => platformCommunityService.updateSchoolRequest(d, e),
  createTeacherNetworkPlacement: (d, e) => platformCommunityService.createPlacement(d, e),
  listSupportTickets: (d, e) => platformCommunityService.listSupportTickets(),
  replySupportTicket: (d, e) => platformCommunityService.replySupportTicket(d, e),
  closeSupportTicket: (d, e) => platformCommunityService.closeSupportTicket(d),
  listPlatformFeedback: (d, e) => platformCommunityService.listFeedback(),
  updatePlatformFeedback: (d, e) => platformCommunityService.updateFeedback(d, e),
};


const SUPER_ADMIN_ACTIONS = new Set(Object.keys(SUPER_ADMIN_ROUTES));

// ── Marketplace partner & public routes (must be defined before handler) ──

const MARKETPLACE_PARTNER_ACTIONS = new Set([
  'createMarketListing','pauseListing','resumeListing','deleteListing',
  'getPartnerListings','getPartnerOrders','getPartnerDashboard',
  'confirmMarketOrder','cancelOrderPartner','sendOrderChatPartner',
]);

const MARKETPLACE_PUBLIC_ACTIONS = new Set([
  'getListings','createOrder','buyerMarkPaid','getOrder',
  'cancelOrderBuyer','buyerSendChat','rateOrder',
]);

const MARKETPLACE_PARTNER_ROUTES = {
  createMarketListing:  (d) => marketplaceService.createMarketListing(d),
  pauseListing:         (d) => marketplaceService.pauseListing(d),
  resumeListing:        (d) => marketplaceService.resumeListing(d),
  deleteListing:        (d) => marketplaceService.deleteListing(d),
  getPartnerListings:   (d) => marketplaceService.getPartnerListings(d),
  getPartnerOrders:     (d) => marketplaceService.getPartnerOrders(d),
  getPartnerDashboard:  (d) => marketplaceService.getPartnerDashboard(d),
  confirmMarketOrder:   (d) => marketplaceService.confirmMarketOrder(d),
  cancelOrderPartner:   (d) => marketplaceService.cancelOrderPartner(d),
  sendOrderChatPartner: (d) => marketplaceService.sendOrderChatPartner(d),
};

const MARKETPLACE_PUBLIC_ROUTES = {
  getListings:      (d) => marketplaceService.getListings(d),
  createOrder:      (d) => marketplaceService.createOrder(d),
  buyerMarkPaid:    (d) => marketplaceService.buyerMarkPaid(d),
  getOrder:         (d) => marketplaceService.getOrder(d),
  cancelOrderBuyer: (d) => marketplaceService.cancelOrderBuyer(d),
  buyerSendChat:    (d) => marketplaceService.buyerSendChat(d),
  rateOrder:        (d) => marketplaceService.rateOrder(d),
};

// ─────────────────────────────
// EDUCATION HUB ADMIN — hardcoded allow-list
// ─────────────────────────────
// Deliberately separate from SUPER_ADMIN_ROUTES/isSuperAdmin above, and
// deliberately NOT wired through SUPER_ADMIN_UIDS or /superAdmins in the
// database — simpler to set up: paste your Firebase Auth UID(s) directly
// below. Get a UID from Firebase Console → Authentication → Users → copy
// the "User UID" column for the account you'll log into admin.html with.
// Anyone whose decoded ID token UID matches one of these can manage
// Education Hub news/universities. (Existing super admins via isSuperAdmin
// can too — this list is additive, not a replacement.)
const EDU_ADMIN_UIDS = [
  'wuvKhsYZJgayE9QZBfRZedw8BOd2',
];

const EDU_ROUTES = {
  eduListNewsAdmin:     (d, e) => eduService.eduListNewsAdmin(),
  eduCreateNews:        (d, e) => eduService.eduCreateNews(d, e),
  eduUpdateNews:        (d, e) => eduService.eduUpdateNews(d, e),
  eduDeleteNews:        (d, e) => eduService.eduDeleteNews(d, e),
  eduCreateUniversity:  (d, e) => eduService.eduCreateUniversity(d, e),
  eduUpdateUniversity:  (d, e) => eduService.eduUpdateUniversity(d, e),
  eduDeleteUniversity:  (d, e) => eduService.eduDeleteUniversity(d, e),
};
const EDU_ACTIONS = new Set(Object.keys(EDU_ROUTES));

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();

  if (event.httpMethod !== 'POST') {
    return error('Only POST requests allowed', 405, 'METHOD_NOT_ALLOWED');
  }

  let action, data;
  try {
    const body = JSON.parse(event.body || '{}');
    action = body.action?.trim();
    data = body.data || {};
  } catch {
    return badRequest('Invalid JSON body');
  }

  if (!action) return badRequest('Missing "action" field');

  // Financial integrity: these must NEVER be client-callable actions.
  // Commission is only created inside pins.js → partners.writeCommission()
  // after a real wallet debit + pin batch. Do not re-expose.
  const FORBIDDEN_CLIENT_ACTIONS = new Set([
    'writeCommission',
    'recordCommission',
    'createCommission',
    'mintCommission',
  ]);
  if (FORBIDDEN_CLIENT_ACTIONS.has(action)) {
    return forbidden(
      'This action is not available. Commission is recorded only as a side effect of legitimate PIN generation.'
    );
  }

  // ── Rate limiting for unauthenticated actions (per client IP) ──
  const WRITE_PUBLIC_ACTIONS = new Set([
    'createOrder', 'submitManualFeePayment', 'initiateStudentFeePayment',
    'submitTeacherNetworkApplication', 'submitTeacherNetworkRequest',
    'createSupportTicket', 'sendSupportMessage', 'submitPlatformFeedback', 'officeLogin',
  ]);
  const READ_PUBLIC_ACTIONS = new Set([
    'lookupStudentFees', 'verifyStudentIdCard', 'verifyTeacherIdCard', 'verifyIdCard',
    'getPublicBankAccount', 'getSupportTicket', 'listPlatformNotifications',
  ]);
  try {
    if (WRITE_PUBLIC_ACTIONS.has(action)) {
      // Office sign-in is shared-IP friendly (a whole school may sign in from one network).
      await rateLimit(event, `api-write-${action}`, { max: action === 'officeLogin' ? 40 : 10, windowSec: 600 });
    } else if (MARKETPLACE_PUBLIC_ACTIONS.has(action) || READ_PUBLIC_ACTIONS.has(action)) {
      await rateLimit(event, 'api-public-read', { max: 90, windowSec: 60 });
    }
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
  }

  // ── 1. Public marketplace (no auth) ──
  if (MARKETPLACE_PUBLIC_ACTIONS.has(action)) {
    const handler = MARKETPLACE_PUBLIC_ROUTES[action];
    try {
      const result = await handler(data);
      return success(result);
    } catch (err) {
      console.error(`[API Error] ${action}:`, err);
      return error(err.message || 'Operation failed', 400);
    }
  }

  // ── 1b. Public school fees (no auth) ──
  if (action === 'lookupStudentFees') {
    try {
      const result = await bursarService.lookupStudentFees(data);
      return success(result);
    } catch (err) {
      return error(err.message || 'Lookup failed', 400);
    }
  }
  if (action === 'submitManualFeePayment') {
    try {
      const result = await bursarService.submitManualFeePayment(data);
      return success(result);
    } catch (err) {
      return error(err.message || 'Payment submission failed', 400);
    }
  }
  if (action === 'verifyStudentIdCard' || action === 'verifyTeacherIdCard' || action === 'verifyIdCard') {
    try {
      let result;
      if (data.teacherId || data.teacher) {
        result = await studentsService.verifyTeacherIdCard(data);
      } else {
        result = await studentsService.verifyStudentIdCard(data);
      }
      return success(result);
    } catch (err) {
      return error(err.message || 'Verification failed', 400);
    }
  }
  if (action === 'initiateStudentFeePayment') {
    try {
      const result = await bursarService.initiateStudentFeePayment(data);
      return success(result);
    } catch (err) {
      return error(err.message || 'Could not start payment', 400);
    }
  }
  if (action === 'getPublicBankAccount') {
    try {
      const result = await bursarService.getPublicBankAccount(data.schoolId || data.school_id);
      return success(result);
    } catch (err) {
      return error(err.message || 'Not found', 400);
    }
  }

  // ── 1c. My School / TrustRecord public services ──
  const PUBLIC_PLATFORM_ACTIONS = new Set([
    'submitTeacherNetworkApplication',
    'submitTeacherNetworkRequest',
    'createSupportTicket',
    'getSupportTicket',
    'sendSupportMessage',
    'submitPlatformFeedback',
    'listPlatformNotifications',
  ]);
  if (PUBLIC_PLATFORM_ACTIONS.has(action)) {
    try {
      const routes = {
        submitTeacherNetworkApplication: d => platformCommunityService.submitTeacherApplication(d),
        submitTeacherNetworkRequest: d => platformCommunityService.submitSchoolRequest(d),
        createSupportTicket: d => platformCommunityService.createSupportTicket(d),
        getSupportTicket: d => platformCommunityService.getSupportTicket(d),
        sendSupportMessage: d => platformCommunityService.sendSupportMessage(d),
        submitPlatformFeedback: d => platformCommunityService.submitFeedback(d),
        listPlatformNotifications: d => platformCommunityService.listPlatformNotifications(d),
      };
      return success(await routes[action](data));
    } catch (err) {
      console.error(`[Public platform API Error] ${action}:`, err);
      return error(err.message || 'Request failed', 400);
    }
  }

  // ── 2. Auth required from here ──
  const authHeader = (event.headers.authorization || event.headers.Authorization || '').trim();
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) return unauthorized('Missing Firebase ID Token');
  try { await rateLimit(event, 'api-auth', { max: 300, windowSec: 60, extra: token.slice(-16) }); }
  catch (err) { if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED'); }

  let decoded;
  try {
    decoded = await verifyToken(token);
  } catch (err) {
    return unauthorized(err.message || 'Invalid token');
  }

  const uid = decoded.uid;
  const userEmail = decoded.email || 'unknown';

  // ── 3. Marketplace partner (auth required; partnerId + password in data) ──
  if (MARKETPLACE_PARTNER_ACTIONS.has(action)) {
    const handler = MARKETPLACE_PARTNER_ROUTES[action];
    try {
      const result = await handler(data);
      return success(result);
    } catch (err) {
      console.error(`[API Error] ${action}:`, err);
      return error(err.message || 'Operation failed', 400);
    }
  }

  // ── 4. First-time teacher login ──
  if (action === 'teacherLogin') {
    try {
      const result = await teacherService.teacherLogin(uid, data);
      return success(result);
    } catch (err) {
      console.error(err);
      return error(err.message, 400);
    }
  }

  // ── 4b. Bursar login ──
  if (action === 'bursarLogin') {
    try {
      const result = await bursarService.bursarLogin(uid, data);
      return success(result);
    } catch (err) {
      console.error(err);
      return error(err.message, 400);
    }
  }

  if (action === 'officeLogin') {
    try { const result = await officesService.login(uid, data); return success(result); }
    catch (err) { console.error(err); return error(err.message, 400); }
  }

  // School Communication Centre and leave — teachers and the Bursar use the shared services through their own sessions.
  if (Object.prototype.hasOwnProperty.call(officeHub.SELF_SERVICE, action)) {
    try {
      const [who, hubAction] = officeHub.SELF_SERVICE[action];
      let school, actor;
      if (who === 'teacher') {
        const account = await getTeacherFromUid(uid);
        school = await getSchool(account.schoolId);
        const t = await teacherService.verifyTeacher(school, account.teacherId);
        actor = { officeType: 'teacher', teacherId: account.teacherId, id: account.teacherId, fullName: t.name || t.fullName || 'Teacher' };
      } else {
        const account = await getBursarFromUid(uid);
        school = await getSchool(account.schoolId);
        const b = await bursarService.verifyBursar(school, account.bursarId);
        actor = { officeType: 'bursar', officeId: account.bursarId, id: account.bursarId, fullName: b.fullName || b.name || 'Bursar' };
      }
      if (school.status === 'suspended') return forbidden('School account suspended');
      return success(await officeHub.handle(hubAction, school, actor, data || {}));
    } catch (err) {
      console.error(`[Self-service Error] ${action}:`, err && err.message);
      return error(err.message || 'This is unavailable right now.', 400);
    }
  }

  // Phase 6 — inter-office communication. The actor is resolved server-side from the signed-in
  // office (or bursar) session; the sender/recipient permission matrix lives in services/officeComms.js.
  if (['officeCommsOptions','officeCommsInbox','officeCommsOutbox','officeCommsSend','officeCommsOpen','officeCommsAct','officeCommsReply'].includes(action)) {
    try {
      const fdb = require('./utils/firebase').db;
      let school, actor;
      try {
        const office = await getOfficeFromUid(uid);
        school = await getSchool(office.schoolId);
        const acc = await fdb.ref(`schoolOffices/${office.schoolId}/${office.officeType}/${office.officeId}`).once('value');
        if (!acc.exists() || acc.val()?.status !== 'active') return forbidden('This office account is inactive.');
        actor = { officeType: office.officeType, officeId: office.officeId, fullName: acc.val().fullName };
      } catch (officeErr) {
        if (officeErr && officeErr.code !== 'auth/office-session-not-found') throw officeErr;
        const b = await getBursarFromUid(uid);
        school = await getSchool(b.schoolId);
        const acc = await fdb.ref(`bursars/${b.schoolId}/${b.bursarId}`).once('value');
        if (!acc.exists() || String(acc.val().status || '').toLowerCase() !== 'active') return forbidden('This bursar account is inactive.');
        actor = { officeType: 'bursar', officeId: b.bursarId, fullName: acc.val().fullName || acc.val().name };
      }
      if (school.status === 'suspended') return forbidden('School account suspended');
      if (action === 'officeCommsSend' || action === 'officeCommsReply' || action === 'officeCommsAct') {
        await rateLimit(event, `office-comms-${action}`, { max: 60, windowSec: 600, extra: String(uid).slice(-16) });
      }
      const d = data || {};
      if (action === 'officeCommsOptions') return success(await officeCommsService.options(school, actor));
      if (action === 'officeCommsInbox')   return success(await officeCommsService.inbox(school, actor));
      if (action === 'officeCommsOutbox')  return success(await officeCommsService.outbox(school, actor));
      if (action === 'officeCommsSend')    return success(await officeCommsService.send(school, actor, d));
      if (action === 'officeCommsOpen')    return success(await officeCommsService.open(school, actor, d));
      if (action === 'officeCommsAct')     return success(await officeCommsService.act(school, actor, d));
      return success(await officeCommsService.reply(school, actor, d));
    } catch (err) {
      console.error(`[Office Comms Error] ${action}:`, err && err.message);
      return error(err.message || 'Office communication failed.', 400);
    }
  }

  // Dedicated office workflows. Office sessions are resolved server-side and
  // each workflow enforces its own office role before accessing school data.
  if (['registrarDashboard','registrarRegisterStudent','admissionsDashboard','admissionsUpdateStatus','examinationDashboard','examinationApprove','examinationReject','officeOwnActivity','leadershipDashboard','officeRecordsDashboard','officeRecordSave','officeLogout', ...officeHub.ACTIONS].includes(action)) {
    try {
      const office = await getOfficeFromUid(uid);
      const school = await getSchool(office.schoolId);
      if (school.status === 'suspended') return forbidden('School account suspended');
      const accountSnap = await require('./utils/firebase').db
        .ref(`schoolOffices/${office.schoolId}/${office.officeType}/${office.officeId}`).once('value');
      if (!accountSnap.exists() || accountSnap.val()?.status !== 'active') return forbidden('This office account is inactive.');
      const actor = { ...office, ...(accountSnap.val() || {}) };
      data = await canonicalizeStudentReferences(data || {});
      const officeWorkflows = require('./services/officeWorkflows');
      if (action === 'officeLogout') {
        await require('./utils/firebase').db.ref(`officeSessions/${uid}`).remove();
        const { logAudit } = require('./services/audit');
        await logAudit(school.id, 'Office signed out', `${actor.fullName} signed out`, actor.fullName, { office: actor.officeType, officeName: actor.officeName, actorName: actor.fullName, actorRole: actor.officeType, entityId: actor.officeId, officeAccountId: actor.officeId });
        return success({ success: true });
      }
      if (officeHub.ACTIONS.includes(action)) return success(await officeHub.handle(action, school, actor, data || {}));
      if (action === 'leadershipDashboard') return success(await officeWorkflows.leadershipDashboard(school, actor, data || {}));
      if (action === 'officeRecordsDashboard') return success(await officeWorkflows.officeRecordsDashboard(school, actor));
      if (action === 'officeRecordSave') return success(await officeWorkflows.officeRecordSave(school, actor, data || {}));
      if (action === 'registrarDashboard') return success(await officeWorkflows.registrarDashboard(school, actor));
      if (action === 'registrarRegisterStudent') return success(await officeWorkflows.registrarRegisterStudent(school, actor, data || {}));
      if (action === 'admissionsDashboard') return success(await officeWorkflows.admissionsDashboard(school, actor));
      if (action === 'admissionsUpdateStatus') return success(await officeWorkflows.admissionsUpdateStatus(school, actor, data || {}));
      if (action === 'examinationDashboard') return success(await officeWorkflows.examinationDashboard(school, actor));
      if (action === 'examinationApprove') return success(await officeWorkflows.examinationApprove(school, actor, data || {}));
      if (action === 'examinationReject') return success(await officeWorkflows.examinationReject(school, actor, data || {}));
      return success(await officeWorkflows.officeOwnActivity(school, actor));
    } catch (err) {
      console.error(`[Office Workflow Error] ${action}:`, err);
      return error(err.message || 'Office operation failed.', 400);
    }
  }

  if (action === 'subAccountLogin') {
    try {
      const result = await subAccountsService.subAccountLogin(uid, data);
      return success(result);
    } catch (err) {
      console.error(err);
      return error(err.message, 400);
    }
  }

  // ── 5. Super Admin ──
  if (SUPER_ADMIN_ACTIONS.has(action)) {
    if (!(await isSuperAdmin(uid))) return forbidden('Super admin required');
    try {
      const result = await SUPER_ADMIN_ROUTES[action](data, userEmail);
      return success(result);
    } catch (err) {
      console.error(err);
      return serverError(err.message);
    }
  }

  // ── 6. Education Hub Admin ──
  if (EDU_ACTIONS.has(action)) {
    const isEduAdmin = EDU_ADMIN_UIDS.includes(uid) || await isSuperAdmin(uid);
    if (!isEduAdmin) return forbidden('Education Hub admin access required');
    try {
      const result = await EDU_ROUTES[action](data, userEmail);
      return success(result);
    } catch (err) {
      console.error(err);
      return serverError(err.message);
    }
  }

  // ── 7. School Admin / Teacher ──
  const aiSchoolHandler = SCHOOL_AI_ROUTES[action];
  const handler = SCHOOL_ROUTES[action];
  if (!aiSchoolHandler && !handler) return badRequest(`Unknown action: ${action}`);

  let school;
  let teacher = null;

  try {
    const schoolAdminOnlyActions = new Set([
      'createAcademicTranscript', 'generateAutomaticTranscript', 'listAcademicTranscripts', 'getAcademicTranscript', 'getTranscriptFee',
      'revokeAcademicTranscript', 'listTranscriptRequests', 'updateTranscriptRequest',
      'getResultDetail', 'updateRawResult', 'removeRawSubject', 'undoDraftResults', 'undoPublishedResults', 'deleteResultRecords', 'getProcessingOverview',
      'listAdmissions', 'updateAdmissionStatus', 'deleteAdmission',
      'createNewsletter', 'listNewsletters',
      'createSchoolOffice', 'listSchoolOffices', 'updateSchoolOffice', 'getOfficeAttendance', 'getOfficeSignInHistory', 'getOfficeOperationsOverview',
      'listSchoolDomains', 'addSchoolDomain', 'deleteSchoolDomain'
    ]);
    const teacherActions = new Set([
      "loadTeacherDashboard",
      "getExistingAttendance",
      "submitDailyAttendance",
      "getTermRecordsForStudents",
      "submitTermAttendance",
      "getScoreSubmissionStatus",
      "saveScoreDraft",
      "getScoreDraft",
      "submitRawScores",
      "submitTermAttendance",
      "materialiseTermAttendance",
      "submitConductAndRemarks",
      "getTeacherMessages",
      "sendMessage",
      "getChatMessages",
      "editMessage",
      "deleteMessage",
      "uploadSignature",
      "getClassStudents",
      "getTeacherAttendanceConfig",
      "teacherGetTermAttendanceTotals",
      "teacherSaveTermAttendanceTotals",
      "teacherCreateStudent",
      "getTeacherWallet",
      "requestTeacherWithdrawal",
      "listTeacherWithdrawals",
      "getTeacherSalaryView",
      "getTeacherLedger",
      "createExamDraft",
      "updateExamDraft",
      "submitExam",
      "listTeacherExaminations",
      "getTeacherExamination",
      "listTeacherCbtMarkingQueue",
      "markTeacherCbtAttempt"
    ]);

    const officeActions = new Set(['officeClockIn','officeClockOut']);

    const bursarActions = new Set([
      "loadBursarDashboard",
      "bursarGenerateResultPins",
      "bursarGenerateFeePins",
      "bursarGetWallet",
      "bursarGetResultPins",
      "bursarGetFeePins",
      "listStudentDebts",
      "listPendingFeePayments",
      "getPendingPaymentDetail",
      "approveManualFeePayment",
      "rejectManualFeePayment",
      "confirmStudentFeePayment",
      "getDebtors",
      "bursarCreateStudent",
      "bursarListStudents",
      "getBursarMessages",
      "getBursarChatMessages",
      "sendBursarMessage",
      "getClassStudents"
    ]);

    // These actions are legitimately called by more than one type of
    // logged-in account (e.g. the School Admin AND the Bursar both manage
    // the school bank account, and both have their own Pending Student
    // Approvals screen). Previously each of these was hard-locked to a
    // single actor type, which meant every OTHER actor got a false "You
    // don't have permission" error — for the bank account actions that
    // meant the School Admin could never even load (let alone see or
    // delete) the account number it had saved; for the pending-student
    // actions it meant the School Admin's own approval page was entirely
    // broken.
    const dualActorActions = new Set([
      "listBursars",
      "getSchoolBankAccount",
      "saveSchoolBankAccount",
      "deleteSchoolBankAccount",
      "listPendingStudents",
      "approvePendingStudent",
      "rejectPendingStudent",
      "confirmStudentFeePayment",
      "getDebtors",
      "reportDebtor",
      "unreportDebtor"
    ]);

    if (schoolAdminOnlyActions.has(action)) {
      const schoolAccount = await getSchoolFromUid(uid);
      school = await getSchool(schoolAccount.schoolId);
    } else if (dualActorActions.has(action)) {
      let lastErr;
      try {
        const schoolAccount = await getSchoolFromUid(uid);
        school = await getSchool(schoolAccount.schoolId);
      } catch (e1) {
        lastErr = e1;
        try {
          const bursarAccount = await getBursarFromUid(uid);
          school = await getSchool(bursarAccount.schoolId);
          teacher = await bursarService.verifyBursar(school, bursarAccount.bursarId);
        } catch (e2) {
          lastErr = e2;
          try {
            const teacherAccount = await getTeacherFromUid(uid);
            school = await getSchool(teacherAccount.schoolId);
            teacher = await teacherService.verifyTeacher(school, teacherAccount.teacherId);
          } catch (e3) {
            throw lastErr;
          }
        }
      }
    } else if (officeActions.has(action)) {
      let officeAccount;
      try { officeAccount = await getOfficeFromUid(uid); school = await getSchool(officeAccount.schoolId); teacher = { ...officeAccount, id: officeAccount.officeId }; }
      catch (officeErr) {
        try { const teacherAccount = await getTeacherFromUid(uid); school = await getSchool(teacherAccount.schoolId); teacher = await teacherService.verifyTeacher(school, teacherAccount.teacherId); teacher = { ...teacher, id: teacherAccount.teacherId, officeType: 'teacher', officeName: 'Teacher' }; }
        catch (teacherErr) { const bursarAccount = await getBursarFromUid(uid); school = await getSchool(bursarAccount.schoolId); teacher = await bursarService.verifyBursar(school, bursarAccount.bursarId); teacher = { ...teacher, id: bursarAccount.bursarId, officeType: 'bursar', officeName: 'Bursar' }; }
      }
    } else if (teacherActions.has(action)) {
      const teacherAccount = await getTeacherFromUid(uid);
      school = await getSchool(teacherAccount.schoolId);
      teacher = await teacherService.verifyTeacher(
        school,
        teacherAccount.teacherId
      );
      if (action === 'officeClockIn' || action === 'officeClockOut') teacher = { ...teacher, id: teacherAccount.teacherId, officeType: 'teacher', officeName: 'Teacher' };
    } else if (bursarActions.has(action)) {
      const bursarAccount = await getBursarFromUid(uid);
      school = await getSchool(bursarAccount.schoolId);
      teacher = await bursarService.verifyBursar(
        school,
        bursarAccount.bursarId
      ); // reuse `teacher` slot as authenticated actor
      if (action === 'officeClockIn' || action === 'officeClockOut') teacher = { ...teacher, id: bursarAccount.bursarId, officeType: 'bursar', officeName: 'Bursar' };
    } else {
      const schoolAccount = await getSchoolFromUid(uid);
      school = await getSchool(schoolAccount.schoolId);
    }
  } catch (err) {
    return forbidden(err.message);
  }

  if (school.status === 'suspended') return forbidden('School account suspended');

  try { data = await canonicalizeStudentReferences(data || {}); }
  catch (identityError) { return error(identityError.message || 'Student identity could not be resolved.', 400); }

  // School AI routes must run only after the authenticated school has been
  // resolved. The previous implementation referenced `s` before it existed,
  // which caused every AI Control Center action to fail with "s is not defined".
  if (aiSchoolHandler) {
    try {
      const result = await aiSchoolHandler(school, data, teacher || userEmail);
      return success(result);
    } catch (err) {
      console.error(`[AI School API Error] ${action}:`, err);
      return error(err.message || 'AI operation failed', 400);
    }
  }

  try {
    const result = await handler(school, data, teacher || userEmail);
    return success(result);
  } catch (err) {
    console.error(`[API Error] ${action}:`, err);
    return error(err.message || 'Operation failed', 400);
  }
};