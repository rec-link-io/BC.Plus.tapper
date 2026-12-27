/* TrustRecord WebMCP Bridge
 * Exposes named, task-oriented tools to compatible browser agents.
 * Every tool delegates to the existing authenticated TrustRecord AI endpoint;
 * this bridge never reads or writes Firebase and never grants permissions.
 */
(function () {
  'use strict';
  if (window.__TRUSTRECORD_WEBMCP__) return;

  const state = window.__TRUSTRECORD_WEBMCP__ = {
    status: 'initializing', tools: [], registeredAt: null, abort: null
  };
  const cfg = window.SCHOOLCORE_AI_CONFIG || {};
  const ALLOWED_MODES = new Set(['school_admin', 'office', 'teacher']);
  const MAX_TEXT = 180;
  const MAX_QUESTION = 1200;

  function modelContext() {
    return document.modelContext ||
      (typeof navigator !== 'undefined' && navigator.modelContext) || null;
  }
  function clean(value, max = MAX_TEXT) {
    return String(value == null ? '' : value).replace(/[<>]/g, '').trim().slice(0, max);
  }
  function required(value, label) {
    const result = clean(value);
    if (!result) throw new Error(label + ' is required.');
    return result;
  }
  function textResult(body) {
    const data = body && (body.data || body.result || body);
    if (!data) return { ok: true, content: [{ type: 'text', text: 'TrustRecord returned an empty response.' }] };
    const answer = clean(data.answer || data.message || 'TrustRecord processed the request.', MAX_QUESTION);
    return {
      ok: true,
      content: [{ type: 'text', text: answer }],
      structuredContent: {
        answer,
        intent: data.intent || null,
        tool: data.tool || null,
        suggestions: Array.isArray(data.suggestions) ? data.suggestions.slice(0, 5) : []
      }
    };
  }
  async function askTrustRecord(instruction, signal) {
    const api = window.__SC_AI_WIDGET_API__;
    if (!api || typeof api.buildRequest !== 'function') {
      throw new Error('TrustRecord AI is not ready on this page. Refresh and try again.');
    }
    const question = clean(instruction, MAX_QUESTION);
    const request = await api.buildRequest(question, null);
    const response = await fetch(cfg.endpoint || '/.netlify/functions/ai', {
      method: 'POST',
      headers: request.headers,
      credentials: 'same-origin',
      signal,
      body: JSON.stringify(request.payload)
    });
    let body;
    try { body = await response.json(); }
    catch (_) { throw new Error('TrustRecord returned an unreadable response.'); }
    if (!response.ok || body.ok === false || body.success === false) {
      throw new Error(body.message || body.error || 'TrustRecord could not complete that request.');
    }
    return textResult(body);
  }

  async function callDirectReadTool(name, args, signal) {
    const api = window.__SC_AI_WIDGET_API__;
    if (!api || typeof api.buildRequest !== 'function') throw new Error('TrustRecord AI is not ready on this page. Refresh and try again.');
    const request = await api.buildRequest('__WEBMCP_DIRECT_READ__', null);
    const response = await fetch(cfg.endpoint || '/.netlify/functions/ai', {
      method: 'POST', headers: request.headers, credentials: 'same-origin', signal,
      body: JSON.stringify({ ...request.payload, action: 'webmcp_read', tool: name, args })
    });
    let body;
    try { body = await response.json(); } catch (_) { throw new Error('TrustRecord returned an unreadable response.'); }
    if (!response.ok || body.ok === false || body.success === false) throw new Error(body.message || body.error || 'TrustRecord could not complete that request.');
    const data = body.data || body.result || body;
    return { ok: true, content: [{ type: 'text', text: clean(data.answer || 'TrustRecord completed the read-only lookup.', MAX_QUESTION) }], structuredContent: data };
  }

  async function callOperationTool(action, args, signal) {
    const api = window.__SC_AI_WIDGET_API__;
    if (!api || typeof api.buildRequest !== 'function') throw new Error('TrustRecord AI is not ready on this page. Refresh and try again.');
    const request = await api.buildRequest('__WEBMCP_OPERATION_CONFIRMATION__', null);
    const response = await fetch(cfg.endpoint || '/.netlify/functions/ai', {
      method: 'POST', headers: request.headers, credentials: 'same-origin', signal,
      body: JSON.stringify({ ...request.payload, action, proposalToken: args.proposalToken, confirmation: args.confirmation })
    });
    let body;
    try { body = await response.json(); } catch (_) { throw new Error('TrustRecord returned an unreadable response.'); }
    if (!response.ok || body.ok === false || body.success === false) throw new Error(body.message || body.error || 'TrustRecord could not process the operation confirmation.');
    const data = body.data || body.result || body;
    return { ok: true, content: [{ type: 'text', text: clean(data.answer || 'TrustRecord processed the operation request.', MAX_QUESTION) }], structuredContent: data };
  }

  async function callPrepareTool(name, args, signal) {
    const api = window.__SC_AI_WIDGET_API__;
    if (!api || typeof api.buildRequest !== 'function') throw new Error('TrustRecord AI is not ready on this page. Refresh and try again.');
    const request = await api.buildRequest('__WEBMCP_OPERATION_PREVIEW__', null);
    const response = await fetch(cfg.endpoint || '/.netlify/functions/ai', {
      method: 'POST', headers: request.headers, credentials: 'same-origin', signal,
      body: JSON.stringify({ ...request.payload, action: 'webmcp_prepare', tool: name, args })
    });
    let body;
    try { body = await response.json(); } catch (_) { throw new Error('TrustRecord returned an unreadable response.'); }
    if (!response.ok || body.ok === false || body.success === false) throw new Error(body.message || body.error || 'TrustRecord could not prepare that operation.');
    const data = body.data || body.result || body;
    return { ok: true, content: [{ type: 'text', text: clean(data.answer || 'TrustRecord prepared an operation preview.', MAX_QUESTION) }], structuredContent: data };
  }

  const stringField = (description) => ({ type: 'string', description });
  const tool = (name, description, properties, requiredFields, prompt, direct = false) => ({
    name,
    description,
    inputSchema: {
      type: 'object', properties,
      required: requiredFields || [], additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    execute: async (args = {}, context = {}) => {
      const directForMode = direct && (cfg.mode === 'school_admin' || (cfg.mode === 'office' && ['search_students', 'get_student_profile'].includes(name)));
      if (directForMode) return callDirectReadTool(name, args, context.signal);
      const instruction = prompt(args);
      return askTrustRecord(instruction, context.signal);
    }
  });

  const TOOLS = {
    search_students: tool(
      'search_students',
      'Search the signed-in school for students by name, admission number or student ID. Results are restricted by the current account permissions.',
      { search: stringField('Student name, admission number or student ID.') }, ['search'],
      a => `Search for students matching ${JSON.stringify(required(a.search, 'Student search term'))}. Show only records this signed-in account is authorized to access.`, true
    ),
    get_student_profile: tool(
      'get_student_profile',
      'Retrieve an authorized student profile from the signed-in school. Identify the student using a name, admission number or student ID.',
      { student: stringField('Student name, admission number or student ID.') }, ['student'],
      a => `Show the student profile for ${JSON.stringify(required(a.student, 'Student identifier'))}. Retrieve only information this signed-in account is authorized to view.`, true
    ),
    get_student_academic_history: tool(
      'get_student_academic_history',
      'Retrieve the available academic history for an authorized student. Locked, draft and unpublished records must remain protected by TrustRecord rules.',
      { student: stringField('Student name, admission number or student ID.'), session: stringField('Optional academic session ID or name.'), term: stringField('Optional term ID or name.') }, ['student'],
      a => `Show the academic history for ${JSON.stringify(required(a.student, 'Student identifier'))}. Respect result locks and publication permissions; do not reveal draft or unpublished results.`, true
    ),
    get_student_attendance: tool(
      'get_student_attendance',
      'Retrieve attendance information for an authorized student, optionally filtered by academic session or term.',
      { student: stringField('Student name, admission number or student ID.'), session: stringField('Optional academic session ID or name.'), term: stringField('Optional term ID or name.') }, ['student'],
      a => `Show attendance for ${JSON.stringify(required(a.student, 'Student identifier'))}${a.session ? ` for session ${JSON.stringify(clean(a.session))}` : ''}${a.term ? `, term ${JSON.stringify(clean(a.term))}` : ''}. Only show attendance this account is authorized to access.`, true
    ),
    get_student_results: tool(
      'get_student_results',
      'Retrieve published and unlocked result information for an authorized student, subject to TrustRecord result-access rules.',
      { student: stringField('Student name, admission number or student ID.'), session: stringField('Optional academic session ID or name.'), term: stringField('Optional term ID or name.') }, ['student'],
      a => `Show available published and unlocked results for ${JSON.stringify(required(a.student, 'Student identifier'))}${a.session ? ` for session ${JSON.stringify(clean(a.session))}` : ''}${a.term ? `, term ${JSON.stringify(clean(a.term))}` : ''}. Enforce all TrustRecord result-access rules.`, true
    ),
    get_student_fees: tool(
      'get_student_fees',
      'Retrieve fee balances or payment information for a student only when the signed-in account has the required financial permissions.',
      { student: stringField('Student name, admission number or student ID.') }, ['student'],
      a => `Show fee balance and payment information for ${JSON.stringify(required(a.student, 'Student identifier'))}. Enforce TrustRecord financial and office permissions; do not expose unrelated students or financial records.`
    ),
    get_class_results: tool(
      'get_class_results',
      'Retrieve an authorized class result summary. Specify the class and optionally the subject, session and term.',
      { className: stringField('Class name or class identifier.'), subject: stringField('Optional subject name.'), session: stringField('Optional academic session.'), term: stringField('Optional term.') }, ['className'],
      a => `Show the authorized results summary for class ${JSON.stringify(required(a.className, 'Class'))}${a.subject ? `, subject ${JSON.stringify(clean(a.subject))}` : ''}${a.session ? `, session ${JSON.stringify(clean(a.session))}` : ''}${a.term ? `, term ${JSON.stringify(clean(a.term))}` : ''}. Do not expose draft or unpublished results.`
    ),
    get_pending_admissions: tool(
      'get_pending_admissions',
      'List pending admission applications for the signed-in school, if the current user has admissions access.',
      { search: stringField('Optional applicant name or application reference.') }, [],
      a => `Show pending admission applications${a.search ? ` matching ${JSON.stringify(clean(a.search))}` : ''}. Enforce the signed-in user's admissions permissions.`, true
    ),
    get_school_statistics: tool(
      'get_school_statistics',
      'Retrieve school-level operational statistics available to the signed-in user.',
      { area: stringField('Optional area: students, teachers, admissions, attendance or academics.') }, [],
      a => `Show school statistics${a.area ? ` for ${JSON.stringify(clean(a.area))}` : ''}. Return only statistics authorized for this account.`, true
    ),
    get_teacher_information: tool(
      'get_teacher_information',
      'Find teacher information within the signed-in school, subject to office and account permissions.',
      { search: stringField('Teacher name, teacher ID or subject.') }, ['search'],
      a => `Find teacher information matching ${JSON.stringify(required(a.search, 'Teacher search term'))}. Show only records this account is authorized to access.`, true
    ),
    get_recent_activities: tool(
      'get_recent_activities',
      'Retrieve recent school or office activity records available to the signed-in user.',
      { limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum number of activity entries (1–20).' } }, [],
      a => `Show recent activities${Number.isInteger(a.limit) ? `, up to ${Math.max(1, Math.min(20, a.limit))} entries` : ''}. Respect the signed-in user's activity-log permissions and privacy scope.`, true
    ),
    get_webmcp_operation_history: tool(
      'get_webmcp_operation_history',
      'Retrieve the signed-in School Administrator’s own recent WebMCP operation proposals and outcomes. Proposal tokens and raw operation arguments are never returned.',
      { limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum number of operation records (1–20).' } }, [],
      a => `Show my recent WebMCP operation history${Number.isInteger(a.limit) ? `, up to ${Math.max(1, Math.min(20, a.limit))} records` : ''}. Do not request or expose proposal tokens.`, true
    ),
    prepare_student_transfer: {
      name: 'prepare_student_transfer',
      description: 'Prepare a student-transfer preview and create a short-lived server-side proposal. Does not change student academic or enrollment records until separately confirmed.',
      inputSchema: { type: 'object', properties: { studentId: stringField('Existing TrustRecord student ID.'), classId: stringField('Destination class ID in this school.'), armId: stringField('Optional destination arm ID.'), reason: stringField('Optional transfer reason.') }, required: ['studentId', 'classId'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      execute: (args = {}, context = {}) => callPrepareTool('prepare_student_transfer', args, context.signal)
    },
    prepare_admission_registration: {
      name: 'prepare_admission_registration',
      description: 'For the Registrar only: preview an Admissions-approved registration request. Does not create a student until separately confirmed by the Registrar.',
      inputSchema: { type: 'object', properties: { approvalRequestId: stringField('Approved admission_registration approval request ID from the Registrar approvals list.') }, required: ['approvalRequestId'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      execute: (args = {}, context = {}) => callPrepareTool('prepare_admission_registration', args, context.signal)
    },
    confirm_admission_registration: {
      name: 'confirm_admission_registration',
      description: 'EXECUTES final student registration through the existing Registrar approval service. Only call after the authenticated Registrar explicitly reviews and approves the exact applicant. Requires the exact phrase I CONFIRM ADMISSION REGISTRATION.',
      inputSchema: { type: 'object', properties: { proposalToken: stringField('Short-lived server-issued proposal token.'), confirmation: { type: 'string', const: 'I CONFIRM ADMISSION REGISTRATION', description: 'Exact phrase supplied only after explicit Registrar approval.' } }, required: ['proposalToken', 'confirmation'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      execute: (args = {}, context = {}) => callOperationTool('webmcp_confirm_operation', args, context.signal)
    },
    prepare_admission_enrollment: {
      name: 'prepare_admission_enrollment',
      description: 'Prepare a non-executing preview for a pending/reviewed admission application. Does not enroll the applicant or change status.',
      inputSchema: { type: 'object', properties: { applicationId: stringField('Application ID from this school admission list.') }, required: ['applicationId'], additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: (args = {}, context = {}) => callPrepareTool('prepare_admission_enrollment', args, context.signal)
    },
    prepare_class_assignment: {
      name: 'prepare_class_assignment',
      description: 'Prepare a non-executing preview to assign an actively enrolled student to another class in this school. Does not change records.',
      inputSchema: { type: 'object', properties: { studentId: stringField('Current or historical Student ID.'), classId: stringField('Destination class ID.'), armId: stringField('Optional destination arm ID.') }, required: ['studentId', 'classId'], additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: (args = {}, context = {}) => callPrepareTool('prepare_class_assignment', args, context.signal)
    },
    prepare_result_publication: {
      name: 'prepare_result_publication',
      description: 'Prepare a non-executing preview of draft results for a class, session and term. Does not publish results.',
      inputSchema: { type: 'object', properties: { classId: stringField('Class ID.'), sessionId: stringField('Academic session ID.'), termId: stringField('Term ID.') }, required: ['classId', 'sessionId', 'termId'], additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: (args = {}, context = {}) => callPrepareTool('prepare_result_publication', args, context.signal)
    },
    confirm_class_assignment: {
      name: 'confirm_class_assignment',
      description: 'EXECUTES an approved class assignment for an actively enrolled student. Requires explicit School Administrator approval and exact phrase I CONFIRM CLASS ASSIGNMENT.',
      inputSchema: { type: 'object', properties: { proposalToken: stringField('Short-lived server-issued proposal token.'), confirmation: { type: 'string', const: 'I CONFIRM CLASS ASSIGNMENT' } }, required: ['proposalToken', 'confirmation'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      execute: (args = {}, context = {}) => callOperationTool('webmcp_confirm_operation', args, context.signal)
    },
    confirm_result_publication: {
      name: 'confirm_result_publication',
      description: 'PUBLISHES draft results for the reviewed class, session and term using the existing TrustRecord publication service. Requires explicit School Administrator approval and exact phrase I CONFIRM RESULT PUBLICATION.',
      inputSchema: { type: 'object', properties: { proposalToken: stringField('Short-lived server-issued proposal token.'), confirmation: { type: 'string', const: 'I CONFIRM RESULT PUBLICATION' } }, required: ['proposalToken', 'confirmation'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      execute: (args = {}, context = {}) => callOperationTool('webmcp_confirm_operation', args, context.signal)
    },
    confirm_student_transfer: {
      name: 'confirm_student_transfer',
      description: 'EXECUTES a real student transfer. Call this only after the authenticated human School Administrator has explicitly reviewed the exact student and destination preview and said to proceed. Never infer approval. Requires the proposal token and exact phrase: I CONFIRM THE STUDENT TRANSFER.',
      inputSchema: { type: 'object', properties: { proposalToken: stringField('Short-lived server-issued proposal token.'), confirmation: { type: 'string', const: 'I CONFIRM THE STUDENT TRANSFER', description: 'Exact phrase supplied only after explicit human administrator approval.' } }, required: ['proposalToken', 'confirmation'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      execute: (args = {}, context = {}) => callOperationTool('webmcp_confirm_operation', args, context.signal)
    },
    cancel_student_transfer: {
      name: 'cancel_student_transfer',
      description: 'Cancel a pending student-transfer proposal. This does not change student records.',
      inputSchema: { type: 'object', properties: { proposalToken: stringField('Short-lived server-issued proposal token.') }, required: ['proposalToken'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: (args = {}, context = {}) => callOperationTool('webmcp_cancel_operation', args, context.signal)
    }
  };

  function toolsForMode(mode) {
    if (mode === 'teacher') return [TOOLS.search_students, TOOLS.get_student_profile, TOOLS.get_student_attendance, TOOLS.get_student_results];
    if (mode === 'office') return [TOOLS.search_students, TOOLS.get_student_profile, TOOLS.get_student_academic_history, TOOLS.get_student_attendance, TOOLS.get_student_results, TOOLS.get_student_fees, TOOLS.get_class_results, TOOLS.get_pending_admissions, TOOLS.get_teacher_information, TOOLS.get_recent_activities, TOOLS.prepare_admission_registration, TOOLS.confirm_admission_registration];
    if (mode === 'school_admin') return Object.values(TOOLS);
    return [];
  }

  async function register() {
    const mode = String(cfg.mode || '');
    if (!ALLOWED_MODES.has(mode)) { state.status = 'not-applicable'; return; }
    const context = modelContext();
    if (!context || typeof context.registerTool !== 'function') { state.status = 'unsupported'; return; }
    const controller = new AbortController();
    const selected = toolsForMode(mode);
    const registered = [];
    try {
      for (const definition of selected) {
        await context.registerTool(definition, { signal: controller.signal });
        registered.push(definition.name);
      }
      state.status = 'registered';
      state.tools = registered;
      state.registeredAt = new Date().toISOString();
      state.abort = () => controller.abort();
    } catch (error) {
      controller.abort();
      state.status = registered.length ? 'partially-registered' : 'registration-failed';
      state.tools = registered;
      console.warn('[TrustRecord WebMCP] Tool registration failed:', error);
    }
  }

  let attempts = 0;
  const timer = setInterval(() => {
    attempts += 1;
    if (window.__SC_AI_WIDGET_API__ || attempts >= 40) {
      clearInterval(timer);
      register();
    }
  }, 100);
})();
