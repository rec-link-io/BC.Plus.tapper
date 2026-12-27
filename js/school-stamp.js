/* Shared school e-stamp builder (browser + Node). One definition used by Settings preview, results, report cards and transcripts.
   Layout follows the school's physical stamp: school name curved along the top, motto curved along the bottom,
   an editable authority label ("SIGNATURE") over a dotted signing line, and an editable verification word
   (VERIFIED / AUTHORIZED …) in red where a handwritten date would go. Side marks (star, square, circle, diamond) are selectable. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SchoolStamp = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var uid = 0;
  var STYLES = [{ id: 'oval', label: 'Oval (classic)' }, { id: 'circle', label: 'Round seal' }, { id: 'rect', label: 'Rounded rectangle' }];
  var MARKS = [{ id: 'star', label: 'Star' }, { id: 'square', label: 'Square' }, { id: 'circle', label: 'Circle' }, { id: 'diamond', label: 'Diamond' }, { id: 'none', label: 'None' }];
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var hex = function (v, d) { return /^#[0-9a-f]{6}$/i.test(v || '') ? v : d; };
  var pick = function (v, list, d) { return list.some(function (x) { return x.id === v; }) ? v : d; };
  var up = function (v, n) { return String(v == null ? '' : v).trim().toUpperCase().slice(0, n); };

  // Fills defaults (and understands stamps saved by the older designer: topText/bottomText/centerText).
  function normalise(cfg, school) {
    cfg = cfg || {}; school = school || {};
    return {
      active: cfg.active !== false,
      schoolName: up(cfg.schoolName || school.schoolName || school.name, 90),
      motto: up(cfg.motto != null ? cfg.motto : (cfg.bottomText != null ? cfg.bottomText : school.motto), 80),
      signatureText: up(cfg.signatureText != null && cfg.signatureText !== '' ? cfg.signatureText : 'SIGNATURE', 24),
      verifyText: up(cfg.verifyText != null && cfg.verifyText !== '' ? cfg.verifyText : (cfg.centerText || 'VERIFIED'), 24),
      color: hex(cfg.color, '#1f3fa8'),
      verifyColor: hex(cfg.verifyColor, '#c0392b'),
      style: pick(cfg.style, STYLES, 'oval'),
      sideMark: pick(cfg.sideMark, MARKS, 'star')
    };
  }
  function mark(kind, x, y, r, color) {
    if (kind === 'none') return '';
    if (kind === 'square') return '<rect x="' + (x - r * 0.85) + '" y="' + (y - r * 0.85) + '" width="' + (r * 1.7) + '" height="' + (r * 1.7) + '" fill="' + color + '"/>';
    if (kind === 'circle') return '<circle cx="' + x + '" cy="' + y + '" r="' + r * 0.95 + '" fill="' + color + '"/>';
    if (kind === 'diamond') return '<polygon points="' + x + ',' + (y - r * 1.15) + ' ' + (x + r) + ',' + y + ' ' + x + ',' + (y + r * 1.15) + ' ' + (x - r) + ',' + y + '" fill="' + color + '"/>';
    var pts = []; for (var i = 0; i < 10; i++) { var a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r * 0.42 : r * 1.1; pts.push((x + rr * Math.cos(a)).toFixed(2) + ',' + (y + rr * Math.sin(a)).toFixed(2)); }
    return '<polygon points="' + pts.join(' ') + '" fill="' + color + '"/>';
  }
  function halfArc(rx, ry) { var h = Math.pow((rx - ry) / (rx + ry), 2); return Math.PI * (rx + ry) * (1 + 3 * h / (10 + Math.sqrt(4 - 3 * h))) / 2; }
  var fitSize = function (text, room, max, min) { return Math.max(min, Math.min(max, room / (Math.max(1, text.length) * 0.72))); };
  // Long rectangle names wrap onto two balanced lines instead of shrinking to nothing.
  function twoLines(text) { var w = text.split(' '); if (w.length < 2) return [text]; var best = 0, bd = 1e9, i; for (i = 1; i < w.length; i++) { var d = Math.abs(w.slice(0, i).join(' ').length - w.slice(i).join(' ').length); if (d < bd) { bd = d; best = i; } } return [w.slice(0, best).join(' '), w.slice(best).join(' ')]; }

  var SHAPES = {
    oval:   { W: 300, H: 210, o: [142, 99], o2: [133, 90], panel: [93, 51], top: [106, 64], bot: [122, 80], markX: 114 },
    circle: { W: 240, H: 240, o: [114, 114], o2: [105, 105], panel: [78, 50], top: [82, 82], bot: [94, 94], markX: 92 }
  };

  function svg(cfg, size, school) {
    var c = normalise(cfg, school); if (!c.schoolName) return '';
    var rect = c.style === 'rect', S = rect ? { W: 300, H: 210 } : SHAPES[c.style], W = S.W, H = S.H, cx = W / 2, cy = H / 2, id = 'ss' + (++uid);
    var col = c.color, out = [];
    var panelRx, panelRy;
    if (rect) {
      out.push('<rect x="6" y="6" width="288" height="198" rx="18" fill="none" stroke="' + col + '" stroke-width="4"/>');
      out.push('<rect x="14" y="14" width="272" height="182" rx="12" fill="none" stroke="' + col + '" stroke-width="1.4"/>');
      out.push('<rect x="40" y="66" width="220" height="80" rx="14" fill="none" stroke="' + col + '" stroke-width="2"/>');
      panelRx = 110; panelRy = 40;
      var nm = c.schoolName.length > 26 ? twoLines(c.schoolName) : [c.schoolName];
      nm.forEach(function (line, i) { out.push('<text x="150" y="' + (nm.length > 1 ? 34 + i * 17 : 46) + '" text-anchor="middle" font-size="' + fitSize(line, 246, nm.length > 1 ? 15 : 19, 7).toFixed(1) + '" fill="' + col + '">' + esc(line) + '</text>'); });
      if (c.motto) out.push('<text x="150" y="' + 178 + '" text-anchor="middle" font-size="' + fitSize(c.motto, 246, 15, 6.5).toFixed(1) + '" fill="' + col + '">' + esc(c.motto) + '</text>');
      out.push(mark(c.sideMark, 27, cy, 8, col)); out.push(mark(c.sideMark, 273, cy, 8, col));
    } else {
      out.push('<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + S.o[0] + '" ry="' + S.o[1] + '" fill="none" stroke="' + col + '" stroke-width="4"/>');
      out.push('<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + S.o2[0] + '" ry="' + S.o2[1] + '" fill="none" stroke="' + col + '" stroke-width="1.4"/>');
      out.push('<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + S.panel[0] + '" ry="' + S.panel[1] + '" fill="none" stroke="' + col + '" stroke-width="2"/>');
      panelRx = S.panel[0]; panelRy = S.panel[1];
      var t = S.top, b = S.bot, tid = id + 't', bid = id + 'b';
      var defs = '<defs><path id="' + tid + '" d="M' + (cx - t[0]) + ',' + cy + ' A' + t[0] + ',' + t[1] + ' 0 0 1 ' + (cx + t[0]) + ',' + cy + '"/>' +
                 '<path id="' + bid + '" d="M' + (cx - b[0]) + ',' + cy + ' A' + b[0] + ',' + b[1] + ' 0 0 0 ' + (cx + b[0]) + ',' + cy + '"/></defs>';
      out.unshift(defs);
      var topFs = fitSize(c.schoolName, halfArc(t[0], t[1]) * 0.9, 18, 5);
      out.push('<text font-size="' + topFs.toFixed(1) + '" fill="' + col + '" text-anchor="middle"><textPath href="#' + tid + '" startOffset="50%">' + esc(c.schoolName) + '</textPath></text>');
      if (c.motto) out.push('<text font-size="' + fitSize(c.motto, halfArc(b[0], b[1]) * 0.9, 16, 5).toFixed(1) + '" fill="' + col + '" text-anchor="middle"><textPath href="#' + bid + '" startOffset="50%">' + esc(c.motto) + '</textPath></text>');
      out.push(mark(c.sideMark, cx - S.markX, cy, 8.5, col)); out.push(mark(c.sideMark, cx + S.markX, cy, 8.5, col));
    }
    var fs = Math.max(11, Math.min(18, panelRy * 0.34)), room = panelRx * 1.45;
    out.push('<text x="' + cx + '" y="' + (cy - panelRy * 0.30).toFixed(1) + '" text-anchor="middle" font-size="' + Math.min(fs, fitSize(c.signatureText, room, fs, 8)).toFixed(1) + '" fill="' + col + '">' + esc(c.signatureText) + '</text>');
    out.push('<line x1="' + (cx - panelRx * 0.80) + '" y1="' + (cy + panelRy * 0.10).toFixed(1) + '" x2="' + (cx + panelRx * 0.80) + '" y2="' + (cy + panelRy * 0.10).toFixed(1) + '" stroke="' + col + '" stroke-width="3" stroke-dasharray="1.5 3.2" stroke-linecap="round"/>');
    out.push('<text x="' + cx + '" y="' + (cy + panelRy * 0.62).toFixed(1) + '" text-anchor="middle" font-size="' + Math.min(fs * 1.05, fitSize(c.verifyText, room, fs * 1.05, 8)).toFixed(1) + '" fill="' + c.verifyColor + '">' + esc(c.verifyText) + '</text>');
    var w = Number(size) > 0 ? Number(size) : 180, h = Math.round(w * H / W);
    var children = out.join('');
    var defsMatch = children.match(/^<defs>.*?<\/defs>/); var defsStr = defsMatch ? defsMatch[0] : ''; if (defsMatch) children = children.slice(defsStr.length);
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + W + ' ' + H + '">' + defsStr +
      '<g font-family="Arial Black,Arial,Helvetica,sans-serif" font-weight="900" opacity="0.93">' + children + '</g></svg>';
  }
  function dataUri(cfg, size, school) { var s = svg(cfg, size, school); return s ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(s) : ''; }
  // Ready-to-embed <img>. Returns '' when there is no stamp or the school switched it off.
  function img(cfg, size, school, style) {
    if (!cfg || cfg.active === false) return '';
    var u = dataUri(cfg, size, school); if (!u) return '';
    return '<img class="school-stamp" alt="School stamp" src="' + u + '" style="width:' + (Number(size) || 180) + 'px;height:auto;' + (style || '') + '"/>';
  }
  return { STYLES: STYLES, MARKS: MARKS, normalise: normalise, svg: svg, dataUri: dataUri, img: img };
});
