'use strict';

const crypto = require('crypto');
const studentsService = require('./students');
const credentialsExport = require('./credentialsExport');
const { db } = require('../utils/firebase');
const { logAudit } = require('./audit');
const admissionsService = require('./admissions');
const examinationsService = require('./examinations');
const directory = require('./directory');
const approvals = require('./approvals');
const { OFFICE_TYPES, LEADERSHIP_VIEW, RESPONSIBILITIES } = require('./officeCatalog');

function assertOffice(actor, allowed) {
  if (!actor || !actor.officeType || !allowed.includes(actor.officeType)) {
    throw new Error('This operation is not available to your office.');
  }
}

async function registrarDashboard(school, actor) {
  assertOffice(actor, ['registrar']);
  const [studentsResult, classesResult] = await Promise.all([
    studentsService.getSchoolStudents(school, { limit: 5000 }),
    credentialsExport.listSchoolClasses(school)
  ]);
  const students = Object.values(studentsResult.students || {})
    .concat(Object.values(studentsResult.alumni || {}))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
  const active = students.filter(s => String(s.status || '').toLowerCase() === 'active').length;
  const alumni = students.filter(s => String(s.status || '').toLowerCase() === 'alumni').length;
  return {
    success: true,
    school: { id: school.id, name: school.schoolName || school.name || school.id },
    stats: { total: students.length, active, alumni, classes: (classesResult.classList || []).length },
    students,
    classes: classesResult.classList || []
  };
}

async function registrarRegisterStudent(school, actor, data) {
  assertOffice(actor, ['registrar', 'principal']);
  const payload = {
    ...data,
    createdByRole: actor.officeType,
    pendingApproval: false
  };
  const result = await studentsService.createStudent(school, payload, {
    fullName: actor.fullName,
    officeType: actor.officeType,
    officeName: actor.officeName,
    officeId: actor.officeId
  });
  return result;
}



/**
 * Complete an Admissions-approved application as the Registrar.
 * The approved application is the source of the registration data; the
 * existing createStudent service remains the single student-creation path.
 */
async function finaliseAdmissionRegistration(school, actor, approvalRow) {
  assertOffice(actor, ['registrar']);
  const applicationId = String(approvalRow?.ref?.kind === 'admission' ? approvalRow.ref.id : '').trim();
  if (!applicationId) throw new Error('This admission request is missing its application reference.');

  const indexRef = db.ref(`admissionRegistrationIndex/${school.id}/${applicationId}`);
  const lockToken = crypto.randomUUID();
  const lock = await indexRef.transaction(current => current ? undefined : ({ status: 'processing', token: lockToken, startedAt: Date.now() }));
  if (!lock.committed) {
    const saved = lock.snapshot?.val() || {};
    if (saved.status === 'registered' && saved.studentId) {
      const credentialSnap = await db.ref(`studentCredentialPrint/${school.id}/${saved.studentId}`).once('value');
      const credential = credentialSnap.val() || {};
      const studentSnap = await db.ref(`students/${saved.studentId}`).once('value');
      return { success: true, alreadyRegistered: true, ...saved, studentName: studentSnap.val()?.name || approvalRow.subject?.name || 'Student', password: Number(credential.expiresAt || 0) > Date.now() ? credential.password || '' : '', message: 'This admission application has already been registered.' };
    }
    throw new Error('This admission application is already being registered by another Registrar action. Refresh the approval list shortly.');
  }

  try {
  const applicationSnap = await db.ref(`admissions/${school.id}/${applicationId}`).once('value');
  if (!applicationSnap.exists()) throw new Error('The original admission application could not be found.');
  const app = applicationSnap.val() || {};
  if (String(app.status || '').toLowerCase() !== 'enrolled') {
    throw new Error('Admissions must approve this application before the Registrar can register the student.');
  }

  const name = [app.surname, app.firstName, app.otherNames || app.middleName].filter(Boolean).join(' ').trim() || app.fullName || app.applicantName || '';
  if (!name) throw new Error("The admission application does not contain the student's name.");
  const gender = String(app.gender || '').trim();
  if (!/^(male|female)$/i.test(gender)) throw new Error('The admission application must contain a valid gender before registration.');

  const classesSnap = await db.ref(`classes/${school.id}`).once('value');
  const classes = classesSnap.val() || {};
  const wantedClass = String(app.classApplying || '').trim().toLowerCase();
  const classMatches = Object.entries(classes).filter(([id, row]) => {
    const label = String(row?.name || row?.className || id).trim().toLowerCase();
    return label === wantedClass || String(id).trim().toLowerCase() === wantedClass;
  });
  if (!wantedClass || classMatches.length !== 1) {
    throw new Error(classMatches.length > 1
      ? `The class "${app.classApplying}" matches more than one class. Correct the school's class names before final registration.`
      : `The applicant's class "${app.classApplying || 'not specified'}" does not match a class configured in this school. The Registrar must correct the class mapping before final registration.`);
  }

  const parentName = app.fatherName || app.motherName || app.guardianName || '';
  const parentPhone = app.defaultPhone || app.fatherPhone || app.motherPhone || app.whatsapp || '';
  const parentEmail = app.defaultEmail || app.fatherEmail || app.motherEmail || '';
  const registrationDetails = {
    applicationId,
    submittedAt: app.submittedAt || null,
    previousSchool: app.previousSchool || '',
    branch: app.branch || '',
    boarding: app.dayBoarding || '',
    nationality: app.nationality || '',
    state: app.state || '',
    lga: app.lga || '',
    bloodGroup: app.bloodGroup || '',
    religion: app.religion || '',
    fatherName: app.fatherName || '',
    fatherPhone: app.fatherPhone || '',
    motherName: app.motherName || '',
    motherPhone: app.motherPhone || '',
    healthStatus: app.healthStatus || '',
    allergies: app.allergies || '',
    chronicIllness: app.chronicIllness || '',
    disability: app.disability || '',
    medication: app.medication || '',
    doctorContact: app.doctorContact || '',
    healthNotes: app.healthNotes || '',
    otherInfo: app.otherInfo || ''
  };

  const result = await studentsService.createStudent(school, {
    name,
    gender: gender[0].toUpperCase() + gender.slice(1).toLowerCase(),
    dob: app.dob || '',
    classId: classMatches[0][0],
    parentName,
    parentPhone,
    parentEmail,
    address: app.address || app.fatherAddress || app.motherAddress || '',
    createdByRole: 'registrar',
    pendingApproval: false,
    admissionRegistration: { applicationId, details: registrationDetails }
  }, {
    fullName: actor.fullName,
    officeType: actor.officeType,
    officeName: actor.officeName,
    officeId: actor.officeId
  });

  // Persist the idempotency result before completing the approval request.
  // If the approval-request update or client response is interrupted, a retry
  // returns this same student instead of creating a duplicate identity.
  await indexRef.set({
    status: 'registered', token: lockToken, applicationId,
    studentId: result.studentId, globalStudentId: result.globalStudentId || null,
    studentName: result.studentName || result.name || name,
    registeredAt: Date.now(), registeredBy: actor.fullName || 'Registrar'
  });

  await db.ref(`admissions/${school.id}/${applicationId}`).update({
    registrationStatus: 'registered',
    registeredStudentId: result.studentId,
    registeredGlobalStudentId: result.globalStudentId,
    registeredAt: Date.now(),
    registeredBy: actor.fullName || 'Registrar'
  });
  return { ...result, applicationId, alreadyRegistered: false };
  } catch (err) {
    const current = await indexRef.once('value').catch(() => null);
    if (current?.val()?.token === lockToken) await indexRef.remove().catch(() => {});
    throw err;
  }
}

async function admissionsDashboard(school, actor) {
  assertOffice(actor, ['admissions']);
  const result = await admissionsService.listAdmissions(school);
  const applications = result.applications || [];
  const counts = { total: applications.length, pending: 0, reviewed: 0, contacted: 0, enrolled: 0, declined: 0 };
  applications.forEach(a => { const status = String(a.status || 'pending'); if (Object.prototype.hasOwnProperty.call(counts, status)) counts[status]++; });
  return { success: true, applications, counts };
}

async function admissionsUpdateStatus(school, actor, data) {
  assertOffice(actor, ['admissions']);
  const result = await admissionsService.updateAdmissionStatus(school, data, {
    fullName: actor.fullName, officeType: actor.officeType,
    officeName: actor.officeName, officeId: actor.officeId
  });
  // Separation of duties: Admissions decides, the Registrar finalises the official registration,
  // the Principal can review. Raising the hand-over must never break the admission update itself.
  if (String(data && data.status) === 'enrolled') {
    try {
      const apps = (await admissionsService.listAdmissions(school)).applications || [];
      const app = apps.find((a) => String(a.id) === String(data.id)) || {};
      const name = [app.surname, app.firstName, app.middleName].filter(Boolean).join(' ') || app.fullName || 'Applicant';
      const existing = await db.ref(`approvalRequests/${school.id}`).orderByChild('ref/id').equalTo(String(data.id)).once('value').catch(() => null);
      const dup = existing && existing.exists() && Object.values(existing.val() || {}).some((r) => r.type === 'admission_registration' && r.status !== 'withdrawn');
      if (!dup) await approvals.raiseSystem(school, actor, 'admission_registration', { title: `Register ${name}`, detail: `Admitted to ${app.classApplying || 'class not stated'}. Admissions has approved this applicant; the Registrar completes the official registration.`, subject: { kind: 'applicant', id: String(data.id), name }, ref: { kind: 'admission', id: String(data.id) } });
    } catch (err) { console.error('[Admissions→Registrar hand-over]', err && err.message); }
  }
  return result;
}

async function examinationDashboard(school, actor) {
  assertOffice(actor, ['examination']);
  const result = await examinationsService.listExaminations(school, {});
  const examinations = result.examinations || [];
  const counts = { total: examinations.length, submitted: 0, approved: 0, rejected: 0, published: 0, archived: 0 };
  examinations.forEach(x => { const status = String(x.status || 'draft'); if (Object.prototype.hasOwnProperty.call(counts, status)) counts[status]++; });
  return { success: true, examinations, counts };
}

async function examinationApprove(school, actor, data) {
  assertOffice(actor, ['examination']);
  return examinationsService.approveExamination(school, data, {
    fullName: actor.fullName, officeType: actor.officeType,
    officeName: actor.officeName, officeId: actor.officeId
  });
}

async function examinationReject(school, actor, data) {
  assertOffice(actor, ['examination']);
  return examinationsService.rejectExamination(school, data, {
    fullName: actor.fullName, officeType: actor.officeType,
    officeName: actor.officeName, officeId: actor.officeId
  });
}

async function officeOwnActivity(school, actor) {
  if (!actor || !actor.officeType || !actor.officeId) throw new Error('Office session is invalid.');
  const snap = await db.ref('auditLogs').orderByChild('schoolId').equalTo(school.id).once('value');
  const rows = [];
  if (snap.exists()) snap.forEach(child => {
    const item = child.val() || {};
    if (item.office === actor.officeType && String(item.officeAccountId || item.entityId || '') === String(actor.officeId)) rows.push({ id: child.key, ...item });
  });
  rows.sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
  return { success: true, records: rows.slice(0, 100) };
}


async function leadershipDashboard(school, actor, opts = {}) {
  assertOffice(actor, LEADERSHIP_VIEW);
  const id = school.id;
  // Student and teacher populations come from the authoritative directories so every leadership
  // office sees exactly what Central Admin and the Registrar see (within its own scope).
  const [stu, tea, classesSnap, subjectsSnap, resultsSnap, auditSnap] = await Promise.all([
    directory.studentDirectory(school, actor, { refresh: !!opts.refresh }),
    directory.teacherDirectory(school, actor),
    db.ref(`classes/${id}`).once('value'),
    db.ref(`subjects/${id}`).once('value'),
    db.ref(`processedResults/${id}`).once('value'),
    db.ref('auditLogs').orderByChild('schoolId').equalTo(id).once('value')
  ]);
  const toRows = snap => { const rows = []; if (snap.exists()) snap.forEach(c => rows.push({ id: c.key, ...(c.val() || {}) })); return rows; };
  let classes = toRows(classesSnap), subjects = toRows(subjectsSnap);
  if (actor.officeType === 'hod') {
    const scope = directory.departmentScope(actor);
    if (!scope.configured) { classes = []; subjects = []; }
    else {
      if (scope.subjectIds.length) subjects = subjects.filter(x => scope.subjectIds.includes(String(x.id)));
      else if (scope.department) subjects = subjects.filter(x => String(x.departmentId || x.department || x.departmentName || '').toLowerCase() === scope.department);
      if (scope.classIds.length) classes = classes.filter(x => scope.classIds.includes(String(x.id)));
    }
  }
  const sortName = (a, b) => String(a.name || a.title || '').localeCompare(String(b.name || b.title || ''), undefined, { sensitivity: 'base' });
  classes.sort(sortName); subjects.sort(sortName);
  const publishedResults = toRows(resultsSnap).filter(r => String(r.status || '').toLowerCase() === 'published').length;
  const recentActivity = [];
  if (auditSnap.exists()) auditSnap.forEach(c => {
    const row = c.val() || {};
    if (row.office || row.actorRole) recentActivity.push({ id: c.key, action: row.action || 'Activity', detail: row.detail || '', actorName: row.actorName || row.user || '', officeName: row.officeName || row.office || '', timestamp: row.timestamp || 0 });
  });
  recentActivity.sort((a, b) => Number(b.timestamp) - Number(a.timestamp));
  const attendanceToday = new Date().toISOString().slice(0, 10);
  const officeAttendance = toRows(await db.ref(`officeAttendance/${id}/${attendanceToday}`).once('value'));
  const clockedIn = officeAttendance.filter(x => x.clockIn && !x.clockOut).length;
  const scopeLabel = stu.level === 'department' ? (stu.configured ? stu.scopeLabel : stu.scopeLabel) : 'Whole-school overview';
  return {
    success: true,
    school: { id, name: school.schoolName || school.name || id },
    office: actor.officeType,
    scopeLabel,
    stats: { students: stu.total, activeStudents: stu.counts.active, teachers: tea.total, classes: classes.length, subjects: subjects.length, publishedResults, staffClockedIn: clockedIn, schoolStudents: stu.schoolTotal, schoolTeachers: tea.schoolTotal },
    classes, subjects,
    directory: { level: stu.level, schoolStudents: stu.schoolTotal, schoolTeachers: tea.schoolTotal, index: stu.index },
    responsibilities: RESPONSIBILITIES[actor.officeType] || null,
    recentActivity: recentActivity.slice(0, 30)
  };
}

async function studentDirectoryAction(school, actor, data = {}) { return directory.studentDirectory(school, actor, { refresh: !!data.refresh }); }
async function teacherDirectoryAction(school, actor) { return directory.teacherDirectory(school, actor); }

async function resetStudentPasswordAction(school, actor, data = {}) {
  assertOffice(actor, ['principal', 'registrar']);
  const result = await studentsService.resetStudentPassword(school, { studentId: String(data.studentId || '') }, actor.fullName);
  await logAudit(school.id, 'Student password reset by office', `${result.studentName} (${result.studentId})`, actor.fullName, { office: actor.officeType, officeName: OFFICE_TYPES[actor.officeType], actorName: actor.fullName, actorRole: actor.officeType, entityId: result.studentId, officeAccountId: actor.officeId });
  return result;
}

async function ownResponsibilities(school, actor) {
  return { success: true, officeType: actor.officeType, label: OFFICE_TYPES[actor.officeType], responsibilities: RESPONSIBILITIES[actor.officeType] || { direct: [], review: [], supervise: [] } };
}


// ── Office record workspaces ─────────────────────────────────────────────────────────────────────
// Each records office is described by a schema. The same schema drives server validation AND the
// form/table the portal renders, so every office looks and behaves the same way.
const T = (name, label, extra = {}) => ({ name, label, kind: 'text', ...extra });
const D = (name, label, extra = {}) => ({ name, label, kind: 'date', ...extra });
const DT = (name, label, extra = {}) => ({ name, label, kind: 'datetime-local', ...extra });
const N = (name, label, extra = {}) => ({ name, label, kind: 'number', ...extra });
const SEL = (name, label, options, extra = {}) => ({ name, label, kind: 'select', options, ...extra });
const STATUS = (options) => SEL('status', 'Status', options);

const OFFICE_RECORD_CONFIG = {
  // — original five (field names unchanged) —
  school_administration: { label: 'Administrative task', strict: true, statuses: ['open','in_progress','completed','on_hold'],
    schema: [T('title','Task / administrative matter',{required:true,max:160}), T('assignedTo','Assigned to'), D('dueDate','Due date'), SEL('priority','Priority',['low','normal','high']), STATUS(['open','in_progress','completed','on_hold'])] },
  student_affairs: { label: 'Student affairs record', strict: true, statuses: ['open','in_progress','resolved','referred'],
    schema: [T('studentId','Student ID',{required:true,max:80}), SEL('category','Category',['attendance','engagement','conduct','welfare','general follow-up'],{required:true}), D('followUpDate','Follow-up date'), STATUS(['open','in_progress','resolved','referred'])] },
  counselling: { label: 'Counselling appointment', strict: true, statuses: ['scheduled','completed','rescheduled','cancelled'],
    schema: [T('studentId','Student ID',{required:true,max:80}), DT('appointmentDate','Appointment date and time',{required:true}), STATUS(['scheduled','completed','rescheduled','cancelled'])] },
  library: { label: 'Library item', strict: true, statuses: ['available','issued','maintenance','archived'],
    schema: [T('title','Book / item title',{required:true,max:160}), T('author','Author / creator'), T('accessionNumber','Accession number'), T('category','Category'), N('copies','Number of copies',{integer:true,min:0,max:100000}), STATUS(['available','issued','maintenance','archived'])] },
  ict: { label: 'ICT asset or service request', strict: true, statuses: ['open','in_progress','resolved','retired'],
    schema: [T('title','Asset / service request',{required:true,max:160}), T('assetTag','Asset tag'), T('category','Category'), T('assignedTo','Assigned to'), STATUS(['open','in_progress','resolved','retired'])] },

  // — offices added by the School Operations Framework —
  academic_coordinator: { label: 'Curriculum & coordination item', statuses: ['planned','in_progress','completed','delayed'],
    schema: [T('title','Curriculum / coordination item',{required:true,max:160}), T('subject','Subject or area'), T('classLevel','Class or level'), T('term','Term / session'), T('owner','Responsible teacher or HOD'), D('dueDate','Due date'), STATUS(['planned','in_progress','completed','delayed'])] },
  procurement: { label: 'Purchase & supplier record', statuses: ['requested','quoted','approved','ordered','delivered','cancelled'],
    schema: [T('title','Item or service',{required:true,max:160}), N('quantity','Quantity',{integer:true,min:1,max:1000000}), N('estimatedCost','Estimated cost (₦)',{min:0,max:1000000000}), T('supplier','Supplier'), T('requestedBy','Requested by'), D('neededBy','Needed by'), STATUS(['requested','quoted','approved','ordered','delivered','cancelled'])] },
  facilities: { label: 'Asset & inventory item', statuses: ['available','assigned','damaged','under_repair','retired'], stock: true,
    schema: [T('title','Item',{required:true,max:160}), SEL('category','Category',['Furniture','Computers & electronics','Laboratory','Library','Sports','Office equipment','Vehicle','Building / fixture','Other']), T('assetTag','Asset tag'), T('location','Location'), N('quantity','Quantity in stock',{integer:true,min:0,max:1000000}), N('minStock','Re-order level',{integer:true,min:0,max:1000000}), T('assignedTo','Responsible officer'), D('purchaseDate','Purchase date'), N('purchaseCost','Purchase cost (₦)',{min:0,max:1000000000}), T('repairNote','Repair / damage note',{max:200}), STATUS(['available','assigned','damaged','under_repair','retired'])] },
  health: { label: 'Clinic visit', privacy: true, statuses: ['open','follow_up','closed'],
    schema: [T('studentId','Student ID',{required:true,max:80}), DT('visitDate','Visit date and time',{required:true}), SEL('reason','Reason for visit',['minor illness','injury','routine check','medication time','other'],{required:true}), SEL('outcome','Outcome',['returned to class','rested in clinic','sent home','referred to hospital']), SEL('guardianNotified','Guardian notified',['yes','no','not needed']), D('followUpDate','Follow-up date'), STATUS(['open','follow_up','closed'])] },
  transport: { label: 'Route, vehicle or driver', statuses: ['active','maintenance','suspended'],
    schema: [T('title','Route or vehicle name',{required:true,max:160}), T('vehicleReg','Vehicle registration'), T('driverName','Driver'), T('driverPhone','Driver phone'), N('capacity','Seats',{integer:true,min:0,max:500}), T('pickupTime','Pickup time'), STATUS(['active','maintenance','suspended'])] },
  sports: { label: 'Activity, team or event', statuses: ['planned','ongoing','completed','cancelled'],
    schema: [T('title','Activity / team / event',{required:true,max:160}), SEL('category','Type',['Sport','Club','Society','Competition','Event']), T('coordinator','Coordinator'), DT('schedule','Date and time'), T('venue','Venue'), N('participants','Participants',{integer:true,min:0,max:100000}), STATUS(['planned','ongoing','completed','cancelled'])] },
  security: { label: 'Gate & incident log', statuses: ['open','resolved'],
    schema: [SEL('entryType','Entry type',['visitor','gate pass','incident','patrol'],{required:true}), T('title','Summary',{required:true,max:160}), T('personName','Person involved / visitor'), DT('occurredAt','Date and time'), T('location','Location'), STATUS(['open','resolved'])] },
  internal_audit: { label: 'Audit check or finding', statuses: ['open','in_review','resolved','closed'],
    schema: [T('title','Check or finding',{required:true,max:160}), SEL('area','Area',['Finance','Inventory','Admissions','Examinations','Student records','Staff & HR','Operations']), SEL('severity','Severity',['low','medium','high']), T('responsibleOffice','Responsible office'), D('dueDate','Follow-up date'), STATUS(['open','in_review','resolved','closed'])] },
};
Object.values(OFFICE_RECORD_CONFIG).forEach((c) => { c.fields = c.schema.map((f) => f.name); c.required = c.schema.filter((f) => f.required).map((f) => f.name); });

function cleanOfficeValue(value, max = 180, strict = false) {
  const text = String(value ?? '').trim();
  if (strict ? /[.#$\[\]\/]/.test(text) : /[\u0000-\u001f<>]/.test(text)) throw new Error('A field contains characters that are not allowed.');
  return text.slice(0, max);
}
async function officeRecordsDashboard(school, actor) {
  const config = OFFICE_RECORD_CONFIG[actor?.officeType];
  if (!config) throw new Error('This workspace is not available to your office.');
  const snap = await db.ref(`officeRecords/${school.id}/${actor.officeType}`).once('value');
  const records=[];
  if (snap.exists()) snap.forEach(c=>records.push({id:c.key,...(c.val()||{})}));
  records.sort((a,b)=>Number(b.updatedAt||b.createdAt||0)-Number(a.updatedAt||a.createdAt||0));
  const counts={total:records.length};
  config.statuses.forEach(status=>counts[status]=records.filter(r=>r.status===status).length);
  if (config.stock) counts.lowStock = records.filter(r => r.minStock !== undefined && r.minStock !== '' && Number(r.quantity) <= Number(r.minStock) && r.status !== 'retired').length;
  return {success:true,label:config.label,fields:config.fields,schema:config.schema,statuses:config.statuses,privacy:!!config.privacy,stock:!!config.stock,records:records.slice(0,500),counts};
}
async function officeRecordSave(school, actor, data={}) {
  const type=actor?.officeType, config=OFFICE_RECORD_CONFIG[type];
  if (!config) throw new Error('This workspace is not available to your office.');
  const row={};
  for (const f of config.schema) {
    if (data[f.name]===undefined) continue;
    const max = f.max || (f.name==='title'?160:f.name==='studentId'?80:120);
    let v = cleanOfficeValue(data[f.name], max, !!config.strict);
    if (f.kind==='select' && v && !(f.options||[]).includes(v) && !(config.strict && f.name==='priority')) throw new Error(`${f.label} has an invalid value.`);
    if (f.kind==='number' && v!=='') { const n=Number(v); if(!Number.isFinite(n)||n<(f.min??0)||n>(f.max??1e12)||(f.integer&&!Number.isInteger(n))) { if (f.name==='copies') throw new Error('Copies must be a whole number from 0 to 100000.'); throw new Error(`${f.label} must be ${f.integer?'a whole number':'a number'} between ${f.min??0} and ${f.max??'the allowed maximum'}.`); } v=n; }
    row[f.name]=v;
  }
  for (const field of config.required) if (row[field]===undefined||row[field]==='') throw new Error(`${field} is required.`);
  if (row.status && !config.statuses.includes(row.status)) throw new Error('Invalid record status.');
  const now=Date.now(), ref=db.ref(`officeRecords/${school.id}/${type}`);
  let id=String(data.id||'').trim();
  if (id) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new Error('Invalid record ID.');
    const existing=await ref.child(id).once('value'); if(!existing.exists()) throw new Error('Record not found.');
    row.updatedAt=now; row.updatedBy=actor.fullName;
    await ref.child(id).update(row);
  } else {
    id=ref.push().key; row.createdAt=now; row.updatedAt=now; row.createdBy=actor.fullName;
    if (!row.status) row.status=config.statuses[0];
    await ref.child(id).set(row);
  }
  await logAudit(school.id, data.id?'Office record updated':'Office record created', `${config.label}: ${row.title||row.studentId||id}`, actor.fullName, {office:type,officeName:actor.officeName,actorName:actor.fullName,actorRole:type,entityId:id,officeAccountId:actor.officeId,metadata:{recordType:type,status:row.status||''}});
  return {success:true,id,record:{id,...row}};
}

module.exports = { officeRecordsDashboard, officeRecordSave, leadershipDashboard, registrarDashboard, registrarRegisterStudent, finaliseAdmissionRegistration, admissionsDashboard, admissionsUpdateStatus, examinationDashboard, examinationApprove, examinationReject, officeOwnActivity, studentDirectoryAction, teacherDirectoryAction, resetStudentPasswordAction, ownResponsibilities, OFFICE_RECORD_CONFIG };
