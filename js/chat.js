/**
 * My School Community Chat — public channels + private (logged-in)
 * Backend: /.netlify/functions/community
 */
(function () {
  const API = '/.netlify/functions/community';
  let identity = { role: 'guest', name: 'Guest', canPrivateChat: false, chatId: null };
  let channelId = 'general';
  let privatePeer = null; // { otherUserId, displayName }
  let pollTimer = null;

  function studentToken() {
    try {
      const raw = localStorage.getItem('sc_student_session') || localStorage.getItem('sc_student') || '';
      const s = raw ? JSON.parse(raw) : null;
      return s?.token || s?.sessionToken || '';
    } catch (_) { return ''; }
  }
  function partnerToken() {
    try {
      const s = JSON.parse(localStorage.getItem('sc_partner_session') || 'null');
      return s?.token || s?.sessionToken || '';
    } catch (_) { return ''; }
  }
  async function idToken() {
    try {
      if (window.__SC_FIREBASE_AUTH__?.currentUser) {
        return await window.__SC_FIREBASE_AUTH__.currentUser.getIdToken();
      }
    } catch (_) {}
    return '';
  }

  async function call(type, data = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const token = await idToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const body = {
      type,
      ...data,
      studentSessionToken: studentToken() || undefined,
      partnerSessionToken: partnerToken() || undefined,
      guestName: identity.role === 'guest' ? (localStorage.getItem('sc_guest_name') || 'Guest') : undefined
    };
    const res = await fetch(API, { method: 'POST', headers, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      throw new Error(json.error || json.message || 'Request failed');
    }
    return json;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  async function refreshIdentity() {
    try {
      const r = await call('whoami');
      identity = r.identity || identity;
    } catch (_) {}
    return identity;
  }

  function renderShell(root) {
    root.innerHTML = `
      <div class="chat-app">
        <div class="chat-tabs">
          <button type="button" class="chat-tab active" data-mode="public">General</button>
          <button type="button" class="chat-tab" data-mode="private">Private</button>
        </div>
        <div class="chat-subtabs" id="chat-channels"></div>
        <div class="chat-identity" id="chat-identity"></div>
        <div class="chat-messages" id="chat-messages"></div>
        <div class="chat-compose" id="chat-compose">
          <input class="input chat-input" id="chat-input" placeholder="Write a message…" maxlength="1000" />
          <button type="button" class="btn btn-primary btn-sm" id="chat-send">Send</button>
        </div>
        <div class="chat-private-panel hidden" id="chat-private-panel">
          <div class="chat-private-list" id="chat-private-list"></div>
          <div class="chat-add-peer">
            <input class="input" id="peer-school" placeholder="School ID" />
            <input class="input" id="peer-student" placeholder="Student ID" />
            <button type="button" class="btn btn-primary btn-sm" id="peer-add">Start chat</button>
          </div>
        </div>
      </div>`;

    root.querySelectorAll('.chat-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        root.querySelectorAll('.chat-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        const mode = tab.dataset.mode;
        if (mode === 'public') {
          root.querySelector('#chat-private-panel').classList.add('hidden');
          root.querySelector('#chat-channels').classList.remove('hidden');
          root.querySelector('#chat-compose').classList.remove('hidden');
          root.querySelector('#chat-messages').classList.remove('hidden');
          privatePeer = null;
          loadPublic();
        } else {
          root.querySelector('#chat-channels').classList.add('hidden');
          if (!identity.canPrivateChat) {
            root.querySelector('#chat-messages').innerHTML =
              `<div class="chat-empty">Sign in as a student or teacher to use private chat.</div>`;
            root.querySelector('#chat-compose').classList.add('hidden');
            root.querySelector('#chat-private-panel').classList.remove('hidden');
            root.querySelector('#chat-private-list').innerHTML = '';
          } else {
            root.querySelector('#chat-private-panel').classList.remove('hidden');
            loadPrivateList();
          }
        }
      });
    });

    root.querySelector('#chat-send')?.addEventListener('click', sendCurrent);
    root.querySelector('#chat-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendCurrent(); }
    });
    root.querySelector('#peer-add')?.addEventListener('click', addPeer);
  }

  function updateIdentityBar(root) {
    const el = root.querySelector('#chat-identity');
    if (!el) return;
    const label = identity.role === 'guest'
      ? `Chatting as Guest · <button type="button" id="set-guest-name" class="linkish">set name</button>`
      : `Chatting as <strong>${escapeHtml(identity.name)}</strong> (${escapeHtml(identity.role)})`;
    el.innerHTML = label;
    el.querySelector('#set-guest-name')?.addEventListener('click', async () => {
      const n = await SCDialog.prompt('Display name for chat', localStorage.getItem('sc_guest_name') || 'Guest', 'Chat display name');
      if (n) { localStorage.setItem('sc_guest_name', n.trim().slice(0, 40)); refreshIdentity().then(() => updateIdentityBar(root)); }
    });
  }

  async function loadChannels(root) {
    const box = root.querySelector('#chat-channels');
    try {
      const r = await call('getChannels');
      const channels = r.channels || [];
      box.innerHTML = channels.map(c =>
        `<button type="button" class="chat-channel ${c.id === channelId ? 'active' : ''}" data-ch="${c.id}">${escapeHtml(c.name)}${c.readOnly ? ' 🔒' : ''}</button>`
      ).join('');
      box.querySelectorAll('.chat-channel').forEach(btn => {
        btn.addEventListener('click', () => {
          channelId = btn.dataset.ch;
          privatePeer = null;
          box.querySelectorAll('.chat-channel').forEach(b => b.classList.toggle('active', b === btn));
          loadPublic();
        });
      });
    } catch (e) {
      box.innerHTML = `<span class="text-secondary text-sm">${escapeHtml(e.message)}</span>`;
    }
  }

  async function loadPublic() {
    const box = document.getElementById('chat-messages');
    if (!box) return;
    box.innerHTML = '<div class="chat-empty">Loading…</div>';
    try {
      const r = await call('getPublicMessages', { channelId, limit: 80 });
      const msgs = r.messages || [];
      if (!msgs.length) {
        box.innerHTML = '<div class="chat-empty">No messages yet. Say hello 👋</div>';
        return;
      }
      box.innerHTML = msgs.map(m => {
        const mine = identity.chatId && m.senderKey === identity.chatId;
        return `<div class="chat-bubble ${mine ? 'mine' : ''} ${m.official || m.senderType === 'superadmin' ? 'official' : ''}">
          <div class="chat-meta"><span class="chat-name">${escapeHtml(m.senderName || m.senderType)}</span>
          <span class="chat-role">${escapeHtml(m.senderType || '')}</span>
          <span class="chat-time">${fmtTime(m.timestamp)}</span></div>
          <div class="chat-text">${escapeHtml(m.text)}</div>
        </div>`;
      }).join('');
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      box.innerHTML = `<div class="chat-empty">${escapeHtml(e.message)}</div>`;
    }
  }

  async function loadPrivateList() {
    const list = document.getElementById('chat-private-list');
    const msgs = document.getElementById('chat-messages');
    if (!list) return;
    try {
      const r = await call('getPrivateChatList');
      const chats = r.chats || {};
      const keys = Object.keys(chats);
      if (!keys.length) {
        list.innerHTML = '<div class="chat-empty" style="padding:12px">No private chats yet. Add a student ID below.</div>';
        msgs.innerHTML = '<div class="chat-empty">Select or start a private chat</div>';
        return;
      }
      list.innerHTML = keys.map(k => {
        const c = chats[k];
        return `<button type="button" class="chat-peer" data-id="${escapeHtml(k)}">
          <div class="chat-peer-name">${escapeHtml(k)}</div>
          <div class="chat-peer-last">${escapeHtml(c.lastMessage || '')}</div>
        </button>`;
      }).join('');
      list.querySelectorAll('.chat-peer').forEach(btn => {
        btn.addEventListener('click', () => {
          privatePeer = { otherUserId: btn.dataset.id, displayName: btn.dataset.id };
          document.getElementById('chat-compose').classList.remove('hidden');
          loadPrivateMessages();
        });
      });
    } catch (e) {
      list.innerHTML = `<div class="chat-empty">${escapeHtml(e.message)}</div>`;
    }
  }

  async function loadPrivateMessages() {
    const box = document.getElementById('chat-messages');
    if (!box || !privatePeer) return;
    box.innerHTML = '<div class="chat-empty">Loading…</div>';
    try {
      const r = await call('getPrivateMessages', { otherUserId: privatePeer.otherUserId, limit: 80 });
      const msgs = r.messages || [];
      if (!msgs.length) {
        box.innerHTML = '<div class="chat-empty">No messages yet. Start the conversation.</div>';
        return;
      }
      box.innerHTML = msgs.map(m => {
        const mine = m.senderId === identity.chatId;
        return `<div class="chat-bubble ${mine ? 'mine' : ''}">
          <div class="chat-meta"><span class="chat-name">${escapeHtml(m.senderName || '')}</span>
          <span class="chat-time">${fmtTime(m.timestamp)}</span></div>
          <div class="chat-text">${escapeHtml(m.text)}</div>
        </div>`;
      }).join('');
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      box.innerHTML = `<div class="chat-empty">${escapeHtml(e.message)}</div>`;
    }
  }

  async function sendCurrent() {
    const input = document.getElementById('chat-input');
    const text = (input?.value || '').trim();
    if (!text) return;
    const btn = document.getElementById('chat-send');
    btn.disabled = true;
    try {
      if (privatePeer) {
        await call('sendPrivateMessage', { otherUserId: privatePeer.otherUserId, text });
        input.value = '';
        await loadPrivateMessages();
      } else {
        await call('postPublicMessage', { channelId, text });
        input.value = '';
        await loadPublic();
      }
    } catch (e) {
      SCDialog.alert(e.message || 'Failed to send', 'Chat error');
    }
    btn.disabled = false;
  }

  async function addPeer() {
    const schoolId = document.getElementById('peer-school')?.value.trim();
    const studentId = document.getElementById('peer-student')?.value.trim();
    if (!studentId) { SCDialog.alert('Enter student ID', 'Student lookup'); return; }
    try {
      const r = await call('findStudentForChat', { schoolId, studentId });
      privatePeer = { otherUserId: r.otherUserId, displayName: r.displayName };
      document.getElementById('chat-compose').classList.remove('hidden');
      document.getElementById('chat-messages').classList.remove('hidden');
      await loadPrivateMessages();
      await loadPrivateList();
    } catch (e) {
      SCDialog.alert(e.message || 'Student not found', 'Student lookup');
    }
  }

  async function mount(root) {
    if (!root) return;
    renderShell(root);
    await refreshIdentity();
    updateIdentityBar(root);
    await loadChannels(root);
    await loadPublic();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (document.hidden) return;
      if (privatePeer) loadPrivateMessages();
      else loadPublic();
    }, 600000); // 10 minutes
  }

  function unmount() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  window.SchoolCoreChat = { mount, unmount, refreshIdentity };
})();
