/**
 * Official academic verification hub (verify-result.html)
 *  • Single verification — FREE. Result ID or Certificate ID. No PIN, no payment.
 *  • Bulk verification — paid per record through Payment Core.
 * All checks, prices and payment confirmation happen on the backend.
 */
(function () {
  'use strict';
  var SINGLE = '/.netlify/functions/verify-record';
  var BULK = '/.netlify/functions/bulk-verify';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
  function post(url, body) {
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); });
  }
  function money(n, cur) {
    var sym = cur === 'NGN' ? '₦' : (cur === 'USD' ? '$' : cur + ' ');
    return sym + Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 });
  }
  var LABEL = { verified: 'Verified', not_found: 'Not Found', invalid: 'Invalid', revoked: 'Revoked', error: 'Error' };
  var COLOR = { verified: '#22C55E', not_found: '#F59E0B', invalid: '#EF4444', revoked: '#EF4444', error: '#94A3B8' };

  var css = '.vh-tabs{display:flex;gap:8px;margin:0 0 16px}.vh-tab{flex:1;padding:12px 10px;border-radius:12px;border:1px solid var(--border2,#333);background:var(--bg3,#111);color:var(--text2,#aaa);font:700 13px "DM Sans",sans-serif;cursor:pointer;text-align:center}' +
    '.vh-tab.on{background:var(--P,#5B6EF5);color:#fff;border-color:transparent}.vh-tab small{display:block;font-weight:600;font-size:10px;opacity:.85}' +
    '.vh-card{background:var(--bg3,#111);border:1px solid var(--border2,#333);border-radius:18px;padding:22px;margin-bottom:18px}' +
    '.vh-card h3{font:700 15px Syne,sans-serif;margin-bottom:4px}.vh-card p.s{font-size:12px;color:var(--text2,#aaa);margin-bottom:14px}' +
    '.vh-seg{display:flex;gap:6px;margin-bottom:12px}.vh-seg button{flex:1;padding:9px;border-radius:10px;border:1px solid var(--border2,#333);background:transparent;color:var(--text2,#aaa);font:600 12px "DM Sans",sans-serif;cursor:pointer}.vh-seg button.on{border-color:var(--P,#5B6EF5);color:var(--text,#fff);background:var(--Pglow,rgba(91,110,245,.15))}' +
    '.vh-in,.vh-ta{width:100%;box-sizing:border-box;background:var(--bg4,#181828);border:1.5px solid var(--border2,#333);border-radius:12px;padding:13px 14px;color:var(--text,#fff);font:600 14px "DM Sans",sans-serif;outline:none;margin-bottom:10px;text-transform:uppercase}' +
    '.vh-in.n{text-transform:none}.vh-ta{min-height:130px;font-family:monospace;font-size:12px;resize:vertical}' +
    '.vh-btn{width:100%;padding:13px;border:none;border-radius:12px;background:linear-gradient(135deg,var(--P,#5B6EF5),#4050E0);color:#fff;font:700 14px "DM Sans",sans-serif;cursor:pointer}.vh-btn:disabled{opacity:.55;cursor:not-allowed}' +
    '.vh-btn.g{background:transparent;border:1px solid var(--border2,#333);color:var(--text,#fff);margin-top:8px}' +
    '.vh-pill{display:inline-block;padding:6px 14px;border-radius:999px;font:800 12px "DM Sans",sans-serif;color:#fff}' +
    '.vh-res{margin-top:14px;padding:14px;border-radius:12px;background:var(--bg4,#181828);border:1px solid var(--border2,#333);font-size:13px}.vh-res .k{color:var(--text2,#aaa)}.vh-res div.r{display:flex;justify-content:space-between;gap:10px;padding:5px 0;border-bottom:1px solid rgba(255,255,255,.06)}' +
    '.vh-sum{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:12px 0}.vh-sum div{background:var(--bg4,#181828);border-radius:12px;padding:10px;text-align:center}.vh-sum b{display:block;font:800 17px Syne,sans-serif}.vh-sum span{font-size:10px;color:var(--text2,#aaa);text-transform:uppercase;letter-spacing:.05em}' +
    '.vh-tw{overflow-x:auto;margin-top:10px}.vh-tw table{width:100%;border-collapse:collapse;font-size:12px}.vh-tw th,.vh-tw td{text-align:left;padding:8px 6px;border-bottom:1px solid rgba(255,255,255,.07)}.vh-err{color:#EF4444;font-size:12px;margin:8px 0}.vh-free{display:inline-block;font:800 10px "DM Sans";letter-spacing:.08em;background:rgba(34,197,94,.16);color:#22C55E;padding:2px 8px;border-radius:999px;margin-left:6px;vertical-align:middle}';

  function build() {
    var main = document.querySelector('.max-w');
    if (!main || $('vh-root')) return;
    main.style.visibility = 'hidden';
    var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

    // Replace the legacy verification-code/manual-search interface entirely.
    // The current portal has only the new Result ID / Certificate ID flow.
    main.innerHTML = '';
    var root = document.createElement('div'); root.id = 'vh-root';
    root.innerHTML =
      '<div class="vh-tabs"><button class="vh-tab on" data-t="single">Single Verification<small>FREE</small></button>' +
      '<button class="vh-tab" data-t="bulk">Bulk Verification<small id="vh-price-tab">Paid per record</small></button></div>' +

      '<div id="vh-single">' +
      '<div class="vh-card"><h3>Verify one record <span class="vh-free">FREE</span></h3><p class="s">No scratch PIN and no payment. Enter the ID exactly as issued.</p>' +
      '<div class="vh-seg"><button class="on" data-k="result">Result ID</button><button data-k="certificate">Certificate ID</button><button data-k="transcript">Transcript Serial</button></div>' +
      '<input class="vh-in" id="vh-one-id" placeholder="SC-XXXX-XXXX-XXXX" autocomplete="off" spellcheck="false">' +
      '<button class="vh-btn g" id="vh-scan-btn" type="button">Scan QR Code with Camera</button>' +
      '<button class="vh-btn" id="vh-one-btn">Verify</button><div id="vh-one-out"></div><div id="vh-scan-area" style="display:none;margin-top:12px"><video id="vh-scan-video" playsinline style="width:100%;max-height:300px;background:#000;border-radius:12px"></video><button class="vh-btn g" id="vh-scan-stop" type="button">Stop Camera</button><div class="vh-err" id="vh-scan-message"></div></div></div></div>' +

      '<div id="vh-bulk" style="display:none">' +
      '<div class="vh-card"><h3>Bulk verification</h3><p class="s">Verify many Result IDs and Certificate IDs in one payment. Paste them separated by new lines, commas or spaces.</p>' +
      '<textarea class="vh-ta" id="vh-ids" placeholder="SC-AAAA-BBBB-CCCC&#10;TRC-XXXX-XXXX-XXXX&#10;…"></textarea>' +
      '<div class="vh-sum"><div><b id="vh-n">0</b><span>IDs submitted</span></div><div><b id="vh-ok">—</b><span>Will verify (billable)</span></div><div><b id="vh-unit">—</b><span>Price per verified record</span></div><div><b id="vh-total">—</b><span>Total payable</span></div></div>' +
      '<button class="vh-btn g" id="vh-check" style="margin:0 0 10px" disabled>Check records &amp; get price</button>' +
      '<div class="vh-err" style="color:#22C55E">You only pay for records that verify successfully. Not found, invalid or revoked IDs are free.</div>' +
      '<div id="vh-free"></div>' +
      '<div id="vh-note" class="vh-err" style="color:var(--text2,#aaa)"></div>' +
      '<input class="vh-in n" id="vh-email" type="email" placeholder="Your email (payment receipt)" autocomplete="email">' +
      '<input class="vh-in n" id="vh-org" placeholder="Organisation / your name (optional)">' +
      '<button class="vh-btn" id="vh-pay" disabled>Proceed to Payment</button><div id="vh-bulk-err" class="vh-err"></div></div>' +
      '<div id="vh-report"></div></div>';

    main.appendChild(root);
    main.style.visibility = '';
    wire();
  }

  var kind = 'result', price = null, quote = null, qTimer = null;

  function setTab(t) {
    document.querySelectorAll('.vh-tab').forEach(function (b) { b.classList.toggle('on', b.dataset.t === t); });
    $('vh-single').style.display = t === 'single' ? '' : 'none';
    $('vh-bulk').style.display = t === 'bulk' ? '' : 'none';
  }

  function wire() {
    document.querySelectorAll('.vh-tab').forEach(function (b) { b.addEventListener('click', function () { setTab(b.dataset.t); }); });
    document.querySelectorAll('.vh-seg button').forEach(function (b) {
      b.addEventListener('click', function () {
        kind = b.dataset.k;
        document.querySelectorAll('.vh-seg button').forEach(function (x) { x.classList.toggle('on', x === b); });
        $('vh-one-id').placeholder = kind === 'result' ? 'SC-XXXX-XXXX-XXXX' : kind === 'transcript' ? 'TRN-XXXXXX-XXXXXX-XXXX' : 'TRC-XXXX-XXXX-XXXX';
        $('vh-one-out').innerHTML = '';
      });
    });
    $('vh-one-btn').addEventListener('click', verifyOne);
    $('vh-scan-btn').addEventListener('click', startQrScan);
    $('vh-scan-stop').addEventListener('click', stopQrScan);
    $('vh-one-id').addEventListener('keydown', function (e) { if (e.key === 'Enter') verifyOne(); });
    $('vh-ids').addEventListener('input', function () { clearTimeout(qTimer); qTimer = setTimeout(doQuote, 350); });
    $('vh-pay').addEventListener('click', startPayment);
    $('vh-check').addEventListener('click', checkPrice);
    post(BULK, { type: 'pricing' }).then(function (j) {
      if (!j.success) return;
      price = j.pricing;
      $('vh-price-tab').textContent = money(price.pricePerRecord, price.currency) + ' / record';
      $('vh-unit').textContent = money(price.pricePerRecord, price.currency);
      $('vh-total').textContent = money(0, price.currency);
      if (!price.bulkEnabled) { $('vh-bulk-err').textContent = 'Bulk verification is temporarily unavailable.'; }
    }).catch(function () {});
    resumeFromUrl();
  }

  var scanStream = null, scanTimer = null, qrDetector = null;
  function stopQrScan() {
    if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
    if (scanStream) { scanStream.getTracks().forEach(function (t) { t.stop(); }); scanStream = null; }
    if ($('vh-scan-video')) $('vh-scan-video').srcObject = null;
    if ($('vh-scan-area')) $('vh-scan-area').style.display = 'none';
  }
  async function startQrScan() {
    var area=$('vh-scan-area'), msg=$('vh-scan-message'), video=$('vh-scan-video');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { msg.textContent='Camera access is unavailable. Enter the document ID manually.'; area.style.display='block'; return; }
    if (!('BarcodeDetector' in window)) { msg.textContent='This browser does not support built-in QR scanning. Use a newer Chrome browser or enter the ID manually.'; area.style.display='block'; return; }
    try {
      qrDetector = new BarcodeDetector({ formats: ['qr_code'] });
      scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      video.srcObject=scanStream; await video.play(); area.style.display='block'; msg.textContent='Point your camera at the document QR code.';
      scanTimer=setInterval(async function(){
        if (!video.videoWidth) return;
        try {
          var codes=await qrDetector.detect(video);
          if (!codes.length) return;
          var raw=String(codes[0].rawValue||'').trim(), id=raw;
          try { var u=new URL(raw); id=u.searchParams.get('result')||u.searchParams.get('transcript')||u.searchParams.get('certificate')||u.searchParams.get('id')||u.searchParams.get('code')||raw; } catch (_) {}
          id=String(id).trim().toUpperCase();
          if (!id) return;
          $('vh-one-id').value=id;
          if (/^TRN-/.test(id)) { kind='transcript'; } else if (/^TRC-/.test(id)) { kind='certificate'; } else { kind='result'; }
          document.querySelectorAll('.vh-seg button').forEach(function(b){b.classList.toggle('on',b.dataset.k===kind);});
          $('vh-one-id').placeholder=kind==='result'?'SC-XXXX-XXXX-XXXX':kind==='transcript'?'TRN-XXXXXX-XXXXXX-XXXX':'TRC-XXXX-XXXX-XXXX';
          stopQrScan(); verifyOne();
        } catch (_) {}
      }, 350);
    } catch (e) { msg.textContent='Could not open the camera. Check browser permission and use HTTPS, or enter the ID manually.'; area.style.display='block'; }
  }

  function verifyOne() {
    var id = $('vh-one-id').value.trim(), out = $('vh-one-out'), btn = $('vh-one-btn');
    if (!id) { out.innerHTML = '<div class="vh-err">Enter the ID first.</div>'; return; }
    btn.disabled = true; btn.textContent = 'Checking…'; out.innerHTML = '';
    post(SINGLE, { kind: kind, id: id }).then(function (j) {
      if (!j.success) { out.innerHTML = '<div class="vh-err">' + esc(j.error || 'Could not verify right now.') + '</div>'; return; }
      var v = j.verification, sum = v.summary || {}, rows = '';
      Object.keys(sum).forEach(function (k) {
        if (!sum[k]) return;
        var val = /At$/.test(k) && Number(sum[k]) > 1e9 ? new Date(Number(sum[k])).toLocaleDateString() : sum[k];
        rows += '<div class="r"><span class="k">' + esc(k.replace(/([A-Z])/g, ' $1').replace(/^./, function (c) { return c.toUpperCase(); })) + '</span><b>' + esc(val) + '</b></div>';
      });
      out.innerHTML = '<div class="vh-res"><span class="vh-pill" style="background:' + (COLOR[v.status] || '#64748B') + '">' + esc(LABEL[v.status] || v.status) + '</span>' +
        '<p style="margin:10px 0 6px">' + esc(v.message || '') + '</p>' + rows + '</div>';
    }).catch(function () { out.innerHTML = '<div class="vh-err">Network error. Try again.</div>'; })
      .then(function () { btn.disabled = false; btn.textContent = 'Verify'; });
  }

  function resetCheck() {
    $('vh-pay').disabled = true; $('vh-ok').textContent = '—'; $('vh-total').textContent = '—'; $('vh-free').innerHTML = ''; checkedOk = false;
  }
  var checkedOk = false;
  function doQuote() {
    var ids = $('vh-ids').value;
    resetCheck();
    if (!ids.trim()) { quote = null; $('vh-n').textContent = '0'; $('vh-note').textContent = ''; $('vh-check').disabled = true; return; }
    post(BULK, { type: 'quote', ids: ids }).then(function (q) {
      if (!q.success) { $('vh-note').textContent = q.error || ''; return; }
      quote = q;
      $('vh-n').textContent = q.validCount;
      if (price) $('vh-unit').textContent = money(q.pricePerRecord, q.currency);
      var bits = [q.resultCount + ' result ID(s)', q.certificateCount + ' certificate ID(s)'];
      if (q.duplicatesRemoved) bits.push(q.duplicatesRemoved + ' duplicate(s) removed');
      var note = bits.join(' · ');
      if (q.invalidCount) note += ' · ' + q.invalidCount + ' unrecognised ID(s), free: ' + q.invalidIds.slice(0, 5).join(', ') + (q.invalidCount > 5 ? '…' : '');
      if (q.overLimit) note += ' · Maximum ' + q.maxBatchSize + ' per batch.';
      $('vh-note').textContent = note;
      $('vh-check').disabled = !q.bulkEnabled || q.overLimit || q.validCount < 1;
    }).catch(function () {});
  }

  function checkPrice() {
    var btn = $('vh-check'); btn.disabled = true; btn.textContent = 'Checking records…';
    post(BULK, { type: 'quote', ids: $('vh-ids').value, check: true }).then(function (q) {
      if (!q.success) { $('vh-bulk-err').textContent = q.error || 'Could not check.'; return; }
      quote = q; checkedOk = true;
      $('vh-ok').textContent = q.verifiedCount;
      $('vh-unit').textContent = money(q.pricePerRecord, q.currency);
      $('vh-total').textContent = money(q.totalAmount, q.currency);
      var nv = q.notVerified || [];
      $('vh-free').innerHTML = nv.length ? '<div class="vh-res" style="margin:0 0 10px"><b>' + nv.length + ' record(s) will not be charged</b>' + nv.slice(0, 50).map(function (r) {
        return '<div class="r"><span class="k">' + esc(r.id) + '</span><b style="color:' + (COLOR[r.status] || '#94A3B8') + '">' + esc(LABEL[r.status] || r.status) + '</b></div>';
      }).join('') + (nv.length > 50 ? '<div class="k" style="padding-top:6px">…and ' + (nv.length - 50) + ' more (full list in your report)</div>' : '') + '</div>' : '';
      $('vh-pay').disabled = !q.verifiedCount;
      $('vh-bulk-err').textContent = q.verifiedCount ? '' : 'None of these records could be verified, so there is nothing to pay for.';
    }).catch(function () { $('vh-bulk-err').textContent = 'Network error. Try again.'; })
      .then(function () { btn.textContent = 'Check records & get price'; btn.disabled = false; });
  }

  function startPayment() {
    var email = $('vh-email').value.trim(), err = $('vh-bulk-err'), btn = $('vh-pay');
    err.textContent = '';
    if (!quote || !checkedOk || !quote.verifiedCount) { err.textContent = 'Check your records first to see the price.'; return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { err.textContent = 'Enter a valid email for your receipt.'; return; }
    btn.disabled = true; btn.textContent = 'Preparing payment…';
    post(BULK, { type: 'create', ids: $('vh-ids').value, email: email, name: $('vh-org').value.trim(), organization: $('vh-org').value.trim(), returnUrl: location.origin + location.pathname }).then(function (j) {
      if (!j.success) { err.textContent = j.error || 'Could not start payment.'; return; }
      try { localStorage.setItem('vh_batch', JSON.stringify({ batchId: j.batchId, token: j.accessToken })); } catch (e) { /* storage may be blocked */ }
      if (j.paymentLink) location.href = j.paymentLink;
      else err.textContent = 'Payment link unavailable. Keep your batch reference: ' + j.batchId;
    }).catch(function () { err.textContent = 'Network error. Try again.'; })
      .then(function () { btn.disabled = false; btn.textContent = 'Proceed to Payment'; });
  }

  // After Payment Core redirects back: ?batch=…&token=…
  function resumeFromUrl() {
    var q = new URLSearchParams(location.search);
    var directId=q.get('result')||q.get('transcript')||q.get('certificate');
    if(directId){
      kind=q.get('transcript')?'transcript':q.get('certificate')?'certificate':'result';
      $('vh-one-id').value=directId;
      document.querySelectorAll('.vh-seg button').forEach(function(b){b.classList.toggle('on',b.dataset.k===kind);});
      $('vh-one-id').placeholder=kind==='result'?'SC-XXXX-XXXX-XXXX':kind==='transcript'?'TRN-XXXXXX-XXXXXX-XXXX':'TRC-XXXX-XXXX-XXXX';
      setTimeout(verifyOne,100);
      return;
    }
    var batchId = q.get('batch'), token = q.get('token');
    if (!batchId || !token) {
      try { var s = JSON.parse(localStorage.getItem('vh_batch') || 'null'); if (s && q.get('tab') === 'bulk') { batchId = s.batchId; token = s.token; } } catch (e) { /* ignore */ }
    }
    if (!batchId || !token) return;
    setTab('bulk');
    var box = $('vh-report');
    box.innerHTML = '<div class="vh-card"><h3>Confirming your payment…</h3><p class="s">Please wait. We verify the payment with Payment Core before processing.</p></div>';
    var tries = 0;
    (function poll() {
      post(BULK, { type: 'confirm', batchId: batchId, accessToken: token }).then(function (j) {
        if (!j.success) { box.innerHTML = '<div class="vh-card"><div class="vh-err">' + esc(j.error || 'Could not confirm.') + '</div><p class="s">Batch reference: ' + esc(batchId) + '</p></div>'; return; }
        if (j.status === 'completed') return loadReport(batchId, token);
        if (++tries > 20) { box.innerHTML = '<div class="vh-card"><h3>Payment not confirmed yet</h3><p class="s">If you have paid, reopen this page in a minute. Batch reference: ' + esc(batchId) + '</p><button class="vh-btn" onclick="location.reload()">Check again</button></div>'; return; }
        setTimeout(poll, 3000);
      }).catch(function () { setTimeout(poll, 4000); });
    })();
  }

  function loadReport(batchId, token) {
    post(BULK, { type: 'report', batchId: batchId, accessToken: token }).then(function (j) {
      var box = $('vh-report');
      if (!j.success || j.status !== 'completed') { box.innerHTML = '<div class="vh-card"><div class="vh-err">' + esc(j.error || 'Report not ready.') + '</div></div>'; return; }
      var t = j.tally || {}, rows = (j.results || []).map(function (r) {
        return '<tr><td>' + esc(r.id) + '</td><td>' + esc(r.kind) + '</td><td><b style="color:' + (COLOR[r.status] || '#94A3B8') + '">' + esc(LABEL[r.status] || r.status) + '</b></td></tr>';
      }).join('');
      box.innerHTML = '<div class="vh-card"><h3>Verification report</h3><p class="s">Reference ' + esc(j.txRef) + ' · ' + esc(j.count) + ' records · ' + esc(money(j.totalAmount, j.currency)) + ' paid</p>' +
        '<div class="vh-sum"><div><b style="color:#22C55E">' + (t.verified || 0) + '</b><span>Verified</span></div><div><b style="color:#F59E0B">' + (t.not_found || 0) + '</b><span>Not found</span></div>' +
        '<div><b style="color:#EF4444">' + ((t.invalid || 0) + (t.revoked || 0)) + '</b><span>Invalid / revoked</span></div><div><b>' + (t.error || 0) + '</b><span>Errors</span></div></div>' +
        '<div class="vh-tw"><table><thead><tr><th>ID</th><th>Type</th><th>Status</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<button class="vh-btn g" id="vh-dl">Download report (CSV)</button></div>';
      $('vh-dl').addEventListener('click', function () {
        var csv = 'ID,Type,Status,Billed,Detail\n' + (j.results || []).map(function (r) {
          var d = r.summary ? (r.summary.studentName || r.summary.recipient || '') : '';
          return [r.id, r.kind, LABEL[r.status] || r.status, r.billed ? 'Yes' : 'No', d].map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(',');
        }).join('\n');
        var a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
        a.download = 'verification-report-' + j.batchId + '.csv';
        a.click();
      });
      try { localStorage.removeItem('vh_batch'); } catch (e) { /* ignore */ }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build); else build();
})();
