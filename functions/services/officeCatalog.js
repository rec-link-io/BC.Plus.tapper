'use strict';

/**
 * TrustRecord School Operations Framework — single source of truth for offices.
 *
 * Every office belongs to one of six operational layers, has its own workspace, its own permissions
 * and a stated set of responsibilities that fall into three categories:
 *   direct     the officer performs the task
 *   review     the officer reviews / approves before it completes
 *   supervise  the officer monitors without changing records
 *
 * Services (offices, officeComms, officeWorkflows, directory, approvals, staffHr, schoolNotices,
 * accountability) all read from here so an office is never configured in two places.
 */

const LAYERS = {
  1: 'Central Management',
  2: 'Academic Operations',
  3: 'Student Administration',
  4: 'Finance & Human Resources',
  5: 'Support Services',
  6: 'Accountability & Intelligence',
};

// type → { label, short, file, layer, optional, icon, tag, group, description }
const OFFICES = {
  principal:              { label: "Principal's Office", short: 'Principal', file: 'principal.html', layer: 1, icon: 'fa-user-tie', group: 'leadership', tag: 'Head of the school — whole-school oversight and approvals' },
  vice_principal:         { label: "Vice Principal's Office", short: 'Vice Principal', file: 'vice-principal.html', layer: 1, icon: 'fa-user-shield', group: 'leadership', tag: 'Academic and administrative oversight (single Vice Principal)' },
  vice_principal_academics:{ label: "Vice Principal (Academics)", short: 'VP Academics', file: 'vice-principal-academics.html', layer: 1, icon: 'fa-graduation-cap', group: 'leadership', tag: 'Teachers, HODs, examinations, results and curriculum' },
  vice_principal_admin:   { label: "Vice Principal (Administration)", short: 'VP Administration', file: 'vice-principal-administration.html', layer: 1, icon: 'fa-briefcase', group: 'leadership', tag: 'Attendance, welfare, discipline and school operations' },
  head_teacher:           { label: "Head Teacher's Office", short: 'Head Teacher', file: 'head-teacher.html', layer: 2, icon: 'fa-chalkboard-user', group: 'leadership', tag: 'Primary-school supervision, teachers and classrooms' },
  hod:                    { label: 'Department Management (HOD)', short: 'HOD', file: 'hod.html', layer: 2, icon: 'fa-sitemap', group: 'leadership', tag: 'Your department’s teachers, subjects and classes' },
  examination:            { label: 'Examination Office', short: 'Examination Officer', file: 'examination-office.html', layer: 2, icon: 'fa-file-signature', group: 'examination', tag: 'Examination review and approval' },
  academic_coordinator:   { label: 'Academic Coordinator', short: 'Academic Coordinator', file: 'academic-coordinator.html', layer: 2, icon: 'fa-book-open-reader', group: 'records', optional: true, tag: 'Curriculum and academic coordination' },
  registrar:              { label: "Registrar's Office", short: 'Registrar', file: 'registrar.html', layer: 3, icon: 'fa-folder-open', group: 'registrar', tag: 'Official student registration and records' },
  admissions:             { label: 'Admissions Office', short: 'Admissions Officer', file: 'admissions-office.html', layer: 3, icon: 'fa-door-open', group: 'admissions', tag: 'Applications and admission decisions' },
  student_affairs:        { label: 'Student Affairs Office', short: 'Student Affairs Officer', file: 'student-affairs.html', layer: 3, icon: 'fa-people-group', group: 'records', tag: 'Student conduct, welfare and follow-up' },
  counselling:            { label: 'Guidance & Counselling Office', short: 'Counsellor', file: 'counselling.html', layer: 3, icon: 'fa-hand-holding-heart', group: 'records', tag: 'Appointment administration' },
  school_administration:  { label: 'School Administration Office', short: 'Administrator', file: 'school-administration.html', layer: 4, icon: 'fa-building', group: 'records', tag: 'Administrative tasks and coordination' },
  human_resources:        { label: 'Human Resources & Staff', short: 'HR Officer', file: 'human-resources.html', layer: 4, icon: 'fa-id-badge', group: 'hr', tag: 'Staff profiles, leave, attendance and performance' },
  procurement:            { label: 'Procurement Office', short: 'Procurement Officer', file: 'procurement.html', layer: 4, icon: 'fa-cart-shopping', group: 'records', optional: true, tag: 'Purchasing and supplier requests' },
  library:                { label: 'Library Management Office', short: 'Librarian', file: 'library.html', layer: 5, icon: 'fa-book', group: 'records', tag: 'Catalogue and circulation' },
  ict:                    { label: 'ICT Management Office', short: 'ICT Officer', file: 'ict.html', layer: 5, icon: 'fa-laptop-code', group: 'records', tag: 'Assets and service requests' },
  facilities:             { label: 'Facilities & Inventory', short: 'Facilities Officer', file: 'facilities.html', layer: 5, icon: 'fa-warehouse', group: 'records', optional: true, tag: 'Assets, stock levels, repairs and responsible officers' },
  health:                 { label: 'Health & Clinic', short: 'Clinic Officer', file: 'health.html', layer: 5, icon: 'fa-kit-medical', group: 'records', optional: true, tag: 'Clinic visit log and follow-ups' },
  transport:              { label: 'Transport Office', short: 'Transport Officer', file: 'transport.html', layer: 5, icon: 'fa-bus', group: 'records', optional: true, tag: 'Routes, vehicles and drivers' },
  sports:                 { label: 'Sports & Activities', short: 'Sports Coordinator', file: 'sports.html', layer: 5, icon: 'fa-futbol', group: 'records', optional: true, tag: 'Clubs, teams, events and competitions' },
  security:               { label: 'Security Office', short: 'Security Officer', file: 'security.html', layer: 5, icon: 'fa-shield-halved', group: 'records', optional: true, tag: 'Visitors, gate passes and incidents' },
  internal_audit:         { label: 'Internal Audit', short: 'Internal Auditor', file: 'internal-audit.html', layer: 6, icon: 'fa-magnifying-glass-chart', group: 'audit', optional: true, tag: 'Independent checks and accountability reports' },
};

const OFFICE_TYPES = Object.fromEntries(Object.entries(OFFICES).map(([k, v]) => [k, v.label]));
const VICE = ['vice_principal', 'vice_principal_academics', 'vice_principal_admin'];

// What each office does. Shown to the officer on their Home page and used by the framework overview.
const RESPONSIBILITIES = {
  principal: {
    direct: ['Register students', 'Reset student passwords', 'Send school-wide notices'],
    review: ['Approve student transfers and disciplinary decisions', 'Review admissions and staff leave', 'Approve purchases'],
    supervise: ['All students, teachers and staff', 'Academics, examinations and results', 'Every office’s reports and activity'],
  },
  vice_principal: {
    direct: ['Send notices to staff'],
    review: ['Approve staff leave', 'Review office reports'],
    supervise: ['All students and teachers', 'Academic and administrative activity', 'Attendance and welfare'],
  },
  vice_principal_academics: {
    direct: ['Send academic notices to teachers'],
    review: ['Review examination and result activity'],
    supervise: ['Teachers and HODs', 'Curriculum implementation', 'Student academic performance'],
  },
  vice_principal_admin: {
    direct: ['Send administrative notices to staff'],
    review: ['Approve staff leave', 'Raise disciplinary decisions for Principal approval'],
    supervise: ['Staff and student attendance', 'Student welfare and discipline', 'Administrative offices'],
  },
  head_teacher: {
    direct: ['Notices to teachers and HODs'],
    review: ['Raise disciplinary and transfer matters'],
    supervise: ['Teachers and classrooms', 'Departments (HODs)', 'Primary-school activity'],
  },
  hod: {
    direct: ['Report to the Head Teacher and Vice Principals'],
    review: [],
    supervise: ['Teachers in your department', 'Their subjects and assigned classes', 'Students in those classes'],
  },
  examination: {
    direct: [],
    review: ['Approve or return teacher examinations'],
    supervise: ['Examination schedule and status'],
  },
  academic_coordinator: {
    direct: ['Curriculum and academic coordination records', 'Notices to teachers'],
    review: [],
    supervise: ['Teacher and subject allocation', 'Student directory (read only)'],
  },
  registrar: {
    direct: ['Register students', 'Reset student passwords', 'Maintain official student records'],
    review: ['Finalise admissions and approved transfers'],
    supervise: [],
  },
  admissions: {
    direct: ['Review applications and record admission decisions'],
    review: [],
    supervise: [],
  },
  student_affairs: {
    direct: ['Student welfare and follow-up records', 'Notices to students and parents'],
    review: ['Raise student transfers and disciplinary decisions for approval'],
    supervise: ['Student directory (read only)'],
  },
  counselling: {
    direct: ['Counselling appointment administration'],
    review: [],
    supervise: [],
  },
  school_administration: {
    direct: ['Administrative tasks and coordination', 'Notices to staff'],
    review: ['Approve small purchases'],
    supervise: ['Student, teacher and staff directories', 'The full school process (read only)'],
  },
  human_resources: {
    direct: ['Staff profiles and employment records', 'Leave applications', 'Performance reviews', 'Notices to staff'],
    review: ['Raise staff leave for approval'],
    supervise: ['Staff attendance (clock-in / clock-out)'],
  },
  procurement: {
    direct: ['Purchase requests and supplier records'],
    review: ['Raise purchases for approval'],
    supervise: [],
  },
  library: { direct: ['Library catalogue and circulation'], review: ['Raise purchases for approval'], supervise: [] },
  ict: { direct: ['ICT assets and service requests'], review: ['Raise purchases for approval'], supervise: [] },
  facilities: { direct: ['Assets, stock levels, repairs and purchases'], review: ['Raise purchases and asset disposal for approval'], supervise: [] },
  health: { direct: ['Clinic visit log and follow-ups (no diagnoses)'], review: [], supervise: [] },
  transport: { direct: ['Routes, vehicles and drivers'], review: ['Raise purchases for approval'], supervise: [] },
  sports: { direct: ['Clubs, teams and events'], review: ['Raise purchases for approval'], supervise: [] },
  security: { direct: ['Visitors, gate passes and incident log'], review: [], supervise: [] },
  internal_audit: {
    direct: ['Audit findings and follow-up'],
    review: [],
    supervise: ['The central audit trail', 'Approvals, transactions and office activity (read only)'],
  },
};

// Directory access. "full" = the whole school population; "department" = scoped to an assigned department.
const DIRECTORY_ACCESS = {
  students: {
    full: ['principal', ...VICE, 'head_teacher', 'registrar', 'school_administration', 'student_affairs', 'counselling', 'examination', 'academic_coordinator', 'internal_audit'],
    department: ['hod'],
  },
  teachers: {
    full: ['principal', ...VICE, 'head_teacher', 'academic_coordinator', 'human_resources', 'school_administration', 'examination', 'internal_audit'],
    department: ['hod'],
    contacts: ['principal', 'vice_principal', 'vice_principal_admin', 'human_resources', 'school_administration'],
  },
  // Whole staff (teaching + non-teaching). VP Academics and Head Teacher see the teaching side only.
  staff: {
    full: ['principal', 'vice_principal', 'vice_principal_admin', 'human_resources', 'school_administration', 'internal_audit'],
    teachingOnly: ['vice_principal_academics', 'head_teacher', 'academic_coordinator'],
    edit: ['human_resources'],
  },
};

const LEADERSHIP_VIEW = ['principal', ...VICE, 'head_teacher', 'hod'];
const SUPERVISORS = ['principal', ...VICE, 'internal_audit'];

// Which offices get which workspace pages. The portal generator reads these, so the UI can never
// offer a page the server would refuse.
const APPROVALS_NAV = Object.keys(OFFICES).filter((t) => !['hod', 'examination', 'counselling'].includes(t));
const ACCOUNTABILITY_VIEWERS = [...SUPERVISORS, 'school_administration'];
const REGISTER_STUDENT = ['registrar', 'principal'];
const RESET_PASSWORD = ['registrar', 'principal'];

const isOffice = (t) => Object.prototype.hasOwnProperty.call(OFFICES, t);

function catalogue(structure = {}) {
  const disabled = new Set(structure.disabledOffices || []);
  const mode = structure.viceMode || 'both';
  return Object.entries(OFFICES).map(([type, o]) => {
    let enabled = !disabled.has(type);
    if (mode === 'single' && (type === 'vice_principal_academics' || type === 'vice_principal_admin')) enabled = false;
    if (mode === 'split' && type === 'vice_principal') enabled = false;
    return { type, label: o.label, short: o.short, file: o.file, layer: o.layer, layerLabel: LAYERS[o.layer], optional: !!o.optional, icon: o.icon, tag: o.tag, enabled };
  });
}

module.exports = { APPROVALS_NAV, ACCOUNTABILITY_VIEWERS, REGISTER_STUDENT, RESET_PASSWORD, LAYERS, OFFICES, OFFICE_TYPES, VICE, RESPONSIBILITIES, DIRECTORY_ACCESS, LEADERSHIP_VIEW, SUPERVISORS, isOffice, catalogue };
