'use strict';
const crypto = require('crypto');
const { feeDue, classIdFor, dueStructure } = require('./services/feeDue');
const { db } = require('./utils/firebase');
const { verifyToken, getTeacherFromUid, getBursarFromUid, getOfficeFromUid, getSchool, getSchoolFromUid, isSuperAdmin, verifySession } = require('./utils/auth');
const { rateLimit } = require('./utils/rateLimit');
const teacherService = require('./services/teacher');
const { success, error, badRequest, forbidden, unauthorized, cors } = require('./utils/responses');
const intelligence = require('./services/intelligence');

function aiError(message, status, code) { const e = new Error(message); e.status = status; e.code = code; return e; }

async function resolveContext(body, event) {
  const mode = body.mode || 'public';
  if (mode === 'public') {
    const schoolId = String(body.schoolId || '').trim().toUpperCase();
    if (!schoolId) return intelligence.normalizeContext({ schoolId: null, role: 'public', portal: 'website' });
    const snap = await db.ref(`schools/${schoolId}`).once('value');
    if (!snap.exists()) throw new Error('School not found.');
    return intelligence.normalizeContext({ schoolId, role: 'public', portal: 'website' });
  }

  if (mode === 'result') {
    const token = String(body.verifiedResultId || '').trim();
    if (!token) throw new Error('Verified result context is required.');
    const snap = await db.ref(`ai/resultSessions/${token}`).once('value');
    if (!snap.exists()) throw new Error('Result-checking session expired.');
    const rs = snap.val() || {};
    if (Number(rs.expiresAt || 0) < Date.now()) throw new Error('Result-checking session expired.');
    return intelligence.normalizeContext({ userId: null, studentId: rs.studentId, schoolId: rs.schoolId, role: 'result_checker', portal: 'result', verifiedResultId: token, permissions: ['result:read:verified'] });
  }
  if (mode === 'student') {
    const sessionToken = String(body.sessionToken || '').trim();
    const session = await verifySession(sessionToken);
    if (!session) throw new Error('Student session expired. Please sign in again.');
    if (!session.studentId || !session.schoolId) throw new Error('Invalid student session.');
    return intelligence.normalizeContext({
      userId: session.studentId, studentId: session.studentId, schoolId: session.schoolId,
      role: 'student', portal: 'student', sessionId: session.sessionId || null, termId: session.termId || null,
      permissions: ['student:read:self']
    });
  }

  const header = (event.headers.authorization || event.headers.Authorization || '').trim();
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) throw new Error('Missing Firebase ID Token');
  const decoded = await verifyToken(token);
  const uid = decoded.uid;
  if (mode === 'teacher') {
    // Teacher portal authentication is Firebase-anonymous + the teacher's
    // own access key. Verify BOTH so AI cannot be used with an arbitrary id.
    const teacherId = String(body.teacherId || '').trim();
    const schoolId = String(body.schoolId || '').trim();
    const accessKey = String(body.accessKey || '').trim();
    if (!teacherId || !schoolId || !accessKey) throw new Error('Teacher session context is required.');
    const school = await getSchool(schoolId);
    const teacher = await teacherService.verifyTeacher(school, teacherId);
    if (String(teacher.accessKey || '').toUpperCase() !== accessKey.toUpperCase()) throw new Error('Teacher session invalid.');
    return intelligence.normalizeContext({ userId: teacherId, teacherId, schoolId: school.id, role: 'teacher', portal: 'teacher', permissions: ['teacher:read:self'] });
  }
  if (mode === 'school_admin') {
    const account = await getSchoolFromUid(uid);
    const school = await getSchool(account.schoolId);
    return intelligence.normalizeContext({ userId: uid, schoolId: school.id, role: 'school_admin', portal: 'school_admin', permissions: ['school:read'] });
  }
  if (mode === 'office') {
    // Same server-side resolution the office portals use: the signed-in Firebase uid maps to ONE office account.
    let office = null;
    try { office = await getOfficeFromUid(uid); }
    catch (e) { if (!e || e.code !== 'auth/office-session-not-found') throw e; }
    if (office) {
      const school = await getSchool(office.schoolId);
      if (school.status === 'suspended') throw aiError('This school account is suspended.', 403, 'SCHOOL_SUSPENDED');
      const acc = await db.ref(`schoolOffices/${office.schoolId}/${office.officeType}/${office.officeId}`).once('value');
      if (!acc.exists() || acc.val()?.status !== 'active') throw aiError('This office account is inactive.', 403, 'OFFICE_INACTIVE');
      return intelligence.normalizeContext({ userId: uid, schoolId: school.id, role: 'office', portal: 'office', officeType: office.officeType, officeId: office.officeId, displayName: acc.val().fullName || '', permissions: ['office:read'] });
    }
    const b = await getBursarFromUid(uid);
    const school = await getSchool(b.schoolId);
    if (school.status === 'suspended') throw aiError('This school account is suspended.', 403, 'SCHOOL_SUSPENDED');
    const acc = await db.ref(`bursars/${b.schoolId}/${b.bursarId}`).once('value');
    if (!acc.exists() || String(acc.val()?.status || '').toLowerCase() !== 'active') throw aiError('This bursar account is inactive.', 403, 'OFFICE_INACTIVE');
    return intelligence.normalizeContext({ userId: uid, schoolId: school.id, role: 'office', portal: 'office', officeType: 'bursar', officeId: b.bursarId, displayName: acc.val().fullName || acc.val().name || '', permissions: ['office:read'] });
  }
  if (mode === 'super_admin') {
    if (!(await isSuperAdmin(uid))) throw new Error('Super admin required.');
    return intelligence.normalizeContext({ userId: uid, schoolId: body.schoolId || null, role: 'super_admin', portal: 'super_admin', permissions: ['*'] });
  }
  throw new Error('Invalid AI context.');
}

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return badRequest('Invalid JSON body.'); }
  try {
    const context = await resolveContext(body, event);
    // WebMCP Phase 3: direct, read-only student lookup tools. These bypass
    // generative interpretation but reuse the same authenticated context,
    // school scoping and directory access policies as the native platform.
    if (body.action === 'webmcp_read') {
      const toolName = String(body.tool || '');
      const allowedTools = new Set(['search_students', 'get_student_profile', 'get_student_academic_history', 'get_student_results', 'get_student_attendance', 'get_pending_admissions', 'get_teacher_information', 'get_school_statistics', 'get_recent_activities', 'get_webmcp_operation_history']);
      if (!allowedTools.has(toolName)) return badRequest('Unsupported WebMCP read tool.');
      if (!context.schoolId || !['school_admin', 'office'].includes(context.role)) return forbidden('This lookup is not available to your account.');
      const adminTools = ['get_pending_admissions', 'get_teacher_information', 'get_school_statistics', 'get_recent_activities', 'get_webmcp_operation_history'];
      if (adminTools.includes(toolName) && context.role !== 'school_admin') return forbidden('This institutional information is currently available through direct WebMCP only to School Admin accounts.');
      if (adminTools.includes(toolName)) {
        await rateLimit(event, 'webmcp-direct-institution-read', { max: 12, windowSec: 60, extra: String(context.userId || '').slice(-24) });
        const school = await getSchool(context.schoolId);
        if (school.status === 'suspended') return forbidden('School account suspended');
        const args = body.args && typeof body.args === 'object' ? body.args : {};
        const cleanText = (value, max = 160) => String(value == null ? '' : value).replace(/[<>]/g, '').trim().slice(0, max);
        let result;
        if (toolName === 'get_pending_admissions') {
          const admissionsService = require('./services/admissions');
          const listed = await admissionsService.listAdmissions(school);
          const search = cleanText(args.search, 100).toLowerCase();
          const rows = (listed.applications || []).filter(row => String(row.status || 'pending').toLowerCase() === 'pending')
            .filter(row => !search || [row.name, row.fullName, row.applicantName, row.id, row.applicationId].some(v => String(v || '').toLowerCase().includes(search)))
            .slice(0, 50).map(row => ({
              id: String(row.id || ''), name: cleanText(row.name || row.fullName || row.applicantName, 120),
              classApplied: cleanText(row.classApplied || row.className || row.classId, 80),
              submittedAt: cleanText(row.submittedAt, 60), status: 'pending'
            }));
          result = { answer: `${rows.length} pending admission application(s)${search ? ' matched your search' : ''}.`, applications: rows, total: rows.length, readOnly: true, tool: toolName };
        } else if (toolName === 'get_teacher_information') {
          const search = cleanText(args.search, 100).toLowerCase();
          if (!search) return badRequest('A teacher name, teacher ID or subject is required.');
          const snap = await db.ref(`teachers/${school.id}`).once('value');
          const all = snap.val() || {};
          const rows = Object.entries(all).filter(([id, row]) => {
            row = row || {};
            return [id, row.id, row.name, row.fullName, ...(Array.isArray(row.assignedSubjects) ? row.assignedSubjects : []), ...(Array.isArray(row.subjectIds) ? row.subjectIds : [])].some(v => String(v || '').toLowerCase().includes(search));
          }).slice(0, 30).map(([id, row]) => ({
            teacherId: String(id), name: cleanText(row && (row.fullName || row.name), 120),
            email: cleanText(row && row.email, 160), status: cleanText(row && row.status || 'active', 30),
            assignedSubjects: (Array.isArray(row && row.assignedSubjects) ? row.assignedSubjects : Array.isArray(row && row.subjectIds) ? row.subjectIds : []).slice(0, 30).map(v => cleanText(v, 100)),
            classes: (Array.isArray(row && row.classes) ? row.classes : []).slice(0, 30).map(v => cleanText(v, 100))
          }));
          result = { answer: `Found ${rows.length} matching teacher record(s).`, teachers: rows, total: rows.length, readOnly: true, tool: toolName };
        } else if (toolName === 'get_school_statistics') {
          const area = cleanText(args.area, 40).toLowerCase();
          const allowedAreas = new Set(['', 'students', 'teachers', 'admissions', 'all']);
          if (!allowedAreas.has(area)) return badRequest('Choose students, teachers, admissions or all.');
          const [studentsSnap, teachersSnap, admissionsSnap] = await Promise.all([
            area === '' || area === 'all' || area === 'students' ? db.ref(`schoolStudents/${school.id}`).once('value') : Promise.resolve(null),
            area === '' || area === 'all' || area === 'teachers' ? db.ref(`teachers/${school.id}`).once('value') : Promise.resolve(null),
            area === '' || area === 'all' || area === 'admissions' ? db.ref(`admissions/${school.id}`).once('value') : Promise.resolve(null)
          ]);
          const count = snap => snap && snap.exists() ? Object.keys(snap.val() || {}).length : 0;
          const studentRows = studentsSnap && studentsSnap.exists() ? Object.values(studentsSnap.val() || {}) : [];
          const stats = {};
          if (studentsSnap) stats.students = { total: studentRows.filter(r => !['deleted','rejected','alumni','transferred'].includes(String(r && (r.status || r._enrollment && r._enrollment.status) || '').toLowerCase())).length, alumni: studentRows.filter(r => String(r && (r.status || r._enrollment && r._enrollment.status) || '').toLowerCase() === 'alumni').length };
          if (teachersSnap) stats.teachers = { total: count(teachersSnap), active: Object.values(teachersSnap.val() || {}).filter(r => String(r && r.status || 'active').toLowerCase() === 'active').length };
          if (admissionsSnap) { const apps = Object.values(admissionsSnap.val() || {}); stats.admissions = { total: apps.length, pending: apps.filter(r => String(r && r.status || 'pending').toLowerCase() === 'pending').length }; }
          result = { answer: 'Retrieved authorized school statistics.', statistics: stats, generatedAt: Date.now(), readOnly: true, tool: toolName };
        } else if (toolName === 'get_webmcp_operation_history') {
          if (!context.userId) return forbidden('A signed-in administrator account is required to view its operation history.');
          const limit = Math.max(1, Math.min(20, Number.parseInt(args.limit, 10) || 10));
          // Scope this history to the current administrator. Never return proposal tokens or stored arguments.
          const historySnap = await db.ref(`ai/webmcpPendingOperations/${school.id}/${context.userId}`).limitToLast(50).once('value');
          const rows = [];
          if (historySnap.exists()) historySnap.forEach(child => {
            const row = child.val() || {};
            rows.push({
              operation: cleanText(row.operation, 80),
              status: cleanText(row.status, 30),
              createdAt: Number(row.createdAt || 0),
              expiresAt: Number(row.expiresAt || 0),
              completedAt: Number(row.completedAt || 0) || null,
              cancelledAt: Number(row.cancelledAt || 0) || null,
              failedAt: Number(row.failedAt || 0) || null,
              summary: cleanText(row.result && row.result.answer || row.failureMessage || '', 240)
            });
          });
          rows.sort((a, b) => b.createdAt - a.createdAt);
          const operations = rows.slice(0, limit);
          result = { answer: `Retrieved ${operations.length} WebMCP operation record(s) for your account. Proposal tokens and operation arguments are not exposed.`, operations, total: rows.length, readOnly: true, tool: toolName };
        } else {
          const [auditSnap, legacySnap] = await Promise.all([
            db.ref('auditLogs').orderByChild('schoolId').equalTo(school.id).limitToLast(30).once('value'),
            db.ref(`auditLog/${school.id}`).orderByChild('timestamp').limitToLast(30).once('value')
          ]);
          const entries = [];
          if (auditSnap.exists()) auditSnap.forEach(child => { const row = child.val() || {}; entries.push({ id: child.key, ...row }); });
          if (legacySnap.exists()) legacySnap.forEach(child => { const row = child.val() || {}; entries.push({ id: child.key, ...row }); });
          const seen = new Set();
          const limit = Math.max(1, Math.min(20, Number.parseInt(args.limit, 10) || 10));
          const activities = entries.filter(row => {
            const key = `${row.action || ''}|${row.detail || ''}|${row.timestamp || 0}`;
            if (seen.has(key)) return false; seen.add(key); return true;
          }).sort((a,b) => Number(b.timestamp || 0) - Number(a.timestamp || 0)).slice(0, limit).map(row => ({
            id: String(row.id || ''), action: cleanText(row.action, 120), detail: cleanText(row.detail, 240),
            actorName: cleanText(row.actorName || row.userEmail || row.user, 100), office: cleanText(row.officeName || row.office, 80), timestamp: Number(row.timestamp || 0)
          }));
          result = { answer: `Retrieved ${activities.length} recent school activity record(s).`, activities, total: activities.length, readOnly: true, tool: toolName };
        }
        await intelligence.logInteraction(context, { ...result, intent: 'WEBMCP_READ', provider: 'trustrecord_webmcp' }, `WebMCP ${toolName}`).catch(err => console.error('[WebMCP audit]', err && err.message));
        return success(result);
      }
      if (['get_student_academic_history', 'get_student_results', 'get_student_attendance'].includes(toolName) && context.role !== 'school_admin') return forbidden('These academic records are currently available through direct WebMCP only to School Admin accounts.');
      await rateLimit(event, 'webmcp-direct-student-read', { max: 20, windowSec: 60, extra: String(context.userId || '').slice(-24) });
      const school = await getSchool(context.schoolId);
      if (school.status === 'suspended') return forbidden('School account suspended');
      const directory = require('./services/directory');
      const studentsService = require('./services/students');
      const term = String(body.args && (body.args.search || body.args.student) || '').trim().slice(0, 120);
      if (!term) return badRequest(toolName === 'search_students' ? 'A student name, admission number or student ID is required.' : 'A student identifier is required.');
      let rows;
      if (context.role === 'school_admin') {
        const result = await studentsService.getSchoolStudents(school, { limit: 5000 });
        rows = Object.values(result.students || {}).concat(Object.values(result.alumni || {}));
      } else {
        const result = await directory.studentDirectory(school, { ...context, officeType: context.officeType });
        rows = result.rows || [];
      }
      const needle = term.toLowerCase();
      if (toolName === 'search_students') {
        const matches = rows.filter(row => [row.studentId, row.id, row.name, row.admissionNumber].some(value => String(value || '').toLowerCase().includes(needle))).slice(0, 25);
        const safeRows = matches.map(row => ({
          studentId: String(row.studentId || row.id || ''),
          name: String(row.name || 'Unnamed student'),
          admissionNumber: String(row.admissionNumber || ''),
          classId: String(row.classId || ''),
          status: String(row.status || 'active')
        }));
        const result = { answer: safeRows.length ? `Found ${safeRows.length} matching student record(s).` : 'No matching student records were found.', rows: safeRows, total: safeRows.length, readOnly: true, tool: toolName };
        await intelligence.logInteraction(context, { ...result, intent: 'WEBMCP_READ', provider: 'trustrecord_webmcp' }, `WebMCP ${toolName}: ${term}`).catch(err => console.error('[WebMCP audit]', err && err.message));
        return success(result);
      }
      const matches = rows.filter(row => [row.studentId, row.id, row.name, row.admissionNumber].some(value => String(value || '').toLowerCase() === needle));
      if (!matches.length) return success({ answer: 'No exact student match was found in your authorized directory.', student: null, readOnly: true, tool: toolName });
      if (matches.length > 1) return success({ answer: 'More than one student matches that identifier. Use the student ID or admission number to identify the correct record.', candidates: matches.slice(0, 10).map(row => ({ studentId: String(row.studentId || row.id || ''), name: String(row.name || ''), admissionNumber: String(row.admissionNumber || '') })), readOnly: true, tool: toolName, ambiguous: true });
      const studentId = String(matches[0].studentId || matches[0].id || '');
      const canonicalStudentId = await studentsService.resolveStudentId(studentId);
      const profileResult = await studentsService.getStudentProfile(school, { studentId });
      const rawStudent = profileResult.student || {};
      const currentStudentId = String(rawStudent.currentStudentId || rawStudent.studentId || studentId).toUpperCase();
      // Explicit allowlist: never expose portal passwords, hashes, credentials, or full private profile data via WebMCP.
      const student = {
        studentId: currentStudentId,
        canonicalStudentId,
        name: String(rawStudent.name || matches[0].name || 'Unnamed student'),
        admissionNumber: String(rawStudent.admissionNumber || matches[0].admissionNumber || ''),
        classId: String(rawStudent._enrollment && rawStudent._enrollment.classId || matches[0].classId || ''),
        armId: String(rawStudent._enrollment && rawStudent._enrollment.armId || matches[0].armId || ''),
        status: String(rawStudent._enrollment && rawStudent._enrollment.status || matches[0].status || 'active'),
        gender: String(rawStudent.gender || ''),
        dateOfBirth: String(rawStudent.dateOfBirth || rawStudent.dob || ''),
        enrollment: { schoolId: context.schoolId, classId: String(rawStudent._enrollment && rawStudent._enrollment.classId || ''), armId: String(rawStudent._enrollment && rawStudent._enrollment.armId || ''), status: String(rawStudent._enrollment && rawStudent._enrollment.status || 'active') }
      };
      if (['get_student_academic_history', 'get_student_results', 'get_student_attendance'].includes(toolName)) {
        const resultAccess = require('./services/resultAccess');
        const { getPolicies } = require('./services/schoolPolicies');
        const policies = await getPolicies(school.id);
        const published = await resultAccess.listPublished(school.id, canonicalStudentId);
        const visible = [];
        const locked = [];
        for (const record of published) {
          const pinRequired = resultAccess.requiresPinForResult(record, policies);
          const pinUnlocked = record.access === 'pin' && Number(record.pinRedeemedAt || 0) > 0;
          let blocked = pinRequired && !pinUnlocked;
          let reason = blocked ? 'pin_required' : '';
          if (!blocked && !pinUnlocked && policies.indebtedRestriction) {
            const balance = await resultAccess.outstandingFor(school.id, canonicalStudentId, record.sessionId, record.termId);
            if (Number(balance.outstanding || 0) > 0) { blocked = true; reason = 'outstanding_fees'; }
          }
          if (blocked) { locked.push({ sessionId: record.sessionId || null, termId: record.termId || null, reason: 'restricted' }); continue; }
          visible.push(record);
        }
        const sessionFilter = String(body.args && body.args.session || '').trim().toLowerCase();
        const termFilter = String(body.args && body.args.term || '').trim().toLowerCase();
        const filtered = visible.filter(record => {
          const sessionOk = !sessionFilter || String(record.sessionId || '').toLowerCase() === sessionFilter || String(record.sessionName || '').toLowerCase() === sessionFilter;
          const termOk = !termFilter || String(record.termId || '').toLowerCase() === termFilter || String(record.termName || '').toLowerCase() === termFilter;
          return sessionOk && termOk;
        });
        if (toolName === 'get_student_attendance') {
          const attendanceSnap = await db.ref(`attendance/${school.id}/${canonicalStudentId}`).once('value');
          const attendanceData = attendanceSnap.exists() ? attendanceSnap.val() || {} : {};
          const entries = Object.entries(attendanceData).map(([key, value]) => ({ key, ...(value || {}) })).filter(entry => {
            const session = String(entry.sessionId || entry.session || '').toLowerCase();
            const term = String(entry.termId || entry.term || '').toLowerCase();
            return (!sessionFilter || session === sessionFilter) && (!termFilter || term === termFilter);
          }).slice(-200);
          const counts = { present: 0, absent: 0, late: 0, other: 0 };
          for (const entry of entries) {
            const status = String(entry.status || '').toLowerCase();
            if (status === 'present') counts.present++;
            else if (status === 'absent') counts.absent++;
            else if (status === 'late') counts.late++;
            else counts.other++;
          }
          const marked = counts.present + counts.absent + counts.late;
          const attendance = { counts, total: marked, attendanceRate: marked ? Math.round(((counts.present + counts.late) / marked) * 1000) / 10 : null, entries: entries.map(entry => ({ date: String(entry.date || entry.day || entry.key || ''), status: String(entry.status || 'unknown') })) };
          const result = { answer: marked ? `Retrieved ${marked} attendance record(s) for ${student.name}.` : `No attendance records were found for ${student.name} in the selected period.`, student: { studentId: currentStudentId, name: student.name }, attendance, readOnly: true, tool: toolName };
          await intelligence.logInteraction(context, { ...result, intent: 'WEBMCP_READ', provider: 'trustrecord_webmcp' }, `WebMCP ${toolName}: ${studentId}`).catch(err => console.error('[WebMCP audit]', err && err.message));
          return success(result);
        }
        const summaries = filtered.map(record => ({
          resultId: String(record.key || ''), sessionId: String(record.sessionId || ''), termId: String(record.termId || ''),
          classId: String(record.classId || ''), publishedAt: Number(record.publishedAt || record.processedAt || 0),
          average: Number.isFinite(Number(record.average)) ? Number(record.average) : null,
          total: Number.isFinite(Number(record.total)) ? Number(record.total) : null,
          subjectCount: Number(record.subjectCount || Object.keys(record.scoreDetails || {}).length)
        }));
        if (toolName === 'get_student_results') {
          const results = filtered.map(record => ({
            ...summaries.find(row => row.resultId === String(record.key || '')),
            subjects: Object.entries(record.scoreDetails || {}).map(([subjectId, detail]) => ({
              subjectId, subjectName: String(detail.subjectName || subjectId),
              total: Number.isFinite(Number(detail.total)) ? Number(detail.total) : null,
              grade: String(detail.grade || ''), remark: String(detail.remark || '')
            })).filter(subject => subject.total !== null).slice(0, 30)
          }));
          const result = { answer: results.length ? `Retrieved ${results.length} published, accessible result record(s) for ${student.name}.` : `No published and accessible results were found for ${student.name} in the selected period.`, student: { studentId: currentStudentId, name: student.name }, results, lockedResults: locked, readOnly: true, tool: toolName };
          await intelligence.logInteraction(context, { ...result, intent: 'WEBMCP_READ', provider: 'trustrecord_webmcp' }, `WebMCP ${toolName}: ${studentId}`).catch(err => console.error('[WebMCP audit]', err && err.message));
          return success(result);
        }
        const result = { answer: summaries.length ? `Retrieved ${summaries.length} published academic-history record(s) for ${student.name}.` : `No published academic history was found for ${student.name}.`, student: { studentId: currentStudentId, name: student.name }, academicHistory: summaries, lockedResults: locked, readOnly: true, tool: toolName };
        await intelligence.logInteraction(context, { ...result, intent: 'WEBMCP_READ', provider: 'trustrecord_webmcp' }, `WebMCP ${toolName}: ${studentId}`).catch(err => console.error('[WebMCP audit]', err && err.message));
        return success(result);
      }
      const profileResponse = { answer: `Retrieved the authorized profile summary for ${student.name}.`, student, readOnly: true, tool: toolName };
      await intelligence.logInteraction(context, { ...profileResponse, intent: 'WEBMCP_READ', provider: 'trustrecord_webmcp' }, `WebMCP ${toolName}: ${studentId}`).catch(err => console.error('[WebMCP audit]', err && err.message));
      return success(profileResponse);
    }
    // WebMCP operation preparation. Transfer proposals are stored server-side
    // and can only be executed through the separate confirmation action below.
    if (body.action === 'webmcp_prepare') {
      const toolName = String(body.tool || '');
      const registrarAdmissionTool = toolName === 'prepare_admission_registration' && context.role === 'office' && context.officeType === 'registrar';
      if ((!registrarAdmissionTool && context.role !== 'school_admin') || !context.schoolId) return forbidden('This WebMCP operation is not available to your authenticated role.');
      await rateLimit(event, 'webmcp-operation-preview', { max: 8, windowSec: 60, extra: String(context.userId || '').slice(-24) });
      const school = await getSchool(context.schoolId);
      if (school.status === 'suspended') return forbidden('School account suspended');
      const args = body.args && typeof body.args === 'object' ? body.args : {};
      const clean = (v, max=120) => String(v == null ? '' : v).replace(/[<>]/g, '').trim().slice(0, max);
      let preview;
      if (toolName === 'prepare_student_transfer' || toolName === 'prepare_class_assignment') {
        const requestedStudentId = clean(args.studentId, 100).toUpperCase();
        const studentId = await require('./services/students').resolveStudentId(requestedStudentId);
        const classId = clean(args.classId, 100);
        const armId = clean(args.armId, 100);
        if (!studentId || !classId) return badRequest('Student ID and destination class are required.');
        const [studentSnap, classSnap, enrollmentSnap, armSnap] = await Promise.all([
          db.ref(`students/${studentId}`).once('value'),
          db.ref(`classes/${school.id}/${classId}`).once('value'),
          db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value'),
          armId ? db.ref(`arms/${school.id}/${armId}`).once('value') : Promise.resolve(null)
        ]);
        if (!studentSnap.exists()) return badRequest('Student record not found.');
        if (!classSnap.exists()) return badRequest('The selected class does not exist in this school.');
        if (armId && (!armSnap || !armSnap.exists())) return badRequest('The selected arm does not exist in this school.');
        const student = studentSnap.val() || {};
        const classRow = classSnap.val() || {};
        const current = enrollmentSnap.val() || {};
        let transferCheck = null;
        if (toolName === 'prepare_student_transfer') {
          transferCheck = await require('./services/students').searchStudentForTransfer(school, { studentId }, context.userId);
          if (transferCheck.alreadyActive) return badRequest('This student is already actively enrolled in your school. Use the existing class-assignment workflow instead.');
          if (transferCheck.enrollmentBlocked) return forbidden('Transfer is blocked by this school’s transfer-debt clearance policy. Resolve the reported debt before proceeding.');
        }
        if (toolName === 'prepare_class_assignment' && current.status !== 'active') return badRequest('The student does not have an active enrollment in this school. Use the student transfer/enrollment workflow instead.');
        preview = {
          answer: toolName === 'prepare_student_transfer' ? 'Student transfer/enrollment preview prepared. No records have been changed.' : 'Class assignment preview prepared. No records have been changed.',
          operation: toolName, status: 'preview_only', executed: false,
          student: { studentId, name: clean(student.name || student.fullName || 'Unnamed student'), admissionNumber: clean(student.admissionNumber, 80) },
          destination: { schoolId: school.id, schoolName: clean(school.name || school.schoolName || school.id), classId, className: clean(classRow.name || classRow.className || classId), ...(armId ? { armId } : {}) },
          currentEnrollment: current.status ? { status: clean(current.status), classId: clean(current.classId || '') } : null,
          nextStep: 'Review the details. This preview does not execute the operation; the existing TrustRecord workflow and backend validations must be used for execution.'
        };
      } else if (toolName === 'prepare_admission_registration') {
        if (context.role !== 'office' || context.officeType !== 'registrar') return forbidden('Only the authenticated Registrar can prepare final admission registration.');
        const requestId = clean(args.approvalRequestId, 120);
        if (!requestId) return badRequest('Approval request ID is required.');
        const requestSnap = await db.ref(`approvalRequests/${school.id}/${requestId}`).once('value');
        if (!requestSnap.exists()) return badRequest('Registrar approval request not found.');
        const request = requestSnap.val() || {};
        if (request.type !== 'admission_registration' || request.status !== 'approved' || request.finalisedAt || request.ref?.kind !== 'admission' || !request.ref?.id) return badRequest('This request is not an approved admission awaiting Registrar finalisation.');
        const appSnap = await db.ref(`admissions/${school.id}/${request.ref.id}`).once('value');
        if (!appSnap.exists()) return badRequest('The original admission application could not be found.');
        const app = appSnap.val() || {};
        if (String(app.status || '').toLowerCase() !== 'enrolled') return badRequest('Admissions must approve this application before Registrar registration.');
        preview = {
          answer: 'Registrar admission registration preview prepared. No student record has been created.',
          operation: toolName, status: 'preview_only', executed: false,
          approvalRequest: { approvalRequestId: requestId, title: clean(request.title || 'Admission registration'), status: request.status },
          application: { applicationId: String(request.ref.id), applicantName: clean(app.name || app.fullName || app.applicantName || [app.surname, app.firstName, app.otherNames || app.middleName].filter(Boolean).join(' ')), classApplied: clean(app.classApplying || app.className || '') },
          nextStep: 'Review the applicant and application. Only the Registrar may confirm final registration through the existing approval finalisation service.'
        };
      } else if (toolName === 'prepare_admission_enrollment') {
        const applicationId = clean(args.applicationId, 120);
        if (!applicationId) return badRequest('Application ID is required.');
        const snap = await db.ref(`admissions/${school.id}/${applicationId}`).once('value');
        if (!snap.exists()) return badRequest('Admission application not found in this school.');
        const app = snap.val() || {};
        const status = String(app.status || 'pending').toLowerCase();
        if (status !== 'pending' && status !== 'reviewed' && status !== 'contacted') return badRequest(`This application is ${status} and is not eligible for an enrollment preview.`);
        preview = {
          answer: 'Admission enrollment preview prepared. The application has not been enrolled.',
          operation: toolName, status: 'preview_only', executed: false,
          application: { applicationId, applicantName: clean(app.name || app.fullName || app.applicantName), classApplied: clean(app.classApplied || app.className || app.classId), currentStatus: status },
          nextStep: 'Review the application and use the existing admission enrollment workflow for execution. Student creation, identity checks and admission rules have not been run by this preview.'
        };
      } else if (toolName === 'prepare_result_publication') {
        const classId = clean(args.classId, 100), sessionId = clean(args.sessionId, 100), termId = clean(args.termId, 100);
        if (!classId || !sessionId || !termId) return badRequest('Class, session and term are required.');
        const [classSnap, resultsSnap] = await Promise.all([
          db.ref(`classes/${school.id}/${classId}`).once('value'),
          db.ref(`processedResults/${school.id}`).once('value')
        ]);
        if (!classSnap.exists()) return badRequest('The selected class does not exist in this school.');
        if (armId && (!armSnap || !armSnap.exists())) return badRequest('The selected arm does not exist in this school.');
        let drafts = 0, alreadyPublished = 0;
        if (resultsSnap.exists()) resultsSnap.forEach(child => {
          const row = child.val() || {};
          const same = String(row.classId || '').toLowerCase() === classId.toLowerCase() && String(row.sessionId || '').toLowerCase() === sessionId.toLowerCase() && String(row.termId || '').toLowerCase() === termId.toLowerCase();
          if (same && row.status === 'draft') drafts++;
          if (same && row.status === 'published') alreadyPublished++;
        });
        preview = {
          answer: drafts ? `Publication preview found ${drafts} draft result(s). Nothing has been published.` : 'No draft results are currently available for publication in this selection.',
          operation: toolName, status: 'preview_only', executed: false,
          selection: { classId, className: clean((classSnap.val() || {}).name || classId), sessionId, termId },
          counts: { draftsReady: drafts, alreadyPublished },
          nextStep: 'Review the counts and use the existing Results publication workflow for final checks and execution. This preview does not publish results.'
        };
      } else {
        return badRequest('Unsupported WebMCP preparation tool.');
      }
      if (toolName === 'prepare_student_transfer') {
        const proposalToken = crypto.randomBytes(24).toString('hex');
        const expiresAt = Date.now() + 2 * 60 * 1000;
        const proposal = {
          token: proposalToken, operation: 'students.transfer', status: 'pending',
          schoolId: context.schoolId, userId: context.userId,
          args: {
            studentId: clean(args.studentId, 80).toUpperCase(),
            classId: clean(args.classId, 100),
            ...(args.armId ? { armId: clean(args.armId, 100) } : {}),
            ...(args.reason ? { reason: clean(args.reason, 200) } : {})
          },
          preview: { student: preview.student, destination: preview.destination },
          createdAt: Date.now(), expiresAt
        };
        await db.ref(`ai/webmcpPendingOperations/${context.schoolId}/${context.userId}/${proposalToken}`).set(proposal);
        preview.confirmation = {
          required: true, proposalToken, expiresAt,
          instruction: 'Show this exact transfer summary to the administrator. Only call confirm_student_transfer after the administrator explicitly approves this transfer.'
        };
        preview.nextStep = 'No records have changed. After the administrator explicitly approves the displayed student and destination, call confirm_student_transfer with this proposal token and the exact confirmation phrase. The proposal expires in two minutes.';
      } else if (toolName === 'prepare_class_assignment' || toolName === 'prepare_result_publication') {
        const proposalToken = crypto.randomBytes(24).toString('hex');
        const expiresAt = Date.now() + 2 * 60 * 1000;
        const isClass = toolName === 'prepare_class_assignment';
        const proposalArgs = isClass
          ? { studentId: preview.student.studentId, classId: clean(args.classId, 100), ...(args.armId ? { armId: clean(args.armId, 100) } : {}) }
          : { classId: clean(args.classId, 100), sessionId: clean(args.sessionId, 100), termId: clean(args.termId, 100) };
        await db.ref(`ai/webmcpPendingOperations/${context.schoolId}/${context.userId}/${proposalToken}`).set({
          token: proposalToken, operation: isClass ? 'students.assign_class' : 'results.publish', status: 'pending',
          schoolId: context.schoolId, userId: context.userId, args: proposalArgs,
          preview: isClass ? { student: preview.student, destination: preview.destination } : { selection: preview.selection, counts: preview.counts },
          createdAt: Date.now(), expiresAt
        });
        preview.confirmation = { required: true, proposalToken, expiresAt, instruction: isClass
          ? 'Show the exact student and destination class to the School Administrator. Execute only after explicit approval using I CONFIRM CLASS ASSIGNMENT.'
          : 'Show the class, session, term and draft-result count. Execute publication only after explicit approval using I CONFIRM RESULT PUBLICATION.' };
        preview.nextStep = 'No records have changed. This proposal expires in two minutes and requires a separate explicit confirmation.';
      } else if (toolName === 'prepare_admission_registration') {
        const proposalToken = crypto.randomBytes(24).toString('hex');
        const expiresAt = Date.now() + 2 * 60 * 1000;
        await db.ref(`ai/webmcpPendingOperations/${context.schoolId}/${context.userId}/${proposalToken}`).set({
          token: proposalToken, operation: 'admissions.finalise_registration', status: 'pending',
          schoolId: context.schoolId, userId: context.userId, officeType: 'registrar',
          args: { approvalRequestId: clean(args.approvalRequestId, 120) },
          preview: { approvalRequest: preview.approvalRequest, application: preview.application },
          createdAt: Date.now(), expiresAt
        });
        preview.confirmation = { required: true, proposalToken, expiresAt, instruction: 'Show the application summary to the Registrar. Confirm only after the Registrar explicitly approves final registration.' };
        preview.nextStep = 'No student has been registered yet. After explicit Registrar approval, call confirm_admission_registration with this token and the exact phrase I CONFIRM ADMISSION REGISTRATION.';
      }
      await intelligence.logInteraction(context, { ...preview, intent: 'WEBMCP_OPERATION_PREVIEW', provider: 'trustrecord_webmcp' }, `WebMCP preview ${toolName}`).catch(err => console.error('[WebMCP audit]', err && err.message));
      return success(preview);
    }

    // WebMCP Phase 8: execute/cancel a transfer only against a server-side,
    // short-lived proposal bound to this authenticated school-admin account.
    if (body.action === 'webmcp_confirm_operation' || body.action === 'webmcp_cancel_operation') {
      if (!context.schoolId || !context.userId) return forbidden('An authenticated school account is required.');
      await rateLimit(event, 'webmcp-operation-confirmation', { max: 5, windowSec: 60, extra: String(context.userId).slice(-24) });
      const token = String(body.proposalToken || '').trim();
      if (!/^[a-f0-9]{48}$/.test(token)) return badRequest('A valid operation proposal token is required.');
      const ref = db.ref(`ai/webmcpPendingOperations/${context.schoolId}/${context.userId}/${token}`);
      const snap = await ref.once('value');
      if (!snap.exists()) return badRequest('This operation proposal was not found for your account. Prepare it again.');
      const stored = snap.val() || {};
      if (stored.schoolId !== context.schoolId || stored.userId !== context.userId) return forbidden('This proposal belongs to a different account.');
      const isTransferProposal = stored.operation === 'students.transfer';
      const isRegistrarProposal = stored.operation === 'admissions.finalise_registration';
      const isClassAssignmentProposal = stored.operation === 'students.assign_class';
      const isResultPublicationProposal = stored.operation === 'results.publish';
      if ((isTransferProposal || isClassAssignmentProposal || isResultPublicationProposal) && context.role !== 'school_admin') return forbidden('Only an authenticated School Admin can confirm student transfers.');
      if (isRegistrarProposal && (context.role !== 'office' || context.officeType !== 'registrar' || stored.officeType !== 'registrar')) return forbidden('Only the Registrar who prepared this request can finalise admission registration.');
      if (!isTransferProposal && !isRegistrarProposal && !isClassAssignmentProposal && !isResultPublicationProposal) return badRequest('Unsupported operation proposal.');
      if (body.action === 'webmcp_cancel_operation') {
        const cancelled = await ref.transaction(current => {
          if (!current || current.status !== 'pending' || Number(current.expiresAt || 0) < Date.now()) return;
          return { ...current, status: 'cancelled', cancelledAt: Date.now() };
        });
        if (!cancelled.committed) return badRequest('This proposal is expired, already used or no longer pending.');
        const result = { answer: isRegistrarProposal ? 'The admission registration proposal was cancelled. No student record was created.' : isClassAssignmentProposal ? 'The class-assignment proposal was cancelled. No student records were changed.' : isResultPublicationProposal ? 'The result-publication proposal was cancelled. No results were published.' : 'The transfer proposal was cancelled. No student records were changed.', operation: stored.operation, status: 'cancelled', executed: false };
        await intelligence.logInteraction(context, { ...result, intent: 'WEBMCP_OPERATION_CANCELLED', provider: 'trustrecord_webmcp' }, `WebMCP cancelled ${token}`).catch(err => console.error('[WebMCP audit]', err && err.message));
        return success(result);
      }
      const expectedConfirmation = isRegistrarProposal ? 'I CONFIRM ADMISSION REGISTRATION' : isClassAssignmentProposal ? 'I CONFIRM CLASS ASSIGNMENT' : isResultPublicationProposal ? 'I CONFIRM RESULT PUBLICATION' : 'I CONFIRM THE STUDENT TRANSFER';
      if (String(body.confirmation || '') !== expectedConfirmation) return badRequest('Explicit confirmation is required. The confirmation phrase must match exactly.');
      const claimed = await ref.transaction(current => {
        if (!current || current.status !== 'pending' || Number(current.expiresAt || 0) < Date.now()) return;
        return { ...current, status: 'executing', executionStartedAt: Date.now() };
      });
      if (!claimed.committed) {
        const latest = claimed.snapshot && claimed.snapshot.val();
        if (latest && latest.status === 'completed') return success({ answer: 'This proposal has already been executed. It was not run again.', operation: latest.operation, status: 'completed', executed: true, result: latest.result || null, duplicate: true });
        return badRequest('This proposal is expired, already executing, cancelled or already used. Prepare a new proposal if needed.');
      }
      try {
        const school = await getSchool(context.schoolId);
        if (school.status === 'suspended') throw aiError('School account suspended.', 403, 'SCHOOL_SUSPENDED');
        const args = claimed.snapshot.val().args || {};
        if (isRegistrarProposal) {
          const actor = { officeType: context.officeType, officeId: context.officeId, fullName: context.displayName || 'Registrar', officeName: 'Registrar' };
          const finalised = await require('./services/approvals').finalise(school, actor, { id: args.approvalRequestId, note: 'Finalised through authenticated WebMCP Registrar confirmation.' });
          const registration = finalised.registration || {};
          const result = { answer: `Admission registration completed for ${registration.studentName || registration.name || registration.studentId || 'the applicant'}. The existing Registrar approval and student-creation services were used.`, operation: 'admissions.finalise_registration', status: 'completed', executed: true, approvalRequestId: args.approvalRequestId, studentId: registration.studentId || finalised.request?.registeredStudentId || null, globalStudentId: registration.globalStudentId || finalised.request?.registeredGlobalStudentId || null, applicationId: registration.applicationId || finalised.request?.admissionApplicationId || null };
          await ref.update({ status: 'completed', completedAt: Date.now(), result });
          await intelligence.logInteraction(context, { ...result, intent: 'WEBMCP_OPERATION_COMPLETED', provider: 'trustrecord_webmcp' }, `WebMCP Registrar admission registration ${args.approvalRequestId}`).catch(err => console.error('[WebMCP audit]', err && err.message));
          return success(result);
        }
        if (isClassAssignmentProposal) {
          const studentsService = require('./services/students');
          const canonicalStudentId = await studentsService.resolveStudentId(args.studentId);
          if (!canonicalStudentId) throw new Error('Student identity could not be resolved. No class assignment was made.');
          const enrollmentSnap = await db.ref(`studentEnrollments/${canonicalStudentId}/${school.id}`).once('value');
          const enrollment = enrollmentSnap.val() || {};
          if (!enrollmentSnap.exists() || enrollment.status !== 'active') throw new Error('Student is no longer actively enrolled in this school. No class assignment was made.');
          const result = await studentsService.updateStudent(school, { studentId: canonicalStudentId, classId: args.classId, ...(args.armId ? { armId: args.armId } : {}) }, context.email || context.displayName || context.userId);
          const completed = { answer: `Class assignment completed for ${result.studentName || args.studentId}.`, operation: 'students.assign_class', status: 'completed', executed: true, studentId: result.studentId, classId: args.classId, armId: args.armId || null };
          await ref.update({ status: 'completed', completedAt: Date.now(), result: completed });
          await intelligence.logInteraction(context, { ...completed, intent: 'WEBMCP_OPERATION_COMPLETED', provider: 'trustrecord_webmcp' }, `WebMCP class assignment ${canonicalStudentId}`).catch(err => console.error('[WebMCP audit]', err && err.message));
          return success(completed);
        }
        if (isResultPublicationProposal) {
          const publication = await require('./services/results').publishResults(school, args, context.email || context.displayName || context.userId);
          const completed = { answer: publication.message || `${publication.published} results published.`, operation: 'results.publish', status: 'completed', executed: true, published: publication.published, className: publication.className, classId: args.classId, sessionId: args.sessionId, termId: args.termId };
          await ref.update({ status: 'completed', completedAt: Date.now(), result: completed });
          await intelligence.logInteraction(context, { ...completed, intent: 'WEBMCP_OPERATION_COMPLETED', provider: 'trustrecord_webmcp' }, `WebMCP result publication ${args.classId}/${args.sessionId}/${args.termId}`).catch(err => console.error('[WebMCP audit]', err && err.message));
          return success(completed);
        }
        const studentsService = require('./services/students');
        const check = await studentsService.searchStudentForTransfer(school, { studentId: args.studentId }, context.userId);
        if (check.alreadyActive) throw new Error('Student is already actively enrolled in this school. No transfer was made.');
        if (check.enrollmentBlocked) throw new Error('Transfer is blocked by this school’s transfer-debt clearance policy. No transfer was made.');
        const actor = context.email || context.userEmail || context.displayName || context.userId;
        const transferResult = await studentsService.transferStudent(school, args, actor);
        const result = {
          answer: `Transfer completed for ${transferResult.studentName || args.studentId}. The existing TrustRecord transfer service preserved the student's Global Student ID and school history.`,
          operation: 'students.transfer', status: 'completed', executed: true,
          studentId: transferResult.studentId, studentName: transferResult.studentName,
          previousSchoolId: transferResult.previousSchoolId || null,
          destinationClass: transferResult.currentClass || args.classId,
          transferredAt: transferResult.transferredAt || Date.now()
        };
        await ref.update({ status: 'completed', completedAt: Date.now(), result });
        await intelligence.logInteraction(context, { ...result, intent: 'WEBMCP_OPERATION_COMPLETED', provider: 'trustrecord_webmcp' }, `WebMCP transfer ${args.studentId}`).catch(err => console.error('[WebMCP audit]', err && err.message));
        return success(result);
      } catch (executionError) {
        await ref.update({ status: 'failed', failedAt: Date.now(), failureMessage: String(executionError.message || 'Transfer failed').slice(0, 240) }).catch(() => {});
        throw executionError;
      }
    }
    if (body.action === 'monitor_coordination') {
      if (context.role !== 'school_admin' || !context.schoolId) return forbidden('School Admin access is required to monitor school-wide office coordination.');
      await rateLimit(event, 'ai-coordination-monitor', { max: 12, windowSec: 600, extra: String(context.userId || '').slice(-24) });
      const officeComms = require('./services/officeComms');
      const school = await getSchool(context.schoolId);
      if (school.status === 'suspended') return forbidden('School account suspended');
      return success(await officeComms.monitorCoordination(school, body));
    }
    if (body.action === 'followup_coordination') {
      if (context.role !== 'school_admin' || !context.schoolId) return forbidden('Only an authenticated School Admin can confirm school-wide follow-up reminders.');
      await rateLimit(event, 'ai-coordination-followup', { max: 6, windowSec: 600, extra: String(context.userId || '').slice(-24) });
      const officeComms = require('./services/officeComms');
      const school = await getSchool(context.schoolId);
      if (school.status === 'suspended') return forbidden('School account suspended');
      return success(await officeComms.followupCoordination(school, body, context.displayName || 'School Admin'));
    }
    if (body.action === 'dispatch_coordination') {
      const isSchoolAdmin = context.role === 'school_admin';
      if ((!isSchoolAdmin && (context.role !== 'office' || !context.officeType || !context.officeId)) || !context.schoolId) return forbidden('Only an authenticated School Admin or leadership office can dispatch this plan.');
      await rateLimit(event, 'ai-coordination-dispatch', { max: 8, windowSec: 600, extra: String(context.userId || '').slice(-24) });
      const officeComms = require('./services/officeComms');
      const school = await getSchool(context.schoolId);
      if (school.status === 'suspended') return forbidden('School account suspended');
      const actor = isSchoolAdmin ? { role: 'school_admin', fullName: context.displayName || 'School Administration' } : { officeType: context.officeType, officeId: context.officeId, fullName: context.displayName || context.officeType };
      return success(await officeComms.dispatchCoordinationPlan(school, actor, body));
    }
    const isRealQuestion = body.question && !/^__[A-Z_]+__$/.test(String(body.question));
    // Phase 12: live student-record inspection and debtor previews. These are
    // read-only, school-admin-only routes; all rows are sourced from RTDB.
    if (isRealQuestion && context.role === 'school_admin' && context.schoolId) {
      const question = String(body.question || '').trim();
      const school = await getSchool(context.schoolId);
      if (school.status === 'suspended') return forbidden('School account suspended');
      const { db } = require('./utils/firebase');
      const normal = question.toLowerCase();
      const wantsStudent = /\b(student|pupil)\b/.test(normal) && /\b(show|find|search|open|view|profile|record)\b/.test(normal);
      const wantsDebtors = /\b(debtors?|owing|outstanding fees|students who owe|fee arrears)\b/.test(normal) && /\b(show|find|list|display|view|total|who|all)\b/.test(normal);
      if (wantsStudent) {
        await rateLimit(event, 'ai-student-record-preview', { max: 15, windowSec: 60, extra: String(context.userId || '').slice(-24) });
        const beforeStudent = question.match(/(?:show|find|search|open|view)\s+(?:me\s+)?(.+?)\s+(?:student|pupil)(?:\s+(?:profile|record|details))?\s*[?.!]*$/i);
        const afterStudent = question.match(/\b(?:student|pupil)\s+(?:named?\s+)?(.+?)(?:\s+(?:profile|record|details))?\s*[?.!]*$/i);
        let term = (beforeStudent && beforeStudent[1]) || (afterStudent && afterStudent[1]) || '';
        term = term.replace(/\b(please|the|details|profile|record|named)\b/gi, ' ').replace(/["'?.]/g, ' ').trim();
        const indexSnap = await db.ref(`schoolStudents/${school.id}`).once('value');
        const index = indexSnap.val() || {};
        const matches = Object.entries(index).filter(([id, row]) => {
          const status = String(row?.status || '').toLowerCase();
          const hay = `${row?.name || ''} ${id} ${row?.admissionNumber || ''}`.toLowerCase();
          return !['deleted','rejected'].includes(status) && (!term || hay.includes(term.toLowerCase()));
        }).slice(0, 6);
        if (!matches.length) {
          const result = { answer: term ? `I couldn't find a student matching "${term}" in this school's records.` : 'Please include the student name, admission number or student ID so I can find the correct record.', ui: [{ type: 'text', title: 'Student search', content: 'Try: “Show student John Okoro” or provide the student ID.' }], intent: 'student_record_not_found', provider: 'trustrecord_native' };
          await intelligence.logInteraction(context, result, question).catch(() => {});
          return success({ ...result, context: { role: context.role, portal: context.portal, schoolId: context.schoolId } });
        }
        if (matches.length > 1) {
          const result = { answer: `I found ${matches.length} possible matches. Select the correct student to open the verified profile.`, ui: [{ type: 'list', title: 'Matching students', subtitle: 'Matches from this school’s student index', items: matches.map(([id, row]) => ({ title: row.name || 'Unnamed student', description: `ID: ${id} · Admission: ${row.admissionNumber || '—'} · Status: ${row.status || 'active'}`, value: row.classId || '' })), actions: matches.map(([id,row]) => ({ label: `Open ${String(row.name || id).slice(0,28)}`, prompt: `Open student profile with student ID ${id}` })) }], intent: 'student_search_matches', provider: 'trustrecord_native' };
          await intelligence.logInteraction(context, result, question).catch(() => {});
          return success({ ...result, context: { role: context.role, portal: context.portal, schoolId: context.schoolId } });
        }
        const [studentId, indexed] = matches[0];
        const [studentSnap, enrollmentSnap, classSnap] = await Promise.all([
          db.ref(`students/${studentId}`).once('value'),
          db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value'),
          indexed.classId ? db.ref(`classes/${school.id}/${indexed.classId}`).once('value') : Promise.resolve(null)
        ]);
        const student = studentSnap.val() || {};
        const enrollment = enrollmentSnap.val() || {};
        const className = classSnap && classSnap.exists() ? (classSnap.val().name || classSnap.val().className || indexed.classId) : (indexed.classId || 'Not assigned');
        const profile = [
          { label: 'Student ID', value: studentId }, { label: 'Admission number', value: indexed.admissionNumber || enrollment.admissionNumber || '—' },
          { label: 'Class', value: className }, { label: 'Status', value: indexed.status || enrollment.status || 'active' },
          { label: 'Gender', value: student.gender || '—' }
        ];
        const result = { answer: `Here is the verified student record for ${student.name || indexed.name || studentId}. This is a read-only preview.`, ui: [
          { type: 'metrics', title: student.name || indexed.name || 'Student profile', subtitle: 'Live record · Read only', items: profile },
          { type: 'list', title: 'Record details', items: [{ title: 'Full name', description: student.name || indexed.name || '—' }, { title: 'Global Academic Identity', description: student.globalStudentId || indexed.globalStudentId || 'Not assigned' }, { title: 'Class', description: className }, { title: 'Admission number', description: indexed.admissionNumber || enrollment.admissionNumber || '—' }] , actions: [{ label: 'View academic history', prompt: `Show academic history for student ID ${studentId}` }, { label: 'View fee records', prompt: `Show fee records for student ID ${studentId}` }] }
        ], intent: 'student_record_preview', provider: 'trustrecord_native', syncedAt: Date.now() };
        await intelligence.logInteraction(context, result, question).catch(() => {});
        return success({ ...result, context: { role: context.role, portal: context.portal, schoolId: context.schoolId } });
      }
      if (wantsDebtors) {
        await rateLimit(event, 'ai-debtor-record-preview', { max: 10, windowSec: 60, extra: String(context.userId || '').slice(-24) });
        const [studentsSnap, schoolContextSnap] = await Promise.all([db.ref(`schoolStudents/${school.id}`).once('value'), db.ref(`context/${school.id}`).once('value')]);
        const students = studentsSnap.val() || {};
        const schoolContext = schoolContextSnap.val() || {};
        const sessionId = schoolContext.sessionId || schoolContext.activeSessionId || schoolContext.currentSessionId || '';
        if (!sessionId) {
          const result = { answer: 'I can access the student directory, but there is no active academic session configured for fee-debtor calculations.', ui: [{ type: 'text', title: 'Fee records unavailable', content: 'Set the active academic session in School Settings, then ask me to show debtors again.' }] , intent: 'debtor_preview_unavailable', provider: 'trustrecord_native' };
          return success({ ...result, context: { role: context.role, portal: context.portal, schoolId: context.schoolId } });
        }
        const [feeSnap, classSnap] = await Promise.all([db.ref(`feeStructure/${school.id}/${sessionId}`).once('value'), db.ref(`classes/${school.id}`).once('value')]);
        const fee = await dueStructure(db, school.id, sessionId, feeSnap.val() || {}), classFees = fee.classFees || {}, classes = classSnap.val() || {};
        const ids = Object.entries(students).filter(([,r]) => !['alumni','deleted','rejected','inactive','transferred'].includes(String(r?.status || '').toLowerCase())).map(([id]) => id);
        const debtors = [];
        for (let i=0; i<ids.length; i+=40) {
          const batch = ids.slice(i,i+40);
          const feeRows = await Promise.all(batch.map(id => db.ref(`studentFees/${id}/${school.id}/${sessionId}`).once('value')));
          batch.forEach((id,j) => {
            const row = students[id] || {}, paidRecord = feeRows[j].val() || {};
            const classId = row.classId || '';
            const due = feeDue(fee, classId, paidRecord);
            const paid = Number(paidRecord.totalPaid || 0) || 0;
            if (due > paid && due > 0) debtors.push({ name: row.name || 'Unnamed student', id, className: classes[classId]?.name || classes[classId]?.className || classId || 'Unassigned', due, paid, balance: due-paid });
          });
        }
        debtors.sort((a,b) => b.balance-a.balance);
        const total = debtors.reduce((sum,r) => sum+r.balance,0);
        const money = n => '₦' + Number(n || 0).toLocaleString('en-NG');
        const result = { answer: `I found ${debtors.length} students with outstanding fees for ${sessionId}. Their combined outstanding balance is ${money(total)}.`, ui: [
          { type: 'metrics', title: 'Fee debtors · ' + sessionId, subtitle: 'Calculated from student fee records', items: [{label:'Students owing',value:debtors.length},{label:'Total outstanding',value:money(total)},{label:'Students checked',value:ids.length}] },
          { type: 'table', title: 'Students with outstanding fees', columns: ['Student','Class','Amount due','Paid','Balance'], rows: debtors.slice(0,50).map(r => [r.name,r.className,money(r.due),money(r.paid),money(r.balance)]), expanded: true, previewLabel: `View debtor list (${Math.min(debtors.length,50)})`, note: debtors.length > 50 ? 'Showing the first 50 debtors, sorted by highest balance.' : 'Read-only fee preview. No payment or account status has been changed.' }
        ], intent: 'live_debtor_preview', provider: 'trustrecord_native', syncedAt: Date.now() };
        await intelligence.logInteraction(context, result, question).catch(() => {});
        return success({ ...result, context: { role: context.role, portal: context.portal, schoolId: context.schoolId } });
      }
    }

    // Phase 11: live, read-only visual dashboard preview from TrustRecord data.
    // This is deliberately server-rendered from authorized database services, never model-invented.
    if (isRealQuestion && context.role === 'school_admin' && /\b(show|open|display|preview|view)\b.*\b(dashboard|school overview|school summary|school statistics|debtors|student totals)\b|\b(dashboard|school overview|school summary|school statistics|debtors)\b/i.test(String(body.question))) {
      await rateLimit(event, 'ai-live-preview', { max: 20, windowSec: 60, extra: String(context.userId || '').slice(-24) });
      const school = await getSchool(context.schoolId);
      if (school.status === 'suspended') return forbidden('School account suspended');
      const dashboard = await require('./services/dashboard').loadDashboardData(school);
      const money = (n) => '₦' + (Number(n) || 0).toLocaleString('en-NG');
      const ui = [
        { type: 'metrics', title: 'Live school overview', subtitle: 'Read-only figures retrieved from TrustRecord', items: [
          { label: 'Students', value: dashboard.studentCount }, { label: 'Teachers', value: dashboard.teacherCount },
          { label: 'Classes', value: Object.keys(dashboard.classes || {}).length }, { label: 'Alumni', value: dashboard.alumniCount },
          { label: 'Pending results', value: dashboard.pendingCount }, { label: 'Published results', value: dashboard.publishedCount },
          { label: 'Fee debtors', value: dashboard.debtorsCount }
        ] },
        { type: 'table', title: 'Class directory preview', columns: ['Class', 'Class ID'], rows: Object.entries(dashboard.classes || {}).slice(0, 12).map(([id, row]) => [String(row && (row.name || row.className) || id), id]), previewLabel: 'View classes', note: 'Showing up to 12 classes.' }
      ];
      const result = { answer: 'Here is your live school overview. These figures were retrieved from your school records; this preview does not change anything.', ui, intent: 'live_dashboard_preview', provider: 'trustrecord_native', syncedAt: dashboard.syncedAt };
      await intelligence.logInteraction(context, result, body.question).catch((e) => console.error('[My School AI] audit failed', e && e.message));
      return success({ ...result, context: { role: context.role, portal: context.portal, schoolId: context.schoolId } });
    }
    if (isRealQuestion) await rateLimit(event, 'ai-ask', { max: 40, windowSec: 60, extra: String(context.userId || context.studentId || context.teacherId || context.schoolId || '').slice(-24) });
    const result = await intelligence.ask({ question: body.question || '__WIDGET_STATUS__', context, memory: body.memory });
    if (isRealQuestion) await intelligence.logInteraction(context, result, body.question).catch((e) => console.error('[My School AI] audit failed', e && e.message));
    return success({ ...result, context: { role: context.role, portal: context.portal, schoolId: context.schoolId, officeType: context.officeType || null } });
  } catch (err) {
    const requestId = require('crypto').randomBytes(4).toString('hex');
    console.error('[My School AI]', requestId, err && err.code, err && err.message);
    if (err && err.statusCode === 429) return error('You are asking too quickly. Please wait a moment and try again.', 429, 'RATE_LIMITED');
    if (err && err.status) return error(err.message, err.status, err.code || 'AI_ERROR');
    if (/token|session|sign in|firebase/i.test(err.message || '')) return unauthorized(err.message);
    if (/super admin|inactive|suspended/i.test(err.message || '')) return forbidden(err.message);
    if (err && err.code === 'SCHOOL_REQUIRED') return error(err.message, 400, 'SCHOOL_REQUIRED');
    if (err && /^(PERMISSION_DENIED|app\/|auth\/)/.test(String(err.code || '')) || /PERMISSION_DENIED|ECONN|ENOTFOUND|timeout/i.test(String(err.message || ''))) return error(`The assistant is temporarily unavailable (ref ${requestId}).`, 502, 'BACKEND_UNAVAILABLE');
    return error(err.message || 'AI request failed.', 400, 'AI_REQUEST_FAILED');
  }
};
