/* My School Intelligence — chat widget. The server decides what each person may see; this file only displays it.
   Modes: public · result · student · teacher · school_admin · office · super_admin */
(function () {
  'use strict';
  if (window.__SC_AI_WIDGET__) return; window.__SC_AI_WIDGET__ = true;

  const cfg = window.SCHOOLCORE_AI_CONFIG || {};
  const endpoint = cfg.endpoint || '/.netlify/functions/ai';
  const mode = cfg.mode || 'public';
  const sessionKey = cfg.sessionKey || 'schoolcore_student_session';
  const ROLE_LABEL = { public: 'School assistant', result: 'Result assistant', student: 'Student assistant', teacher: 'Teacher assistant', school_admin: 'School admin assistant', office: 'Office assistant', super_admin: 'Platform assistant' };
  const FALLBACK_CHIPS = { student: ['Show my latest result', 'What is my attendance?', 'Any school announcements?'], teacher: ['Which classes do I teach?', 'What is on my timetable today?'], school_admin: ['How many students do we have?', 'Any new admission applications?', 'Monitor office coordination'], office: ['What is waiting for me?', 'What are my responsibilities?'], public: ['How do I check my result?', 'How do I verify a certificate?', 'How do I register my school?'], result: ['Summarise my result', 'How can I improve?'], super_admin: ['What can you do?'] };

  /* ── pure helpers (also unit-tested) ── */
  const safeHref = (h) => (typeof h === 'string' && h[0] === '/' && h[1] !== '/' && !/[\s\\<>"']/.test(h)) ? h : null;
  const rawSession = () => localStorage.getItem(sessionKey) || sessionStorage.getItem(sessionKey) || '';
  const schoolId = () => cfg.schoolId || (() => { try { const v = JSON.parse(rawSession()); return (v && v.schoolId) || ''; } catch (_) { return ''; } })();
  const studentToken = () => { try { const v = JSON.parse(rawSession()); return (v && (v.token || v.sessionToken)) || rawSession(); } catch (_) { return rawSession(); } };
  const teacherSession = () => { try { return JSON.parse(localStorage.getItem('kok-teacher-session') || localStorage.getItem('schoolcore_teacher_session') || 'null'); } catch (_) { return null; } };
  const firebaseToken = async () => {
    try {
      if (window.__SC_FIREBASE_AUTH__ && window.__SC_FIREBASE_AUTH__.currentUser) return await window.__SC_FIREBASE_AUTH__.currentUser.getIdToken();
      if (window.firebase && window.firebase.auth) { const u = window.firebase.auth().currentUser; return u ? await u.getIdToken() : ''; }
    } catch (_) { /* no token */ }
    return '';
  };
  async function buildRequest(question, memory) {
    const headers = { 'Content-Type': 'application/json' };
    const payload = { mode, schoolId: schoolId(), verifiedResultId: cfg.verifiedResultId || null, question };
    if (memory) payload.memory = memory;
    if (mode === 'student') payload.sessionToken = studentToken();
    if (mode === 'teacher') { const ts = teacherSession() || {}; payload.teacherId = ts.teacherId || cfg.teacherId || ''; payload.accessKey = ts.accessKey || cfg.accessKey || ''; payload.schoolId = ts.schoolId || schoolId() || ''; }
    if (['teacher', 'school_admin', 'office', 'super_admin'].includes(mode)) { const t = await firebaseToken(); if (t) headers.Authorization = 'Bearer ' + t; }
    return { headers, payload };
  }
  window.__SC_AI_WIDGET_API__ = { safeHref, buildRequest };

  /* ── styles ── */
  const css = `
#scai-fab{position:fixed;right:max(18px,env(safe-area-inset-right));bottom:max(18px,env(safe-area-inset-bottom));z-index:99998;min-width:58px;height:58px;padding:0 18px;border:0;border-radius:19px;background:linear-gradient(135deg,#635bff,#16b8a6);color:#fff;box-shadow:0 12px 34px rgba(20,25,70,.32);font:700 14px/1 inherit;cursor:grab;display:flex;align-items:center;gap:9px;touch-action:none;user-select:none;-webkit-user-select:none;transition:box-shadow .2s}
#scai-fab:hover{box-shadow:0 18px 42px rgba(20,25,70,.38)}#scai-fab:active{cursor:grabbing}#scai-fab .ico{font-size:21px}
#scai-box{position:fixed;inset:0;z-index:99999;width:100vw;height:100dvh;max-width:none;max-height:none;margin:0;padding:0;background:#080d1c;color:#edf2ff;border:0;border-radius:0;box-shadow:none;display:none;flex-direction:column;overflow:hidden;font-family:inherit}
#scai-box.open{display:flex;animation:scai-in .18s ease-out}
@keyframes scai-in{from{opacity:.7;transform:translateY(8px)}to{opacity:1;transform:none}}
.scai-head{height:76px;min-height:76px;display:flex;align-items:center;gap:13px;padding:12px clamp(16px,3vw,34px);background:rgba(13,20,40,.96);border-bottom:1px solid rgba(160,180,230,.13);color:#fff}
.scai-brandmark{width:42px;height:42px;border-radius:15px;display:grid;place-items:center;background:linear-gradient(145deg,#6b63ff,#16b8a6);font-size:21px;box-shadow:0 8px 24px rgba(86,91,255,.25)}
.scai-head .t{flex:1;min-width:0}.scai-head b{display:block;font-size:16px;letter-spacing:.1px}.scai-head small{display:block;color:#98a8c8;font-size:11px;margin-top:4px}
.scai-hbtn{border:1px solid rgba(180,195,230,.16);background:rgba(255,255,255,.06);color:#dce6ff;min-width:40px;height:40px;padding:0 12px;border-radius:12px;cursor:pointer;font-size:17px}.scai-hbtn:hover{background:rgba(255,255,255,.13)}
.scai-content{flex:1;min-height:0;display:flex;max-width:1600px;width:100%;margin:0 auto;padding:20px clamp(12px,3vw,36px);gap:20px}
.scai-msgs{flex:1;min-width:0;overflow-y:auto;padding:8px clamp(4px,2vw,26px) 24px;scroll-behavior:smooth;overscroll-behavior:contain;display:flex;flex-direction:column;gap:12px}
.scai-msg{max-width:min(820px,90%);padding:14px 17px;border-radius:18px;margin:0;line-height:1.65;font-size:14px;white-space:pre-wrap;word-wrap:break-word}
.scai-msg.ai{align-self:flex-start;background:#121c32;border:1px solid rgba(150,175,225,.13);color:#e8efff;border-top-left-radius:6px}.scai-msg.user{align-self:flex-end;background:linear-gradient(135deg,#615cff,#4b76e8);color:#fff;border-top-right-radius:6px}
.scai-tools{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.scai-action-state{display:flex;align-items:center;gap:9px;margin-top:12px;padding:10px 12px;border-radius:12px;background:rgba(93,112,255,.1);border:1px solid rgba(120,140,255,.22);font-size:11px;color:#cbd8ff}.scai-action-state .dot{width:8px;height:8px;border-radius:50%;background:#7e8cff;flex:0 0 8px}.scai-link,.scai-copy,.scai-chip{border:1px solid rgba(155,180,230,.2);background:rgba(255,255,255,.055);color:#cbd8f7;border-radius:10px;padding:7px 11px;font-size:11px;text-decoration:none;cursor:pointer}.scai-link:hover,.scai-copy:hover,.scai-chip:hover{background:rgba(104,112,255,.18);border-color:rgba(125,135,255,.5)}
.scai-chips{display:flex;gap:8px;flex-wrap:wrap;padding:0 8px 8px;max-width:850px}.scai-plan{margin-top:13px;padding:14px;border:1px solid rgba(125,145,220,.24);border-radius:15px;background:rgba(80,100,190,.08)}.scai-plan-task{padding:10px 0;border-bottom:1px solid rgba(160,180,230,.12)}.scai-plan-task:last-child{border:0}.scai-plan-task small,.scai-plan-warning{display:block;color:#9eafd0;font-size:11px;margin-top:5px}.scai-plan-controls{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}.scai-rich{margin-top:13px;padding:14px;border:1px solid rgba(135,157,230,.22);border-radius:16px;background:linear-gradient(145deg,rgba(91,105,210,.12),rgba(17,29,52,.72));width:min(100%,760px)}.scai-rich-head{display:flex;align-items:center;gap:9px;margin-bottom:10px}.scai-rich-icon{width:34px;height:34px;border-radius:11px;background:rgba(112,123,255,.18);display:grid;place-items:center;font-size:17px}.scai-rich-head strong{font-size:13px}.scai-rich-head small{display:block;color:#9eafd0;font-size:10px;margin-top:2px}.scai-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(115px,1fr));gap:8px}.scai-metric{padding:11px;border:1px solid rgba(160,180,230,.13);border-radius:12px;background:rgba(255,255,255,.045)}.scai-metric b{display:block;font-size:21px;letter-spacing:-.5px}.scai-metric span{display:block;color:#9eafd0;font-size:10px;margin-top:3px}.scai-rich-list{display:grid;gap:7px}.scai-rich-row{padding:10px;border:1px solid rgba(160,180,230,.12);border-radius:11px;background:rgba(255,255,255,.035);display:flex;justify-content:space-between;gap:12px;font-size:12px}.scai-rich-row small{display:block;color:#9eafd0;margin-top:3px}.scai-rich-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}.scai-rich-btn{border:1px solid rgba(145,165,245,.32);background:rgba(99,105,255,.17);color:#e7ecff;border-radius:10px;padding:9px 12px;font-size:11px;font-weight:600;cursor:pointer}.scai-rich-btn.primary{background:linear-gradient(135deg,#6962ff,#536fe9);border:0}.scai-rich-btn:disabled{opacity:.55;cursor:default}.scai-preview{margin-top:10px;border:1px solid rgba(160,180,230,.15);border-radius:12px;overflow:hidden}.scai-preview summary{cursor:pointer;padding:11px 12px;background:rgba(255,255,255,.045);font-size:11px;font-weight:700}.scai-preview-body{padding:12px;overflow:auto}.scai-preview table{border-collapse:collapse;width:100%;font-size:11px;min-width:360px}.scai-preview th,.scai-preview td{text-align:left;padding:9px;border-bottom:1px solid rgba(160,180,230,.12)}.scai-preview th{color:#aebde0}.scai-preview pre{white-space:pre-wrap;word-break:break-word;font-size:11px;color:#cbd8f7;margin:0}.scai-rich-note{color:#9eafd0;font-size:10px;line-height:1.5;margin-top:9px}.scai-dots{display:inline-flex;gap:5px;padding:5px}.scai-dots i{width:6px;height:6px;border-radius:50%;background:#8ea0ff;animation:scai-pulse 1s infinite alternate}.scai-dots i:nth-child(2){animation-delay:.2s}.scai-dots i:nth-child(3){animation-delay:.4s}@keyframes scai-pulse{to{opacity:.25;transform:translateY(-3px)}}.scai-msg.err{border-color:rgba(255,100,120,.35)}
.scai-side{width:270px;flex:0 0 270px;align-self:flex-start;background:linear-gradient(160deg,#111d35,#101629);border:1px solid rgba(150,175,225,.13);border-radius:20px;padding:18px;color:#e7edff}.scai-side h3{font-size:13px;margin:0 0 7px}.scai-side p{font-size:11px;line-height:1.6;color:#9eafd0;margin:0 0 16px}.scai-side-card{padding:12px;border-radius:13px;background:rgba(255,255,255,.045);border:1px solid rgba(150,175,225,.1);margin-top:9px}.scai-side-card b{display:block;font-size:12px}.scai-side-card span{display:block;color:#9eafd0;font-size:10px;margin-top:4px;line-height:1.5}
.scai-form{display:flex;gap:10px;align-items:flex-end;padding:13px clamp(12px,3vw,36px) max(13px,env(safe-area-inset-bottom));border-top:1px solid rgba(160,180,230,.13);background:#0b1223}.scai-input{flex:1;min-width:0;max-width:1050px;margin:auto 0;border:1px solid rgba(160,180,230,.2);border-radius:15px;padding:14px 16px;background:#111d34;color:#f2f5ff;outline:none;resize:none;min-height:50px;max-height:130px;font:inherit;font-size:14px}.scai-input:focus{border-color:#7778ff;box-shadow:0 0 0 3px rgba(105,105,255,.12)}.scai-send,.scai-mic{width:50px;height:50px;flex:0 0 50px;border:0;border-radius:15px;background:linear-gradient(135deg,#6962ff,#536fe9);color:#fff;cursor:pointer;font-size:19px}.scai-mic{background:#182540;border:1px solid rgba(160,180,230,.2)}.scai-send:disabled{opacity:.4;cursor:default}.scai-foot{padding:0 16px 9px;text-align:center;color:#7788aa;font-size:10px;background:#0b1223}
@media(max-width:850px){.scai-side{display:none}.scai-content{padding:12px 10px}.scai-msg{max-width:96%}.scai-head{height:66px;min-height:66px}}
.scai-float{display:flex;flex-direction:column;gap:9px;margin-top:14px}.scai-float h4{margin:0;font-size:11px;letter-spacing:.09em;text-transform:uppercase;opacity:.6;font-weight:700}
.scai-fp{display:flex;align-items:center;gap:10px;width:100%;text-align:left;border:1px solid rgba(150,175,225,.2);background:rgba(120,140,255,.07);color:inherit;border-radius:14px;padding:10px 12px;font:inherit;font-size:12.5px;line-height:1.35;cursor:pointer;transition:transform .15s,background .15s,border-color .15s;animation:scai-pop .35s ease both}
.scai-fp:hover{background:rgba(120,140,255,.16);border-color:rgba(150,175,255,.5);transform:translateY(-1px)}.scai-fp .i{font-size:17px;flex:0 0 22px;text-align:center}.scai-fp .b{margin-left:auto;font-size:10px;font-weight:800;padding:2px 7px;border-radius:99px;background:#ef4444;color:#fff}
.scai-fp.pulse{border-color:rgba(251,146,60,.45);background:rgba(251,146,60,.09)}
@keyframes scai-pop{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}
.scai-hint-row{display:flex;gap:8px;flex-wrap:wrap;margin:6px 0 2px}.scai-hint{border:1px dashed rgba(150,175,255,.4);background:transparent;color:inherit;border-radius:99px;padding:6px 12px;font-size:12px;cursor:pointer;opacity:.85}.scai-hint:hover{opacity:1;background:rgba(120,140,255,.12)}
.scai-mic.on{background:#ef4444!important;color:#fff;animation:scai-rec 1s infinite}@keyframes scai-rec{0%,100%{box-shadow:0 0 0 0 rgba(239,68,68,.5)}50%{box-shadow:0 0 0 9px rgba(239,68,68,0)}}
.scai-speak{border:0;background:rgba(255,255,255,.14);color:#fff;width:38px;height:38px;border-radius:12px;cursor:pointer;font-size:15px}.scai-speak.on{background:#16b8a6}
@media(max-width:850px){.scai-float.mobile{display:flex}}
@media(prefers-reduced-motion:reduce){#scai-box.open,.scai-dots i{animation:none}.scai-msgs{scroll-behavior:auto}}
`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  /* ── DOM ── */
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const box = el('div'); box.id = 'scai-box'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', 'TrustRecord Intelligence workspace');
  const head = el('div', 'scai-head'); const brand = el('div', 'scai-brandmark', '✦'); const ttl = el('div', 't'); ttl.append(el('b', '', 'TrustRecord Intelligence'), el('small', '', `${ROLE_LABEL[mode] || 'School assistant'} · Your conversational workspace`));
  const btnNew = el('button', 'scai-hbtn', '＋'); btnNew.type = 'button'; btnNew.title = 'New chat'; btnNew.setAttribute('aria-label', 'Start a new chat');
  const btnExpand = el('button', 'scai-hbtn', '⤢'); btnExpand.type = 'button'; btnExpand.title = 'Open dedicated AI workspace'; btnExpand.setAttribute('aria-label', 'Open dedicated AI workspace');
  btnExpand.onclick = () => { const sid = schoolId(); const target = '/ai-workspace.html' + (sid ? '?school=' + encodeURIComponent(sid) : ''); window.location.href = target; };
  const btnClose = el('button', 'scai-hbtn', '×'); btnClose.type = 'button'; btnClose.title = 'Close workspace'; btnClose.setAttribute('aria-label', 'Close assistant');
  const btnSpeak = el('button', 'scai-speak', '🔊'); btnSpeak.type = 'button'; btnSpeak.title = 'Read answers aloud'; btnSpeak.setAttribute('aria-label', 'Read answers aloud'); btnSpeak.setAttribute('aria-pressed', 'false');
  head.append(brand, ttl, btnNew, btnSpeak, btnExpand, btnClose);
  const content = el('div', 'scai-content');
  const msgs = el('div', 'scai-msgs'); msgs.setAttribute('aria-live', 'polite'); msgs.setAttribute('role', 'log');
  const side = el('aside', 'scai-side');
  side.append(el('h3', '', 'Your AI workspace'), el('p', '', 'Describe what you want in plain language. I will check your access, work with authorized TrustRecord functions, and show the outcome here.'));
  const sideCard1 = el('div', 'scai-side-card'); sideCard1.append(el('b', '', '✦ Ask naturally'), el('span', '', 'No need to search through menus for supported tasks.')); side.appendChild(sideCard1);
  const sideCard2 = el('div', 'scai-side-card'); sideCard2.append(el('b', '', '▣ See the result'), el('span', '', 'Reports, summaries and operation previews appear in this conversation.')); side.appendChild(sideCard2);
  const sideCard3 = el('div', 'scai-side-card'); sideCard3.append(el('b', '', '◈ Protected actions'), el('span', '', 'Sensitive changes require permission checks and a clear confirmation.')); side.appendChild(sideCard3);
  const floatBox = el('div', 'scai-float'); side.appendChild(floatBox);
  content.append(msgs, side);
  const form = el('form', 'scai-form'); const input = el('textarea', 'scai-input'); input.rows = 1; input.maxLength = 1200; input.placeholder = 'Message TrustRecord AI…'; input.setAttribute('aria-label', 'Your message');
  const mic = el('button', 'scai-mic', '♩'); mic.type = 'button'; mic.title = 'Speak your message'; mic.setAttribute('aria-label', 'Speak your message');
  const send = el('button', 'scai-send', '➤'); send.type = 'submit'; send.disabled = true; send.setAttribute('aria-label', 'Send message');
  form.append(input, mic, send);
  const foot = el('div', 'scai-foot', 'TrustRecord AI · Verified school data · Role-based access · Confirmations for sensitive actions');
  box.append(head, content, form, foot);
  const fab = el('button'); fab.id = 'scai-fab'; fab.type = 'button'; fab.setAttribute('aria-label', 'Open My School Intelligence'); fab.append(el('span', 'ico', '✦'), el('span', '', 'Ask'));

  let memory = null, busy = false, welcomed = false, lastQuestion = '', chipsEl = null;

  function scroll() { msgs.scrollTop = msgs.scrollHeight; }
  function clearChips() { if (chipsEl) { chipsEl.remove(); chipsEl = null; } }
  function addUser(text) { clearChips(); const m = el('div', 'scai-msg user', text); msgs.appendChild(m); scroll(); }
  function renderRichUI(parent, ui) {
    if (!ui || typeof ui !== 'object') return;
    const cards = Array.isArray(ui) ? ui : (Array.isArray(ui.cards) ? ui.cards : [ui]);
    cards.slice(0, 14).forEach((spec) => {
      if (!spec || typeof spec !== 'object') return;
      const card = el('section', 'scai-rich');
      const headRow = el('div', 'scai-rich-head');
      headRow.append(el('span', 'scai-rich-icon', String(spec.icon || (spec.type === 'metrics' ? '▦' : spec.type === 'table' ? '▤' : '✦')).slice(0, 3)));
      const titleWrap = el('div'); titleWrap.append(el('strong', '', String(spec.title || 'TrustRecord preview').slice(0, 100)));
      if (spec.subtitle) titleWrap.append(el('small', '', String(spec.subtitle).slice(0, 180)));
      headRow.appendChild(titleWrap); card.appendChild(headRow);
      if (spec.type === 'metrics' && Array.isArray(spec.items)) {
        const grid = el('div', 'scai-metrics');
        spec.items.slice(0, 8).forEach(item => { const metric = el('div', 'scai-metric'); metric.append(el('b', '', String(item.value ?? '—').slice(0, 40)), el('span', '', String(item.label || 'Metric').slice(0, 60))); grid.appendChild(metric); });
        card.appendChild(grid);
      } else if ((spec.type === 'list' || spec.type === 'records') && Array.isArray(spec.items)) {
        const list = el('div', 'scai-rich-list');
        spec.items.slice(0, 20).forEach(item => { const row = el('div', 'scai-rich-row'); const left = el('div'); left.append(el('b', '', String(item.title || item.name || item.label || 'Record').slice(0, 120))); if (item.description || item.subtitle) left.append(el('small', '', String(item.description || item.subtitle).slice(0, 180))); row.append(left); if (item.value != null || item.status) row.append(el('b', '', String(item.value ?? item.status).slice(0, 60))); list.appendChild(row); });
        card.appendChild(list);
      } else if (spec.type === 'table' && Array.isArray(spec.columns) && Array.isArray(spec.rows)) {
        const details = el('details', 'scai-preview'); details.open = spec.expanded === true; details.append(el('summary', '', spec.previewLabel || 'View full preview'));
        const body = el('div', 'scai-preview-body'); const table = el('table'); const thead = el('thead'); const trh = el('tr');
        spec.columns.slice(0, 8).forEach(col => trh.appendChild(el('th', '', String(col).slice(0, 60)))); thead.appendChild(trh); table.appendChild(thead);
        const tbody = el('tbody'); spec.rows.slice(0, 50).forEach(row => { const tr = el('tr'); (Array.isArray(row) ? row : spec.columns.map(c => row && row[c])).slice(0, 8).forEach(value => tr.appendChild(el('td', '', String(value ?? '—').slice(0, 160)))); tbody.appendChild(tr); }); table.appendChild(tbody); body.appendChild(table); details.appendChild(body); card.appendChild(details);
      } else if (spec.type === 'text' || spec.type === 'code') {
        const details = el('details', 'scai-preview'); details.open = spec.expanded === true; details.append(el('summary', '', spec.previewLabel || 'Open preview')); const body = el('div', 'scai-preview-body'); body.append(el('pre', '', String(spec.content || '').slice(0, 12000))); details.appendChild(body); card.appendChild(details);
      }
      if (spec.note) card.append(el('p', 'scai-rich-note', String(spec.note).slice(0, 300)));
      if (Array.isArray(spec.actions)) {
        const actions = el('div', 'scai-rich-actions');
        spec.actions.slice(0, 5).forEach(action => {
          if (!action || typeof action !== 'object') return;
          const b = el('button', 'scai-rich-btn' + (action.primary ? ' primary' : ''), String(action.label || 'Continue').slice(0, 60)); b.type = 'button';
          b.onclick = () => {
            if (action.href) { const href = safeHref(action.href); if (href) window.location.href = href; return; }
            if (typeof action.prompt === 'string' && action.prompt.trim()) ask(action.prompt);
          };
          actions.appendChild(b);
        });
        if (actions.childNodes.length) card.appendChild(actions);
      }
      parent.appendChild(card);
    });
  }

  function addAI(text, opts) {
    opts = opts || {}; clearChips(); if (!opts.error && text) { try { speak(text); } catch (_) { /* optional */ } }
    const m = el('div', 'scai-msg ai' + (opts.error ? ' err' : '')); m.append(el('div', '', text));
    if (!opts.error) renderRichUI(m, opts.ui || opts.cards || opts.preview);
    if (!opts.error && opts.action && opts.intent) {
      const state = el('div', 'scai-action-state'); state.append(el('span', 'dot'));
      const labels = { ACTION_CONFIRMATION_REQUIRED: 'Review required · Nothing has changed yet', ACTION_COMPLETED: 'Operation completed', ACTION_READ: 'Verified information retrieved', ACTION_FORBIDDEN: 'Permission check · Action not allowed', ACTION_CANCELLED: 'Operation cancelled', ACTION_FAILED: 'Operation could not be completed' };
      state.append(el('span', '', labels[opts.intent] || 'TrustRecord action engine response'));
      if (opts.tool) state.append(el('span', '', `· ${String(opts.tool).slice(0, 60)}`));
      m.appendChild(state);
    }
    const tools = el('div', 'scai-tools');
    (opts.links || []).forEach((l) => { const h = safeHref(l && l.href); if (!h) return; const a = el('a', 'scai-link', String(l.label || 'Open').slice(0, 40)); a.href = h; tools.appendChild(a); });
    if (!opts.error && text && text.length > 40) { const c = el('button', 'scai-copy', 'Copy'); c.type = 'button'; c.onclick = async () => { try { await navigator.clipboard.writeText(text); c.textContent = 'Copied'; setTimeout(() => { c.textContent = 'Copy'; }, 1500); } catch (_) { c.textContent = 'Press and hold to copy'; } }; tools.appendChild(c); }
    if (opts.retry) { const r = el('button', 'scai-chip', 'Try again'); r.type = 'button'; r.onclick = () => ask(opts.retry); tools.appendChild(r); }
    if (tools.childNodes.length) m.appendChild(tools);
    if (opts.coordinationPlan && opts.coordinationPlan.status === 'proposed_not_dispatched' && (mode === 'office' || mode === 'school_admin')) {
      const card = el('section', 'scai-plan');
      card.append(el('strong', '', 'Proposed office instructions'));
      (opts.coordinationPlan.tasks || []).slice(0, 6).forEach((task, i) => {
        const row = el('div', 'scai-plan-task');
        row.append(el('b', '', `${i + 1}. ${task.officeLabel || task.officeType}`), el('div', '', task.objective || ''), el('small', '', `Deliverable: ${task.expectedDeliverable || ''} · Priority: ${task.priority || 'normal'}${task.dueDate ? ` · Due: ${task.dueDate}` : ''}`));
        card.appendChild(row);
      });
      card.append(el('p', 'scai-plan-warning', 'Nothing has been sent. Confirming will send these as official instructions through the Office Communication Centre.'));
      const controls = el('div', 'scai-plan-controls');
      const dispatch = el('button', 'scai-chip', 'Confirm & send instructions'); dispatch.type = 'button';
      const cancel = el('button', 'scai-chip', 'Cancel'); cancel.type = 'button';
      cancel.onclick = () => { controls.remove(); card.append(el('small', '', 'Dispatch cancelled. No office was contacted.')); };
      dispatch.onclick = async () => {
        if (dispatch.disabled) return; dispatch.disabled = true; dispatch.textContent = 'Sending…'; cancel.disabled = true;
        try {
          const key = (window.crypto && crypto.randomUUID) ? crypto.randomUUID().replace(/-/g, '') : `coord_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          const { headers, payload } = await buildRequest('', null);
          Object.assign(payload, { action: 'dispatch_coordination', confirm: true, confirmationKey: key, tasks: (opts.coordinationPlan.tasks || []).slice(0, 6) });
          const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) });
          const result = await response.json().catch(() => ({}));
          if (!response.ok || result.success === false) throw new Error(result.error || 'The instructions could not be sent.');
          controls.remove(); card.append(el('strong', '', 'Instructions dispatched'));
          card.append(el('p', '', result.message || 'The approved instructions are now in the receiving offices’ communication inboxes.'));
          (result.messages || []).forEach(x => card.append(el('small', '', `${x.officeLabel || x.officeType}: ${x.messageId}`)));
        } catch (err) { dispatch.disabled = false; dispatch.textContent = 'Retry dispatch'; cancel.disabled = false; card.append(el('p', 'scai-plan-warning', err.message || 'Dispatch failed.')); }
      };
      controls.append(dispatch, cancel); card.appendChild(controls); m.appendChild(card);
    }
    if (opts.coordinationMonitor && mode === 'school_admin') {
      const data = opts.coordinationMonitor;
      const card = el('section', 'scai-plan');
      card.append(el('strong', '', 'Office Coordination Monitor'));
      const st = data.stats || {};
      card.append(el('p', '', `Pending: ${st.pending || 0} · Overdue: ${st.overdue || 0} · Awaiting acknowledgement: ${st.unacknowledged || 0} · Awaiting progress: ${st.awaitingProgress || 0} · Stalled: ${st.stalled || 0}`));
      const rows = (data.items || []).filter(x => !x.terminal).slice(0, 12);
      if (!rows.length) card.append(el('small', '', 'No pending office messages were found in the current monitoring window.'));
      rows.forEach(item => {
        const row = el('div', 'scai-plan-task');
        const title = `${item.subject || 'Office message'} · ${item.toLabel || item.toOffice || 'Office'}`;
        row.append(el('b', '', title));
        const flags = [item.overdue ? 'OVERDUE' : '', item.stalled ? 'STALLED' : '', item.awaitingAcknowledgement ? 'Awaiting acknowledgement' : '', item.awaitingProgress ? 'Awaiting progress' : '', item.dueSoon ? 'Due within 24 hours' : ''].filter(Boolean).join(' · ');
        row.append(el('small', '', `${item.status || 'pending'}${flags ? ` · ${flags}` : ''}${item.dueAt ? ` · Due ${new Date(item.dueAt).toLocaleDateString()}` : ''}`));
        if (!item.overdue && !item.stalled && !item.awaitingAcknowledgement && !item.awaitingProgress) return card.appendChild(row);
        const remind = el('button', 'scai-chip', 'Confirm reminder'); remind.type = 'button';
        remind.onclick = async () => {
          if (remind.disabled) return; remind.disabled = true; remind.textContent = 'Sending…';
          try {
            const { headers, payload } = await buildRequest('', null);
            Object.assign(payload, { action: 'followup_coordination', confirm: true, messageIds: [item.id] });
            const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) });
            const result = await response.json().catch(() => ({}));
            if (!response.ok || result.success === false) throw new Error(result.error || 'The reminder could not be sent.');
            const outcome = (result.results || [])[0];
            remind.textContent = outcome && outcome.sent ? 'Reminder sent' : 'Not sent';
            row.append(el('small', '', outcome && outcome.reason ? outcome.reason : 'The reminder was recorded in School Activity History.'));
          } catch (err) { remind.disabled = false; remind.textContent = 'Retry reminder'; row.append(el('small', '', err.message || 'Reminder failed.')); }
        };
        row.appendChild(remind); card.appendChild(row);
      });
      const activityTitle = el('strong', '', 'Recent School Activity'); card.appendChild(activityTitle);
      (data.recentActivities || []).slice(0, 8).forEach(a => card.append(el('small', '', `${a.action || 'Activity'} · ${a.office || 'School'} · ${a.actorName || 'User'} · ${a.timestamp ? new Date(a.timestamp).toLocaleString() : ''}`)));
      const refresh = el('button', 'scai-chip', 'Refresh monitor'); refresh.type = 'button'; refresh.onclick = () => ask('Monitor office coordination'); card.appendChild(refresh);
      card.append(el('p', 'scai-plan-warning', 'Monitoring is read-only. Reminders are sent only when School Admin explicitly confirms; TrustRecord AI never marks an office task complete.'));
      m.appendChild(card);
    }
    msgs.appendChild(m);
    const chips = (opts.suggestions || []).filter((x) => typeof x === 'string' && x.length < 90).slice(0, 4);
    if (chips.length) { chipsEl = el('div', 'scai-chips'); chips.forEach((q) => { const b = el('button', 'scai-chip', q); b.type = 'button'; b.onclick = () => ask(q); chipsEl.appendChild(b); }); msgs.appendChild(chipsEl); }
    scroll(); return m;
  }
  function typing() { const m = el('div', 'scai-msg ai'); const d = el('span', 'scai-dots'); d.append(el('i'), el('i'), el('i')); d.setAttribute('aria-label', 'Thinking'); m.appendChild(d); msgs.appendChild(m); scroll(); return m; }
  function setBusy(v) { busy = v; send.disabled = v || !input.value.trim(); input.disabled = v; if (!v && box.classList.contains('open')) input.focus(); }

  async function post(question, mem, extra) {
    const { headers, payload } = await buildRequest(question, mem);
    if (extra && typeof extra === 'object') Object.assign(payload, extra);
    const r = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok && j.success !== false, status: r.status, j };
  }
  async function ask(q) {
    q = String(q || '').trim(); if (!q || busy) return;
    lastQuestion = q; addUser(q); input.value = ''; autosize(); setBusy(true);
    const pending = typing();
    try {
      const action = mode === 'school_admin' && /^monitor office coordination$/i.test(q) ? { action: 'monitor_coordination' } : null;
      const { ok, status, j } = await post(q, memory, action);
      pending.remove();
      if (ok) { memory = j.memory || memory; addAI(j.answer || (j.stats && j.items ? 'Here is the latest office coordination status, checked against the school’s existing office messages and activity history.' : 'I could not answer that.'), { links: j.links, suggestions: j.suggestions, coordinationPlan: j.coordinationPlan, coordinationMonitor: j.stats && j.items && j.recentActivities ? j : null, ui: j.ui || j.cards || j.preview || null, intent: j.intent, tool: j.tool, provider: j.provider, action: j.action }); }
      else if (status === 429) addAI(j.error || 'You are asking too quickly. Please wait a moment.', { error: true });
      else if (status === 401) addAI(j.error || 'Please sign in again to use the assistant.', { error: true });
      else addAI(j.error || 'I could not answer that right now.', { error: true, retry: q });
    } catch (_) {
      pending.remove(); addAI('No connection. Check your internet and try again.', { error: true, retry: q });
    } finally { setBusy(false); }
  }

  /* ── Phase 20: floating prompts, live attention feed, spoken replies ── */
  let speakOn = false; try { speakOn = localStorage.getItem('scai_speak') === '1'; } catch (_) { /* optional */ }
  function syncSpeak() { if (speakOn) btnSpeak.classList.add('on'); else btnSpeak.classList.remove('on'); btnSpeak.setAttribute('aria-pressed', String(speakOn)); }
  btnSpeak.onclick = () => { speakOn = !speakOn; try { localStorage.setItem('scai_speak', speakOn ? '1' : '0'); } catch (_) { /* optional */ } if (!speakOn && window.speechSynthesis) window.speechSynthesis.cancel(); syncSpeak(); };
  syncSpeak();
  function speak(text) {
    if (!speakOn || !window.speechSynthesis || !text) return;
    try { window.speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(String(text).replace(/[*_`#]/g, '').slice(0, 600)); u.lang = document.documentElement.lang || 'en-NG'; window.speechSynthesis.speak(u); } catch (_) { /* optional */ }
  }
  function promptButton(p, pulse) {
    const b = el('button', 'scai-fp' + (pulse ? ' pulse' : '')); b.type = 'button';
    b.append(el('span', 'i', p.icon || '✦'), el('span', '', String(p.label || p.prompt).slice(0, 80)));
    if (p.badge) b.append(el('span', 'b', p.badge));
    const prompt = String(p.prompt || p.label || '');
    // Prompts ending with a blank template ("name: ; class: ") are placed in the box for completion instead of being sent.
    b.onclick = () => { if (/[:=]\s*(;|$)/.test(prompt)) { input.value = prompt; autosize(); input.focus(); const i = prompt.indexOf(': ') + 2; try { input.setSelectionRange(i, i); } catch (_) { /* optional */ } } else ask(prompt); };
    return b;
  }
  function renderFloating(prompts, pulsePrompts) {
    floatBox.textContent = '';
    if (pulsePrompts && pulsePrompts.length) { floatBox.append(el('h4', '', 'Needs your attention')); pulsePrompts.slice(0, 4).forEach((p) => floatBox.appendChild(promptButton(p, true))); }
    if (prompts && prompts.length) { floatBox.append(el('h4', '', 'You could ask')); prompts.slice(0, 7).forEach((p) => floatBox.appendChild(promptButton(p, false))); }
  }
  let lastPrompts = [], lastPulse = [];
  function inlineHints(prompts) {
    const row = el('div', 'scai-hint-row');
    (prompts || []).slice(0, 4).forEach((p) => { const h = el('button', 'scai-hint', (p.icon ? p.icon + ' ' : '') + String(p.label).slice(0, 44)); h.type = 'button'; h.onclick = () => (/[:=]\s*(;|$)/.test(p.prompt) ? (input.value = p.prompt, autosize(), input.focus()) : ask(p.prompt)); row.appendChild(h); });
    return row;
  }
  async function refreshPulse() {
    if (!['school_admin', 'office'].includes(mode)) return;
    try { const ck = 'scai_pulse_' + mode; const c = JSON.parse(sessionStorage.getItem(ck) || 'null'); if (c && Date.now() - c.at < 300000) { lastPulse = c.prompts || []; renderFloating(lastPrompts, lastPulse); return; } } catch (_) { /* optional */ }
    try { const { ok, j } = await post('__PULSE__', null); if (ok && Array.isArray(j.prompts)) { lastPulse = j.prompts; renderFloating(lastPrompts, lastPulse); try { sessionStorage.setItem('scai_pulse_' + mode, JSON.stringify({ at: Date.now(), prompts: j.prompts })); } catch (_) { /* optional */ } } } catch (_) { /* optional */ }
  }
  async function welcome() {
    if (welcomed) return; welcomed = true;
    let text = '', chips = FALLBACK_CHIPS[mode] || [];
    try { const { ok, j } = await post('__WELCOME__', null); if (ok && j.answer) { text = j.answer; chips = j.suggestions && j.suggestions.length ? j.suggestions : chips; if (Array.isArray(j.prompts)) lastPrompts = j.prompts; } } catch (_) { /* use fallback */ }
    addAI(text || 'Welcome! Ask me a question and I will help.', { suggestions: chips });
    renderFloating(lastPrompts, lastPulse);
    if (lastPrompts.length) { const last = msgs.lastElementChild; if (last) last.appendChild(inlineHints(lastPrompts)); }
    refreshPulse();
  }
  function reset() { msgs.textContent = ''; memory = null; welcomed = false; chipsEl = null; welcome(); }

  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(96, input.scrollHeight) + 'px'; send.disabled = busy || !input.value.trim(); }
  function open() { box.classList.add('open'); fab.setAttribute('aria-expanded', 'true'); document.body.style.overflow='hidden'; welcome(); setTimeout(() => input.focus(), 50); }
  function close() { if (cfg.standalone) { window.location.href = cfg.closeHref || '/school-admin.html'; return; } box.classList.remove('open'); fab.setAttribute('aria-expanded', 'false'); document.body.style.overflow=''; fab.focus(); }
  let fabIdleTimer = null, fabDrag = null, suppressFabClick = false;
  const fabPosKey = 'schoolcore_ai_fab_position_v1';
  function wakeFab(){ fab.classList.add('scai-awake'); clearTimeout(fabIdleTimer); fabIdleTimer=setTimeout(()=>fab.classList.remove('scai-awake'),3000); }
  function restoreFabPosition(){
    try{ const p=JSON.parse(localStorage.getItem(fabPosKey)||'null'); if(p&&Number.isFinite(p.x)&&Number.isFinite(p.y)){ fab.style.left=Math.max(0,Math.min(innerWidth-fab.offsetWidth,p.x))+'px'; fab.style.top=Math.max(0,Math.min(innerHeight-fab.offsetHeight,p.y))+'px'; fab.style.right='auto'; fab.style.bottom='auto'; } }catch(_){}
  }
  fab.onclick = () => { if(suppressFabClick){suppressFabClick=false;return;} wakeFab(); (box.classList.contains('open') ? close() : open()); };
  fab.addEventListener('pointerdown',e=>{
    if(e.button!==undefined&&e.button!==0)return;
    wakeFab(); const r=fab.getBoundingClientRect();
    fabDrag={id:e.pointerId,startX:e.clientX,startY:e.clientY,left:r.left,top:r.top,moved:false};
    try{fab.setPointerCapture(e.pointerId);}catch(_){}
  });
  fab.addEventListener('pointermove',e=>{
    if(!fabDrag||fabDrag.id!==e.pointerId)return;
    if (e.cancelable) e.preventDefault();
    const dx=e.clientX-fabDrag.startX,dy=e.clientY-fabDrag.startY;
    if(Math.abs(dx)+Math.abs(dy)>7)fabDrag.moved=true;
    if(!fabDrag.moved)return;
    const x=Math.max(8,Math.min(innerWidth-fab.offsetWidth-8,fabDrag.left+dx));
    const y=Math.max(8,Math.min(innerHeight-fab.offsetHeight-8,fabDrag.top+dy));
    fab.style.left=x+'px';fab.style.top=y+'px';fab.style.right='auto';fab.style.bottom='auto';
  });
  function endFabDrag(e){if(!fabDrag|| (e&&fabDrag.id!==e.pointerId))return;const moved=fabDrag.moved;if(moved){suppressFabClick=true;try{localStorage.setItem(fabPosKey,JSON.stringify({x:fab.getBoundingClientRect().left,y:fab.getBoundingClientRect().top}));}catch(_){}setTimeout(()=>{suppressFabClick=false;},250);}fabDrag=null;wakeFab();}
  fab.addEventListener('pointerup',endFabDrag);fab.addEventListener('pointercancel',endFabDrag);
  fab.addEventListener('pointerenter',wakeFab);fab.addEventListener('focus',wakeFab);fab.addEventListener('touchstart',wakeFab,{passive:true});
  window.addEventListener('resize',()=>{if(fab.style.left){const r=fab.getBoundingClientRect();fab.style.left=Math.max(8,Math.min(innerWidth-fab.offsetWidth-8,r.left))+'px';fab.style.top=Math.max(8,Math.min(innerHeight-fab.offsetHeight-8,r.top))+'px';}});
  let recognition = null;
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SpeechRecognition) {
    try { recognition = new SpeechRecognition(); recognition.lang = document.documentElement.lang || 'en-NG'; recognition.interimResults = false; recognition.maxAlternatives = 1;
      recognition.onresult = (event) => { const spoken = event.results && event.results[0] && event.results[0][0] && event.results[0][0].transcript; if (spoken) { input.value = `${input.value}${input.value ? ' ' : ''}${spoken}`; autosize(); input.focus(); if (!busy && input.value.trim()) ask(input.value.trim()); } };
      recognition.onerror = () => { mic.textContent = '♩'; mic.title = 'Speech input unavailable'; };
      recognition.onend = () => { mic.textContent = '♩'; mic.disabled = false; mic.classList.remove('on'); mic.title = 'Speak your message'; };
      mic.onclick = () => { try { mic.disabled = true; mic.classList.add('on'); mic.textContent = '●'; mic.title = 'Listening…'; recognition.start(); } catch (_) { mic.disabled = false; mic.textContent = '♩'; } };
    } catch (_) { mic.disabled = true; mic.title = 'Speech input is not available in this browser'; }
  } else { mic.disabled = true; mic.title = 'Speech input is not supported in this browser'; mic.style.opacity = '.4'; }
  btnClose.onclick = close; btnNew.onclick = reset;
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(input.value); } });
  form.addEventListener('submit', (e) => { e.preventDefault(); ask(input.value); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  /* ── mount only where the server says the assistant is available ── */
  async function widgetAllowed() { try { const { ok, j } = await post('__WIDGET_STATUS__', null); return ok && j.widgetEnabled !== false; } catch (_) { return false; } }
  let mounted = false;
  async function mount() { if (mounted) return; if (!(await widgetAllowed())) return; mounted = true; document.body.appendChild(box); if (cfg.standalone) { box.classList.add('open'); document.body.style.overflow='hidden'; welcome(); setTimeout(() => input.focus(), 80); } else { document.body.appendChild(fab); restoreFabPosition(); wakeFab(); } }
  window.__SC_AI_UNMOUNT__ = () => { mounted = false; welcomed = false; memory = null; msgs.textContent = ''; box.classList.remove('open'); document.body.style.overflow=''; box.remove(); fab.remove(); };
  mount(); window.addEventListener('schoolcore-ai-session-ready', mount);

  /* Optional WebMCP integration: exposes the existing authenticated AI
     request pipeline to compatible browser agents; no parallel action engine. */
  (function loadTrustRecordWebMCP() {
    if (window.__TRUSTRECORD_WEBMCP_LOADER__) return;
    window.__TRUSTRECORD_WEBMCP_LOADER__ = true;
    const script = document.createElement('script');
    script.src = '/js/webmcp-bridge.js';
    script.async = true;
    script.onerror = () => {
      window.__TRUSTRECORD_WEBMCP__ = { status: 'bridge-load-failed', tools: [] };
    };
    document.head.appendChild(script);
  })();
})();
