/* Shared class-level helper (browser + Node). Decides whether a class is nursery / primary / junior or senior secondary,
   who signs (Head Teacher up to Primary 6, Principal from JSS 1), and which class completes a level (Primary 6, SS 3).
   Keep functions/utils/levels.js identical to this file (tests enforce it). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SchoolLevels = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  function classify() {
    var raw = Array.prototype.slice.call(arguments).filter(Boolean).join(' ').toLowerCase().replace(/[_\-.\/]/g, ' ').replace(/\s+/g, ' ');
    var m;
    if ((m = raw.match(/\b(?:sss|ss|senior secondary(?: school)?)\s*([1-3])(?!\d)/))) return { stage: 'sss', grade: +m[1] };
    if ((m = raw.match(/\b(?:jss|js|junior secondary(?: school)?)\s*([1-3])(?!\d)/))) return { stage: 'jss', grade: +m[1] };
    if ((m = raw.match(/\bbasic\s*([1-9])(?!\d)/))) { var n = +m[1]; return n <= 6 ? { stage: 'primary', grade: n } : { stage: 'jss', grade: n - 6 }; }
    if ((m = raw.match(/\b(?:primary|prim|pri|p)\s*([1-6])(?!\d)/))) return { stage: 'primary', grade: +m[1] };
    if (/(pre ?nursery|nursery|kindergarten|creche|reception|\bkg\s*\d*|\bnur\b|\bpn\s*\d)/.test(raw)) return { stage: 'nursery', grade: 0 };
    if (/senior secondary|\bsss\b/.test(raw)) return { stage: 'sss', grade: 0 };
    if (/junior secondary|\bjss\b/.test(raw)) return { stage: 'jss', grade: 0 };
    if (/primary|basic/.test(raw)) return { stage: 'primary', grade: 0 };
    if (/secondary|college/.test(raw)) return { stage: 'sss', grade: 0 };
    return { stage: '', grade: 0 };
  }
  // Nursery and Primary results/transcripts are signed by the Head Teacher; Secondary and above by the Principal.
  function isHeadTeacherStage(stage) { return stage === 'nursery' || stage === 'primary'; }
  // Primary 6 completes primary school; SS 3 completes secondary school. Anything else completes nothing.
  function completesLevel(c) {
    if (c && c.stage === 'primary' && c.grade === 6) return 'Primary';
    if (c && c.stage === 'sss' && c.grade === 3) return 'Secondary';
    return '';
  }
  return { classify: classify, isHeadTeacherStage: isHeadTeacherStage, completesLevel: completesLevel };
});
