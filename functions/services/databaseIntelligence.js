'use strict';

// TrustRecord's governed data dictionary. This is metadata, not a Firebase query
// interface: model output can never supply a path or perform a read/write.
const DOMAINS = Object.freeze([
  { id:'students', label:'Student identity and enrolment', records:['students','schoolStudents','studentEnrollments'], relationships:['students → schoolStudents by studentId','students → studentEnrollments by studentId and schoolId','schoolStudents.classId → classes by schoolId'], services:['students','academic'], access:['school_admin','registrar','principal','office','teacher'], sensitivity:'personal' },
  { id:'classes', label:'Classes and class membership', records:['classes','schoolStudents'], relationships:['classes.schoolId → schoolStudents.schoolId','schoolStudents.classId → classes.classId'], services:['academic','students'], access:['school_admin','registrar','principal','office','teacher'], sensitivity:'school-internal' },
  { id:'teachers', label:'Teacher identity and assignments', records:['teachers','teacherProfiles','teacherAssignments'], relationships:['teacherAssignments.teacherId → teachers','teacherAssignments.subjectId → subjects','teacherAssignments.classId → classes'], services:['teacher','academic'], access:['school_admin','principal','office','teacher'], sensitivity:'personal' },
  { id:'subjects', label:'Subjects and academic allocations', records:['subjects','classSubjects','teacherAssignments'], relationships:['classSubjects.classId → classes','classSubjects.subjectId → subjects','teacherAssignments.subjectId → subjects'], services:['academic','teacher'], access:['school_admin','principal','office','teacher'], sensitivity:'school-internal' },
  { id:'sessions_terms', label:'Academic sessions and terms', records:['sessions','terms','context'], relationships:['terms.sessionId → sessions','context.activeSessionId → sessions'], services:['academic','school'], access:['school_admin','principal','office','teacher'], sensitivity:'school-internal' },
  { id:'results', label:'Assessment, results and publication', records:['results','resultSheets','publishedResults','resultCorrectionRequests'], relationships:['results.studentId → students','results.classId → classes','results.subjectId → subjects','results.sessionId → sessions','results.termId → terms'], services:['results','resultAccess','resultControl','academic'], access:['school_admin','principal','office','teacher','student'], sensitivity:'restricted-academic' },
  { id:'fees', label:'Fee structures, student charges and payments', records:['feeStructure','studentFees','ledger','wallet','transactions'], relationships:['studentFees.studentId → students','studentFees.sessionId → sessions','feeStructure.classId → classes','transactions → ledger'], services:['ledger','billing','wallet','dashboard'], access:['school_admin','bursar','office'], sensitivity:'financial' },
  { id:'admissions', label:'Admission applications and decisions', records:['admissions','admissionApplications'], relationships:['admissionApplications.schoolId → school','approved admission → students'], services:['schoolRegistrationReview','students'], access:['school_admin','admissions','office'], sensitivity:'personal' },
  { id:'offices', label:'Office responsibilities, workflows and activity', records:['offices','officeWorkflows','officeHub','history','presence'], relationships:['officeWorkflows.officeId → offices','history.actorId → users'], services:['offices','officeWorkflows','officeHub','history','presence'], access:['school_admin','principal','office'], sensitivity:'operational' },
  { id:'school_configuration', label:'School identity, policies and settings', records:['schools','context','schoolPolicies','schoolNotices'], relationships:['schoolPolicies.schoolId → schools','context.schoolId → schools'], services:['school','schoolPolicies','schoolNotices','dashboard'], access:['school_admin','principal','office'], sensitivity:'configuration' },
  { id:'documents', label:'Generated records and official documents', records:['transcripts','certificates','idCards','documents'], relationships:['documents.studentId → students','documents.schoolId → schools'], services:['idCards','results','academic'], access:['school_admin','registrar','principal','office','student'], sensitivity:'personal' },
  { id:'ai_operations', label:'AI conversations, confirmations and audit history', records:['ai/audit','ai/schools','aiBackgroundMonitoring'], relationships:['ai/audit.schoolId → schools','ai/audit.userId → users'], services:['intelligence','aiActionRegistry','nativeIntelligence'], access:['school_admin','principal','office'], sensitivity:'restricted-operational' }
]);

const SERVICE_EXPORTS = Object.freeze({
  students:['createStudent','lookupStudent','updateStudent','transferStudent'],
  academic:['createSubject','createClass','assignSubject','getAcademicContext'],
  teacher:['lookupTeacher','createTeacher','updateTeacher'],
  results:['getResults','getResultPipeline'],
  ledger:['getLedger','recordLedgerEntry'],
  billing:['getBillingSummary'],
  dashboard:['loadDashboardData'],
  offices:['getOffices'],
  officeWorkflows:['getWorkflow','updateWorkflow'],
  schoolPolicies:['getPolicies','updatePolicy'],
  intelligence:['ask','logInteraction']
});

function roleKey(ctx={}) {
  const role=String(ctx.role||'public');
  if(role==='office' && ctx.officeType) return `office:${String(ctx.officeType).toLowerCase()}`;
  return role;
}
function catalogue(ctx={}) {
  const role=String(ctx.role||'public');
  const office=String(ctx.officeType||'').toLowerCase();
  return DOMAINS.filter(d => d.access.includes(role) || (role==='office' && d.access.includes('office')))
    .map(d => ({id:d.id,label:d.label,records:d.records,relationships:d.relationships,services:d.services,sensitivity:d.sensitivity,
      accessScope: role==='office' ? `office:${office}` : role}));
}
function relationshipMap(ctx={}) { return catalogue(ctx).map(d=>({domain:d.label,relationships:d.relationships})); }
function safeContext(ctx={}) { return {role:roleKey(ctx),portal:String(ctx.portal||'unknown'),officeType:ctx.officeType||null,schoolScoped:!!ctx.schoolId,permissions:Array.isArray(ctx.permissions)?ctx.permissions.slice(0,80):[]}; }
module.exports={catalogue,relationshipMap,safeContext,DOMAINS,SERVICE_EXPORTS};
