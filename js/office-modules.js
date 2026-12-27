/* TrustRecord School Operations Framework — shared office modules.
 *
 * office-portal.js signs the officer in and fires `op:ready` (with request/message helpers) and `op:page`
 * whenever a page opens. This file renders the pages every office shares:
 *   Students · Teachers · Staff register · Approvals · Notices · Accountability · HR (leave, reviews, attendance)
 * Everything shown here is decided by the server; hiding a button never grants or removes access.
 */
(function () {
  'use strict';
  let C = null;
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (t) => (t ? new Date(t).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  const day = (t) => (t ? new Date(t).toLocaleDateString('en-NG', { dateStyle: 'medium' }) : '—');
  const label = (s) => String(s || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const badge = (text, tone) => `<span class="badge ${tone || ''}">${esc(text)}</span>`;
  const tone = (s) => ({ active: 'ok', approved: 'ok', completed: 'ok', finalised: 'ok', resolved: 'ok', pending: 'warn', open: 'warn', on_leave: 'warn', declined: 'bad', suspended: 'bad', withdrawn: '', alumni: '' }[String(s).toLowerCase()] || '');
  const empty = (msg, icon) => `<div class="empty"><i class="fa-solid ${icon || 'fa-inbox'}"></i><p>${esc(msg)}</p></div>`;
  const rowsOrEmpty = (rows, cols, msg) => (rows.length ? rows.join('') : `<tr><td colspan="${cols}">${empty(msg)}</td></tr>`);
  const run = async (btn, fn) => { if (btn) btn.disabled = true; try { return await fn(); } catch (e) { C.message(e.message || 'Something went wrong.', true); } finally { if (btn) btn.disabled = false; } };
  const filterBy = (rows, q, pick) => { q = q.trim().toLowerCase(); return q ? rows.filter((r) => pick(r).toLowerCase().includes(q)) : rows; };
  const loaded = {};

  /* ── modal helper (uniform dialogs) ─────────────────────────────────────────────────────────── */
  function modal(title, body, actions) {
    const el = document.createElement('div');
    el.className = 'modal'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
    el.innerHTML = `<div class="modal-box"><div class="section-head"><h2>${esc(title)}</h2><button class="btn bs bsm" type="button" data-x aria-label="Close">Close</button></div><div class="m-body">${body}</div>${actions ? `<div class="actions m-actions">${actions}</div>` : ''}</div>`;
    const close = () => el.remove();
    el.addEventListener('click', (e) => { if (e.target === el || e.target.closest('[data-x]')) close(); });
    document.body.appendChild(el);
    el.close = close;
    return el;
  }
  function askNote(title, prompt, required) {
    return new Promise((resolve) => {
      const m = modal(title, `<div class="fg"><label>${esc(prompt)}${required ? ' *' : ' (optional)'}</label><textarea id="m-note" maxlength="400"></textarea></div><div id="m-note-err" class="notice error" hidden></div>`, '<button class="btn bp" type="button" data-ok>Continue</button><button class="btn bs" type="button" data-x>Cancel</button>');
      m.addEventListener('click', (e) => { if (e.target.closest('[data-ok]')) { const v = m.querySelector('#m-note').value.trim(); if (required && !v) { const er = m.querySelector('#m-note-err'); er.textContent = 'Please enter a reason.'; er.hidden = false; return; } m.close(); resolve(v); } else if (e.target === m || e.target.closest('[data-x]')) resolve(null); });
    });
  }
  function credentials(title, rows, note) {
    const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n');
    const m = modal(title, `<p class="muted">${esc(note)}</p><div class="credential">${esc(text)}</div>`, '<button class="btn bp" type="button" data-copy>Copy</button>');
    m.addEventListener('click', async (e) => { if (e.target.closest('[data-copy]')) { try { await navigator.clipboard.writeText(text); C.message('Copied.'); } catch (_) { C.message('Select the text and copy it manually.', true); } } });
  }

  /* ── Students ─────────────────────────────────────────────────────────────────────────────────── */
  const stu = { rows: [], all: 0, level: 'school' };
  async function loadStudents(refresh) {
    const body = $('lead-student-rows'); if (!body) return;
    body.innerHTML = `<tr><td colspan="4">${empty('Loading students…', 'fa-spinner')}</td></tr>`;
    try {
      const r = await C.request('officeStudentDirectory', { refresh: !!refresh });
      stu.rows = r.rows || []; stu.all = r.schoolTotal; stu.level = r.level; stu.scope = r.scopeLabel; stu.classes = r.classes || [];
      const sel = $('m-stu-class'); if (sel) sel.innerHTML = '<option value="">All classes</option>' + stu.classes.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
      renderStudents();
    } catch (e) { body.innerHTML = `<tr><td colspan="4">${esc(e.message)}</td></tr>`; }
  }
  function renderStudents() {
    const body = $('lead-student-rows'); if (!body) return;
    const cls = $('m-stu-class')?.value || '', st = $('m-stu-status')?.value || '';
    let rows = stu.rows.filter((r) => (!cls || r.classId === cls) && (!st || (st === 'active' ? !['alumni', 'inactive', 'transferred'].includes(r.status) : r.status === st)));
    rows = filterBy(rows, $('m-stu-search')?.value || '', (r) => `${r.name} ${r.admissionNumber} ${r.studentId}`);
    $('m-stu-count').textContent = stu.level === 'department' ? `Showing ${rows.length} of ${stu.rows.length} in your scope · ${stu.all} in the school` : `Showing ${rows.length} of ${stu.all} students in the school`;
    body.innerHTML = rowsOrEmpty(rows.map((r) => `<tr><td><strong>${esc(r.name)}</strong></td><td>${esc(r.admissionNumber || '—')}</td><td>${esc(r.className || '—')}</td><td>${badge(label(r.status), tone(r.status))} <button class="link-btn" data-stu="${esc(r.id)}">View</button></td></tr>`), 4, stu.rows.length ? 'No student matches these filters.' : 'No student records are available within this office scope.');
  }
  function studentDetail(id) {
    const r = stu.rows.find((x) => x.id === id); if (!r) return;
    const canReset = document.body.dataset.canReset === '1';
    const m = modal('Student record', `<div class="kv"><div><span>Name</span><b>${esc(r.name)}</b></div><div><span>Admission no.</span><b>${esc(r.admissionNumber || '—')}</b></div><div><span>Student ID</span><b>${esc(r.studentId)}</b></div><div><span>Class</span><b>${esc(r.className || '—')}</b></div><div><span>Gender</span><b>${esc(r.gender || '—')}</b></div><div><span>Status</span><b>${esc(label(r.status))}</b></div></div>`, canReset ? '<button class="btn bd" type="button" data-reset>Reset portal password</button>' : '');
    m.addEventListener('click', async (e) => {
      if (!e.target.closest('[data-reset]')) return;
      const note = await askNote('Reset password', `A new password will be generated for ${r.name}. The old one stops working immediately. Type OK to confirm`, true);
      if (!note) return; if (note.toUpperCase() !== 'OK') { C.message('Password was not reset — type OK to confirm.', true); return; }
      await run(null, async () => { const res = await C.request('officeResetStudentPassword', { studentId: r.studentId }); m.close(); credentials('Password reset', [['Student', res.studentName], ['Student ID', res.studentId], ['New password', res.password]], 'Keep this password secure. It is shown only once.'); });
    });
  }

  /* ── Teachers ─────────────────────────────────────────────────────────────────────────────────── */
  const tea = { rows: [], all: 0, level: 'school' };
  async function loadTeachers() {
    const body = $('lead-teacher-rows'); if (!body) return;
    body.innerHTML = `<tr><td colspan="5">${empty('Loading teachers…', 'fa-spinner')}</td></tr>`;
    try {
      const r = await C.request('officeTeacherDirectory', {});
      tea.rows = r.rows || []; tea.all = r.schoolTotal; tea.level = r.level;
      const sel = $('m-tea-subject'); if (sel) sel.innerHTML = '<option value="">All subjects</option>' + (r.subjects || []).map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
      renderTeachers();
    } catch (e) { body.innerHTML = `<tr><td colspan="5">${esc(e.message)}</td></tr>`; }
  }
  function renderTeachers() {
    const body = $('lead-teacher-rows'); if (!body) return;
    const sub = $('m-tea-subject')?.value || '';
    let rows = tea.rows.filter((t) => !sub || t.subjectIds.includes(sub));
    rows = filterBy(rows, $('m-tea-search')?.value || '', (t) => `${t.name} ${t.subjects.join(' ')} ${t.classes.join(' ')}`);
    $('m-tea-count').textContent = tea.level === 'department' ? `Showing ${rows.length} teachers in your department · ${tea.all} in the school` : `Showing ${rows.length} of ${tea.all} teachers in the school`;
    body.innerHTML = rowsOrEmpty(rows.map((t) => `<tr><td><strong>${esc(t.name)}</strong>${t.formClasses.length ? `<div class="muted">Class teacher · ${esc(t.formClasses.join(', '))}</div>` : ''}</td><td>${esc(t.subjects.join(', ') || '—')}</td><td>${esc(t.classes.join(', ') || '—')}</td><td>${badge(label(t.status), tone(t.status))}</td><td><button class="link-btn" data-tea="${esc(t.id)}">View</button></td></tr>`), 5, tea.rows.length ? 'No teacher matches these filters.' : 'No teaching staff are available within this office scope.');
  }
  function teacherDetail(id) {
    const t = tea.rows.find((x) => x.id === id); if (!t) return;
    modal('Teacher', `<div class="kv"><div><span>Name</span><b>${esc(t.name)}</b></div><div><span>Teacher ID</span><b>${esc(t.id)}</b></div><div><span>Subjects</span><b>${esc(t.subjects.join(', ') || '—')}</b></div><div><span>Classes taught</span><b>${esc(t.classes.join(', ') || '—')}</b></div><div><span>Class teacher of</span><b>${esc(t.formClasses.join(', ') || '—')}</b></div><div><span>Last sign-in</span><b>${esc(t.lastLoginAt ? when(t.lastLoginAt) : 'Never')}</b></div>${t.phone ? `<div><span>Phone</span><b>${esc(t.phone)}</b></div>` : ''}</div>`);
  }

  /* ── Staff register (HR) ──────────────────────────────────────────────────────────────────────── */
  const staff = { rows: [], canEdit: false };
  async function loadStaff() {
    const body = $('m-staff-rows'); if (!body) return;
    body.innerHTML = `<tr><td colspan="5">${empty('Loading staff…', 'fa-spinner')}</td></tr>`;
    try {
      const r = await C.request('staffOverview', {});
      staff.rows = r.staff || []; staff.canEdit = r.canEdit; const c = r.counts;
      $('m-staff-stats').innerHTML = [['Staff', c.total, '--P'], ['Teaching', c.teaching, '--info'], ['Non-teaching', c.nonTeaching, '--S'], ['Clocked in', c.clockedIn, '--success'], ['On leave today', c.onLeave, '--warning'], ['No profile yet', c.withoutProfile, '--danger']].map(([l, v, col]) => `<div class="sc" style="--c:var(${col})"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div></div>`).join('');
      renderStaff();
    } catch (e) { body.innerHTML = `<tr><td colspan="5">${esc(e.message)}</td></tr>`; }
  }
  function renderStaff() {
    const body = $('m-staff-rows'); if (!body) return;
    const k = $('m-staff-kind')?.value || '';
    let rows = staff.rows.filter((p) => !k || (k === 'teaching' ? p.teaching : !p.teaching));
    rows = filterBy(rows, $('m-staff-search')?.value || '', (p) => `${p.name} ${p.role} ${p.designation} ${p.department}`);
    $('m-staff-count').textContent = `Showing ${rows.length} of ${staff.rows.length} staff`;
    body.innerHTML = rowsOrEmpty(rows.map((p) => `<tr><td><strong>${esc(p.name)}</strong><div class="muted">${esc(p.role)}</div></td><td>${esc(p.designation || '—')}${p.department ? `<div class="muted">${esc(p.department)}</div>` : ''}</td><td>${badge(label(p.employmentStatus), tone(p.employmentStatus))}</td><td>${p.clockedIn ? badge('Clocked in', 'ok') : p.onLeaveToday ? badge('On leave', 'warn') : '<span class="muted">—</span>'}</td><td><button class="link-btn" data-staff="${esc(p.key)}">${staff.canEdit ? 'Profile / edit' : 'View'}</button></td></tr>`), 5, 'No staff match these filters.');
  }
  function staffProfile(key) {
    const p = staff.rows.find((x) => x.key === key); if (!p) return;
    const ro = !staff.canEdit, dis = ro ? 'disabled' : '';
    const opt = (list, cur, blank) => (blank ? '<option value="">—</option>' : '') + list.map((x) => `<option value="${x}" ${x === cur ? 'selected' : ''}>${label(x)}</option>`).join('');
    const m = modal(`${p.name} — staff profile`, `<form id="m-prof" class="form-grid">
      <div><label>Designation</label><input name="designation" value="${esc(p.designation)}" maxlength="100" ${dis}></div>
      <div><label>Department</label><input name="department" value="${esc(p.department)}" maxlength="100" ${dis}></div>
      <div><label>Employment type</label><select name="employmentType" ${dis}>${opt(['full_time', 'part_time', 'contract', 'volunteer'], p.employmentType, true)}</select></div>
      <div><label>Employment status</label><select name="employmentStatus" ${dis}>${opt(['active', 'on_leave', 'suspended', 'resigned', 'retired'], p.employmentStatus === 'on_leave' && !p.hasProfile ? 'active' : p.employmentStatus)}</select></div>
      <div><label>Start date</label><input name="startDate" type="date" value="${esc(p.startDate)}" ${dis}></div>
      <div><label>Phone</label><input name="phone" value="${esc(p.phone)}" maxlength="30" ${dis}></div>
      <div><label>Email</label><input name="email" type="email" value="${esc(p.email)}" maxlength="120" ${dis}></div>
      <div><label>Emergency contact</label><input name="emergencyName" value="${esc(p.emergencyName)}" maxlength="120" ${dis}></div>
      <div><label>Emergency phone</label><input name="emergencyPhone" value="${esc(p.emergencyPhone)}" maxlength="30" ${dis}></div>
      <div class="full"><label>Qualifications</label><input name="qualifications" value="${esc(p.qualifications)}" maxlength="300" ${dis}></div>
      <div class="full"><label>Staff documents</label><div class="stack-list">${(p.documents || []).length ? p.documents.map((d) => `<div class="list-row"><div><strong>${esc(d.title)}</strong><div class="muted">${esc(label(d.type || 'other'))} · ${esc(d.fileName || 'Legacy record')}${d.note ? ' · ' + esc(d.note) : ''}</div></div>${d.id ? `<button class="link-btn" type="button" data-doc-download="${esc(d.id)}">Download</button>` : '<span class="muted">Record only</span>'}</div>`).join('') : '<p class="muted">No uploaded documents yet.</p>'}</div></div>
      ${staff.canEdit ? `<div class="full" style="border-top:1px solid var(--line);padding-top:14px"><strong>Upload a document</strong><div class="form-grid"><div><label>Document title</label><input id="m-doc-title" maxlength="100" placeholder="e.g. Appointment letter"></div><div><label>Category</label><select id="m-doc-type"><option value="employment_letter">Employment letter</option><option value="appointment_letter">Appointment letter</option><option value="qualification">Qualification</option><option value="certificate">Certificate</option><option value="identification">Identification</option><option value="other">Other</option></select></div><div class="full"><label>Note (optional)</label><input id="m-doc-note" maxlength="200"></div><div class="full"><label>Choose file (PDF, JPG, PNG, DOC or DOCX · maximum 4 MB)</label><input id="m-doc-file" type="file" accept=".pdf,.jpg,.jpeg,.png,.doc,.docx,application/pdf,image/jpeg,image/png,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"></div><div class="full"><button class="btn bp" type="button" data-doc-upload>Upload document</button></div></div></div>` : ''}
      <div class="full"><label>Notes</label><textarea name="notes" maxlength="400" ${dis}>${esc(p.notes)}</textarea></div></form><p class="muted">Do not record medical details or ID numbers in profile notes. Uploaded files are private and access-controlled.</p>`, ro ? '' : '<button class="btn bp" type="button" data-save>Save profile</button>');
    m.addEventListener('click', (e) => {
      if (!e.target.closest('[data-save]')) return;
      const fd = Object.fromEntries(new FormData(m.querySelector('#m-prof')).entries());
      run(e.target, async () => { await C.request('staffProfileSave', { ...fd, kind: p.kind, id: p.id }); m.close(); C.message('Staff profile saved.'); loadStaff(); });
    });
    m.addEventListener('click', async (e) => {
      const download = e.target.closest('[data-doc-download]');
      if (download) {
        run(download, async () => { const r = await C.request('staffDocumentDownload', { staffKey: p.key, documentId: download.dataset.docDownload }); window.open(r.url, '_blank', 'noopener'); });
        return;
      }
      const upload = e.target.closest('[data-doc-upload]'); if (!upload) return;
      const file = m.querySelector('#m-doc-file')?.files?.[0];
      const title = m.querySelector('#m-doc-title')?.value.trim();
      if (!file || !title) { C.message('Enter a title and choose a document file.', true); return; }
      if (file.size > 4 * 1024 * 1024) { C.message('The file must be 4 MB or smaller.', true); return; }
      run(upload, async () => {
        const base64 = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1] || ''); reader.onerror = () => reject(new Error('Could not read the selected file.')); reader.readAsDataURL(file); });
        await C.request('staffDocumentUpload', { kind: p.kind, id: p.id, title, type: m.querySelector('#m-doc-type').value, note: m.querySelector('#m-doc-note').value, fileName: file.name, mimeType: file.type, base64 });
        C.message('Staff document uploaded.'); m.close(); await loadStaff();
      });
    });
  }

  /* ── Approvals ────────────────────────────────────────────────────────────────────────────────── */
  const ap = { rows: [], tab: 'needs', options: [] };
  async function loadApprovals() {
    const box = $('m-appr-list'); if (!box) return;
    try {
      const [r, o] = await Promise.all([C.request('approvalList', {}), C.request('approvalOptions', {})]);
      ap.rows = r.requests || []; ap.options = o.types || []; ap.counts = r.counts;
      $('m-appr-new').hidden = !ap.options.length;
      const nb = r.counts.needsMe; document.querySelectorAll('.nav-appr-badge').forEach((b) => { b.textContent = nb; b.hidden = !nb; }); updateMoreBadge();
      renderApprovals();
    } catch (e) { box.innerHTML = `<div class="notice error">${esc(e.message)}</div>`; }
  }
  function renderApprovals() {
    const box = $('m-appr-list'); if (!box) return;
    const f = { needs: (r) => r.canDecide || r.canFinalise, mine: (r) => r.yourRole === 'requester', open: (r) => ['pending'].includes(r.status) || (r.status === 'approved' && r.canFinalise !== undefined && r.stage.startsWith('Awaiting')), done: (r) => ['finalised', 'declined', 'withdrawn'].includes(r.status) || r.stage === 'Approved', all: () => true }[ap.tab];
    document.querySelectorAll('[data-appr-tab]').forEach((b) => b.classList.toggle('on', b.dataset.apprTab === ap.tab));
    const n = { needs: ap.rows.filter((r) => r.canDecide || r.canFinalise).length };
    const tabNeeds = document.querySelector('[data-appr-tab="needs"] b'); if (tabNeeds) tabNeeds.textContent = n.needs;
    const rows = ap.rows.filter(f);
    box.innerHTML = rows.length ? rows.map((r) => `<div class="req">
      <div class="req-top"><strong>${esc(r.title)}</strong>${badge(r.stage, tone(r.status))}</div>
      <div class="muted">${esc(r.typeLabel)} · raised by ${esc(r.requestedBy?.name || '—')} (${esc(r.requestedBy?.officeType ? label(r.requestedBy.officeType) : '')}) · ${esc(when(r.createdAt))}</div>
      ${r.detail ? `<p>${esc(r.detail)}</p>` : ''}${r.subject?.name ? `<div class="muted">Concerning: ${esc(r.subject.name)}</div>` : ''}
      ${r.decisionNote ? `<div class="muted">Decision note: ${esc(r.decisionNote)} — ${esc(r.decidedBy || '')}</div>` : ''}${r.finalNote ? `<div class="muted">Completed: ${esc(r.finalNote)} — ${esc(r.finalisedBy || '')}</div>` : ''}
      <div class="muted">${r.status === 'pending' ? `Decided by: ${esc((r.approverLabels || []).join(' or '))}` : ''}${r.finaliserLabel && r.status !== 'finalised' && r.status !== 'declined' && r.status !== 'withdrawn' ? ` · Then completed by: ${esc(r.finaliserLabel)}` : ''}</div>
      <div class="actions">${r.canDecide ? `<button class="btn bp bsm" data-ap="approve" data-id="${esc(r.id)}">Approve</button><button class="btn bd bsm" data-ap="decline" data-id="${esc(r.id)}">Decline</button>` : ''}${r.canFinalise ? `<button class="btn bp bsm" data-ap="finalise" data-id="${esc(r.id)}">${r.type === 'admission_registration' ? 'Register student' : 'Mark as completed'}</button>` : ''}${r.canWithdraw ? `<button class="btn bs bsm" data-ap="withdraw" data-id="${esc(r.id)}">Withdraw</button>` : ''}<button class="btn bs bsm" data-ap="history" data-id="${esc(r.id)}">History</button></div></div>`).join('') : empty(ap.tab === 'needs' ? 'Nothing is waiting for your action.' : 'No requests to show here.', 'fa-circle-check');
  }
  async function approvalAction(btn) {
    const id = btn.dataset.id, act = btn.dataset.ap, r = ap.rows.find((x) => x.id === id); if (!r) return;
    if (act === 'history') { modal('History', `<div class="timeline">${(r.history || []).map((h) => `<div><b>${esc(label(h.action))}</b> — ${esc(h.by)} (${esc(label(h.officeType))})<div class="muted">${esc(when(h.at))}${h.note ? ' · ' + esc(h.note) : ''}</div></div>`).join('')}</div>`); return; }
    let note = '';
    if (act === 'decline') { note = await askNote('Decline request', 'Reason for declining', true); if (note === null) return; }
    else if (act === 'approve' || act === 'finalise') { note = await askNote(act === 'approve' ? 'Approve request' : 'Mark as completed', 'Note', false); if (note === null) return; }
    else if (act === 'withdraw') { note = ''; }
    const action = { approve: 'approvalDecide', decline: 'approvalDecide', finalise: 'approvalFinalise', withdraw: 'approvalWithdraw' }[act];
    await run(btn, async () => {
      const result = await C.request(action, { id, decision: act, note });
      if (act === 'finalise' && result.registration && result.registration.studentId) {
        const reg = result.registration;
        credentials('Student registered successfully', [
          ['Student name', reg.studentName || r.subject?.name || 'Student'],
          ['Student ID', reg.studentId],
          ['Global Student ID', reg.globalStudentId],
          ['Admission number', reg.admissionNumber],
          ['Portal password', reg.password]
        ], 'The Registrar has completed the official registration. Copy these credentials now; the password is shown only in this response.');
        C.message('Admission finalised and student registered.');
      } else {
        C.message({ approve: 'Approved.', decline: 'Declined.', finalise: 'Marked as completed.', withdraw: 'Withdrawn.' }[act]);
      }
      loadApprovals();
    });
  }
  function newApproval() {
    const m = modal('New request', `<div class="fg"><label>What kind of request?</label><select id="m-ar-type">${ap.options.map((o) => `<option value="${esc(o.type)}">${esc(o.label)}</option>`).join('')}</select><div class="muted" id="m-ar-help" style="margin-top:6px"></div></div>
      <div class="fg"><label>Title *</label><input id="m-ar-title" maxlength="160" placeholder="Short summary"></div><div class="fg"><label>Student / staff / item concerned (optional)</label><input id="m-ar-subject" maxlength="120"></div><div class="fg"><label>Details / justification</label><textarea id="m-ar-detail" maxlength="800" placeholder="Explain why this request is needed."></textarea></div><div id="m-ar-purchase-fields" hidden><div class="fg"><label>Item category</label><input id="m-ar-category" maxlength="60" placeholder="Furniture, equipment, repairs…"></div><div class="fg"><label>Quantity</label><input id="m-ar-quantity" type="number" min="1" step="1" value="1"></div><div class="fg"><label>Estimated amount (₦)</label><input id="m-ar-amount" type="number" min="1" max="1000000000" step="0.01"></div><div class="fg"><label>Supplier (optional)</label><input id="m-ar-supplier" maxlength="120"></div><div class="fg"><label>Needed by (optional)</label><input id="m-ar-needed" type="date"></div><p class="muted">Approval creates a pending payment obligation. It does not record an expense. The Bursar records expenditure only after payment.</p></div>`, '<button class="btn bp" type="button" data-send>Send for approval</button>');
    const help = () => { const type=m.querySelector('#m-ar-type').value; const o = ap.options.find((x) => x.type === type); m.querySelector('#m-ar-help').textContent = o ? `${o.help || ''}` : ''; m.querySelector('#m-ar-purchase-fields').hidden=type!=='purchase_request'; };
    m.querySelector('#m-ar-type').addEventListener('change', help); help();
    m.addEventListener('click', (e) => { if (!e.target.closest('[data-send]')) return; run(e.target, async () => { const sub = m.querySelector('#m-ar-subject').value.trim(); const type=m.querySelector('#m-ar-type').value; const payload={ type, title: m.querySelector('#m-ar-title').value, detail: m.querySelector('#m-ar-detail').value, subject: sub ? { kind: 'other', name: sub } : undefined }; if(type==='purchase_request'){payload.category=m.querySelector('#m-ar-category').value;payload.quantity=m.querySelector('#m-ar-quantity').value;payload.estimatedAmount=m.querySelector('#m-ar-amount').value;payload.supplier=m.querySelector('#m-ar-supplier').value;payload.neededBy=m.querySelector('#m-ar-needed').value;} await C.request('approvalCreate', payload); m.close(); C.message('Request sent.'); ap.tab = 'mine'; loadApprovals(); }); });
  }

  /* ── Notices (Communication Centre) ───────────────────────────────────────────────────────────── */
  async function loadNotices() {
    const inbox = $('m-notice-inbox'); if (!inbox) return;
    try {
      const [opt, inb] = await Promise.all([C.request('noticeOptions', {}), C.request('noticeInbox', {})]);
      $('m-notice-compose').hidden = !opt.canSend;
      if (opt.canSend) {
        $('m-nt-audience').innerHTML = opt.audiences.map((a) => `<option value="${esc(a.key)}" data-board="${a.board ? 1 : 0}">${esc(a.label)}</option>`).join('');
        let targetBox = $('m-nt-targets');
        if (!targetBox) { targetBox = document.createElement('div'); targetBox.id = 'm-nt-targets'; targetBox.className = 'form-grid'; $('m-nt-audience').closest('.form-grid').appendChild(targetBox); }
        targetBox.innerHTML = `<div id="m-nt-target-type-wrap"><label>Student audience</label><select id="m-nt-target-type">${(opt.studentTargets||[]).map(x=>`<option value="${esc(x.key)}">${esc(x.label)}</option>`).join('')}</select></div><div id="m-nt-class-wrap" hidden><label>Class</label><select id="m-nt-class"><option value="">Select class</option>${(opt.classes||[]).map(x=>`<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}</select></div><div id="m-nt-arm-wrap" hidden><label>Arm</label><select id="m-nt-arm"><option value="">Select arm</option>${(opt.arms||[]).map(x=>`<option value="${esc(x.id)}" data-class="${esc(x.classId)}">${esc(x.name)}</option>`).join('')}</select></div><div id="m-nt-students-wrap" hidden class="full"><label>Select students (Ctrl/Cmd for multiple)</label><select id="m-nt-students" multiple size="5">${(opt.students||[]).map(x=>`<option value="${esc(x.id)}">${esc(x.name)}${x.classId ? ' · '+esc(x.classId) : ''}</option>`).join('')}</select></div>`;
        const targetChange = () => { const t=$('m-nt-target-type')?.value; $('m-nt-class-wrap').hidden=!['class','class_arm'].includes(t); $('m-nt-arm-wrap').hidden=t!=='class_arm'; $('m-nt-students-wrap').hidden=t!=='individual'; };
        $('m-nt-target-type')?.addEventListener('change', targetChange); targetChange();
        noticeAudienceHint();
        loadSentNotices();
      }
      inbox.innerHTML = inb.notices.length ? inb.notices.map((n) => `<div class="req ${n.seenAt || n.expired ? '' : 'unread'}"><div class="req-top"><strong>${esc(n.title)}</strong>${n.priority !== 'normal' ? badge(n.priority, n.priority === 'urgent' ? 'bad' : 'warn') : ''}</div><div class="muted">${esc(n.from || '')}${n.fromOffice ? ' · ' + esc(n.fromOffice) : ''} · ${esc(when(n.createdAt))}${n.expired ? ' · expired' : ''}</div><p>${esc(n.body).replace(/\n/g, '<br>')}</p><div class="actions">${n.requireAck && !n.ackAt ? `<button class="btn bp bsm" data-nack="${esc(n.id)}">I have read this</button>` : n.requireAck ? badge('Acknowledged', 'ok') : ''}${!n.seenAt && !n.requireAck ? `<button class="btn bs bsm" data-nseen="${esc(n.id)}">Mark as read</button>` : ''}</div></div>`).join('') : empty('No notices yet.', 'fa-bell');
      const unread = inb.unread + inb.needsAck; document.querySelectorAll('.nav-notice-badge').forEach((b) => { b.textContent = unread; b.hidden = !unread; }); C.unread = unread; updateMoreBadge();
    } catch (e) { inbox.innerHTML = `<div class="notice error">${esc(e.message)}</div>`; }
  }
  function noticeAudienceHint() { const sel = $('m-nt-audience'); if (!sel || !sel.selectedOptions[0]) return; const board = sel.selectedOptions[0].dataset.board === '1'; const student = sel.value === 'students'; if ($('m-nt-targets')) $('m-nt-targets').hidden = !student; $('m-nt-hint').textContent = student ? 'Select the student audience. Each selected student receives an individual notice with delivery, read and acknowledgement tracking.' : board ? 'Published on the existing announcement board.' : 'Delivery, reading and acknowledgement are tracked per person.'; $('m-nt-ack-wrap').hidden = board; }
  async function loadSentNotices() {
    const box = $('m-notice-sent'); if (!box) return;
    try {
      const r = await C.request('noticeSent', {});
      box.innerHTML = r.notices.length ? r.notices.map((n) => { const pct = n.delivered ? Math.round(((n.requireAck ? n.acknowledged : n.seen) / n.delivered) * 100) : 0; return `<div class="req"><div class="req-top"><strong>${esc(n.title)}</strong>${badge(n.audienceLabel.split(' (')[0], '')}</div><div class="muted">${esc(n.createdBy?.name || '')} · ${esc(when(n.createdAt))}</div>${n.tracked ? `<div class="bar"><i style="width:${pct}%"></i></div><div class="muted">${n.delivered} delivered · ${n.seen} read${n.requireAck ? ` · ${n.acknowledged} acknowledged` : ''}</div>${n.pending.length ? `<details><summary class="muted">${n.requireAck ? 'Not yet acknowledged' : 'Not yet read'} (${n.pending.length})</summary><div class="muted">${esc(n.pending.map((p) => p.name).join(', '))}</div></details>` : ''}` : '<div class="muted">Published to the school announcement board.</div>'}</div>`; }).join('') : empty('You have not sent any notices.', 'fa-paper-plane');
    } catch (e) { box.innerHTML = `<div class="notice error">${esc(e.message)}</div>`; }
  }
  async function sendNotice(btn) {
    await run(btn, async () => {
      const audience=$('m-nt-audience').value, targetType=$('m-nt-target-type')?.value || 'school';
      const payload={ audience, title: $('m-nt-title').value, body: $('m-nt-body').value, priority: $('m-nt-priority').value, requireAck: $('m-nt-ack').checked, expiresInDays: $('m-nt-days').value };
      if(audience==='students'){payload.targetType=targetType;payload.classId=$('m-nt-class')?.value;payload.armId=$('m-nt-arm')?.value;payload.studentIds=Array.from($('m-nt-students')?.selectedOptions||[]).map(x=>x.value);}
      await C.request('noticeSend', payload);
      $('m-nt-title').value = ''; $('m-nt-body').value = ''; $('m-nt-ack').checked = false; C.message('Notice sent.'); loadSentNotices();
    });
  }

  /* ── Accountability ───────────────────────────────────────────────────────────────────────────── */
  const acc = { trail: [] };
  async function loadAccountability() {
    const box = $('m-acc-stats'); if (!box) return;
    try {
      const r = await C.request('accountabilityOverview', {}); const c = r.counts; acc.trail = r.trail;
      box.innerHTML = [['Actions (30 days)', c.actions30d, '--P'], ['Awaiting approval', c.pendingApprovals, '--warning'], ['Waiting over 3 days', c.staleApprovals, '--danger'], ['Awaiting completion', c.awaitingFinalisation, '--info'], ['Overdue instructions', c.overdueMessages, '--danger'], ['Staff clocked in', c.clockedInToday, '--success'], ['Never signed in', c.neverSignedIn, '--S']].map(([l, v, col]) => `<div class="sc" style="--c:var(${col})"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div></div>`).join('');
      const max = Math.max(1, ...r.byOffice.map((o) => o.actions));
      $('m-acc-offices').innerHTML = r.byOffice.length ? r.byOffice.map((o) => `<div class="barrow"><span>${esc(o.label)}</span><div class="bar"><i style="width:${Math.round((o.actions / max) * 100)}%"></i></div><b>${o.actions}</b></div>`).join('') : empty('No office activity in the last 30 days.', 'fa-chart-simple');
      $('m-acc-stale').innerHTML = r.staleApprovals.length ? r.staleApprovals.map((s) => `<div class="req"><div class="req-top"><strong>${esc(s.title)}</strong>${badge(`${s.ageDays} days`, 'bad')}</div><div class="muted">${esc(s.office || '')} · ${esc(s.requestedBy || '')}</div></div>`).join('') : empty('Nothing has been waiting for more than 3 days.', 'fa-circle-check');
      $('m-acc-office').innerHTML = '<option value="">All offices</option>' + r.offices.map((o) => `<option value="${esc(o.type)}">${esc(o.label)}</option>`).join('');
      renderTrail();
    } catch (e) { box.innerHTML = `<div class="notice error" style="grid-column:1/-1">${esc(e.message)}</div>`; }
  }
  function renderTrail() {
    const box = $('m-acc-trail'); if (!box) return; const o = $('m-acc-office').value;
    const rows = filterBy(acc.trail.filter((t) => !o || t.office === o), $('m-acc-search').value || '', (t) => `${t.action} ${t.detail} ${t.actorName}`);
    box.innerHTML = rows.length ? rows.slice(0, 80).map((t) => `<div><strong>${esc(t.action)}</strong><div class="muted">${esc(t.detail)} · ${esc(t.actorName || t.officeName)} · ${esc(when(t.timestamp))}</div></div>`).join('') : '<div class="muted" style="padding:14px">No matching activity.</div>';
  }

  /* ── HR: leave, reviews, attendance ───────────────────────────────────────────────────────────── */
  async function loadLeave() {
    const body = $('m-leave-rows'); if (!body) return;
    try {
      const r = await C.request('staffLeaveList', {});
      body.innerHTML = rowsOrEmpty(r.leave.map((l) => `<tr><td><strong>${esc(l.staffName)}</strong><div class="muted">${esc(l.staffRole || '')}</div></td><td>${esc(label(l.type))}</td><td>${esc(l.from)} → ${esc(l.to)} <span class="muted">(${l.days} day${l.days === 1 ? '' : 's'})</span></td><td>${badge(label(l.status), tone(l.status))}</td></tr>`), 4, 'No leave has been recorded.');
    } catch (e) { body.innerHTML = `<tr><td colspan="4">${esc(e.message)}</td></tr>`; }
  }
  async function leaveForm(forStaff) {
    let people = [];
    if (forStaff) { try { people = (await C.request('staffOverview', {})).staff; } catch (e) { C.message(e.message, true); return; } }
    const m = modal(forStaff ? 'Record leave for a staff member' : 'Apply for leave', `${forStaff ? `<div class="fg"><label>Staff member *</label><select id="m-lv-who">${people.map((p) => `<option value="${esc(p.kind)}|${esc(p.id)}">${esc(p.name)} — ${esc(p.role)}</option>`).join('')}</select></div>` : ''}
      <div class="form-grid"><div><label>Type *</label><select id="m-lv-type">${['annual', 'sick', 'maternity', 'paternity', 'study', 'compassionate', 'other'].map((x) => `<option value="${x}">${label(x)}</option>`).join('')}</select></div><div></div><div><label>From *</label><input id="m-lv-from" type="date"></div><div><label>To *</label><input id="m-lv-to" type="date"></div></div>
      <div class="fg" style="margin-top:12px"><label>Reason (optional)</label><textarea id="m-lv-reason" maxlength="300" placeholder="Do not include medical details."></textarea></div><p class="muted">The request goes to the Principal or Vice Principal (Administration) for approval.</p>`, '<button class="btn bp" type="button" data-send>Submit leave</button>');
    m.addEventListener('click', (e) => { if (!e.target.closest('[data-send]')) return; run(e.target, async () => { const who = (m.querySelector('#m-lv-who')?.value || '|').split('|'); await C.request('staffLeaveApply', { kind: who[0] || undefined, id: who[1] || undefined, type: m.querySelector('#m-lv-type').value, from: m.querySelector('#m-lv-from').value, to: m.querySelector('#m-lv-to').value, reason: m.querySelector('#m-lv-reason').value }); m.close(); C.message('Leave submitted for approval.'); loadLeave(); }); });
  }
  async function loadReviews() {
    const body = $('m-rev-rows'); if (!body) return;
    try { const r = await C.request('staffReviewList', {}); body.innerHTML = rowsOrEmpty(r.reviews.map((v) => `<tr><td><strong>${esc(v.staffName)}</strong></td><td>${esc(v.period)}</td><td>${'★'.repeat(v.rating)}${'☆'.repeat(5 - v.rating)}</td><td>${esc(v.strengths || '—')}<div class="muted">${esc(v.improvement || '')}</div></td><td>${esc(v.reviewer)}<div class="muted">${esc(day(v.createdAt))}</div></td></tr>`), 5, 'No reviews recorded yet.'); } catch (e) { body.innerHTML = `<tr><td colspan="5">${esc(e.message)}</td></tr>`; }
  }
  async function reviewForm() {
    let people = []; try { people = (await C.request('staffOverview', {})).staff; } catch (e) { C.message(e.message, true); return; }
    const m = modal('New performance review', `<div class="fg"><label>Staff member *</label><select id="m-rv-who">${people.map((p) => `<option value="${esc(p.key)}">${esc(p.name)} — ${esc(p.role)}</option>`).join('')}</select></div><div class="form-grid"><div><label>Period *</label><input id="m-rv-period" maxlength="40" placeholder="2026/2027 First Term"></div><div><label>Rating *</label><select id="m-rv-rating">${[5, 4, 3, 2, 1].map((n) => `<option value="${n}">${n} — ${['', 'Needs improvement', 'Below expectations', 'Meets expectations', 'Exceeds expectations', 'Outstanding'][n]}</option>`).join('')}</select></div></div><div class="fg" style="margin-top:12px"><label>Strengths</label><textarea id="m-rv-str" maxlength="300"></textarea></div><div class="fg"><label>Areas to improve</label><textarea id="m-rv-imp" maxlength="300"></textarea></div>`, '<button class="btn bp" type="button" data-send>Save review</button>');
    m.addEventListener('click', (e) => { if (!e.target.closest('[data-send]')) return; run(e.target, async () => { await C.request('staffReviewSave', { staffKey: m.querySelector('#m-rv-who').value, period: m.querySelector('#m-rv-period').value, rating: Number(m.querySelector('#m-rv-rating').value), strengths: m.querySelector('#m-rv-str').value, improvement: m.querySelector('#m-rv-imp').value }); m.close(); C.message('Review saved.'); loadReviews(); }); });
  }
  async function loadAttendance() {
    const body = $('m-att-rows'); if (!body) return;
    try { const r = await C.request('staffAttendanceSummary', { days: 14 }); body.innerHTML = rowsOrEmpty(r.rows.map((x) => `<tr><td><strong>${esc(x.name)}</strong><div class="muted">${esc(x.role)}</div></td><td><div class="bar"><i style="width:${Math.round((x.daysPresent / r.days) * 100)}%"></i></div></td><td>${x.daysPresent} of ${r.days} days</td></tr>`), 3, 'No staff found.'); } catch (e) { body.innerHTML = `<tr><td colspan="3">${esc(e.message)}</td></tr>`; }
  }

  /* ── Home widgets: responsibilities and "needs your attention" ────────────────────────────────── */
  async function loadHome() {
    const box = $('m-resp');
    if (box) {
      try {
        const r = await C.request('officeResponsibilities', {}), x = r.responsibilities;
        const col = (t, ic, list) => `<div class="resp-col"><h4><i class="fa-solid ${ic}"></i> ${t}</h4>${list.length ? `<ul>${list.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '<p class="muted">—</p>'}</div>`;
        box.innerHTML = `<div class="tbl-bar"><span class="ttl">What this office is responsible for</span></div><div class="resp">${col('You do', 'fa-hand', x.direct)}${col('You review & approve', 'fa-stamp', x.review)}${col('You supervise', 'fa-eye', x.supervise)}</div>`;
      } catch (_) { box.hidden = true; }
    }
    if ($('hr-open')) { try { const r = await C.request('staffOverview', {}), l = await C.request('staffLeaveList', {}); $('hr-open').textContent = r.counts.total; $('hr-leave').textContent = l.counts.pending; $('hr-reviews').textContent = '—'; $('hr-att').textContent = r.counts.clockedIn; } catch (_) { /* optional */ } }
    if ($('m-attn')) { try { await Promise.all([document.body.dataset.hasApprovals === '1' ? loadApprovals() : null, loadNoticesBadge()]); renderAttention(); } catch (_) { /* optional */ } }
  }
  async function loadNoticesBadge() { try { const inb = await C.request('noticeInbox', {}); const u = inb.unread + inb.needsAck; document.querySelectorAll('.nav-notice-badge').forEach((b) => { b.textContent = u; b.hidden = !u; }); C.unread = u; updateMoreBadge(); } catch (_) { /* optional */ } }
  function renderAttention() {
    const box = $('m-attn'); if (!box) return; const n = ap.counts ? ap.counts.needsMe : 0, u = C.unread || 0;
    box.innerHTML = (n || u) ? `<div class="tbl-bar"><span class="ttl">Needs your attention</span></div><div class="attn">${n ? `<button class="menu-row" data-go="approvals"><i class="fa-solid fa-stamp"></i><span>${n} request${n === 1 ? '' : 's'} waiting for you</span><b class="nb">${n}</b></button>` : ''}${u ? `<button class="menu-row" data-go="notices"><i class="fa-solid fa-bell"></i><span>${u} unread notice${u === 1 ? '' : 's'}</span><b class="nb">${u}</b></button>` : ''}</div>` : '<div class="tbl-bar"><span class="ttl">Needs your attention</span></div><div class="empty" style="padding:18px"><i class="fa-solid fa-circle-check"></i><p>You are all caught up.</p></div>';
  }
  function updateMoreBadge() { const n = (ap.counts ? ap.counts.needsMe : 0) + (C.unread || 0); document.querySelectorAll('.nav-more-badge').forEach((b) => { b.textContent = n; b.hidden = !n; }); }

  /* ── wiring ───────────────────────────────────────────────────────────────────────────────────── */
  const PAGES = { home: loadHome, students: () => loadStudents(false), staff: loadTeachers, people: loadStaff, approvals: loadApprovals, notices: loadNotices, accountability: loadAccountability, leave: loadLeave, reviews: loadReviews, attendance: loadAttendance };
  function open(name) { const f = PAGES[name]; if (f && !(name === 'home' && loaded.home && false)) f(); }

  function bind() {
    document.addEventListener('input', (e) => { const id = e.target.id; if (id === 'm-stu-search') renderStudents(); else if (id === 'm-tea-search') renderTeachers(); else if (id === 'm-staff-search') renderStaff(); else if (id === 'm-acc-search') renderTrail(); });
    document.addEventListener('change', (e) => { const id = e.target.id; if (id === 'm-stu-class' || id === 'm-stu-status') renderStudents(); else if (id === 'm-tea-subject') renderTeachers(); else if (id === 'm-staff-kind') renderStaff(); else if (id === 'm-acc-office') renderTrail(); else if (id === 'm-nt-audience') noticeAudienceHint(); });
    document.addEventListener('click', (e) => {
      const t = e.target, b = t.closest('button, [data-stu], [data-tea], [data-staff]'); if (!b) return;
      if (b.dataset.stu) return studentDetail(b.dataset.stu);
      if (b.dataset.tea) return teacherDetail(b.dataset.tea);
      if (b.dataset.staff) return staffProfile(b.dataset.staff);
      if (b.dataset.ap) return approvalAction(b);
      if (b.dataset.apprTab) { ap.tab = b.dataset.apprTab; return renderApprovals(); }
      if (b.dataset.nack) return run(b, async () => { await C.request(C.type === 'teacher' ? 'teacherNoticeAck' : 'noticeAck', { id: b.dataset.nack }); C.message('Thank you — acknowledged.'); loadNotices(); });
      if (b.dataset.nseen) return run(b, async () => { await C.request('noticeOpen', { id: b.dataset.nseen }); loadNotices(); });
      const id = b.id;
      if (id === 'm-stu-refresh') return run(b, () => loadStudents(true));
      if (id === 'm-tea-refresh') return loadTeachers();
      if (id === 'm-staff-refresh') return loadStaff();
      if (id === 'm-appr-new') return newApproval();
      if (id === 'm-appr-refresh') return loadApprovals();
      if (id === 'm-nt-send') return sendNotice(b);
      if (id === 'm-notice-refresh') return loadNotices();
      if (id === 'm-acc-refresh') return loadAccountability();
      if (id === 'm-leave-new') return leaveForm(true);
      if (id === 'm-apply-leave') return leaveForm(false);
      if (id === 'm-rev-new') return reviewForm();
    });
  }
  function init() { open('home'); }
  let bound = false;
  document.addEventListener('op:ready', (e) => { C = e.detail; if (!bound) { bound = true; bind(); } Object.keys(loaded).forEach((k) => delete loaded[k]); init(); });
  document.addEventListener('op:page', (e) => { if (C) open(e.detail.name); });
  document.addEventListener('op:signout', () => { C = null; document.querySelectorAll('.modal').forEach((m) => m.remove()); });
})();
