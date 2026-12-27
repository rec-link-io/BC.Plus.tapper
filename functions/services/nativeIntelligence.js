'use strict';
/**
 * My School — Native Intelligence v2
 *
 * A role-aware assistant that needs no external AI provider. It
 *   1. understands the question (typo-tolerant, phrase + keyword scoring, light follow-up memory),
 *   2. fetches ONLY data the asker is entitled to (own record, own school, PIN / fee rules respected),
 *   3. answers in plain language and suggests what to ask next.
 *
 * Rules that never bend:
 *   - Nothing here returns raw database records. Callers get { text, suggestions, links, memory }.
 *   - A result that is locked (scratch PIN not used, or fees owed while the school restricts it)
 *     is never read out. The assistant explains how to unlock it instead.
 *   - Every path is scoped by ctx.schoolId and, for students/teachers, by their own id.
 *   - Class "result display" settings (position / grade visibility) are honoured.
 */

const { db } = require('../utils/firebase');

class AccessError extends Error {
  constructor(message, code = 'ACCESS_DENIED') { super(message); this.name = 'AccessError'; this.code = code; }
}

/* ────────────────────────────── small utilities ────────────────────────────── */

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const naira = (v) => `₦${(Number(v) || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
const r1 = (v) => Math.round(Number(v) * 10) / 10;
const cap = (s) => String(s || '').replace(/\b\w/g, (c) => c.toUpperCase());
const trunc = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };
const lagosNow = () => new Date(Date.now() + 60 * 60 * 1000); // WAT = UTC+1
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

async function once(path) { const s = await db.ref(path).once('value'); return s.exists() ? s.val() : null; }
function cache(R, key, fn) { if (!(key in R.cache)) R.cache[key] = Promise.resolve().then(fn); return R.cache[key]; }
async function nameMap(R, node) { return cache(R, 'map:' + node, async () => (await once(`${node}/${R.ctx.schoolId}`)) || {}); }
function labelOf(map, id) {
  const v = map && map[id];
  if (v == null) return String(id || '');
  if (typeof v === 'string') return v;
  return v.name || v.title || v.label || v.fullName || String(id);
}

function normalize(q) {
  let t = String(q == null ? '' : q).toLowerCase().replace(/[’`]/g, "'");
  const contractions = [
    [/\bwhat's\b/g, 'what is'], [/\bhow's\b/g, 'how is'], [/\bwho's\b/g, 'who is'], [/\bwhere's\b/g, 'where is'],
    [/\bi'm\b/g, 'i am'], [/\bit's\b/g, 'it is'], [/\bdon't\b/g, 'do not'], [/\bcan't\b/g, 'cannot'],
    [/\bwon't\b/g, 'will not'], [/\bdidn't\b/g, 'did not'], [/\bi've\b/g, 'i have'], [/\bthere's\b/g, 'there is'],
    [/\bcant\b/g, 'cannot'], [/\bwhats\b/g, 'what is'], [/\bhows\b/g, 'how is'], [/\bwanna\b/g, 'want to'],
    [/\bpls\b|\bplz\b/g, 'please'], [/\bu\b/g, 'you'], [/\bur\b/g, 'your'], [/\bthx\b|\bty\b/g, 'thanks']
  ];
  for (const [re, s] of contractions) t = t.replace(re, s);
  return t.replace(/[^a-z0-9\/\s.-]/g, ' ').replace(/\s+/g, ' ').trim();
}
const stem = (w) => (w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' : (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));

function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, dp[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return dp[a.length][b.length];
}

/* ───────────────────────────────── intents ──────────────────────────────────── */
// phrases: strong multi-word signals (+3). keys: strong single words (+2). words: weak words (+1). not: penalties.
// roles: which asker types may use it.  offices: optional restriction by office type.

const S = ['student'], SR = ['student', 'result_checker'], T = ['teacher'], A = ['school_admin'], O = ['office'];
const ALL_STAFF = ['school_admin', 'office'];
const LEADERS = ['principal', 'vice_principal', 'vice_principal_academics', 'vice_principal_admin', 'head_teacher', 'school_administration'];
const REGISTRY = ['registrar', 'admissions', 'student_affairs', ...LEADERS];
const MONEY = ['bursar', 'principal', 'vice_principal_admin', 'school_administration', 'internal_audit'];

const INTENTS = [
  // ── student results ──
  { id: 'results.summary', roles: SR, phrases: ['my result', 'my results', 'how did i do', 'how am i doing in school', 'my performance', 'my average', 'my score', 'my scores', 'my grade', 'my grades', 'show result', 'check result', 'term result', 'report card'], keys: ['result', 'results', 'average', 'performance', 'score', 'scores', 'grade', 'grades'], words: ['term', 'report', 'card', 'total', 'marks', 'mark'] },
  { id: 'results.best', roles: SR, phrases: ['best subject', 'strongest subject', 'highest score', 'top subject', 'where am i strong', 'what am i good at', 'highest mark', 'best score'], keys: ['best', 'strongest', 'highest', 'strong', 'top'], words: ['subject', 'subjects', 'score', 'mark'] },
  { id: 'results.weak', roles: SR, phrases: ['weakest subject', 'worst subject', 'lowest score', 'where am i weak', 'need improvement', 'poor subject', 'lowest mark', 'worst score', 'subject i am failing'], keys: ['weakest', 'worst', 'lowest', 'weak', 'struggling', 'failing', 'struggle'], words: ['subject', 'subjects', 'score', 'mark'] },
  { id: 'results.subject', roles: SR, phrases: ['how did i do in', 'my score in', 'my grade in', 'what did i get in', 'marks in', 'score for', 'my mark in', 'result in', 'how is my'], keys: [], words: [] },
  { id: 'results.position', roles: SR, phrases: ['my position', 'what position', 'class position', 'where did i place', 'how many students in my class', 'my rank'], keys: ['position', 'rank', 'ranking', 'ranked', 'placed'], words: [] },
  { id: 'results.trend', roles: SR, phrases: ['compare with', 'compared to', 'last term', 'previous term', 'over time', 'getting better', 'am i improving', 'have i improved', 'how have i been doing'], keys: ['improve', 'improved', 'improving', 'progress', 'trend', 'compare', 'compared', 'declined', 'dropped', 'progressing'], words: ['better', 'worse', 'before', 'earlier'] },
  { id: 'results.list', roles: SR, phrases: ['which results', 'what results', 'results available', 'available results', 'all my results', 'list my results', 'past results', 'previous results', 'old results'], keys: ['available'], words: ['list', 'all'] },
  { id: 'results.howto', roles: ['student', 'result_checker', 'public'], phrases: ['how do i check', 'how to check', 'buy pin', 'buy a pin', 'scratch pin', 'scratch card', 'result pin', 'unlock result', 'unlock my result', 'cannot see my result', 'why can i not see', 'result is locked', 'result locked', 'how do i see my result', 'where is my result', 'how can i see my result', 'how can i check my result'], keys: ['pin', 'scratch', 'unlock', 'locked'], words: [] },
  { id: 'student.improve', roles: SR, phrases: ['how can i improve', 'how do i improve', 'how to improve', 'study tips', 'how to study', 'how can i do better', 'what should i do', 'give me advice', 'help me improve', 'how can i pass'], keys: ['improve', 'tips', 'advice', 'revise', 'revision'], words: ['study', 'better', 'pass'], not: ['compare', 'compared'] },
  { id: 'student.overview', roles: S, phrases: ['how am i doing overall', 'overall summary', 'give me an overview', 'my overview', 'my dashboard', 'where do i stand', 'update me', 'tell me about myself', 'summary of everything', 'my status'], keys: ['overview', 'dashboard', 'overall'], words: ['summary', 'status'] },
  { id: 'student.attendance', roles: S, phrases: ['how many days', 'days absent', 'days present', 'my attendance', 'am i regular', 'how often'], keys: ['attendance', 'absent', 'absence', 'present', 'late', 'punctual', 'lateness'], words: ['days'] },
  { id: 'student.fees', roles: S, phrases: ['how much do i owe', 'am i owing', 'pay my fees', 'fee balance', 'school fees', 'do i owe', 'am i indebted'], keys: ['fee', 'fees', 'owe', 'owing', 'debt', 'debts', 'indebted', 'outstanding', 'tuition'], words: ['pay', 'paid', 'balance'] },
  { id: 'student.profile', roles: S, phrases: ['what class am i', 'which class am i', 'my class', 'my arm', 'who am i', 'my name', 'my student id', 'my id', 'my details', 'my profile'], keys: [], words: ['class', 'profile'] },

  // ── shared by student, teacher, staff ──
  { id: 'wallet', roles: ['student', 'teacher', 'school_admin', 'office'], phrases: ['wallet balance', 'my balance', 'how much money', 'my wallet', 'how much do i have', 'my funds'], keys: ['wallet', 'funds'], words: ['balance', 'money'], not: ['fee', 'fees', 'owe'] },
  { id: 'timetable', roles: ['student', 'teacher'], phrases: ['my timetable', 'time table', 'what do i have today', 'what is next', 'what is on today', 'what class', 'next class', 'my lessons', 'next lesson', 'what do i teach today', 'lessons today', 'classes today', 'subjects today', 'my schedule'], keys: ['timetable', 'schedule', 'lessons', 'periods', 'lesson', 'period'], words: ['today', 'tomorrow', 'next', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday'] },
  { id: 'announcements', roles: ['student', 'teacher', 'school_admin', 'office', 'public'], phrases: ['any announcement', 'latest news', 'school news', 'what is new', 'any notice', 'whats new'], keys: ['announcement', 'announcements', 'notice', 'notices', 'news'], words: ['update', 'updates', 'latest'] },
  { id: 'school.info', roles: ['student', 'teacher', 'school_admin', 'office', 'public', 'super_admin'], phrases: ['about the school', 'about school', 'school information', 'where is the school', 'contact the school', 'school address', 'school phone', 'school email', 'school motto'], keys: ['address', 'phone', 'contact', 'motto', 'mission', 'vision', 'location', 'email', 'website'], words: ['school', 'about', 'where'] },

  // ── teacher ──
  { id: 'teacher.classes', roles: T, phrases: ['my classes', 'which classes', 'what do i teach', 'what subject do i teach', 'classes i teach', 'my subject', 'my assignment'], keys: ['assigned', 'classes'], words: ['class', 'subject', 'teach'] },
  { id: 'teacher.students', roles: T, phrases: ['how many students', 'students in my class', 'class size', 'my students', 'number of students'], keys: ['students', 'pupils', 'learners', 'headcount'], words: ['many', 'number'] },
  { id: 'teacher.clock', roles: T, phrases: ['clock in', 'clock out', 'check in', 'check out', 'sign in for work', 'staff attendance', 'mark my attendance'], keys: ['clocking'], words: ['clock'] },

  // ── school admin / offices ──
  { id: 'admin.stats', roles: ALL_STAFF, phrases: ['how many students', 'how many teachers', 'how many classes', 'number of students', 'school size', 'total students', 'school statistics', 'enrolment figures', 'enrollment figures'], keys: ['statistics', 'stats', 'enrolment', 'enrollment', 'population', 'headcount'], words: ['many', 'total', 'number', 'students', 'teachers'] },
  { id: 'admin.approvals', roles: O, phrases: ['waiting for me', 'need my approval', 'anything pending', 'what is pending', 'to approve', 'awaiting my decision', 'requests for me', 'my approvals'], keys: ['approval', 'approvals', 'pending', 'awaiting'], words: ['review', 'request', 'requests'], not: ['payment', 'payments', 'fee', 'fees', 'receipt', 'admission', 'admissions', 'application', 'applications', 'student', 'students', 'staff', 'registration', 'registrations'] },
  { id: 'admin.admissions', roles: ALL_STAFF, offices: ['admissions', 'registrar', ...LEADERS], phrases: ['new applications', 'how many applications', 'admission applications', 'admission requests'], keys: ['admission', 'admissions', 'applicant', 'applicants', 'application', 'applications'], words: [] },
  { id: 'admin.pendingStudents', roles: ALL_STAFF, offices: REGISTRY, phrases: ['pending students', 'new students', 'students waiting', 'registrations waiting', 'unapproved students', 'students to approve'], keys: ['registration', 'registrations', 'unapproved'], words: ['pending'] },
  { id: 'admin.payments', roles: ALL_STAFF, offices: MONEY, phrases: ['pending payments', 'fee payments', 'payments to approve', 'payments waiting', 'unconfirmed payments'], keys: ['payment', 'payments', 'receipt', 'receipts', 'transfer', 'transfers'], words: ['pending'] },
  { id: 'admin.staff', roles: ALL_STAFF, offices: ['human_resources', ...LEADERS, 'internal_audit'], phrases: ['how many staff', 'who is on leave', 'staff on leave', 'clocked in', 'who is in today', 'staff attendance today', 'staff present'], keys: ['staff', 'employees', 'leave', 'clocked'], words: ['hr'] },
  { id: 'office.about', roles: O, phrases: ['my responsibilities', 'what do i do', 'my role', 'my office', 'what can i do', 'what am i responsible', 'my duties', 'what is my job'], keys: ['responsibilities', 'duties', 'responsibility'], words: ['role', 'office', 'job'] },

  // ── public / platform ──
  { id: 'public.register', roles: ['public'], phrases: ['register my school', 'register school', 'add my school', 'join trustrecord', 'sign up my school', 'how do i register', 'create a school account', 'onboard my school', 'how can my school join'], keys: ['register', 'registration', 'signup', 'onboard', 'enroll'], words: ['school', 'join'] },
  { id: 'public.verify', roles: ['public'], phrases: ['verify result', 'verify a result', 'verify certificate', 'verify transcript', 'is this result real', 'is this certificate real', 'check authenticity', 'is this genuine', 'check if a certificate is real', 'verification code'], keys: ['verify', 'verification', 'authentic', 'genuine', 'fake', 'validate', 'authenticity'], words: ['certificate', 'transcript', 'real'] },
  { id: 'public.findSchool', roles: ['public'], phrases: ['find a school', 'find school', 'search for a school', 'school near me', 'list of schools', 'which schools', 'schools on trustrecord'], keys: ['directory'], words: ['find', 'search', 'near'] },
  { id: 'public.about', roles: ['public'], phrases: ['what is trustrecord', 'what is myschool', 'what is my school', 'what is schoolcore', 'who are you', 'what is this', 'what do you do', 'tell me about trustrecord', 'what is this platform'], keys: ['trustrecord', 'myschool', 'schoolcore', 'platform'], words: ['about'] },
  { id: 'public.support', roles: ['public', 'student', 'teacher', 'school_admin', 'office'], phrases: ['contact support', 'customer care', 'talk to someone', 'report a problem', 'speak to a person', 'i have a complaint', 'i need help from a person', 'technical problem', 'something is not working'], keys: ['support', 'complaint', 'complain'], words: ['problem', 'issue', 'bug'] },

  // ── super admin ──
  { id: 'super.ai', roles: ['super_admin'], phrases: ['ai status', 'which ai', 'ai provider', 'ai settings', 'is ai working', 'what provider'], keys: ['provider', 'providers'], words: ['ai', 'intelligence'] },
  { id: 'super.school', roles: ['super_admin'], phrases: ['this school', 'selected school', 'school statistics'], keys: ['statistics', 'stats'], words: ['school', 'students', 'teachers'] }
];

// Conversational intents are handled before scoring (only for short messages).
const GREET = /^(hi|hello|hey|hiya|good (morning|afternoon|evening|day)|how are you|how far|howdy|yo|sup|greetings)\b/;
const THANKS = /^(thanks|thank you|thank u|ok thanks|cheers|appreciated|great thanks|nice one|well done)\b/;
const BYE = /^(bye|goodbye|see you|good night|later|that is all|that's all)\b/;
const HELP = /\b(help|what can you do|what can i ask|what do you know|how do you work|options|menu|commands|capabilities|what questions)\b/;

/* vocabulary for spelling repair (built once) */
const VOCAB = new Set();
for (const it of INTENTS) for (const w of [...(it.keys || []), ...(it.words || [])]) VOCAB.add(w);
for (const it of INTENTS) for (const p of it.phrases || []) for (const w of p.split(' ')) if (w.length > 3) VOCAB.add(w);

function repairSpelling(tokens) {
  return tokens.map((t) => {
    if (t.length < 5 || VOCAB.has(t) || VOCAB.has(stem(t)) || /\d/.test(t)) return t;
    const max = t.length >= 9 ? 2 : 1;
    let best = null, bestD = max + 1;
    for (const v of VOCAB) {
      if (v[0] !== t[0] || Math.abs(v.length - t.length) > max) continue;
      const d = editDistance(t, v, max);
      if (d < bestD) { bestD = d; best = v; }
    }
    return best && bestD <= max ? best : t;
  });
}

/* ────────────────────────────── entity extraction ────────────────────────────── */

function termEntity(q) {
  if (/\b(last|previous|prior|earlier|past) term\b/.test(q)) return 'previous';
  if (/\b(first|1st|one) term\b|\bterm (1|one)\b/.test(q)) return 1;
  if (/\b(second|2nd|two) term\b|\bterm (2|two)\b/.test(q)) return 2;
  if (/\b(third|3rd|three) term\b|\bterm (3|three)\b/.test(q)) return 3;
  if (/\b(this|current|present|latest|recent|newest) (term|result)\b|\blatest\b/.test(q)) return 'latest';
  return null;
}
function sessionEntity(q) { const m = q.match(/\b(20\d\d)\s*[\/-]\s*(20\d\d)\b/); return m ? `${m[1]}/${m[2]}` : null; }
function dayEntity(q) {
  const lagos = lagosNow();
  if (/\btomorrow\b/.test(q)) return DAYS[(lagos.getUTCDay() + 1) % 7];
  for (const d of DAYS) if (new RegExp(`\\b${d.toLowerCase()}\\b`).test(q)) return d;
  if (/\byesterday\b/.test(q)) return DAYS[(lagos.getUTCDay() + 6) % 7];
  return DAYS[lagos.getUTCDay()]; // default: today
}
const SUBJECT_ALIAS = { maths: 'math', mathematics: 'math', eng: 'english', bio: 'biology', chem: 'chemistry', phy: 'physics', phys: 'physics', econs: 'economics', eco: 'economics', govt: 'government', gov: 'government', lit: 'literature', agric: 'agric', geo: 'geography', hist: 'history', comp: 'computer', ict: 'ict', civic: 'civic', crs: 'crs', irs: 'irs', fma: 'further', cca: 'cultural' };
const NOT_SUBJECT = new Set(['what', 'show', 'this', 'that', 'last', 'best', 'worst', 'with', 'from', 'have', 'does', 'your', 'about', 'tell', 'when', 'were', 'will', 'much', 'many', 'than', 'then', 'them', 'they', 'some', 'term', 'next', 'today', 'good', 'weak', 'strong', 'result', 'score', 'mark', 'grade', 'class', 'first', 'second', 'third', 'previous', 'latest', 'which', 'subject', 'how', 'did', 'get', 'got', 'the', 'and', 'for', 'was', 'are', 'you', 'can', 'please', 'give', 'need', 'want', 'know', 'tell']);

async function subjectEntity(R, q) {
  const subs = await nameMap(R, 'subjects');
  const entries = Object.entries(subs).map(([id, v]) => ({ id, name: String(typeof v === 'string' ? v : (v && v.name) || '').toLowerCase().trim() })).filter((x) => x.name);
  if (!entries.length) return null;
  const qt = ` ${q} `;
  // 1) the full subject name (or a distinctive word of it) appears in the question
  let best = null;
  for (const x of entries) {
    if (qt.includes(` ${x.name} `) || qt.includes(` ${x.name}s `)) { if (!best || x.name.length > best.name.length) best = x; continue; }
    for (const w of x.name.split(/\s+/).filter((t) => t.length >= 4)) if (qt.includes(` ${w} `)) { if (!best || w.length > best.name.length) best = { ...x, name: x.name }; }
  }
  if (best) return best;
  // 2) nicknames and prefixes: "maths", "bio", "chem", "econ" ...
  const tokens = q.split(' ').filter((t) => t.length >= 3);
  for (const t of tokens) {
    if (NOT_SUBJECT.has(t) || (VOCAB.has(t) && !SUBJECT_ALIAS[t])) continue;
    const a = SUBJECT_ALIAS[t] || t;
    if (a.length < 4 && !SUBJECT_ALIAS[t]) continue;
    const hit = entries.find((x) => x.name.split(/\s+/).some((w) => w.startsWith(a)));
    if (hit) return hit;
  }
  // 3) one-letter-off spellings of a subject word ("phisics", "geograpy")
  for (const t of tokens.filter((w) => w.length >= 5 && !NOT_SUBJECT.has(w) && !VOCAB.has(w))) {
    for (const x of entries) for (const w of x.name.split(/\s+/).filter((y) => y.length >= 5)) {
      const max = w.length >= 9 ? 2 : 1;
      if (t[0] === w[0] && editDistance(t, w, max) <= max) return x;
    }
  }
  return null;
}

/* ───────────────────────────────── routing ──────────────────────────────────── */

function roleAllowed(it, ctx) {
  if (!it.roles.includes(ctx.role)) return false;
  if (it.offices && ctx.role === 'office' && !it.offices.includes(ctx.officeType)) return false;
  return true;
}

function scoreIntent(it, text, tokenSet) {
  let s = 0;
  for (const p of it.phrases || []) if (text.includes(p)) s += 3;
  for (const k of it.keys || []) if (tokenSet.has(k)) s += 2;
  for (const w of it.words || []) if (tokenSet.has(w)) s += 1;
  for (const n of it.not || []) if (tokenSet.has(n)) s -= 2;
  return s;
}

function cleanMemory(m) {
  if (!m || typeof m !== 'object') return null;
  const ids = new Set(INTENTS.map((i) => i.id));
  if (typeof m.intent !== 'string' || !ids.has(m.intent)) return null;
  const e = m.entities && typeof m.entities === 'object' ? m.entities : {};
  const out = {};
  if ([1, 2, 3, 'previous', 'latest'].includes(e.term)) out.term = e.term;
  if (typeof e.session === 'string' && /^20\d\d\/20\d\d$/.test(e.session)) out.session = e.session;
  if (typeof e.day === 'string' && DAYS.includes(e.day)) out.day = e.day;
  return { intent: m.intent, entities: out };
}

async function route(question, R, memory) {
  const ctx = R.ctx;
  const text = normalize(question);
  const rawTokens = text.split(' ').filter(Boolean);
  const tokens = repairSpelling(rawTokens);
  const fixedText = tokens.join(' ');
  const tokenSet = new Set(); for (const t of tokens) { tokenSet.add(t); tokenSet.add(stem(t)); }

  const entities = {
    term: termEntity(fixedText), session: sessionEntity(fixedText),
    day: dayEntity(fixedText), explicitDay: /\b(today|tomorrow|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(fixedText),
    next: /\bnext\b/.test(fixedText)
  };

  // conversational shortcuts for short messages
  if (rawTokens.length <= 6) {
    if (THANKS.test(text)) return { intent: 'thanks', entities, confidence: 1 };
    if (BYE.test(text)) return { intent: 'bye', entities, confidence: 1 };
    if (HELP.test(text) && rawTokens.length <= 6) return { intent: 'help', entities, confidence: 1 };
    if (GREET.test(text) && rawTokens.length <= 5) return { intent: 'greet', entities, confidence: 1 };
  }

  const candidates = INTENTS.filter((it) => roleAllowed(it, ctx));

  // subject mention? (only worth a DB read for roles that have results)
  if (['student', 'result_checker'].includes(ctx.role) && ctx.schoolId) {
    const subj = await subjectEntity(R, fixedText);
    if (subj) entities.subject = subj;
  }

  let scored = candidates.map((it) => ({ it, s: scoreIntent(it, fixedText, tokenSet) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);

  // a subject mention + any results-ish wording means "that subject"
  if (entities.subject) {
    const resultsish = scored.some((x) => x.it.id.startsWith('results.') || x.it.id === 'student.improve');
    const timetableTop = scored[0] && scored[0].it.id === 'timetable';
    if ((resultsish || /\b(how did|score|mark|grade|result|get)\b/.test(fixedText)) && !timetableTop) {
      const subjectIntent = candidates.find((c) => c.id === 'results.subject');
      if (subjectIntent) scored = [{ it: subjectIntent, s: 9 }, ...scored.filter((x) => x.it.id !== 'results.subject')];
    }
  }

  // follow-up: "and last term?", "what about maths?" with no clear intent of its own
  const top = scored[0];
  const mem = cleanMemory(memory);
  if ((!top || top.s < 2) && mem && mem.intent && candidates.some((c) => c.id === mem.intent)) {
    const hasNewEntity = entities.term || entities.session || entities.subject || (entities.explicitDay && mem.intent === 'timetable');
    if (hasNewEntity || /^(and|what about|how about|also|then)\b/.test(fixedText)) {
      return { intent: mem.intent, entities: { ...(mem.entities || {}), ...Object.fromEntries(Object.entries(entities).filter(([k, v]) => v && k !== 'day')), ...(entities.explicitDay ? { day: entities.day } : {}) }, confidence: 0.6, followUp: true };
    }
  }

  if (top && top.s >= 2) {
    const second = scored[1];
    return { intent: top.it.id, entities, confidence: Math.min(1, top.s / 6), alternatives: scored.slice(1, 3).map((x) => x.it.id), tie: !!(second && second.s === top.s) };
  }
  if (top) return { intent: null, entities, confidence: 0.2, guess: top.it.id };
  return { intent: null, entities, confidence: 0 };
}

/* ─────────────────────────────── data access ────────────────────────────────── */

async function currentContext(R) { return cache(R, 'context', async () => (await once(`context/${R.ctx.schoolId}`)) || {}); }

async function studentName(R) {
  return cache(R, 'studentName', async () => {
    const id = R.ctx.studentId; if (!id) return '';
    const s = await once(`students/${id}`); return (s && s.name) || '';
  });
}
async function teacherRecord(R) {
  return cache(R, 'teacher', async () => (R.ctx.teacherId && R.ctx.schoolId) ? ((await once(`teachers/${R.ctx.schoolId}/${R.ctx.teacherId}`)) || {}) : {});
}
async function firstName(R) {
  try {
    const ctx = R.ctx;
    let n = '';
    if (ctx.role === 'student') n = await studentName(R);
    else if (ctx.role === 'teacher') { const t = await teacherRecord(R); n = t.fullName || t.name || ''; }
    else n = ctx.displayName || '';
    n = String(n).trim().split(/\s+/).filter((w) => !/^(mr|mrs|ms|miss|dr|prof|sir|madam|chief|engr)\.?$/i.test(w))[0] || '';
    return n ? cap(n.toLowerCase()) : '';
  } catch { return ''; }
}

/** Results the asker may actually see, plus the ones still locked (never read out). */
async function resultsBundle(R) {
  return cache(R, 'results', async () => {
    const ctx = R.ctx;
    if (!ctx.schoolId || !ctx.studentId) return { unlocked: [], locked: [], total: 0 };
    const resultAccess = require('./resultAccess');
    const { getPolicies } = require('./schoolPolicies');

    // Result-checker: the one result the person already unlocked in this verified session.
    if (ctx.role === 'result_checker') {
      const sess = ctx.verifiedResultId ? await once(`ai/resultSessions/${ctx.verifiedResultId}`) : null;
      if (!sess || sess.schoolId !== ctx.schoolId || sess.studentId !== ctx.studentId || Number(sess.expiresAt || 0) < Date.now()) return { unlocked: [], locked: [], total: 0 };
      const rec = await once(`processedResults/${ctx.schoolId}/${sess.resultKey}`);
      if (!rec || rec.status !== 'published' || rec.studentId !== ctx.studentId) return { unlocked: [], locked: [], total: 0 };
      return { unlocked: [await enrich(R, { key: sess.resultKey, ...rec })], locked: [], total: 1 };
    }

    const policies = await getPolicies(ctx.schoolId);
    const published = await resultAccess.listPublished(ctx.schoolId, ctx.studentId);
    const debt = {};
    const unlocked = [], locked = [];
    for (const r of published) {
      const requiresPin = resultAccess.requiresPinForResult(r, policies);
      const pinUnlocked = r.access === 'pin' && Number(r.pinRedeemedAt || 0) > 0;
      if (requiresPin && !pinUnlocked) { locked.push(await lockInfo(R, r, 'pin')); continue; }
      if (!pinUnlocked && policies.indebtedRestriction) {
        const k = `${r.sessionId}_${r.termId}`;
        if (!(k in debt)) debt[k] = await resultAccess.outstandingFor(ctx.schoolId, ctx.studentId, r.sessionId, r.termId);
        if (debt[k].outstanding > 0) { locked.push(await lockInfo(R, r, 'debt', debt[k].outstanding)); continue; }
      }
      unlocked.push(await enrich(R, r));
    }
    return { unlocked, locked, total: published.length };
  });
}

async function lockInfo(R, r, reason, outstanding) {
  const [sess, terms] = await Promise.all([nameMap(R, 'sessions'), nameMap(R, 'terms')]);
  return { key: r.key, session: labelOf(sess, r.sessionId), term: labelOf(terms, r.termId), reason, outstanding: outstanding || 0 };
}

async function enrich(R, r) {
  const [sess, terms, subs] = await Promise.all([nameMap(R, 'sessions'), nameMap(R, 'terms'), nameMap(R, 'subjects')]);
  const display = ['position', 'grade', 'both', 'neither'].includes(r.resultDisplay) ? r.resultDisplay : 'both';
  const showPosition = display === 'position' || display === 'both';
  const showGrade = display === 'grade' || display === 'both';
  const subjects = Object.entries(r.scoreDetails || {}).map(([id, d]) => ({
    id, name: d.subjectName || labelOf(subs, id), total: num(d.total), ca: num(d.ca), exam: num(d.exam),
    grade: showGrade ? (d.grade || '') : '', remark: showGrade ? (d.remark || '') : ''
  })).filter((s) => s.total !== null).sort((a, b) => b.total - a.total);
  return {
    key: r.key, sessionId: r.sessionId, termId: r.termId,
    session: labelOf(sess, r.sessionId), term: labelOf(terms, r.termId),
    average: num(r.average), total: num(r.total), subjectCount: num(r.subjectCount) ?? subjects.length,
    position: showPosition ? (num(r.position)) : null, classSize: showPosition ? num(r.classSize) : null,
    grade: showGrade ? (r.overallGrade || '') : '', remark: showGrade ? (r.overallRemark || '') : '',
    subjects, publishedAt: Number(r.publishedAt || r.processedAt || 0)
  };
}

function lockedText(b) {
  if (!b.locked.length) return '';
  const pin = b.locked.filter((l) => l.reason === 'pin'), debt = b.locked.filter((l) => l.reason === 'debt');
  const parts = [];
  if (pin.length) parts.push(`${pin.map((l) => `${l.term} (${l.session})`).join(', ')} ${pin.length > 1 ? 'are' : 'is'} locked. Your school requires a scratch PIN to open ${pin.length > 1 ? 'them' : 'it'}.`);
  if (debt.length) { const amt = Math.max(...debt.map((l) => l.outstanding)); parts.push(`${debt.map((l) => `${l.term} (${l.session})`).join(', ')} ${debt.length > 1 ? 'are' : 'is'} on hold because school fees are outstanding (${naira(amt)}). Clearing the balance releases ${debt.length > 1 ? 'them' : 'it'}.`); }
  return parts.join(' ');
}

function termMatches(r, t) {
  const label = String(r.term || '').toLowerCase();
  const words = { 1: /\b(first|1st|1|one)\b/, 2: /\b(second|2nd|2|two)\b/, 3: /\b(third|3rd|3|three)\b/ };
  return words[t] ? words[t].test(label) : false;
}
function pickResult(b, e) {
  let list = b.unlocked;
  if (e.session) list = list.filter((r) => String(r.session).replace(/\s/g, '') === e.session || String(r.session).includes(e.session));
  if (e.term === 'previous') return list[1] || null;
  if (typeof e.term === 'number') return list.find((r) => termMatches(r, e.term)) || null;
  return list[0] || null;
}

async function attendanceFor(R) {
  return cache(R, 'attendance', async () => {
    const { schoolId, studentId } = R.ctx; if (!schoolId || !studentId) return null;
    const data = (await once(`attendance/${schoolId}/${studentId}`)) || {};
    let present = 0, absent = 0, late = 0;
    Object.values(data).forEach((v) => { const s = String(v && v.status || '').toLowerCase(); if (s === 'present') present++; else if (s === 'late') late++; else if (s === 'absent') absent++; });
    const total = present + absent + late;
    return { present, absent, late, total, rate: total ? r1((present + late) / total * 100) : null };
  });
}

async function feesFor(R) {
  return cache(R, 'fees', async () => {
    const { schoolId, studentId } = R.ctx; if (!schoolId || !studentId) return { sessions: [], outstanding: 0 };
    const resultAccess = require('./resultAccess');
    const [recs, sess, ctxNow] = await Promise.all([once(`studentFees/${studentId}/${schoolId}`), nameMap(R, 'sessions'), currentContext(R)]);
    const ids = new Set(Object.keys(recs || {})); if (ctxNow && ctxNow.sessionId) ids.add(ctxNow.sessionId);
    const rows = [];
    for (const id of ids) {
      const o = await resultAccess.outstandingFor(schoolId, studentId, id);
      if (o.totalDue || o.totalPaid || id === (ctxNow && ctxNow.sessionId)) rows.push({ session: labelOf(sess, id), isCurrent: id === (ctxNow && ctxNow.sessionId), ...o });
    }
    rows.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
    return { sessions: rows, outstanding: rows.reduce((n, r) => n + r.outstanding, 0) };
  });
}

async function walletFor(R) {
  const { ctx } = R; let kind = 'student', id = ctx.studentId;
  if (ctx.role === 'teacher') { kind = 'teacher'; id = ctx.teacherId; }
  else if (ctx.role === 'school_admin' || ctx.role === 'office') { kind = 'school'; id = ctx.schoolId; }
  if (!id) return null;
  const w = await once(`wallets/${kind}/${id}`);
  return { balance: Number(w && w.balance) || 0 };
}

async function enrollmentFor(R) {
  return cache(R, 'enrollment', async () => {
    const { schoolId, studentId } = R.ctx; if (!schoolId || !studentId) return null;
    const e = await once(`studentEnrollments/${studentId}/${schoolId}`); if (!e) return null;
    const [classes, arms] = await Promise.all([nameMap(R, 'classes'), nameMap(R, 'arms')]);
    return { classId: e.classId || null, armId: e.armId || null, status: e.status || 'active', className: e.classId ? labelOf(classes, e.classId) : '', armName: e.armId ? labelOf(arms, e.armId) : '' };
  });
}

function classLabel(classes, arms, key) {
  const [classId, armId] = String(key).split('_');
  return `${labelOf(classes, classId)}${armId ? ' ' + labelOf(arms, armId) : ''}`.trim();
}
function cellsForDay(tt, day) {
  return Object.entries(tt || {}).filter(([k]) => k.startsWith(day + '_')).map(([k, c]) => ({ period: Number(k.split('_')[1]) || 0, ...c })).sort((a, b) => a.period - b.period);
}

async function announcementsFor(R) {
  const { ctx } = R;
  const raw = (await once(`announcements/${ctx.schoolId}`)) || {};
  const now = Date.now();
  const allow = { student: ['all', 'students', 'student'], teacher: ['all', 'teachers', 'teacher', 'staff'], public: ['all', 'public'], school_admin: null, office: null, super_admin: null }[ctx.role];
  return Object.values(raw).filter((a) => a && a.title)
    .filter((a) => !allow || allow.includes(String(a.audience || 'all').toLowerCase()))
    .filter((a) => !a.expiryDate || Number(a.expiryDate) > now)
    .filter((a) => !a.publishDate || Number(a.publishDate) <= now + 60000)
    .sort((a, b) => Number(b.publishDate || b.createdAt || 0) - Number(a.publishDate || a.createdAt || 0)).slice(0, 4);
}

async function schoolProfile(R) {
  return cache(R, 'profile', async () => {
    const s = (await once(`schools/${R.ctx.schoolId}`)) || {};
    return { name: s.schoolName || s.name || '', motto: s.motto || '', address: s.address || (s.contact && s.contact.address) || '', phone: s.phone || (s.contact && s.contact.phone) || '', email: s.email || (s.contact && s.contact.email) || '', website: s.website || s.websiteUrl || '', mission: s.mission || (s.about && s.about.mission) || '', vision: s.vision || (s.about && s.about.vision) || '' };
  });
}

function requireSchool(R) { if (!R.ctx.schoolId) throw new AccessError('Please choose or open a school first, then ask me again.', 'SCHOOL_REQUIRED'); }

async function studentCounts(R) {
  return cache(R, 'counts', async () => {
    const { schoolId } = R.ctx;
    const rows = []; // { status, classId, armId }
    const index = await once(`schoolStudents/${schoolId}`);
    if (index) {
      Object.values(index).forEach((s) => rows.push({ status: String((s && s.status) || 'active').toLowerCase(), classId: s && s.classId, armId: s && s.armId }));
    } else {
      // older schools without the per-school index: read their enrolments instead
      const snap = await db.ref('studentEnrollments').once('value');
      if (snap.exists()) snap.forEach((x) => { const e = x.val() && x.val()[schoolId]; if (e) rows.push({ status: String(e.status || 'active').toLowerCase(), classId: e.classId, armId: e.armId }); });
    }
    const byClass = {}, byClassArm = {};
    let students = 0, pending = 0;
    for (const r of rows) {
      if (r.status === 'pending') { pending++; continue; }
      if (r.status !== 'active') continue;
      students++;
      if (r.classId) {
        byClass[r.classId] = (byClass[r.classId] || 0) + 1;
        if (r.armId) byClassArm[`${r.classId}_${r.armId}`] = (byClassArm[`${r.classId}_${r.armId}`] || 0) + 1;
      }
    }
    const [teachers, classes] = await Promise.all([once(`teachers/${schoolId}`), once(`classes/${schoolId}`)]);
    return { students, pending, teachers: teachers ? Object.keys(teachers).length : 0, classes: classes ? Object.keys(classes).length : 0, byClass, byClassArm };
  });
}

function schoolActor(R) {
  const { ctx } = R;
  return ctx.role === 'office' ? { officeType: ctx.officeType, officeId: ctx.officeId || null, fullName: ctx.displayName || 'Office' } : { officeType: 'principal', fullName: 'School Administrator' };
}

/* ───────────────────────────── suggestion sets ──────────────────────────────── */

const STARTERS = {
  student: ['Show my latest result', 'What is my attendance?', 'Do I owe any fees?', 'What is on my timetable today?', 'Any school announcements?'],
  result_checker: ['Summarise my result', 'Which is my best subject?', 'Which subject needs work?', 'How can I improve?'],
  teacher: ['Which classes do I teach?', 'What is on my timetable today?', 'How many students are in my classes?', 'Any school announcements?', 'What is my wallet balance?'],
  school_admin: ['How many students do we have?', 'What is our wallet balance?', 'Any new admission applications?', 'Any students waiting for approval?', 'Any school announcements?'],
  office: ['What is waiting for me?', 'What are my responsibilities?', 'Any school announcements?', 'How many students do we have?'],
  public: ['How do I check my result?', 'How do I verify a certificate?', 'How do I register my school?', 'What is TrustRecord?', 'How do I contact support?'],
  super_admin: ['Which AI provider is active?', 'Show statistics for the selected school', 'What can you do?']
};
const FOLLOW = {
  'results.summary': ['Which is my best subject?', 'Which subject needs work?', 'Compare with last term', 'How can I improve?'],
  'results.best': ['Which subject needs work?', 'Show my latest result', 'Compare with last term'],
  'results.weak': ['How can I improve?', 'Which is my best subject?', 'What is my attendance?'],
  'results.subject': ['Which is my best subject?', 'Show my latest result', 'Compare with last term'],
  'results.position': ['Show my latest result', 'Compare with last term'],
  'results.trend': ['Which subject needs work?', 'How can I improve?'],
  'results.list': ['Show my latest result', 'How do I unlock my result?'],
  'results.howto': ['Do I owe any fees?', 'Show my latest result'],
  'student.improve': ['Which is my best subject?', 'What is my attendance?', 'Show my latest result'],
  'student.overview': ['Show my latest result', 'Do I owe any fees?', 'What is my attendance?'],
  'student.attendance': ['Show my latest result', 'Do I owe any fees?'],
  'student.fees': ['Show my latest result', 'How do I unlock my result?'],
  'student.profile': ['What is on my timetable today?', 'Show my latest result'],
  timetable: ['What is next?', 'Timetable for Monday', 'Any school announcements?'],
  announcements: ['What is on my timetable today?', 'How do I contact the school?'],
  wallet: ['Any school announcements?'],
  'teacher.classes': ['How many students are in my classes?', 'What is on my timetable today?'],
  'teacher.students': ['Which classes do I teach?', 'What is on my timetable today?'],
  'admin.stats': ['Any students waiting for approval?', 'Any new admission applications?', 'What is our wallet balance?'],
  'admin.approvals': ['What are my responsibilities?', 'Any school announcements?'],
  'admin.admissions': ['Any students waiting for approval?', 'How many students do we have?'],
  'admin.pendingStudents': ['Any new admission applications?', 'How many students do we have?'],
  'admin.payments': ['What is our wallet balance?', 'How many students do we have?'],
  'admin.staff': ['How many students do we have?', 'What is waiting for me?'],
  'office.about': ['What is waiting for me?', 'Any school announcements?'],
  'public.register': ['How do I verify a certificate?', 'How do I contact support?'],
  'public.verify': ['How do I check my result?', 'How do I register my school?'],
  'public.about': ['How do I register my school?', 'How do I verify a certificate?'],
  'school.info': ['Any school announcements?']
};

/* ─────────────────────────────── intent handlers ────────────────────────────── */

const LINKS = {
  register: { label: 'Register a school', href: '/register' },
  checkResult: { label: 'Check a result', href: '/check-result.html' },
  verifyResult: { label: 'Verify a result', href: '/verify-result' },
  verifyTranscript: { label: 'Verify a transcript', href: '/verify-transcript.html' },
  verifyCertificate: { label: 'Verify a certificate', href: '/verify-certificate.html' },
  findSchool: { label: 'Find a school', href: '/find-school.html' },
  support: { label: 'Contact support', href: '/support/' },
  about: { label: 'About TrustRecord', href: '/about.html' }
};

function roleBlurb(ctx) {
  return {
    student: 'I can explain your results, attendance, fees, timetable and school news.',
    result_checker: 'I can explain the result you just unlocked: scores, strengths, weak spots and how to improve.',
    teacher: 'I can help with your classes, students, timetable, wallet and school news.',
    school_admin: 'I can give you school figures, pending approvals, admissions, payments, staff and announcements.',
    office: 'I can show what is waiting for you, your responsibilities and the school figures your office may see.',
    public: 'I can answer questions about checking results, verifying documents, registering a school and getting support.',
    super_admin: 'I can show AI settings and school statistics for a selected school.'
  }[ctx.role] || 'Ask me about your school.';
}

async function helpText(R) {
  const ctx = R.ctx;
  const lines = {
    student: ['• Results: "Show my latest result", "Which subject is my weakest?", "How did I do in Mathematics?", "Compare with last term"', '• Attendance, fees and wallet', '• Timetable: "What is on today?", "What is next?"', '• School news and contact details', '• Advice: "How can I improve?"'],
    result_checker: ['• "Summarise my result"', '• "Which is my best / weakest subject?"', '• "How did I do in English?"', '• "How can I improve?"'],
    teacher: ['• "Which classes do I teach?"', '• "How many students are in my classes?"', '• "What is on my timetable today?"', '• Wallet, clocking in/out and school news'],
    school_admin: ['• School figures: students, teachers, classes', '• Pending student approvals and admission applications', '• Pending fee payments and wallet balance', '• Staff on duty and leave', '• School news and contact details'],
    office: ['• "What is waiting for me?" (approvals)', '• "What are my responsibilities?"', '• School figures and news', '• More depending on your office (admissions, payments, staff)'],
    public: ['• How to check a result and what a scratch PIN is', '• How to verify a result, transcript or certificate', '• How to register your school', '• How to find a school or contact support'],
    super_admin: ['• AI provider status', '• Statistics for the school you have selected']
  }[ctx.role] || [];
  return `Here is what I can help with:\n${lines.join('\n')}\n\nJust type your question in your own words.`;
}

const HANDLERS = {};

HANDLERS.greet = async (R) => {
  const n = await firstName(R); const h = lagosNow().getUTCHours();
  const g = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  return { text: `${g}${n ? ', ' + n : ''}! ${roleBlurb(R.ctx)}`, suggestions: STARTERS[R.ctx.role] || [] };
};
HANDLERS.welcome = HANDLERS.greet;
HANDLERS.thanks = async (R) => ({ text: "You're welcome! Ask me anything else whenever you need.", suggestions: (STARTERS[R.ctx.role] || []).slice(0, 3) });
HANDLERS.bye = async () => ({ text: 'Goodbye! I am here whenever you need me.', suggestions: [] });
HANDLERS.help = async (R) => ({ text: await helpText(R), suggestions: STARTERS[R.ctx.role] || [] });

/* results */
async function needResults(R, e) {
  requireSchool(R);
  if (!R.ctx.studentId) throw new AccessError('Please sign in to your student account so I can look at your results.', 'LOGIN_REQUIRED');
  const b = await resultsBundle(R);
  if (!b.total) return { b, r: null, none: 'No published result is available yet. Results appear here once your school publishes them.' };
  const r = pickResult(b, e);
  if (!r) {
    if (b.unlocked.length === 0) return { b, r: null, none: lockedText(b) + ' ' + 'Once it is unlocked I can read it with you.' };
    return { b, r: null, none: `I could not find a result for that ${typeof e.term === 'number' || e.term === 'previous' ? 'term' : 'selection'}. ${b.unlocked.length > 1 ? `You can see: ${b.unlocked.map((x) => `${x.term} (${x.session})`).join(', ')}.` : ''}`.trim() };
  }
  return { b, r };
}
const resultTitle = (r) => `${r.term}${r.session ? ' ' + r.session : ''}`.trim();
const gradeBit = (s) => (s.grade ? ` (${s.grade})` : '');

HANDLERS['results.summary'] = async (R, e) => {
  const { b, r, none } = await needResults(R, e);
  if (!r) return { text: none, suggestions: ['How do I unlock my result?', 'Do I owe any fees?'], links: [] };
  const best = r.subjects[0], weak = r.subjects[r.subjects.length - 1];
  let t = `${resultTitle(r)}: your average is ${r.average !== null ? r.average + '%' : 'not recorded'}${r.total !== null ? ` (total ${r.total} over ${r.subjectCount} subjects)` : ''}.`;
  if (r.position && r.classSize) t += ` You are number ${r.position} out of ${r.classSize} in your class.`;
  if (r.grade) t += ` Overall grade: ${r.grade}${r.remark ? ' — ' + r.remark : ''}.`;
  if (best && r.subjects.length > 1) t += ` Strongest subject: ${best.name} (${best.total}).`;
  if (weak && r.subjects.length > 1) t += ` Needs most attention: ${weak.name} (${weak.total}).`;
  const prev = b.unlocked.find((x) => x.key !== r.key && x.publishedAt < r.publishedAt) || null;
  if (prev && prev.average !== null && r.average !== null) { const d = r1(r.average - prev.average); t += d === 0 ? ` Same average as ${prev.term}.` : ` That is ${Math.abs(d)} point${Math.abs(d) === 1 ? '' : 's'} ${d > 0 ? 'up' : 'down'} from ${prev.term}.`; }
  const lt = lockedText(b); if (lt) t += `\n\nNote: ${lt}`;
  return { text: t, memory: { intent: 'results.summary', entities: { term: e.term, session: e.session } } };
};

HANDLERS['results.best'] = async (R, e) => {
  const { r, none } = await needResults(R, e); if (!r) return { text: none };
  if (!r.subjects.length) return { text: `I cannot see subject scores for ${resultTitle(r)}.` };
  const top = r.subjects.slice(0, 3);
  return { text: `Your strongest subjects in ${resultTitle(r)}:\n${top.map((s, i) => `${i + 1}. ${s.name} — ${s.total}${gradeBit(s)}`).join('\n')}\nKeep it up!`, memory: { intent: 'results.best', entities: { term: e.term, session: e.session } } };
};
HANDLERS['results.weak'] = async (R, e) => {
  const { r, none } = await needResults(R, e); if (!r) return { text: none };
  if (r.subjects.length < 2) return { text: `I need at least two subject scores in ${resultTitle(r)} to compare.` };
  const low = r.subjects.slice(-3).reverse();
  return { text: `Subjects that need the most attention in ${resultTitle(r)}:\n${low.map((s, i) => `${i + 1}. ${s.name} — ${s.total}${gradeBit(s)}`).join('\n')}\nSmall daily practice in ${low[0].name} will help the most.`, memory: { intent: 'results.weak', entities: { term: e.term, session: e.session } } };
};
HANDLERS['results.subject'] = async (R, e) => {
  const { r, none } = await needResults(R, e); if (!r) return { text: none };
  if (!e.subject) return { text: 'Which subject do you mean? For example: "How did I do in Mathematics?"', suggestions: (r.subjects || []).slice(0, 4).map((s) => `How did I do in ${s.name}?`) };
  const s = r.subjects.find((x) => x.id === e.subject.id) || r.subjects.find((x) => x.name.toLowerCase().includes(e.subject.name));
  if (!s) return { text: `I do not see a ${cap(e.subject.name)} score in ${resultTitle(r)}.` };
  const rank = r.subjects.findIndex((x) => x.id === s.id) + 1;
  let t = `${s.name} in ${resultTitle(r)}: ${s.total}${gradeBit(s)}${s.remark ? ' — ' + s.remark : ''}.`;
  if (s.ca !== null && s.exam !== null) t += ` (CA ${s.ca}, exam ${s.exam})`;
  if (r.subjects.length > 1) t += `\nIt is your number ${rank} subject out of ${r.subjects.length}.`;
  return { text: t, memory: { intent: 'results.subject', entities: { term: e.term, session: e.session } } };
};
HANDLERS['results.position'] = async (R, e) => {
  const { r, none } = await needResults(R, e); if (!r) return { text: none };
  if (!r.position || !r.classSize) return { text: `Your school does not show class positions on the ${resultTitle(r)} result.` };
  return { text: `In ${resultTitle(r)} you are number ${r.position} out of ${r.classSize} students in your class${r.average !== null ? `, with an average of ${r.average}%` : ''}.`, memory: { intent: 'results.position', entities: { term: e.term, session: e.session } } };
};
HANDLERS['results.trend'] = async (R) => {
  requireSchool(R);
  const b = await resultsBundle(R);
  if (b.unlocked.length < 2) return { text: b.unlocked.length === 1 ? 'I only have one unlocked result so far, so there is nothing to compare yet.' + (b.locked.length ? '\n\n' + lockedText(b) : '') : (lockedText(b) || 'No published result is available yet.') };
  const [cur, prev] = b.unlocked;
  const d = cur.average !== null && prev.average !== null ? r1(cur.average - prev.average) : null;
  let t = `${resultTitle(cur)} average: ${cur.average}%.\n${resultTitle(prev)} average: ${prev.average}%.\n`;
  t += d === null ? '' : d === 0 ? 'Your average is unchanged.' : d > 0 ? `You improved by ${d} points. Well done!` : `Your average dropped by ${Math.abs(d)} points.`;
  const prevById = Object.fromEntries(prev.subjects.map((s) => [s.id, s]));
  const moves = cur.subjects.filter((s) => prevById[s.id]).map((s) => ({ name: s.name, d: r1(s.total - prevById[s.id].total) }));
  const up = moves.filter((m) => m.d > 0).sort((a, c) => c.d - a.d)[0], down = moves.filter((m) => m.d < 0).sort((a, c) => a.d - c.d)[0];
  if (up) t += `\nBiggest gain: ${up.name} (+${up.d}).`;
  if (down) t += `\nBiggest drop: ${down.name} (${down.d}).`;
  return { text: t, memory: { intent: 'results.trend', entities: {} } };
};
HANDLERS['results.list'] = async (R) => {
  requireSchool(R);
  const b = await resultsBundle(R);
  if (!b.total) return { text: 'No result has been published for you yet.' };
  let t = '';
  if (b.unlocked.length) t += `Results you can open:\n${b.unlocked.map((r) => `• ${resultTitle(r)}${r.average !== null ? ` — average ${r.average}%` : ''}`).join('\n')}`;
  if (b.locked.length) t += `${t ? '\n\n' : ''}Locked:\n${b.locked.map((l) => `• ${l.term} ${l.session} — ${l.reason === 'pin' ? 'needs a scratch PIN' : `fees outstanding (${naira(l.outstanding)})`}`).join('\n')}`;
  return { text: t };
};
HANDLERS['results.howto'] = async (R) => {
  const ctx = R.ctx; let price = '';
  try { if (ctx.schoolId) { const q = await require('./resultPinCheckout').getQuote(ctx.schoolId); if (q && q.price) price = ` A PIN currently costs ${naira(q.price)}.`; } } catch { /* price is optional */ }
  if (ctx.role === 'public') return { text: `To check a result: open the Check Result page, choose your school, enter your student ID and your scratch PIN, then press View.${price}\nDon't have a PIN? Your school sells scratch PINs, and some schools let you buy one online on that page. If your school lets you view results free, no PIN is needed.\nTo check that a result you were given is genuine, use Verify a Result instead.`, links: [LINKS.checkResult, LINKS.verifyResult], suggestions: FOLLOW['public.verify'] };
  let t = 'Your results open in the Results section of your portal.';
  if (ctx.role === 'student') {
    const b = await resultsBundle(R);
    t = b.locked.length ? lockedText(b) + `${price}\nUse the scratch PIN from your school (or buy one online if your school allows), enter it in the Results section, and your result opens straight away.` : (b.unlocked.length ? 'Good news — your results are already open. Ask me for your latest result.' : 'Your school has not published a result for you yet.');
  }
  return { text: t, suggestions: FOLLOW['results.howto'] };
};

HANDLERS['student.improve'] = async (R, e) => {
  const { r, none } = await needResults(R, e);
  const att = R.ctx.role === 'student' ? await attendanceFor(R) : null;
  const tips = [];
  if (r && r.subjects.length > 1) {
    const low = r.subjects.slice(-2).reverse();
    tips.push(`Focus first on ${low.map((s) => `${s.name} (${s.total})`).join(' and ')}: do a little practice every day and ask your teacher to go over what you missed.`);
    if (r.subjects[0].total >= 70) tips.push(`Use what works in ${r.subjects[0].name} (${r.subjects[0].total}) — same study routine, other subjects.`);
  } else if (none) tips.push(none);
  if (att && att.total && att.rate !== null && att.rate < 90) tips.push(`Your attendance is ${att.rate}%. Being in class more often is one of the quickest ways to lift your scores.`);
  tips.push('Revise a little every day instead of all at once, finish your homework, and ask questions the same day when something is unclear.');
  return { text: tips.join('\n\n') };
};

HANDLERS['student.overview'] = async (R, e) => {
  requireSchool(R);
  const [b, att, fees] = await Promise.all([resultsBundle(R), attendanceFor(R), feesFor(R)]);
  const parts = [];
  const r = b.unlocked[0];
  parts.push(r ? `Result (${resultTitle(r)}): average ${r.average}%${r.position && r.classSize ? `, position ${r.position}/${r.classSize}` : ''}.` : (b.locked.length ? `Result: ${lockedText(b)}` : 'Result: none published yet.'));
  parts.push(att && att.total ? `Attendance: ${att.rate}% (${att.present} present, ${att.late} late, ${att.absent} absent).` : 'Attendance: no records yet.');
  parts.push(fees.outstanding > 0 ? `Fees: ${naira(fees.outstanding)} outstanding.` : 'Fees: nothing outstanding on record.');
  return { text: parts.join('\n') };
};

HANDLERS['student.attendance'] = async (R) => {
  requireSchool(R);
  const a = await attendanceFor(R);
  if (!a || !a.total) return { text: 'There is no attendance recorded for you yet.' };
  const note = a.rate >= 90 ? 'That is excellent — keep it up!' : a.rate >= 75 ? 'That is fair, but try to reach 90% or more.' : 'That is low — missing classes can hurt your scores, so try to be in school every day.';
  return { text: `Your attendance is ${a.rate}% over ${a.total} recorded days: ${a.present} present, ${a.late} late and ${a.absent} absent. ${note}` };
};

HANDLERS['student.fees'] = async (R) => {
  requireSchool(R);
  const f = await feesFor(R);
  if (!f.sessions.length) return { text: 'I could not find a fee record for you yet. Please check with your school bursar.' };
  const lines = f.sessions.map((s) => `• ${s.session}${s.isCurrent ? ' (current)' : ''}: due ${naira(s.totalDue)}, paid ${naira(s.totalPaid)}, ${s.outstanding > 0 ? 'balance ' + naira(s.outstanding) : 'fully paid'}`);
  const head = f.outstanding > 0 ? `You have ${naira(f.outstanding)} outstanding in school fees.` : 'Good news — you have no outstanding school fees.';
  return { text: `${head}\n${lines.join('\n')}${f.outstanding > 0 ? '\n\nPay through your school bursar; once the balance is cleared, any result held for fees opens.' : ''}` };
};

HANDLERS['student.profile'] = async (R) => {
  requireSchool(R);
  const [name, en] = await Promise.all([studentName(R), enrollmentFor(R)]);
  if (!name && !en) return { text: 'I could not load your profile just now.' };
  return { text: `${name ? name + ', y' : 'Y'}ou are in ${en && en.className ? `${en.className}${en.armName ? ' ' + en.armName : ''}` : 'a class that has not been set yet'}${en && en.status && en.status !== 'active' ? ` (status: ${en.status})` : ''}.` };
};

HANDLERS.wallet = async (R) => {
  requireSchool(R);
  if (R.ctx.role === 'office' && !['bursar', 'principal', 'school_administration', 'vice_principal_admin', 'internal_audit'].includes(R.ctx.officeType)) throw new AccessError('The wallet is not available to your office.', 'NOT_FOR_OFFICE');
  const w = await walletFor(R);
  if (!w) return { text: 'I could not find your wallet.' };
  const who = R.ctx.role === 'school_admin' || R.ctx.role === 'office' ? "The school's" : 'Your';
  return { text: `${who} wallet balance is ${naira(w.balance)}.` };
};

HANDLERS.timetable = async (R, e) => {
  requireSchool(R);
  const { ctx } = R; const day = e.day || DAYS[lagosNow().getUTCDay()];
  const [subs, classes, arms] = await Promise.all([nameMap(R, 'subjects'), nameMap(R, 'classes'), nameMap(R, 'arms')]);
  if (day === 'Saturday' || day === 'Sunday') return { text: `There are no lessons on ${day}. Ask for a weekday, for example "timetable for Monday".`, suggestions: ['Timetable for Monday'] };
  const fmt = (c, extra) => `• ${c.startTime && c.endTime ? `${c.startTime}–${c.endTime} ` : `Period ${c.period} `}${labelOf(subs, c.subjectId)}${extra ? ' — ' + extra : ''}`;
  const nowHM = `${String(lagosNow().getUTCHours()).padStart(2, '0')}:${String(lagosNow().getUTCMinutes()).padStart(2, '0')}`;
  const isToday = day === DAYS[lagosNow().getUTCDay()];

  if (ctx.role === 'student') {
    const en = await enrollmentFor(R); if (!en || !en.classId) return { text: 'Your class has not been set yet, so I cannot find your timetable.' };
    const tt = (await once(`timetable/${ctx.schoolId}/${en.armId ? `${en.classId}_${en.armId}` : en.classId}`)) || (en.armId ? await once(`timetable/${ctx.schoolId}/${en.classId}`) : null);
    if (!tt) return { text: 'Your class timetable has not been created yet.' };
    const teachers = (await once(`teachers/${ctx.schoolId}`)) || {};
    let cells = cellsForDay(tt, day);
    if (!cells.length) return { text: `There are no lessons on your timetable for ${day}.` };
    if (e.next && isToday) { const nxt = cells.filter((c) => c.startTime && c.startTime >= nowHM); if (!nxt.length) return { text: 'You have no more lessons today.' }; cells = nxt.slice(0, 1); }
    return { text: `${e.next && isToday ? 'Your next lesson:' : `${isToday ? 'Today' : day} (${en.className}${en.armName ? ' ' + en.armName : ''}):`}\n${cells.map((c) => fmt(c, c.teacherId && teachers[c.teacherId] ? (teachers[c.teacherId].fullName || teachers[c.teacherId].name) : '')).join('\n')}`, memory: { intent: 'timetable', entities: { day } } };
  }
  // teacher: every class timetable cell assigned to me
  const all = (await once(`timetable/${ctx.schoolId}`)) || {};
  let rows = [];
  for (const [key, tt] of Object.entries(all)) for (const c of cellsForDay(tt, day)) if (c.teacherId === ctx.teacherId) rows.push({ ...c, cls: classLabel(classes, arms, key) });
  rows.sort((a, b) => (a.startTime || '').localeCompare(b.startTime || '') || a.period - b.period);
  if (!rows.length) return { text: `You have no lessons on the timetable for ${isToday ? 'today' : day}.` };
  if (e.next && isToday) { const nxt = rows.filter((c) => c.startTime && c.startTime >= nowHM); if (!nxt.length) return { text: 'You have no more lessons today.' }; rows = nxt.slice(0, 1); }
  return { text: `${e.next && isToday ? 'Your next lesson:' : `${isToday ? 'Today' : day}:`}\n${rows.map((c) => fmt(c, c.cls)).join('\n')}`, memory: { intent: 'timetable', entities: { day } } };
};

HANDLERS.announcements = async (R) => {
  requireSchool(R);
  const list = await announcementsFor(R);
  if (!list.length) return { text: 'There are no current announcements.' };
  return { text: `Latest announcements:\n${list.slice(0, 3).map((a) => `• ${a.title}${a.message ? ' — ' + trunc(a.message, 140) : ''}`).join('\n')}` };
};

HANDLERS['school.info'] = async (R) => {
  requireSchool(R);
  const p = await schoolProfile(R);
  const bits = [];
  if (p.name) bits.push(`${p.name}${p.motto ? ' — ' + p.motto : ''}`);
  if (p.address) bits.push(`Address: ${p.address}`);
  if (p.phone) bits.push(`Phone: ${p.phone}`);
  if (p.email) bits.push(`Email: ${p.email}`);
  if (p.website) bits.push(`Website: ${p.website}`);
  if (p.mission) bits.push(`Mission: ${trunc(p.mission, 200)}`);
  if (p.vision) bits.push(`Vision: ${trunc(p.vision, 200)}`);
  return { text: bits.length ? bits.join('\n') : 'The school has not added its contact details yet.' };
};

/* teacher */
async function teacherClassList(R) {
  const t = await teacherRecord(R);
  const [classes, arms, subs] = await Promise.all([nameMap(R, 'classes'), nameMap(R, 'arms'), nameMap(R, 'subjects')]);
  const items = (Array.isArray(t.classes) ? t.classes : t.classes && typeof t.classes === 'object' ? Object.values(t.classes) : []).map((c) => {
    if (typeof c === 'string') return { classId: c, armId: null };
    return { classId: c.classId || c.id || null, armId: c.armId || null };
  }).filter((c) => c.classId);
  const seen = new Set(); const out = [];
  for (const c of items) { const k = `${c.classId}_${c.armId || ''}`; if (seen.has(k)) continue; seen.add(k); out.push({ ...c, label: `${labelOf(classes, c.classId)}${c.armId ? ' ' + labelOf(arms, c.armId) : ''}`.trim() }); }
  const subjectIds = [t.subjectId, ...(Array.isArray(t.subjectIds) ? t.subjectIds : [])].filter(Boolean);
  return { classes: out, subjects: [...new Set(subjectIds)].map((id) => labelOf(subs, id)) };
}
HANDLERS['teacher.classes'] = async (R) => {
  requireSchool(R);
  const { classes, subjects } = await teacherClassList(R);
  if (!classes.length && !subjects.length) return { text: 'You have not been assigned any classes or subjects yet. Please ask your school admin to assign them.' };
  return { text: `${classes.length ? `Your classes: ${classes.map((c) => c.label).join(', ')}.` : 'No classes assigned yet.'}${subjects.length ? `\nYour subject${subjects.length > 1 ? 's' : ''}: ${subjects.join(', ')}.` : ''}` };
};
HANDLERS['teacher.students'] = async (R) => {
  requireSchool(R);
  const { classes } = await teacherClassList(R);
  if (!classes.length) return { text: 'You have no assigned classes yet, so I cannot count your students.' };
  const counts = await studentCounts(R); let total = 0;
  const lines = classes.map((c) => { const n = c.armId ? (counts.byClassArm[`${c.classId}_${c.armId}`] || 0) : (counts.byClass[c.classId] || 0); total += n; return `• ${c.label}: ${n}`; });
  return { text: `Active students in your classes:\n${lines.join('\n')}\nTotal: ${total}` };
};
HANDLERS['teacher.clock'] = async () => ({ text: 'Open the menu (☰ on a phone) and use Clock In / Clock Out under "Staff attendance", just above Sign Out.' });

/* school admin + offices */
HANDLERS['admin.stats'] = async (R) => {
  requireSchool(R);
  const c = await studentCounts(R);
  return { text: `The school has ${c.students} active student${c.students === 1 ? '' : 's'}, ${c.teachers} teacher${c.teachers === 1 ? '' : 's'} and ${c.classes} class${c.classes === 1 ? '' : 'es'}${c.pending ? `. ${c.pending} student registration${c.pending === 1 ? ' is' : 's are'} waiting for approval` : ''}.` };
};
HANDLERS['admin.approvals'] = async (R) => {
  requireSchool(R);
  const approvals = require('./approvals');
  const out = await approvals.list({ id: R.ctx.schoolId }, schoolActor(R));
  const c = out.counts || {};
  if (!c.needsMe && !c.pending) return { text: 'Nothing is waiting for your decision right now.' };
  const top = (out.requests || []).filter((r) => r.canDecide || r.canFinalise).slice(0, 3).map((r) => `• ${trunc(r.title || r.typeLabel || r.type || 'Request', 80)}${r.requesterName ? ' — from ' + r.requesterName : ''}`);
  return { text: `${c.needsMe} request${c.needsMe === 1 ? ' needs' : 's need'} your decision and ${c.pending} ${c.pending === 1 ? 'is' : 'are'} pending in total.${top.length ? '\n' + top.join('\n') : ''}\nOpen "Approvals" in your portal to act on them.` };
};
HANDLERS['admin.admissions'] = async (R) => {
  requireSchool(R);
  const { applications } = await require('./admissions').listAdmissions({ id: R.ctx.schoolId });
  if (!applications.length) return { text: 'There are no admission applications yet.' };
  const by = {}; applications.forEach((a) => { const s = String(a.status || 'pending').toLowerCase(); by[s] = (by[s] || 0) + 1; });
  return { text: `There ${applications.length === 1 ? 'is 1 application' : `are ${applications.length} applications`}: ${Object.entries(by).map(([s, n]) => `${n} ${s}`).join(', ')}.${by.pending ? ' Open "Admissions" to review the pending ones.' : ''}` };
};
HANDLERS['admin.pendingStudents'] = async (R) => {
  requireSchool(R);
  const c = await studentCounts(R);
  return { text: c.pending ? `${c.pending} student registration${c.pending === 1 ? ' is' : 's are'} waiting for approval.` : 'No student registrations are waiting for approval.' };
};
HANDLERS['admin.payments'] = async (R) => {
  requireSchool(R);
  const { payments } = await require('./bursar').listPendingFeePayments({ id: R.ctx.schoolId });
  if (!payments.length) return { text: 'No manual fee payments are waiting for confirmation.' };
  const total = payments.reduce((n, p) => n + (Number(p.amount) || 0), 0);
  return { text: `${payments.length} fee payment${payments.length === 1 ? ' is' : 's are'} waiting for confirmation, worth ${naira(total)} in total. Open the Bursar section to approve or reject them.` };
};
HANDLERS['admin.staff'] = async (R) => {
  requireSchool(R);
  let o;
  try { o = await require('./staffHr').overview({ id: R.ctx.schoolId }, schoolActor(R)); }
  catch { throw new AccessError('Staff records are not available to your office.', 'NOT_FOR_OFFICE'); }
  const c = o.counts || {};
  return { text: `Staff: ${c.total} in total (${c.teaching} teaching, ${c.nonTeaching} non-teaching). Clocked in today: ${c.clockedIn}. On leave today: ${c.onLeave}.` };
};
HANDLERS['office.about'] = async (R) => {
  const cat = require('./officeCatalog'); const o = cat.OFFICES[R.ctx.officeType]; const resp = cat.RESPONSIBILITIES[R.ctx.officeType];
  if (!o) return { text: 'I could not find the details of your office.' };
  const sec = (title, arr) => (arr && arr.length ? `${title}:\n${arr.map((x) => '• ' + x).join('\n')}` : '');
  return { text: [`${o.label}${o.tag ? ' — ' + o.tag : ''}`, resp ? sec('You do', resp.direct) : '', resp ? sec('You review / approve', resp.review) : '', resp ? sec('You keep an eye on', resp.supervise) : ''].filter(Boolean).join('\n\n') };
};

/* public */
HANDLERS['public.register'] = async () => ({ text: 'To register your school: open the registration page, fill in your school details and administrator information, then submit. A reviewer checks the application, and once approved your school administrator can sign in and set everything up (students, teachers, results and more).', links: [LINKS.register], suggestions: FOLLOW['public.register'] });
HANDLERS['public.verify'] = async () => ({ text: 'You can check that a document is genuine using the code printed on it (or its QR code). Choose what you want to verify — a result, a transcript or a certificate — enter the code, and the page shows the official record if it is genuine.', links: [LINKS.verifyResult, LINKS.verifyTranscript, LINKS.verifyCertificate], suggestions: FOLLOW['public.verify'] });
HANDLERS['public.findSchool'] = async () => ({ text: 'Use the school directory to look up a school on the platform.', links: [LINKS.findSchool] });
HANDLERS['public.about'] = async () => ({ text: 'TrustRecord (My School) is a school management and verification platform. Schools use it to manage students, results, fees and records, and anyone can verify results, transcripts and certificates issued through it.', links: [LINKS.about, LINKS.register], suggestions: FOLLOW['public.about'] });
HANDLERS['public.support'] = async () => ({ text: 'For help from a person, open the Support page and send your message — include your school name and a short description of the problem so it can be solved faster.', links: [LINKS.support] });

/* super admin */
HANDLERS['super.ai'] = async (R) => {
  const intelligence = require('./intelligence');
  const cfg = await intelligence.getPlatformAIConfig();
  const active = cfg.activeProvider || 'native';
  const keyed = Object.entries(cfg.providers || {}).filter(([, v]) => v && v.hasKey).map(([k]) => k);
  return { text: `Platform AI: ${cfg.enabled ? 'enabled' : 'disabled'}, active provider "${active}". Providers with a saved key: ${keyed.length ? keyed.join(', ') : 'none'}. Fallback: ${cfg.fallbackProvider || 'native'}.` };
};
HANDLERS['super.school'] = async (R) => {
  requireSchool(R);
  const [p, c] = await Promise.all([schoolProfile(R), studentCounts(R)]);
  return { text: `${p.name || R.ctx.schoolId}: ${c.students} active students, ${c.teachers} teachers, ${c.classes} classes, ${c.pending} registrations pending.` };
};

/* ─────────────────────────────── main entry points ──────────────────────────── */

function buildR(ctx) { return { ctx, cache: {} }; }

function unsureText(R) {
  const ex = (STARTERS[R.ctx.role] || []).slice(0, 3);
  return { text: `I'm not sure I understood that. ${roleBlurb(R.ctx)}${ex.length ? `\nTry asking, for example: "${ex.join('", "')}".` : ''}`, suggestions: STARTERS[R.ctx.role] || [] };
}

/** Understand the question and decide which intent (and entities) it is. */
async function understand(question, ctx, memory) {
  const R = buildR(ctx);
  const route_ = await route(question, R, memory);
  return { R, route: route_ };
}

/** Full native answer. Never returns raw records. */
async function respond({ question, ctx, memory, understood }) {
  const { R, route: rt } = understood || await understand(question, ctx, memory);
  let out;
  try {
    if (!rt.intent) out = unsureText(R);
    else {
      const h = HANDLERS[rt.intent];
      out = h ? await h(R, rt.entities || {}) : unsureText(R);
    }
  } catch (err) {
    if (err instanceof AccessError) out = { text: err.message, suggestions: STARTERS[ctx.role] || [] };
    else throw err;
  }
  const suggestions = (out.suggestions && out.suggestions.length ? out.suggestions : (FOLLOW[rt.intent] || STARTERS[ctx.role] || [])).slice(0, 4);
  return { text: String(out.text || ''), intent: rt.intent || 'UNKNOWN', confidence: rt.confidence, suggestions, links: out.links || [], memory: out.memory || (rt.intent ? { intent: rt.intent, entities: {} } : null) };
}

/** Verified, entitled facts for an external AI provider to phrase. Server-side only. */
async function factsFor({ ctx, understood }) {
  const R = understood ? understood.R : buildR(ctx);
  const f = {};
  const safe = async (k, fn) => { try { const v = await fn(); if (v != null) f[k] = v; } catch { /* a missing fact is fine */ } };
  if (!ctx.schoolId) return f;
  await safe('school', () => schoolProfile(R));
  if (['student', 'result_checker'].includes(ctx.role)) {
    await safe('results', async () => { const b = await resultsBundle(R); return { unlocked: b.unlocked.slice(0, 3), locked: b.locked.map((l) => ({ term: l.term, session: l.session, reason: l.reason })) }; });
    if (ctx.role === 'student') { await safe('attendance', () => attendanceFor(R)); await safe('fees', () => feesFor(R)); await safe('class', () => enrollmentFor(R)); }
  }
  if (ctx.role === 'teacher') await safe('assignment', () => teacherClassList(R));
  if (['school_admin', 'office'].includes(ctx.role)) await safe('statistics', () => studentCounts(R).then((c) => ({ students: c.students, teachers: c.teachers, classes: c.classes, pendingRegistrations: c.pending })));
  await safe('announcements', () => announcementsFor(R).then((l) => l.slice(0, 3).map((a) => ({ title: a.title, message: trunc(a.message, 200) }))));
  return f;
}

function welcomePayload(ctx, firstNameValue) {
  const hour = lagosNow().getUTCHours();
  const g = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  return { text: `${g}${firstNameValue ? ', ' + firstNameValue : ''}! ${roleBlurb(ctx)}`, suggestions: STARTERS[ctx.role] || [] };
}
async function welcome(ctx) { const R = buildR(ctx); return welcomePayload(ctx, await firstName(R)); }

module.exports = { respond, understand, factsFor, welcome, AccessError, STARTERS, __internals: { normalize, repairSpelling, route, resultsBundle, buildR, editDistance, INTENTS, pickResult } };
