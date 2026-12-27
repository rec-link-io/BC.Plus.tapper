'use strict';
const crypto = require('crypto');
const { db } = require('../utils/firebase');
const pricing = require('./pricing');
const walletEngine = require('./walletEngine');
const levels = require('../utils/levels');
const clean = v => String(v == null ? '' : v).trim();
const serial = () => `TRN-${crypto.randomBytes(3).toString('hex').toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
const destinationDetails = data => { const d=data&&data.destinationInstitution&&typeof data.destinationInstitution==='object'?data.destinationInstitution:{}; return {name:clean(d.name).slice(0,200),address:clean(d.address).slice(0,1000),department:clean(d.department).slice(0,200)}; };
const hasDestination = d => !!(d && (d.name || d.address || d.department));

// ── Plain-English names instead of system IDs ──────────────────────────────
// Sessions/terms/classes/subjects/arms are stored under generated IDs (SES…, TRM…, CLS…, SUB…, ARM…).
// Transcripts must always show the human name, never the ID.
const ID_RE = /^(SES|TRM|CLS|SUB|ARM|RES)[A-Z0-9_]{5,}$|^subject_\d+$/i;
const looksLikeId = v => ID_RE.test(clean(v));
const nameFrom = (collection, id) => {
  const key = clean(id);
  if (!collection || !key) return '';
  let item = collection[key];
  if (!item) item = Object.values(collection).find(x => x && (clean(x.id) === key || clean(x.code) === key));
  return clean(item && (item.name || item.title || item.label || item.shortName));
};
const pickName = (raw, collection, id, kind) => {
  const r = clean(raw);
  if (r && !looksLikeId(r) && !(collection && collection[r])) return r;
  return nameFrom(collection, clean(id) || r) || `${kind} not recorded`;
};
async function loadNameBook(schoolId) {
  const snaps = await Promise.all(['subjects','sessions','terms','classes','arms'].map(k => db.ref(`${k}/${schoolId}`).once('value')));
  const [subjects, sessions, terms, classes, arms] = snaps.map(x => x.val() || {});
  return { subjects, sessions, terms, classes, arms };
}
const classLabel = r => clean(r.classLevel) + (clean(r.section) ? ` (${clean(r.section)})` : '');

// Cumulative performance across every academic record on the transcript.
function buildCumulative(records, gradingKey, gpaEnabled) {
  const num = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const gradeOf = avg => avg === null ? null : (gradingKey || []).find(b => avg >= b.min && Math.floor(avg) <= b.max);
  const entries = [];
  records.forEach(l => {
    if (l.manual) (l.subjects || []).forEach(sub => (sub.scores || []).filter(num).forEach(v => entries.push(Number(v))));
    else (l.subjects || []).forEach(sub => { if (num(sub.total)) entries.push(Number(sub.total)); });
  });
  const overallAverage = entries.length ? Number((entries.reduce((a, b) => a + b, 0) / entries.length).toFixed(2)) : null;
  const ob = gradeOf(overallAverage);
  const last = records[records.length - 1] || {};
  return {
    sessions: records.map(l => ({ session: l.session, term: l.manual ? '' : clean(l.term), classLevel: l.classLevel, section: clean(l.section),
      average: l.average == null ? null : Number(l.average), grade: l.overallGrade, position: l.manual ? null : (l.position ?? null) })),
    overallAverage, overallGrade: ob ? ob.grade : '—', entryCount: entries.length,
    ...(gpaEnabled ? { cgpa: last.cgpa ?? null } : {})
  };
}


// ── Signatories: Registrar + (Head Teacher for Nursery/Primary, Principal for Secondary and above) ──
function buildSignatories(school, ...levelHints) {
  let stage = levels.classify(...levelHints).stage;
  if (!stage) {
    const type = clean(school.schoolType || school.type).toLowerCase();
    stage = /secondary/.test(type) ? 'sss' : (/primary|nursery/.test(type) ? 'primary' : '');
  }
  const head = levels.isHeadTeacherStage(stage);
  const registrar = { title: 'Registrar', name: clean(school.registrarName), signature: school.registrarSignatureUrl || school.registrarSignature || '' };
  const authority = head
    ? { title: 'Head Teacher', name: clean(school.headTeacherName), signature: school.headTeacherSignatureUrl || '' }
    : { title: 'Principal', name: clean(school.principalName || school.principal), signature: school.principalSignatureUrl || school.principalSignature || school.signatureBase64 || school.signature || '' };
  return [registrar, authority];
}

// ── Dates: admission = the day the student entered this school; graduation only after completing Primary 6 / SS 3 ──
const longDate = iso => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
function admissionInfo(enrollment, profile) {
  enrollment = enrollment || {}; profile = profile || {};
  const explicit = clean(enrollment.admissionDate || profile.admissionDate);
  const stamp = Number(enrollment.admittedAt || enrollment.enrolledAt || 0);
  let iso = '';
  if (explicit && !isNaN(Date.parse(explicit))) iso = new Date(explicit).toISOString().slice(0, 10);
  else if (stamp > 0) iso = new Date(stamp).toISOString().slice(0, 10);
  if (iso) return { admissionDate: iso, label: longDate(iso) };
  return { admissionDate: '', label: clean(enrollment.yearOfAdmission || enrollment.admissionYear || profile.yearOfAdmission || profile.admissionYear) };
}
const sessionEndYear = name => {
  const m = clean(name).match(/(\d{4})\s*[\/\-–]\s*(\d{2,4})/);
  if (m) { const a = +m[1], b = m[2].length === 2 ? Math.floor(a / 100) * 100 + (+m[2]) : +m[2]; return String(b); }
  const y = clean(name).match(/\d{4}/); return y ? y[0] : '';
};
function graduationInfo({ enrollment, profile, results, classes, terms, sessions, manualRecords }) {
  enrollment = enrollment || {}; profile = profile || {};
  const explicit = clean(enrollment.yearOfGraduation || enrollment.graduationYear || profile.yearOfGraduation || profile.graduationYear);
  if (explicit) return { items: [], label: explicit };
  const done = {}, num = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const termList = Object.entries(terms || {}).map(([id, t]) => ({ id, ...(t || {}) }));
  const isFinalTerm = (termId, sessionId) => {
    const t = (terms || {})[termId] || {};
    if (/third|3rd|\b3\b|final/i.test(clean(t.name))) return true;
    const mine = termList.filter(x => clean(x.sessionId) === clean(sessionId));
    if (!mine.length) return false;
    mine.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
    return mine[mine.length - 1].id === termId;
  };
  (results || []).forEach(r => {
    const c = (classes || {})[r.classId] || {};
    const lvl = levels.completesLevel(levels.classify(c.name, c.level));
    if (lvl && !done[lvl] && isFinalTerm(r.termId, r.sessionId)) done[lvl] = sessionEndYear(((sessions || {})[r.sessionId] || {}).name) || (r.publishedAt ? String(new Date(r.publishedAt).getUTCFullYear()) : '');
  });
  if (clean(enrollment.status).toLowerCase() === 'alumni' && enrollment.graduatedAt && !/transfer/i.test(clean(enrollment.graduationReason))) {
    const c = (classes || {})[enrollment.classId] || {};
    const lvl = levels.completesLevel(levels.classify(c.name, c.level));
    if (lvl && !done[lvl]) done[lvl] = String(new Date(Number(enrollment.graduatedAt)).getUTCFullYear());
  }
  (manualRecords || []).forEach(l => {
    const lvl = levels.completesLevel(levels.classify(l.classLevel));
    const last = (Array.isArray(l.termNames) && l.termNames.length ? l.termNames.length : 3) - 1;
    if (lvl && !done[lvl] && (l.subjects || []).some(sub => num((sub.scores || [])[last]))) done[lvl] = sessionEndYear(l.session);
  });
  const items = ['Primary', 'Secondary'].filter(k => k in done).map(k => ({ level: k, year: done[k] }));
  let label = '';
  if (items.length === 1) label = items[0].year ? `${items[0].year} (${items[0].level})` : `${items[0].level} completed`;
  else if (items.length > 1) label = items.map(i => `${i.level}: ${i.year || '—'}`).join(' · ');
  return { items, label };
}
const certificationText = (name, schoolName, adm, grad) => `This is to certify that ${name} was a student of ${schoolName} from ${adm || 'the recorded admission date'}${grad.items.length ? ' and graduated from ' + grad.items.map(i => `${i.level} School${i.year ? ' (' + i.year + ')' : ''}`).join(' and ') : (grad.label ? ' to ' + grad.label : ' to date')} and that the academic record stated in this transcript is held by the institution.`;
async function studentCompletionData(school, studentId) {
  const [rs, cs, ts, ss] = await Promise.all([
    db.ref(`processedResults/${school.id}`).orderByChild('studentId').equalTo(studentId).once('value'),
    db.ref(`classes/${school.id}`).once('value'), db.ref(`terms/${school.id}`).once('value'), db.ref(`sessions/${school.id}`).once('value')]);
  const results = []; rs.forEach(c => { const r = c.val() || {}; if (r.status === 'published') results.push(r); });
  return { results, classes: cs.val() || {}, terms: ts.val() || {}, sessions: ss.val() || {} };
}

// Display-time repair: transcripts issued earlier stored IDs when a name lookup missed.
// Resolve them to names now (not persisted, so the issued snapshot and its serial are untouched)
// and add the cumulative summary where an automatic transcript never had one.
async function enrichTranscript(record) {
  try {
    if (!record || !Array.isArray(record.academicRecords) || !record.academicRecords.length || !record.schoolId) return record;
    const book = await loadNameBook(record.schoolId);
    let enrollment = null;
    try { const es = await db.ref(`studentEnrollments/${record.studentId}/${record.schoolId}`).once('value'); enrollment = es.val() || null; } catch (e) {}
    const academicRecords = record.academicRecords.map(a => {
      if (a.manual) return a;
      const armId = clean(a.armId) || (enrollment && clean(enrollment.armId) && clean(enrollment.classId) === clean(a.classId) ? clean(enrollment.armId) : '');
      return { ...a, armId,
        session: pickName(a.session, book.sessions, a.sessionId, 'Session'),
        term: pickName(a.term, book.terms, a.termId, 'Term'),
        classLevel: pickName(a.classLevel, book.classes, a.classId, 'Class'),
        section: clean(a.section) || nameFrom(book.arms, armId),
        subjects: (a.subjects || []).map(x => ({ ...x, subject: pickName(x.subject, book.subjects, x.subject, 'Subject') })) };
    });
    const out = { ...record, academicRecords };
    if (!Array.isArray(record.signatories) || !record.signatories.length) {
      let live = {}; try { live = (await db.ref(`schools/${record.schoolId}`).once('value')).val() || {}; } catch (e) {}
      const lastRec = academicRecords[academicRecords.length - 1] || {};
      const inst = record.institution || {};
      const sig = buildSignatories({ ...live, principalSignatureUrl: inst.principalSignature || live.principalSignatureUrl, registrarSignatureUrl: inst.registrarSignature || live.registrarSignatureUrl }, lastRec.classLevel, lastRec.levelType);
      out.signatories = sig;
    }
    if (!record.cumulativeSummary || !record.cumulativeSummary.sessions) out.cumulativeSummary = buildCumulative(academicRecords, record.gradingKey, record.gpaEnabled === true);
    return out;
  } catch (e) { console.error('enrichTranscript failed:', e && e.message); return record; }
}
const enrichMany = list => Promise.all((list || []).map(enrichTranscript));

// Each issued transcript is charged to the school wallet (platform revenue).
// The fee is Super-Admin configurable (platformSettings/transcriptPricing, default ₦10,000).
async function chargeTranscriptFee(school, actor, transcriptId) {
  const { fee } = await pricing.getTranscriptFee();
  if (!(fee > 0)) return { fee: 0, reference: '' };
  const reference = `TRFEE-${transcriptId}`;
  try {
    await walletEngine.transferWallet({
      from: { accountType: 'school', ownerId: school.id },
      to: { accountType: 'platform', ownerId: 'PLATFORM' },
      amount: fee, category: 'transcript_fee',
      description: `Transcript issuance fee (${transcriptId})`,
      reference, actor: clean(actor), source: 'transcripts'
    });
  } catch (err) {
    if (/insufficient/i.test(String(err && err.message))) {
      throw new Error(`Insufficient school wallet balance. Issuing a transcript costs ₦${fee.toLocaleString('en-NG')}. Please fund your school wallet and try again.`);
    }
    throw err;
  }
  return { fee, reference };
}
async function refundTranscriptFee(school, charge, actor, transcriptId) {
  if (!charge || !(charge.fee > 0)) return;
  try {
    await walletEngine.transferWallet({
      from: { accountType: 'platform', ownerId: 'PLATFORM' },
      to: { accountType: 'school', ownerId: school.id },
      amount: charge.fee, category: 'transcript_fee_refund',
      description: `Refund: transcript ${transcriptId} could not be saved`,
      reference: `${charge.reference}-REFUND`, actor: clean(actor), source: 'transcripts'
    });
  } catch (e) { console.error('Transcript fee refund failed:', transcriptId, e && e.message); }
}
async function saveWithFee(school, actor, record, studentId) {
  const charge = await chargeTranscriptFee(school, actor, record.transcriptId);
  record.feeCharged = charge.fee; record.feeReference = charge.reference;
  try {
    await db.ref(`academicTranscripts/${record.transcriptId}`).set(record);
    await db.ref(`studentTranscripts/${studentId}/${record.transcriptId}`).set({transcriptId:record.transcriptId,schoolId:school.id,status:'issued',issuedAt:record.issuedAt});
  } catch (err) {
    await refundTranscriptFee(school, charge, actor, record.transcriptId);
    throw err;
  }
  return record;
}
async function create(school, data, actor) {
  const studentId = clean(data.studentId), studentName = clean(data.studentName), content = clean(data.content);
  const structuredRecords = Array.isArray(data.academicRecords) ? data.academicRecords : [];
  if (!studentId || !studentName || (!content && !structuredRecords.length)) throw new Error('Student ID, student name and structured academic records (or legacy content) are required.');
  if (structuredRecords.length > 20) throw new Error('A transcript can contain at most 20 academic levels/sessions.');
  const [studentSnap,enrollmentSnap,gradingSnap] = await Promise.all([
    db.ref(`students/${studentId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value'),
    db.ref(`gradingConfig/${school.id}`).once('value')
  ]);
  if (!studentSnap.exists() || !enrollmentSnap.exists()) throw new Error('This student is not registered with this school.');
  const profile=studentSnap.val()||{}, enrollment=enrollmentSnap.val()||{}, grading=gradingSnap.val()||{};
  const id=serial(), issuedAt=Date.now(), issueDate=clean(data.issueDate)||new Date(issuedAt).toISOString().slice(0,10);
  const fullName=profile.surname?`${clean(profile.surname)} ${clean([profile.firstName,profile.middleName].filter(Boolean).join(' '))}`.trim():studentName;
  const lastStruct = structuredRecords[structuredRecords.length - 1] || {};
  const signatories = buildSignatories(school, lastStruct.classLevel, data.classLevel);
  const institution={name:clean(school.schoolName||school.name),logo:school.logoBase64||school.logo||school.logoUrl||'',address:clean(school.address),phone:clean(school.phone),email:clean(school.email),website:clean(school.website),principalSignature:signatories[1].signature||'',registrarSignature:signatories[0].signature||'',seal:school.schoolSeal||school.seal||'',electronicStamp:school.electronicStamp||null};
  const studentDetails={fullName,dateOfBirth:clean(profile.dateOfBirth||profile.dob),sex:clean(profile.sex||profile.gender),studentId,
    registrationNumber:clean(profile.registrationNumber||profile.regNo||profile.admissionNo||studentId),programme:clean(data.classLevel||enrollment.className||enrollment.classLevel||profile.programme||profile.course),
    yearOfAdmission:admissionInfo(enrollment,profile).label,admissionDate:admissionInfo(enrollment,profile).admissionDate,yearOfGraduation:'',
    photo:clean(profile.photoURL||profile.photoUrl||profile.passportPhoto||profile.photo)};
  const fallback=[{min:75,max:100,grade:'A1',remark:'Excellent'},{min:70,max:74,grade:'B2',remark:'Very Good'},{min:65,max:69,grade:'B3',remark:'Good'},{min:60,max:64,grade:'C4',remark:'Credit'},{min:55,max:59,grade:'C5',remark:'Credit'},{min:50,max:54,grade:'C6',remark:'Credit'},{min:45,max:49,grade:'D7',remark:'Pass'},{min:40,max:44,grade:'E8',remark:'Pass'},{min:0,max:39,grade:'F9',remark:'Fail'}];
  const gpaEnabled=grading.gpaEnabled===true;
  const gradingKey=(Array.isArray(grading.bands)&&grading.bands.length?grading.bands:fallback).map(b=>({min:Number(b.min),max:Number(b.max),grade:clean(b.grade),remark:clean(b.remark),...(gpaEnabled&&b.gradePoint!==undefined?{gradePoint:Number(b.gradePoint)}:{})})).sort((a,b)=>b.min-a.min);
  const conduct={behaviour:clean(enrollment.behaviour||profile.behaviour),attendance:clean(enrollment.attendance||profile.attendance),affective:enrollment.affective||profile.affective||null,psychomotor:enrollment.psychomotor||profile.psychomotor||null};
  const academicRecords=structuredRecords.map((level,index)=>{
    const termNames=Array.isArray(level.termNames)&&level.termNames.length?level.termNames.map(clean):['First Term','Second Term','Third Term'];
    const subjects=(Array.isArray(level.subjects)?level.subjects:[]).map(subject=>{
      const scores=Array.isArray(subject.scores)?subject.scores:termNames.map(name=>subject.termScores&&subject.termScores[name]!=null?Number(subject.termScores[name]):null);
      const valid=scores.filter(x=>x!==null&&x!==undefined&&x!==''&&Number.isFinite(Number(x))).map(Number);
      const average=valid.length?Number((valid.reduce((a,b)=>a+b,0)/valid.length).toFixed(2)):null;
      const band=average===null?null:gradingKey.find(b=>average>=b.min&&Math.floor(average)<=b.max);
      return {subject:clean(subject.subject),termNames,termScores:Object.fromEntries(termNames.map((name,i)=>[name,scores[i]??null])),scores,average,grade:band?band.grade:'—',remark:band?band.remark:'',...(gpaEnabled?{creditUnit:subject.creditUnit==null?null:Number(subject.creditUnit),gradePoint:band&&band.gradePoint!==undefined?Number(band.gradePoint):null}:{})};
    });
    const avgs=subjects.map(x=>x.average).filter(x=>x!==null),average=avgs.length?Number((avgs.reduce((a,b)=>a+b,0)/avgs.length).toFixed(2)):null;
    let credits=0,quality=0;if(gpaEnabled)subjects.forEach(x=>{if(Number.isFinite(x.creditUnit)&&x.creditUnit>0&&Number.isFinite(x.gradePoint)){credits+=x.creditUnit;quality+=x.creditUnit*x.gradePoint;}});
    return {session:clean(level.session),term:termNames.join(' / '),classLevel:clean(level.classLevel),termNames,subjects,average,total:average,overallGrade:average===null?'—':(gradingKey.find(b=>average>=b.min&&Math.floor(average)<=b.max)||{}).grade||'—',gpa:gpaEnabled&&credits?Number((quality/credits).toFixed(2)):null,cgpa:null,subjectCount:subjects.length,position:null,manual:true};
  });
  if(gpaEnabled){let q=0,c=0;academicRecords.forEach(x=>{(x.subjects||[]).forEach(sub=>{if(Number.isFinite(sub.creditUnit)&&sub.creditUnit>0&&Number.isFinite(sub.gradePoint)){q+=sub.creditUnit*sub.gradePoint;c+=sub.creditUnit;}});x.cgpa=c?Number((q/c).toFixed(2)):null;});}
  const cumulativeEntries=academicRecords.flatMap(level=>(level.subjects||[]).flatMap(subject=>(subject.scores||[]).filter(v=>v!==null&&v!==undefined&&v!==''&&Number.isFinite(Number(v))).map(Number)));
  const cumulativeAverage=cumulativeEntries.length?Number((cumulativeEntries.reduce((a,b)=>a+b,0)/cumulativeEntries.length).toFixed(2)):null;
  const cumulativeSummary={sessions:academicRecords.map(level=>({session:level.session,classLevel:level.classLevel,average:level.average,grade:level.overallGrade})),overallAverage:cumulativeAverage,overallGrade:cumulativeAverage===null?'—':(gradingKey.find(b=>cumulativeAverage>=b.min&&Math.floor(cumulativeAverage)<=b.max)||{}).grade||'—',entryCount:cumulativeEntries.length};
  academicRecords.forEach(level=>{level.termAverages=(level.termNames||[]).map((name,i)=>{const vals=(level.subjects||[]).map(x=>x.scores?.[i]).filter(v=>v!==null&&v!==undefined&&v!==''&&Number.isFinite(Number(v))).map(Number);return {term:name,average:vals.length?Number((vals.reduce((a,b)=>a+b,0)/vals.length).toFixed(2)):null};});});
  const completion = await studentCompletionData(school, studentId);
  const grad = graduationInfo({ enrollment, profile, results: completion.results, classes: completion.classes, terms: completion.terms, sessions: completion.sessions, manualRecords: academicRecords });
  studentDetails.yearOfGraduation = grad.label; studentDetails.graduations = grad.items;
  const certification=certificationText(fullName,institution.name,studentDetails.yearOfAdmission,grad);
  const destinationInstitution=destinationDetails(data);
  const record={transcriptId:id,serialNumber:id,schoolId:school.id,schoolName:institution.name,studentId,studentName:fullName,title:clean(data.title)||'OFFICIAL TRANSCRIPT',content,
    ...(hasDestination(destinationInstitution)?{destinationInstitution}:{}),institution,signatories,studentDetails,academicRecords,cumulativeSummary,gradingKey,conduct,certification:clean(data.certification)||certification,finalRemark:clean(data.finalRemark),additionalNotes:clean(data.additionalNotes),session:clean(data.session),classLevel:clean(data.classLevel),issueDate,
    authentication:{registrarSignature:institution.principalSignature,schoolSeal:institution.seal,dateIssued:issueDate},gpaEnabled,gpaScale:gpaEnabled?(Number(grading.gpaScale)||5):null,sourceType:'manual',status:'issued',issuedAt,createdBy:clean(actor)};
  return saveWithFee(school, actor, record, studentId);
}

// Build a transcript from the school's authoritative, already-published result
// records. Draft/unpublished results are deliberately excluded. The generated
// transcript is a dated snapshot; later result changes do not silently rewrite it.
async function createAutomatic(school, data, actor) {
  const studentId = clean(data.studentId);
  if (!studentId) throw new Error('Student ID is required.');
  const [studentSnap, enrollmentSnap, resultsSnap, gradingSnap, subjectsSnap, sessionsSnap, termsSnap, classesSnap, armsSnap] = await Promise.all([
    db.ref(`students/${studentId}`).once('value'),
    db.ref(`studentEnrollments/${studentId}/${school.id}`).once('value'),
    db.ref(`processedResults/${school.id}`).once('value'),
    db.ref(`gradingConfig/${school.id}`).once('value'),
    db.ref(`subjects/${school.id}`).once('value'),
    db.ref(`sessions/${school.id}`).once('value'),
    db.ref(`terms/${school.id}`).once('value'),
    db.ref(`classes/${school.id}`).once('value'),
    db.ref(`arms/${school.id}`).once('value')
  ]);
  if (!studentSnap.exists() || !enrollmentSnap.exists()) throw new Error('This student is not registered with this school.');
  const profile = studentSnap.val() || {};
  const enrollment = enrollmentSnap.val() || {};
  const grading = gradingSnap.val() || {};
  const subjectNames = subjectsSnap.val() || {};
  const sessionNames = sessionsSnap.val() || {};
  const termNames = termsSnap.val() || {};
  const classNames = classesSnap.val() || {};
  const armNames = armsSnap.val() || {};
  const refName = (collection, id) => {
    const item = collection && collection[id];
    return clean(item && (item.name || item.title || item.label)) || clean(id);
  };
  const defaultBands = [
    {min:75,max:100,grade:'A1',remark:'Excellent'}, {min:70,max:74,grade:'B2',remark:'Very Good'},
    {min:65,max:69,grade:'B3',remark:'Good'}, {min:60,max:64,grade:'C4',remark:'Credit'},
    {min:55,max:59,grade:'C5',remark:'Credit'}, {min:50,max:54,grade:'C6',remark:'Credit'},
    {min:45,max:49,grade:'D7',remark:'Pass'}, {min:40,max:44,grade:'E8',remark:'Pass'},
    {min:0,max:39,grade:'F9',remark:'Fail'}
  ];
  const bands = Array.isArray(grading.bands) && grading.bands.length ? grading.bands : defaultBands;
  const gpaEnabled=grading.gpaEnabled===true;
  const gradeFor = score => {
    const n = Number(score);
    const band = bands.find(b => n >= Number(b.min) && Math.floor(n) <= Number(b.max));
    return band ? {grade:clean(band.grade),remark:clean(band.remark),gradePoint:band.gradePoint===undefined?null:Number(band.gradePoint)} : {grade:'—',remark:'Not graded',gradePoint:null};
  };
  const armIdOf = r => clean(r.armId) || (clean(enrollment.armId) && clean(enrollment.classId) === clean(r.classId) ? clean(enrollment.armId) : '');
  const published = [];
  if (resultsSnap.exists()) resultsSnap.forEach(child => {
    const r = child.val() || {};
    if (String(r.studentId || '') === studentId && r.status === 'published') published.push({key:child.key,...r});
  });
  if (!published.length) throw new Error('No published academic results were found for this student. Publish the student’s results before generating an automatic transcript.');
  const timeValue = r => Number(r.publishedAt || r.processedAt || 0);
  published.sort((a,b) => timeValue(a)-timeValue(b));
  const studentName = clean(profile.name || profile.fullName || profile.studentName || published[published.length-1].studentName || studentId);
  const nameParts = studentName.split(/\s+/).filter(Boolean);
  const surnameFirst = profile.surname ? `${clean(profile.surname)} ${clean([profile.firstName,profile.middleName].filter(Boolean).join(' '))}`.trim() : (profile.lastName ? `${clean(profile.lastName)} ${clean([profile.firstName,profile.middleName].filter(Boolean).join(' '))}`.trim() : studentName);
  const academicRecords = published.map(r => {
    const subjects = Object.entries(r.scoreDetails || {}).map(([subject,d]) => {
      const total = Number(d.total ?? (Number(d.ca||0)+Number(d.exam||0)));
      const graded = gradeFor(total);
      return {subject:pickName(d.subjectName||d.name,subjectNames,subject,'Subject'), ca:Number(d.ca||0), exam:Number(d.exam||0), total,
        grade:clean(d.grade)||graded.grade, remark:clean(d.remark)||graded.remark,
        gradePoint:gpaEnabled?(d.gradePoint!==undefined?Number(d.gradePoint):graded.gradePoint):null,
        creditUnit:gpaEnabled?(d.creditUnit ?? d.creditUnits ?? null):null};
    });
    const computedAverage = subjects.length ? subjects.reduce((sum,x)=>sum+x.total,0)/subjects.length : null;
    const validCourses=subjects.filter(x=>x.creditUnit!==null&&x.creditUnit!==undefined&&x.creditUnit!==''&&Number.isFinite(Number(x.creditUnit))&&Number(x.creditUnit)>0&&x.gradePoint!==null&&x.gradePoint!==undefined&&x.gradePoint!==''&&Number.isFinite(Number(x.gradePoint)));
    const termCredits=validCourses.reduce((sum,x)=>sum+Number(x.creditUnit),0);
    const termQuality=validCourses.reduce((sum,x)=>sum+Number(x.creditUnit)*Number(x.gradePoint),0);
    return {resultKey:r.key,sessionId:r.sessionId||'',termId:r.termId||'',classId:r.classId||'',
      session:pickName(r.sessionName,sessionNames,r.sessionId,'Session'),term:pickName(r.termName,termNames,r.termId,'Term'),classLevel:pickName(r.className,classNames,r.classId,'Class'),armId:armIdOf(r),section:nameFrom(armNames,armIdOf(r)),levelType:clean((classNames[r.classId]||{}).level),
      total:r.total??null,average:r.average??(computedAverage===null?null:Number(computedAverage.toFixed(2))),position:r.position??null,gpa:gpaEnabled?(r.gpa??(termCredits?Number((termQuality/termCredits).toFixed(2)):null)):null,cgpa:gpaEnabled?(r.cgpa??null):null,
      _termCredits:termCredits,_termQuality:termQuality,
      overallGrade:clean(r.overallGrade)||gradeFor(r.average??computedAverage??-1).grade,
      subjectCount:Number(r.subjectCount||subjects.length),subjects,publishedAt:timeValue(r)};
  });
  if(gpaEnabled){let cumulativeCredits=0,cumulativeQuality=0;academicRecords.forEach(record=>{cumulativeCredits+=record._termCredits||0;cumulativeQuality+=record._termQuality||0;if(record.cgpa===null)record.cgpa=cumulativeCredits?Number((cumulativeQuality/cumulativeCredits).toFixed(2)):null;delete record._termCredits;delete record._termQuality;});}else academicRecords.forEach(record=>{delete record._termCredits;delete record._termQuality;});
  const first = academicRecords[0], last = academicRecords[academicRecords.length-1];
  const cumulativeSummary = buildCumulative(academicRecords, bands.map(b=>({min:Number(b.min),max:Number(b.max),grade:clean(b.grade)})).sort((a,b)=>b.min-a.min), gpaEnabled);
  const issueDate = clean(data.issueDate) || new Date().toISOString().slice(0,10);
  const issuedAt = Date.now(), id = serial();
  const schoolName = clean(school.schoolName||school.name);
  const signatories = buildSignatories(school, last.classLevel, last.levelType);
  const institution = {name:schoolName,logo:school.logoBase64||school.logo||school.logoUrl||'',address:clean(school.address),phone:clean(school.phone),email:clean(school.email),website:clean(school.website),principalSignature:signatories[1].signature||'',registrarSignature:signatories[0].signature||'',seal:school.schoolSeal||school.seal||'',electronicStamp:school.electronicStamp||null};
  const studentDetails = {fullName:surnameFirst,dateOfBirth:clean(profile.dateOfBirth||profile.dob),sex:clean(profile.sex||profile.gender),studentId,
    registrationNumber:clean(profile.registrationNumber||profile.regNo||profile.admissionNo||studentId),programme:clean(last.classLevel||enrollment.className||enrollment.classLevel||profile.programme||profile.course),
    yearOfAdmission:admissionInfo(enrollment,profile).label,admissionDate:admissionInfo(enrollment,profile).admissionDate,yearOfGraduation:'',photo:clean(profile.photoURL||profile.photoUrl||profile.passportPhoto||profile.photo)};
  const gradingKey = bands.map(b=>({min:Number(b.min),max:Number(b.max),grade:clean(b.grade),remark:clean(b.remark),...(gpaEnabled&&b.gradePoint!==undefined?{gradePoint:Number(b.gradePoint)}:{})})).sort((a,b)=>b.min-a.min);
  const conduct = {behaviour:clean(enrollment.behaviour||profile.behaviour),attendance:clean(enrollment.attendance||profile.attendance),affective:enrollment.affective||profile.affective||null,psychomotor:enrollment.psychomotor||profile.psychomotor||null};
  const grad = graduationInfo({ enrollment, profile, results: published, classes: classNames, terms: termNames, sessions: sessionNames });
  studentDetails.yearOfGraduation = grad.label; studentDetails.graduations = grad.items;
  const certification = certificationText(surnameFirst, schoolName, studentDetails.yearOfAdmission, grad);
  const lines = [
    'OFFICIAL TRANSCRIPT', schoolName, institution.address, `Phone: ${institution.phone} | Email: ${institution.email} | Website: ${institution.website}`,
    '', `Student: ${studentDetails.fullName}`, `Date of birth: ${studentDetails.dateOfBirth||'Not recorded'}`, `Sex: ${studentDetails.sex||'Not recorded'}`,
    `Student / Registration ID: ${studentDetails.registrationNumber}`, `Course / Class / Programme: ${studentDetails.programme||'Not recorded'}`,
    `Year of admission: ${studentDetails.yearOfAdmission||'Not recorded'}`, `Year of graduation: ${studentDetails.yearOfGraduation||'Not recorded'}`, ''
  ];
  academicRecords.forEach(r=>{
    lines.push(`${r.session||'Session'} — ${r.term||'Term'} — ${classLabel(r)}`);
    lines.push(`Total: ${r.total??'—'} | Average: ${r.average??'—'} | Position: ${r.position??'—'}${gpaEnabled?` | GPA: ${r.gpa??'—'} | CGPA: ${r.cgpa??'—'}`:''} | Overall grade: ${r.overallGrade||'—'}`);
    lines.push(gpaEnabled?'Subject | CA | Exam | Score | Grade | Grade point | Credit unit | Remark':'Subject | CA | Exam | Score | Grade | Remark');
    r.subjects.forEach(x=>lines.push(gpaEnabled?`${x.subject} | ${x.ca} | ${x.exam} | ${x.total} | ${x.grade||'—'} | ${x.gradePoint??'—'} | ${x.creditUnit??'—'} | ${x.remark||'—'}`:`${x.subject} | ${x.ca} | ${x.exam} | ${x.total} | ${x.grade||'—'} | ${x.remark||'—'}`));
    if(!r.subjects.length) lines.push('Subject-level scores were not available in the published result record.');
    lines.push('');
  });
  lines.push('GRADING KEY',...gradingKey.map(b=>`${b.grade}: ${b.min}-${b.max} (${b.remark})`),'', 'CONDUCT / CHARACTER',
    `Behaviour: ${conduct.behaviour||'Not recorded'}`,`Attendance: ${conduct.attendance||'Not recorded'}`,
    `Affective rating: ${conduct.affective?JSON.stringify(conduct.affective):'Not recorded'}`,`Psychomotor rating: ${conduct.psychomotor?JSON.stringify(conduct.psychomotor):'Not recorded'}`,'',certification,
    '',`Transcript serial number: ${id}`,`Date issued: ${issueDate}`,'Registrar / Principal signature: ____________________','School stamp / seal: ____________________',
    'Not valid without the school seal. No erasure or alteration is permitted.');
  const destinationInstitution=destinationDetails(data);
  const record = {transcriptId:id,serialNumber:id,schoolId:school.id,schoolName,title:clean(data.title)||'OFFICIAL TRANSCRIPT',content:lines.join('\n'),
    ...(hasDestination(destinationInstitution)?{destinationInstitution}:{}),institution,signatories,studentDetails,academicRecords,cumulativeSummary,gradingKey,conduct,certification,
    session:`${first.session||''}${first.session!==last.session?' – '+(last.session||''):''}`,
    classLevel:clean(last.classLevel),issueDate,authentication:{registrarSignature:institution.principalSignature,schoolSeal:institution.seal,dateIssued:issueDate},gpaEnabled,gpaScale:gpaEnabled?(Number(grading.gpaScale)||5):null,
    sourceType:'automatic',sourceResultKeys:academicRecords.map(x=>x.resultKey),status:'issued',issuedAt,createdBy:clean(actor)};
  return saveWithFee(school, actor, record, studentId);
}

// Student self-service transcript requests. A request is not an issued transcript;
// only a school administrator can approve it and issue an official document.
async function createRequest(session, data={}) {
  const purpose=clean(data.purpose), destination=clean(data.destination), notes=clean(data.notes);
  if(!purpose) throw new Error('Select the purpose of the transcript request.');
  if(purpose.length>120 || destination.length>180 || notes.length>1000) throw new Error('One or more request fields are too long.');
  const studentId=clean(session.studentId), schoolId=clean(session.schoolId);
  const enrollmentSnap=await db.ref(`studentEnrollments/${studentId}/${schoolId}`).once('value');
  if(!enrollmentSnap.exists()) throw new Error('Your student record is not linked to this school.');
  const enrollment=enrollmentSnap.val()||{};
  if(enrollment.status && enrollment.status!=='active') throw new Error('An active school enrollment is required to request a transcript.');
  const studentSnap=await db.ref(`students/${studentId}`).once('value');
  const profile=studentSnap.val()||{};
  const requestRef=db.ref(`transcriptRequests/${schoolId}`).push();
  const request={requestId:requestRef.key,schoolId,studentId,
    studentName:clean(profile.surname ? `${profile.surname} ${[profile.firstName,profile.middleName].filter(Boolean).join(' ')}` : (profile.name||profile.fullName||profile.studentName||studentId)),
    purpose,destination,notes,status:'pending',requestedAt:Date.now(),updatedAt:Date.now()};
  await requestRef.set(request);
  return {request};
}
async function listRequests(school) {
  const snap=await db.ref(`transcriptRequests/${school.id}`).once('value');
  const requests=snap.exists()?Object.values(snap.val()||{}):[];
  return {requests:requests.sort((a,b)=>(b.requestedAt||0)-(a.requestedAt||0))};
}
async function updateRequest(school,data={},actor) {
  const id=clean(data.requestId), status=clean(data.status).toLowerCase();
  if(!id) throw new Error('Transcript request ID is required.');
  if(!['reviewing','approved','declined','fulfilled'].includes(status)) throw new Error('Invalid transcript request status.');
  const ref=db.ref(`transcriptRequests/${school.id}/${id}`);
  const snap=await ref.once('value');
  if(!snap.exists()) throw new Error('Transcript request not found.');
  const old=snap.val()||{};
  await ref.update({status,adminNote:clean(data.adminNote),updatedAt:Date.now(),updatedBy:clean(actor)});
  return {request:{...old,status,adminNote:clean(data.adminNote),updatedAt:Date.now()}};
}

const pickEditable=l=>({session:l&&l.session,classLevel:l&&l.classLevel,subjects:Array.isArray(l&&l.subjects)?l.subjects:[]});
// Revoke an issued transcript and optionally issue a corrected replacement.
// The original serial is permanently retained as revoked for auditability.
async function revoke(school, data={}, actor) {
  const id = clean(data.serialNumber || data.transcriptId).toUpperCase();
  const reason = clean(data.reason);
  if (!/^TRN-[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{4}$/.test(id)) throw new Error('Enter a valid transcript serial number.');
  if (!reason) throw new Error('A revocation reason is required.');
  const ref = db.ref(`academicTranscripts/${id}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Transcript not found.');
  const old = snap.val() || {};
  if (old.schoolId !== school.id) throw new Error('You cannot manage a transcript issued by another school.');
  if (old.status !== 'issued') throw new Error('Only an issued transcript can be revoked.');
  const revokedAt = Date.now();
  const replacementId = data.reissue === true ? serial() : null;
  const updates = {};
  // Build and validate any replacement BEFORE revoking, so a bad edit never leaves the original revoked with no replacement.
  let replacement = null;
  if (replacementId) {
    replacement = {
      ...old,
      transcriptId: replacementId,
      serialNumber: replacementId,
      status: 'issued',
      revoked: false,
      issuedAt: revokedAt,
      issueDate: clean(data.issueDate) || new Date(revokedAt).toISOString().slice(0,10),
      createdBy: clean(actor),
      reissueOf: id,
      supersedes: id,
      reissueReason: reason,
      ...(data.title !== undefined ? { title: clean(data.title) } : {}),
      ...(data.content !== undefined ? { content: clean(data.content) } : {}),
      ...(data.session !== undefined ? { session: clean(data.session) } : {}),
      ...(data.classLevel !== undefined ? { classLevel: clean(data.classLevel) } : {}),
      ...(data.finalRemark !== undefined ? { finalRemark: clean(data.finalRemark) } : {}),
      ...(data.additionalNotes !== undefined ? { additionalNotes: clean(data.additionalNotes) } : {}),
      ...(data.certification !== undefined && clean(data.certification) ? { certification: clean(data.certification) } : {})
    };
    if (Array.isArray(data.academicRecords) && Array.isArray(old.academicRecords) && data.academicRecords.length === old.academicRecords.length) {
      const edited = old.academicRecords.map((lvl, i) => lvl.manual ? { ...lvl, ...pickEditable(data.academicRecords[i]) } : lvl);
      const rescored = rescoreLevels(edited, old.gradingKey || [], old.gpaEnabled === true);
      replacement.academicRecords = rescored.academicRecords;
      replacement.cumulativeSummary = rescored.cumulativeSummary;
    }
    if (data.issueDate) replacement.authentication = { ...(old.authentication || {}), dateIssued: replacement.issueDate };
    if (!replacement.content && !(replacement.academicRecords || []).length) throw new Error('Replacement transcript content cannot be empty.');
  }
  // Claim revocation transactionally so two simultaneous admin requests
  // cannot create multiple replacement transcripts for the same serial.
  const claim = await ref.transaction(current => {
    // Firebase first calls this with an empty local value; returning undefined then would abort a valid revocation.
    if (current === null) return current;
    if (current.status !== 'issued') return;
    return { ...current, status: 'revoked', revoked: true, revokedAt,
      revokedBy: clean(actor), revocationReason: reason,
      replacementTranscriptId: replacementId };
  });
  if (!claim.committed) throw new Error('This transcript has already been revoked or is no longer issued. Refresh the transcript list.');
  updates[`studentTranscripts/${old.studentId}/${id}/status`] = 'revoked';
  updates[`studentTranscripts/${old.studentId}/${id}/revokedAt`] = revokedAt;
  updates[`studentTranscripts/${old.studentId}/${id}/replacementTranscriptId`] = replacementId;
  if (replacement) {
    updates[`academicTranscripts/${replacementId}`] = replacement;
    updates[`studentTranscripts/${old.studentId}/${replacementId}`] = {
      transcriptId: replacementId, schoolId: school.id, status: 'issued', issuedAt: revokedAt, reissueOf: id
    };
  }
  await db.ref().update(updates);
  return { revoked: { serialNumber: id, status: 'revoked', revokedAt, reason }, replacement };
}

// Admin list: summary rows only. Full records carry base64 logo, passport photo, signature and
// stamp images, so returning them for every transcript made the list huge and slow (it never finished loading).
const SUMMARY_FIELDS=['transcriptId','serialNumber','studentId','studentName','title','session','classLevel','status','issuedAt','issueDate','reissueOf','replacementTranscriptId','revokedAt','revocationReason','sourceType'];
const summarize=r=>{const o={};SUMMARY_FIELDS.forEach(k=>{if(r[k]!==undefined)o[k]=r[k];});if(!o.serialNumber)o.serialNumber=o.transcriptId||'';return o;};
async function list(school, data={}) {
  const snap=await db.ref('academicTranscripts').orderByChild('schoolId').equalTo(school.id).once('value');
  const rows=[]; snap.forEach(c=>{const r=c.val()||{}; if(r.schoolId!==school.id)return; if(!data.studentId||r.studentId===data.studentId)rows.push(summarize(r));});
  rows.sort((a,b)=>(b.issuedAt||0)-(a.issuedAt||0));
  return { transcripts:rows.slice(0,1000), total:rows.length, truncated:rows.length>1000 };
}
// One full record (for preview / download / edit). Only the issuing school may read it.
async function get(school, data={}) {
  const id=clean(data.serialNumber||data.transcriptId).toUpperCase();
  if(!/^TRN-[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{4}$/.test(id)) throw new Error('Enter a valid transcript serial number.');
  const snap=await db.ref(`academicTranscripts/${id}`).once('value');
  if(!snap.exists()) throw new Error('Transcript not found.');
  const r=snap.val()||{};
  if(r.schoolId!==school.id) throw new Error('You cannot view a transcript issued by another school.');
  return { transcript: await enrichTranscript(r) };
}

// Re-score manual (structured) levels after an edit, using the grading key stored on the transcript itself.
function rescoreLevels(levels, gradingKey, gpaEnabled) {
  const gradeOf=avg=>avg===null?null:gradingKey.find(b=>avg>=b.min&&Math.floor(avg)<=b.max);
  const num=v=>v!==null&&v!==undefined&&v!==''&&Number.isFinite(Number(v));
  const out=levels.map(level=>{
    if(!level.manual) return level;
    const termNames=Array.isArray(level.termNames)&&level.termNames.length?level.termNames:['First Term','Second Term','Third Term'];
    const subjects=(Array.isArray(level.subjects)?level.subjects:[]).map(sub=>{
      const scores=termNames.map((_,i)=>num((sub.scores||[])[i])?Number(sub.scores[i]):null);
      scores.forEach(v=>{if(v!==null&&(v<0||v>100))throw new Error(`Score ${v} for ${clean(sub.subject)} must be between 0 and 100.`);});
      const valid=scores.filter(v=>v!==null);
      const average=valid.length?Number((valid.reduce((a,b)=>a+b,0)/valid.length).toFixed(2)):null;
      const band=gradeOf(average);
      return {subject:clean(sub.subject),termNames,termScores:Object.fromEntries(termNames.map((n,i)=>[n,scores[i]])),scores,average,grade:band?band.grade:'—',remark:band?band.remark:'',
        ...(gpaEnabled?{creditUnit:sub.creditUnit==null||sub.creditUnit===''?null:Number(sub.creditUnit),gradePoint:band&&band.gradePoint!==undefined?Number(band.gradePoint):null}:{})};
    }).filter(x=>x.subject);
    const avgs=subjects.map(x=>x.average).filter(x=>x!==null);
    const average=avgs.length?Number((avgs.reduce((a,b)=>a+b,0)/avgs.length).toFixed(2)):null;
    let credits=0,quality=0;
    if(gpaEnabled)subjects.forEach(x=>{if(Number.isFinite(x.creditUnit)&&x.creditUnit>0&&Number.isFinite(x.gradePoint)){credits+=x.creditUnit;quality+=x.creditUnit*x.gradePoint;}});
    const band=gradeOf(average);
    return {...level,session:clean(level.session),classLevel:clean(level.classLevel),termNames,subjects,average,total:average,overallGrade:band?band.grade:'—',
      gpa:gpaEnabled&&credits?Number((quality/credits).toFixed(2)):null,cgpa:null,subjectCount:subjects.length,
      termAverages:termNames.map((name,i)=>{const v=subjects.map(x=>x.scores[i]).filter(x=>x!==null);return {term:name,average:v.length?Number((v.reduce((a,b)=>a+b,0)/v.length).toFixed(2)):null};})};
  });
  if(gpaEnabled){let q=0,c=0;out.forEach(x=>(x.subjects||[]).forEach(sub=>{if(Number.isFinite(sub.creditUnit)&&sub.creditUnit>0&&Number.isFinite(sub.gradePoint)){q+=sub.creditUnit*sub.gradePoint;c+=sub.creditUnit;}}));const cg=c?Number((q/c).toFixed(2)):null;out.forEach(x=>{x.cgpa=cg;});}
  const entries=out.flatMap(l=>(l.subjects||[]).flatMap(s=>(s.scores||[]).filter(num).map(Number)));
  const overallAverage=entries.length?Number((entries.reduce((a,b)=>a+b,0)/entries.length).toFixed(2)):null;
  const ob=gradeOf(overallAverage);
  const cumulativeSummary={sessions:out.map(l=>({session:l.session,classLevel:l.classLevel,average:l.average,grade:l.overallGrade})),overallAverage,overallGrade:ob?ob.grade:'—',entryCount:entries.length};
  return {academicRecords:out,cumulativeSummary};
}
module.exports={create,createAutomatic,list,get,revoke,createRequest,listRequests,updateRequest,enrichTranscript,enrichMany};
