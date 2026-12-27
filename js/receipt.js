// Shared "Payment successful" receipt: view, download (image), share, print.
(function () {
  const naira = (n) => '₦' + Number(n || 0).toLocaleString('en-NG');
  function lines(r) {
    return [['Amount', r.amount != null ? naira(r.amount) : ''], ['Payment for', r.title], ['School', r.schoolName],
      ['Student', [r.studentName, r.studentId].filter(Boolean).join(' · ')], ['Reference', r.reference],
      ['Date', new Date(r.paidAt || Date.now()).toLocaleString('en-NG')]].filter((x) => x[1]);
  }
  function image(r) {
    const rows = lines(r), c = document.createElement('canvas'), g = c.getContext('2d');
    c.width = 800; c.height = 260 + rows.length * 96;
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.textAlign = 'center'; g.fillStyle = '#0a7d38'; g.font = 'bold 40px sans-serif'; g.fillText('✓ Payment successful', 400, 90);
    g.fillStyle = '#555'; g.font = '26px sans-serif'; g.fillText('TrustRecord payment receipt', 400, 140);
    g.textAlign = 'left';
    rows.forEach(([k, v], i) => {
      const y = 220 + i * 96;
      g.fillStyle = '#777'; g.font = '22px sans-serif'; g.fillText(k, 60, y);
      g.fillStyle = '#111'; g.font = 'bold 28px sans-serif'; g.fillText(String(v), 60, y + 38, 680);
    });
    return new Promise((res) => c.toBlob(res, 'image/png'));
  }
  async function download(r) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await image(r)); a.download = 'receipt-' + (r.reference || Date.now()) + '.png';
    document.body.appendChild(a); a.click(); a.remove();
  }
  async function share(r) {
    const file = new File([await image(r)], 'receipt.png', { type: 'image/png' });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) return await navigator.share({ files: [file], title: 'Payment receipt' });
    } catch (e) { if (e.name === 'AbortError') return; }
    download(r);
  }
  window.showPaymentReceipt = function (r, onDone) {
    document.getElementById('pay-receipt')?.remove();
    const box = document.createElement('div');
    box.id = 'pay-receipt';
    box.style.cssText = 'position:fixed;inset:0;z-index:100000;background:#fff;color:#111;overflow:auto;padding:24px 16px;font-family:system-ui,sans-serif';
    box.innerHTML = '<div style="max-width:420px;margin:0 auto;text-align:center"><div style="font-size:56px;color:#0a7d38">✓</div><h2 style="color:#0a7d38;margin:4px 0 16px">Payment successful</h2><div data-rows style="text-align:left"></div><p data-note></p></div>';
    const rows = box.querySelector('[data-rows]');
    lines(r).forEach(([k, v]) => {
      const d = document.createElement('div'); d.style.cssText = 'display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid #eee';
      const a = document.createElement('span'), b = document.createElement('strong');
      a.textContent = k; b.textContent = v; b.style.cssText = 'text-align:right;overflow-wrap:anywhere'; d.append(a, b); rows.appendChild(d);
    });
    box.querySelector('[data-note]').textContent = r.note || '';
    [['Download receipt', () => download(r)], ['Share with school', () => share(r)], ['Print', () => window.print()],
     ['Continue', () => { box.remove(); if (onDone) onDone(); }]].forEach(([label, fn]) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
      b.style.cssText = 'display:block;width:100%;margin-top:10px;padding:13px;border-radius:10px;border:1px solid #0a7d38;font-size:15px;background:' + (label === 'Continue' ? '#0a7d38;color:#fff' : '#fff;color:#0a7d38');
      b.onclick = fn; box.firstChild.appendChild(b);
    });
    document.body.appendChild(box);
  };
})();
