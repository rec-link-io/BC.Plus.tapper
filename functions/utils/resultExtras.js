/* Shared helpers for every result sheet (student slip, annual report card, public result checker, admin print sheet):
   - domainTables(): the teacher's Affective (punctuality, neatness …) and Psychomotor (handwriting, sports …) ratings + conduct
   - classTeacher(): who signs as Class Teacher.
   Keep functions/utils/resultExtras.js identical to this file (tests enforce it). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ResultExtras = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var AFFECTIVE = { punctuality: 'Punctuality', neatness: 'Neatness / Cleanliness', honesty: 'Honesty', politeness: 'Politeness / Obedience', attentiveness: 'Attentiveness in Class', relationship: 'Relationship with Others', selfControl: 'Self-Control / Discipline' };
  var PSYCHOMOTOR = { handwriting: 'Handwriting', drawing: 'Drawing / Art Work', sports: 'Sports / Games', music: 'Music / Singing', craft: 'Craft / Practical Work', reading: 'Reading Fluency', ict: 'ICT / Computer Skills' };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var has = function (o) { return !!o && Object.keys(o).some(function (k) { return o[k] !== null && o[k] !== undefined && o[k] !== ''; }); };
  var ids = function (v) { return Array.isArray(v) ? v.map(String) : (v && typeof v === 'object' ? Object.keys(v).filter(function (k) { return v[k]; }) : []); };

  // The assessment lives on the student's term record (portal) or is copied onto the published result (public checker / admin).
  function assessmentOf(termRecord, result) {
    var tr = termRecord || {};
    if (has(tr.affectiveDomain) || has(tr.psychomotorDomain) || tr.conduct) return tr;
    var a = (result && result.termAssessment) || {};
    return a;
  }
  function domainTables(a) {
    a = a || {};
    var showA = has(a.affectiveDomain), showP = has(a.psychomotorDomain), conduct = a.conduct ? String(a.conduct) : '';
    if (!showA && !showP && !conduct) return '';
    var table = function (title, vals, labels) {
      var rows = Object.keys(labels).map(function (k) {
        var v = vals && vals[k] != null && vals[k] !== '' ? vals[k] : '—';
        return '<tr><td style="padding:3px 7px;border-bottom:1px solid #ECECF4;color:#333">' + esc(labels[k]) + '</td><td style="width:40px;padding:3px 7px;border-bottom:1px solid #ECECF4;text-align:center;font-weight:800;color:#18182E">' + esc(v) + '</td></tr>';
      }).join('');
      return '<div style="flex:1;min-width:0"><div style="font-size:8px;font-weight:700;color:#555;text-transform:uppercase;letter-spacing:.8px;margin-bottom:4px">' + title + '</div><table style="width:100%;border-collapse:collapse;font-size:10px"><tbody>' + rows + '</tbody></table></div>';
    };
    return '<div class="result-assessment" style="padding:10px 34px 0">' +
      ((showA || showP) ? '<div style="display:flex;gap:16px;align-items:flex-start">' + table('Affective Domain · Character', a.affectiveDomain, AFFECTIVE) + table('Psychomotor Domain · Skills', a.psychomotorDomain, PSYCHOMOTOR) + '</div><div style="font-size:8px;color:#888;margin-top:4px">Ratings are on a scale of 1–5.</div>' : '') +
      (conduct ? '<div style="font-size:10px;margin-top:6px;color:#333"><b>Conduct:</b> ' + esc(conduct) + '</div>' : '') + '</div>';
  }
  // Class teacher = the teacher on the term record (teacherId, or the teacher who submitted the term assessment),
  // otherwise the form teacher of the student's class. A teacher with an uploaded signature is preferred.
  function classTeacher(termRecord, teachers, classId) {
    var tr = termRecord || {}, list = teachers || {}, cands = [];
    var direct = tr.teacherId || tr.assessmentSubmittedBy;
    if (direct && list[direct]) cands.push(list[direct]);
    var cid = String(classId || '');
    if (cid) Object.keys(list).forEach(function (k) {
      var t = list[k]; if (!t || t === list[direct] || String(t.status || 'active') === 'inactive') return;
      if (ids(t.formClasses).indexOf(cid) >= 0 || String(t.classTeacherOf || '') === cid) cands.push(t);
    });
    var pick = cands.filter(function (t) { return t.signatureUrl; })[0] || cands[0];
    return pick ? { name: pick.fullName || pick.name || '', signature: pick.signatureUrl || null } : { name: '', signature: null };
  }
  return { AFFECTIVE: AFFECTIVE, PSYCHOMOTOR: PSYCHOMOTOR, assessmentOf: assessmentOf, domainTables: domainTables, classTeacher: classTeacher };
});
