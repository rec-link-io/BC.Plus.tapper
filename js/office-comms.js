// Phase 6 — Office Communications panel (instructions ↓, reports ↑, approval requests).
// Shared by every office portal and the Bursar page. All permissions are enforced by the server
// (functions/services/officeComms.js); this file only renders what the server allows.

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KIND = { instruction: 'Instruction', report: 'Report', request: 'Approval request' };
const STATUS = { sent: 'Sent', seen: 'Seen', acknowledged: 'Acknowledged', acknowledged_final: 'Acknowledged', completed: 'Completed', approved: 'Approved', rejected: 'Rejected', returned: 'Returned', withdrawn: 'Withdrawn' };
const ACTION_LABEL = { acknowledge: 'Acknowledge', complete: 'Mark completed', approve: 'Approve', reject: 'Reject', return: 'Return for correction', withdraw: 'Withdraw' };
const fmt = (t) => (t ? new Date(t).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const fmtDay = (t) => (t ? new Date(t).toLocaleDateString('en-NG', { dateStyle: 'medium' }) : '');

function injectStyle() {
  if (document.getElementById('oc-style')) return;
  const st = document.createElement('style'); st.id = 'oc-style';
  // Colours come from the host page's theme variables (office portals + bursar); fallbacks keep it readable anywhere.
  st.textContent = `
  .oc-wrap{background:var(--bg3,#fff);border:1px solid var(--border,#e2e8f0);border-radius:var(--radius2,16px);padding:16px;margin-bottom:14px;color:var(--text,#182638)}
  .oc-head{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
  .oc-wrap h2{margin:0;font-size:16px;font-family:'Syne',sans-serif}.oc-muted{color:var(--text2,#68788c);font-size:12px}
  .oc-tabs{display:flex;gap:8px;margin:14px 0;flex-wrap:wrap}
  .oc-tab,.oc-btn{border:1px solid var(--border2,#d5deeb);border-radius:var(--radius,9px);padding:9px 14px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;background:var(--bg4,#e9eff9);color:var(--text,#1d3557)}
  .oc-tab.on,.oc-btn.pri{background:var(--P,#2459c4);border-color:var(--P,#2459c4);color:#fff}.oc-btn.ok{background:var(--sdim,#e3f6ec);border-color:rgba(34,197,94,.35);color:var(--success,#16794a)}.oc-btn.bad{background:var(--ddim,#fde8e8);border-color:rgba(239,68,68,.35);color:var(--danger,#b42323)}.oc-btn:disabled{opacity:.55}
  .oc-badge{display:inline-block;min-width:20px;padding:1px 7px;margin-left:6px;border-radius:99px;background:var(--danger,#d93a3a);color:#fff;font-size:11px;font-weight:800;text-align:center}
  .oc-row{display:block;width:100%;text-align:left;background:var(--bg4,#fff);border:1px solid var(--border,#e2e8f0);border-radius:var(--radius2,12px);padding:12px;margin-bottom:8px;cursor:pointer;font:inherit;color:inherit}
  .oc-row:hover{border-color:var(--P,#2459c4)}.oc-row.unread{border-left:4px solid var(--P,#2459c4);background:var(--Pglow,#f5f8ff)}
  .oc-chip{display:inline-block;padding:2px 8px;border-radius:99px;font-size:10px;font-weight:700;background:var(--bg5,#eef2f7);color:var(--text2,#38506b);margin-right:5px}
  .oc-chip.urgent,.oc-chip.late{background:var(--ddim,#fde8e8);color:var(--danger,#a21d1d)}.oc-chip.high{background:var(--wdim,#fff3df);color:var(--warning,#8a5200)}.oc-chip.done{background:var(--sdim,#e3f6ec);color:var(--success,#17603b)}
  .oc-body{white-space:pre-wrap;background:var(--bg4,#f7f9fc);border-radius:var(--radius,10px);padding:12px;margin:10px 0;word-break:break-word}
  .oc-thread{border-left:3px solid var(--border2,#e2e8f0);margin:10px 0;padding-left:12px}.oc-thread div{margin-bottom:8px;font-size:12px}
  .oc-wrap label{display:block;font-weight:700;margin:12px 0 6px;font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--text2,#68788c)}
  .oc-wrap input,.oc-wrap select,.oc-wrap textarea{width:100%;padding:11px;border:1px solid var(--border2,#cbd5e1);border-radius:var(--radius,9px);font:inherit;font-size:13px;background:var(--bg4,#fff);color:var(--text,inherit)}
  .oc-note{padding:9px 11px;border-radius:var(--radius,8px);margin-top:10px;background:var(--sdim,#eaf8f0);color:var(--success,#17603b);font-size:12px}.oc-note.err{background:var(--ddim,#fff0f0);color:var(--danger,#a21d1d)}
  .oc-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}`;
  document.head.appendChild(st);
}

export function initOfficeComms({ request, mount, officeType, onUnread }) {
  if (!mount || mount.querySelector('#office-comms')) return;
  injectStyle();
  const root = document.createElement('section'); root.className = 'oc-wrap'; root.id = 'office-comms';
  root.innerHTML = `<div class="oc-head"><div><h2>Office Communications <span class="oc-badge" id="oc-badge" hidden>0</span></h2>
    <div class="oc-muted">Instructions, reports and approval requests between school offices.</div></div>
    <button class="oc-btn" id="oc-refresh" type="button">Refresh</button></div>
    <div class="oc-tabs"><button class="oc-tab on" data-tab="inbox" type="button">Inbox</button><button class="oc-tab" data-tab="outbox" type="button">Sent</button><button class="oc-tab" data-tab="new" type="button">+ New message</button></div>
    <div id="oc-msg"></div><div id="oc-list"></div><div id="oc-detail"></div><div id="oc-form" hidden></div>`;
  mount.appendChild(root);
  const $ = (id) => root.querySelector('#' + id);
  let tab = 'inbox', opts = null;

  const note = (text, err) => { $('oc-msg').innerHTML = text ? `<div class="oc-note${err ? ' err' : ''}">${esc(text)}</div>` : ''; };
  const setBadge = (n) => { const b = $('oc-badge'); b.textContent = n; b.hidden = !n; if (typeof onUnread === 'function') onUnread(n); };

  function rowHtml(m) {
    const other = m.direction === 'incoming' ? `From ${esc(m.fromLabel)}` : `To ${esc(m.toLabel)}`;
    const unread = m.direction === 'incoming' && m.status === 'sent';
    return `<button type="button" class="oc-row${unread ? ' unread' : ''}" data-id="${esc(m.id)}">
      <div><strong>${esc(m.subject)}</strong></div>
      <div style="margin:6px 0 4px"><span class="oc-chip">${esc(KIND[m.kind] || m.kind)}</span>${m.priority !== 'normal' ? `<span class="oc-chip ${esc(m.priority)}">${esc(m.priority.toUpperCase())}</span>` : ''}<span class="oc-chip ${m.terminal ? 'done' : ''}">${esc(STATUS[m.status] || m.status)}</span>${m.overdue ? '<span class="oc-chip late">OVERDUE</span>' : ''}${m.remindCount ? '<span class="oc-chip high">Reminder sent</span>' : ''}</div>
      <div class="oc-muted">${other} · ${esc(fmt(m.createdAt))}${m.dueAt ? ` · Due ${esc(fmtDay(m.dueAt))}` : ''}</div></button>`;
  }

  async function loadList(which) {
    $('oc-detail').innerHTML = ''; $('oc-form').hidden = true; $('oc-list').hidden = false;
    $('oc-list').innerHTML = '<div class="oc-muted">Loading…</div>';
    try {
      const r = await request(which === 'inbox' ? 'officeCommsInbox' : 'officeCommsOutbox', {});
      if (which === 'inbox') setBadge(r.unread || 0);
      const list = r.messages || [];
      $('oc-list').innerHTML = list.length ? list.map(rowHtml).join('') : `<div class="oc-muted">${which === 'inbox' ? 'Nothing in your inbox yet.' : 'You have not sent any messages yet.'}</div>`;
      $('oc-list').querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => openMsg(b.dataset.id)));
    } catch (e) { $('oc-list').innerHTML = ''; note(e.message, true); }
  }

  async function openMsg(id) {
    note('');
    try {
      const r = await request('officeCommsOpen', { id });
      const m = r.message;
      $('oc-list').hidden = true; $('oc-form').hidden = true;
      const thread = (r.thread || []).map((t) => `<div><strong>${esc(t.by)}</strong> <span class="oc-muted">· ${esc(fmt(t.at))}</span><br>${t.type === 'status' ? `<em>${esc(STATUS[t.status] || t.action)}</em>${t.note ? ' — ' + esc(t.note) : ''}` : esc(t.body)}</div>`).join('');
      const needNote = (r.actions || []).some((a) => a.noteRequired);
      $('oc-detail').innerHTML = `<button class="oc-btn" id="oc-back" type="button">← Back</button>
        <h3 style="margin:14px 0 6px">${esc(m.subject)}</h3>
        <div><span class="oc-chip">${esc(KIND[m.kind])}</span>${m.priority !== 'normal' ? `<span class="oc-chip ${esc(m.priority)}">${esc(m.priority.toUpperCase())}</span>` : ''}<span class="oc-chip ${m.terminal ? 'done' : ''}">${esc(STATUS[m.status] || m.status)}</span>${m.overdue ? '<span class="oc-chip late">OVERDUE</span>' : ''}</div>
        <div class="oc-muted" style="margin-top:6px">From ${esc(m.fromLabel)} (${esc(m.fromName)}) → ${esc(m.toLabel)} · ${esc(fmt(m.createdAt))}${m.dueAt ? ` · Due ${esc(fmtDay(m.dueAt))}` : ''}</div>
        <div class="oc-body">${esc(m.body)}</div>
        ${m.resolvedAt ? `<div class="oc-note">${esc(STATUS[m.status] || m.status)} by ${esc(m.resolvedBy)} on ${esc(fmt(m.resolvedAt))}${m.resolutionNote ? ' — ' + esc(m.resolutionNote) : ''}</div>` : ''}
        ${thread ? `<div class="oc-thread">${thread}</div>` : ''}
        ${(r.actions || []).length ? `<label for="oc-act-note">${needNote ? 'Note (required for reject / return)' : 'Note (optional)'}</label><textarea id="oc-act-note" rows="2" maxlength="1000"></textarea>
          <div class="oc-actions">${r.actions.map((a) => `<button class="oc-btn ${a.action === 'approve' || a.action === 'complete' || a.action === 'acknowledge' ? 'ok' : a.action === 'reject' || a.action === 'return' ? 'bad' : ''}" data-act="${esc(a.action)}" type="button">${esc(ACTION_LABEL[a.action] || a.action)}</button>`).join('')}</div>` : ''}
        ${r.canReply ? `<label for="oc-reply">Reply</label><textarea id="oc-reply" rows="2" maxlength="2000" placeholder="Write a reply…"></textarea><div class="oc-actions"><button class="oc-btn pri" id="oc-send-reply" type="button">Send reply</button></div>` : ''}`;
      $('oc-back').addEventListener('click', () => loadList(tab === 'new' ? 'inbox' : tab));
      $('oc-detail').querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
        b.disabled = true;
        try { await request('officeCommsAct', { id, action: b.dataset.act, note: ($('oc-act-note')?.value || '').trim() }); note('Done.'); await openMsg(id); }
        catch (e) { note(e.message, true); b.disabled = false; }
      }));
      $('oc-send-reply')?.addEventListener('click', async (ev) => {
        const body = $('oc-reply').value.trim(); if (!body) return;
        ev.target.disabled = true;
        try { await request('officeCommsReply', { id, body }); note('Reply sent.'); await openMsg(id); }
        catch (e) { note(e.message, true); ev.target.disabled = false; }
      });
      if (m.direction === 'incoming') refreshBadge();
    } catch (e) { note(e.message, true); }
  }

  async function showForm() {
    $('oc-list').hidden = true; $('oc-detail').innerHTML = ''; $('oc-form').hidden = false; note('');
    try { if (!opts) opts = await request('officeCommsOptions', {}); } catch (e) { note(e.message, true); return; }
    const kinds = Object.keys(opts.kinds || {}).filter((k) => (opts.kinds[k] || []).length);
    if (!kinds.length) { $('oc-form').innerHTML = '<div class="oc-muted">Your office does not send messages. You can still receive and respond to them in your inbox.</div>'; return; }
    $('oc-form').innerHTML = `<label>What are you sending?</label><select id="oc-kind">${kinds.map((k) => `<option value="${k}">${esc(KIND[k])}</option>`).join('')}</select>
      <label>To</label><select id="oc-to"></select>
      <label>Subject</label><input id="oc-subject" maxlength="140" placeholder="Short, clear subject">
      <label>Message</label><textarea id="oc-body" rows="5" maxlength="4000" placeholder="Write your message…"></textarea>
      <label>Priority</label><select id="oc-priority"><option value="normal">Normal</option><option value="high">High</option><option value="urgent">Urgent</option></select>
      <label>Due date (optional)</label><input id="oc-due" type="date">
      <div class="oc-actions"><button class="oc-btn pri" id="oc-send" type="button">Send</button></div>`;
    const fillTo = () => { $('oc-to').innerHTML = (opts.kinds[$('oc-kind').value] || []).map((o) => `<option value="${esc(o.office)}">${esc(o.label)}</option>`).join(''); };
    $('oc-kind').addEventListener('change', fillTo); fillTo();
    $('oc-send').addEventListener('click', async (ev) => {
      ev.target.disabled = true;
      try {
        await request('officeCommsSend', { kind: $('oc-kind').value, toOffice: $('oc-to').value, subject: $('oc-subject').value.trim(), body: $('oc-body').value.trim(), priority: $('oc-priority').value, dueDate: $('oc-due').value || '' });
        note('Message sent.'); tab = 'outbox'; setTabs(); await loadList('outbox');
      } catch (e) { note(e.message, true); ev.target.disabled = false; }
    });
  }

  function setTabs() { root.querySelectorAll('.oc-tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab)); }
  async function refreshBadge() { try { const r = await request('officeCommsInbox', {}); setBadge(r.unread || 0); } catch (_) { /* badge is best-effort */ } }
  root.querySelectorAll('.oc-tab').forEach((b) => b.addEventListener('click', () => { tab = b.dataset.tab; setTabs(); note(''); tab === 'new' ? showForm() : loadList(tab); }));
  $('oc-refresh').addEventListener('click', () => { note(''); tab === 'new' ? showForm() : loadList(tab); });

  loadList('inbox');
  const timer = setInterval(() => { if (!root.isConnected) { clearInterval(timer); return; } if (document.visibilityState === 'visible') refreshBadge(); }, 60000);
}
