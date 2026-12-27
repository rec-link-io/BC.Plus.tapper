'use strict';

/**
 * TrustRecord AI — Phase 20: Universal Contextual Retrieval Engine
 *
 * The person asks for an outcome ("give me a complete report of everything happening in my school this week").
 * This engine decides WHICH parts of the platform matter, pulls them through the platform's own authorized
 * services/collections (school-scoped, role-gated), combines the verified results, ranks what needs attention
 * and returns an interactive report (Phase 10 card contract) the person can drill into with one tap.
 *
 * Boundaries (unchanged from Phases 18-19):
 *  - read-only; nothing here can write;
 *  - role, school and office come from the authenticated server context, never from the question or a model;
 *  - a generative model is OPTIONAL and only narrates the verified, aggregated figures it is handed — it never
 *    chooses what to read and never sees student/teacher names;
 *  - a domain that fails or is not permitted is reported as such, never guessed.
 */

const budgetSvc = require('./dataBudget');
const crypto = require('crypto');
const clean = (v, n = 200) => String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const DAY = 86400000;
const naira = (n) => '₦' + Math.round(num(n)).toLocaleString('en-NG');
const fmtDate = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/* ───────────── who may see which domain (mirrors each underlying service's own rules) ───────────── */
const LEAD = ['principal', 'vice_principal', 'head_teacher'];
const ACCESS = {
  students: ['registrar', 'student_affairs', 'school_administration', ...LEAD],
  teachers: ['human_resources', 'school_administration', ...LEAD],
  admissions: ['admissions', 'registrar', 'school_administration', ...LEAD],
  examinations: ['examination', ...LEAD],
  results: ['examination', 'registrar', ...LEAD],
  finance: ['bursar', 'school_administration', 'principal', 'vice_principal_admin'],
  offices: ['school_administration', ...LEAD],
  activity: ['school_administration', ...LEAD]
};
function allowed(domain, ctx) {
  if (!ctx || !ctx.schoolId) return false;
  if (ctx.role === 'school_admin') return true;
  if (ctx.role !== 'office') return false;
  const t = String(ctx.officeType || '').toLowerCase();
  return (ACCESS[domain] || []).some((k) => t === k || t.startsWith(k));
}

/* ───────────── understanding the request ───────────── */
const DOMAIN_WORDS = {
  students: /\b(students?|pupils?|learners?|enrol\w*|enroll\w*|alumni|class(?:es)?)\b/,
  teachers: /\b(teachers?|staff|attendance|clock(?:ed)?[- ]?in|leave|hr|lecturers?)\b/,
  admissions: /\b(admissions?|applicants?|applications?|prospective)\b/,
  examinations: /\b(exams?|examinations?|cbt|tests?|assessments?|question papers?)\b/,
  results: /\b(results?|scores?|grades?|marks?|publish\w*|report cards?|processing|drafts?)\b/,
  finance: /\b(fees?|financ\w*|money|wallet|payments?|paid|debtors?|revenue|income|bursar|pins?|billing|ledger|cash)\b/,
  offices: /\b(offices?|departments?|workflows?|coordination|tasks?|overdue|assignments?|delegat\w*)\b/,
  activity: /\b(activity|activities|audit|happened|changes?|actions?|history|logs?)\b/
};
const ALL_DOMAINS = ['students', 'teachers', 'admissions', 'examinations', 'results', 'finance', 'offices', 'activity'];
const BROAD = [
  /\b(complete|full|whole|overall|entire|comprehensive|general|detailed)\s+(report|overview|summary|picture|status|briefing|review|snapshot)\b/i,
  /\b(weekly|daily|monthly|executive|management|school|principal'?s?)\s+(report|briefing|summary|snapshot|digest|overview|review)\b/i,
  /\bwhat(?:'s| is| are)\s+(?:happening|going on|new)\b/i,
  /\beverything\b.{0,50}\b(happening|going on|school|new|status)\b/i,
  /\bhow\s+(?:is|are|'s)\s+(?:my|the|our)\s+school\b/i,
  /\b(?:state|health|status)\s+of\s+(?:my|the|our)\s+school\b/i,
  /\b(?:brief|update|catch)\s+me\b/i,
  /\b(?:school|overall)\s+(?:performance|health)\b/i,
  /\b(?:give|show|prepare|generate|make|write|compile)\s+(?:me\s+)?(?:a\s+|the\s+)?(?:\w+\s+){0,2}(?:report|briefing|overview|summary|digest|snapshot)\b.{0,40}\b(?:school|week|today|month|term|everything)\b/i
];
const WINDOW_WORDS = /\b(this|last|past|previous)\s+(week|month|\d+\s+days?)\b|\btoday\b|\byesterday\b|\bsince\s+(?:monday|yesterday|last)\b/i;
const OVERVIEW_WORDS = /\b(report|overview|summary|briefing|progress|performance|status|how\s+(?:is|are)|doing|trend|snapshot|digest|highlights?|happening|going on)\b/i;
const WRITE_WORDS = /^\s*(create|update|edit|delete|remove|register|add|approve|reject|send|publish|transfer|reset|change|assign|mark|suspend|reactivate|confirm|cancel)\b/i;

function planDomains(question) {
  const q = String(question || '').toLowerCase();
  if (BROAD.some((rx) => rx.test(q))) return { broad: true, domains: ALL_DOMAINS.slice() };
  const hit = ALL_DOMAINS.filter((d) => DOMAIN_WORDS[d].test(q));
  return { broad: false, domains: hit };
}
function isReportRequest(question) {
  const q = clean(question, 1200); if (!q || WRITE_WORDS.test(q)) return false;
  const plan = planDomains(q);
  if (plan.broad) return true;
  return plan.domains.length > 0 && WINDOW_WORDS.test(q) && OVERVIEW_WORDS.test(q);
}
function parseWindow(question, now = Date.now()) {
  const q = String(question || '').toLowerCase(); const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  let from = now - 7 * DAY, to = now, label = 'the past 7 days'; let m;
  if (/\byesterday\b/.test(q)) { from = startOfDay(now) - DAY; to = startOfDay(now); label = 'yesterday'; }
  else if (/\btoday\b/.test(q)) { from = startOfDay(now); label = 'today'; }
  else if (/\blast\s+week\b|\bprevious\s+week\b/.test(q)) { from = now - 14 * DAY; to = now - 7 * DAY; label = 'last week'; }
  else if (/\blast\s+month\b|\bprevious\s+month\b/.test(q)) { const d = new Date(now); from = new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(); to = new Date(d.getFullYear(), d.getMonth(), 1).getTime(); label = 'last month'; }
  else if (/\bthis\s+month\b/.test(q)) { const d = new Date(now); from = new Date(d.getFullYear(), d.getMonth(), 1).getTime(); label = 'this month'; }
  else if ((m = q.match(/\b(?:past|last)\s+(\d{1,3})\s+days?\b/))) { const n = Math.min(Math.max(Number(m[1]), 1), 120); from = now - n * DAY; label = `the past ${n} days`; }
  return { from, to, label, text: `${fmtDate(from)} – ${fmtDate(Math.min(to, now))}` };
}

/* ───────────── dependencies (injectable for tests) ───────────── */
function defaultDeps() {
  const lazy = (p) => { let m; return () => (m ||= require(p)); };
  return {
    db: () => require('../utils/firebase').db,
    dashboard: lazy('./dashboard'), resultControl: lazy('./resultControl'), admissions: lazy('./admissions'),
    examinations: lazy('./examinations'), officeComms: lazy('./officeComms'), ledger: lazy('./ledger'),
    walletEngine: lazy('./walletEngine'), billing: lazy('./billing')
  };
}
const inWindow = (t, w) => { const n = typeof t === 'string' ? Date.parse(t) : num(t); return n >= w.from && n <= w.to; };
function ask(prompt, label) { return { label: clean(label || prompt, 48), prompt }; }
const ago = (t, now) => { const d = Math.floor((now - t) / DAY); return d <= 0 ? 'today' : d === 1 ? '1 day ago' : `${d} days ago`; };

/* ───────────── collectors: each returns { metrics, items, alerts, table?, actions } ───────────── */
const COLLECTORS = {
  async students({ school, deps, now }) {
    const d = await deps.dashboard().loadDashboardData(school);
    const out = { metrics: [{ label: 'Active students', value: d.studentCount }, { label: 'Alumni', value: d.alumniCount }], items: [], alerts: [], actions: [ask('Show students by class', 'Students by class'), ask('Show student admission statistics', 'Enrolment stats')] };
    return out;
  },
  async teachers({ school, deps, win, now }) {
    const db = deps.db(); const d = await deps.dashboard().loadDashboardData(school);
    const out = { metrics: [{ label: 'Teachers', value: d.teacherCount }], items: [], alerts: [], actions: [ask('Show teacher attendance summary', 'Teacher attendance'), ask('Show pending leave requests', 'Leave requests')] };
    // Staff presence over the window (clock-ins), from the office attendance register.
    const days = Math.min(14, Math.max(1, Math.round((Math.min(win.to, now) - win.from) / DAY)));
    const dates = []; for (let i = 0; i < days; i++) dates.push(new Date(Math.min(win.to, now) - i * DAY).toISOString().slice(0, 10));
    const snaps = await Promise.all(dates.map((dt) => db.ref(`officeAttendance/${school.id}/${dt}`).once('value').catch(() => null)));
    let present = 0, counted = 0; snaps.forEach((s) => { if (s && s.exists()) { counted++; s.forEach((c) => { if ((c.val() || {}).clockIn) present++; }); } });
    if (counted) out.metrics.push({ label: 'Avg staff clocked in / day', value: Math.round(present / counted) });
    else out.items.push({ title: 'No clock-in records found in this period', description: 'Staff attendance data was empty for the selected days.' });
    const lv = await db.ref(`staffLeave/${school.id}`).once('value').catch(() => null);
    let pending = 0, newLeave = 0;
    if (lv && lv.exists()) lv.forEach((c) => { const v = c.val() || {}; if (v.status === 'pending') pending++; if (inWindow(v.createdAt, win)) newLeave++; });
    out.metrics.push({ label: 'Leave requests pending', value: pending }, { label: 'New leave requests', value: newLeave });
    if (pending) out.alerts.push({ level: 'attention', domain: 'teachers', text: `${pending} staff leave request${pending === 1 ? '' : 's'} awaiting a decision`, action: ask('Show pending leave requests') });
    return out;
  },
  async admissions({ school, deps, win, now }) {
    const r = await deps.admissions().listAdmissions(school); const apps = r.applications || [];
    const by = { pending: 0, reviewed: 0, contacted: 0, enrolled: 0, declined: 0 }; let fresh = 0, decided = 0, stale = 0;
    apps.forEach((a) => {
      const st = String(a.status || 'pending').toLowerCase(); by[st] = (by[st] || 0) + 1;
      if (inWindow(a.submittedAt, win)) fresh++;
      if (a.statusUpdatedAt && inWindow(a.statusUpdatedAt, win) && st !== 'pending') decided++;
      if (st === 'pending' && a.submittedAt && now - Date.parse(a.submittedAt) > 7 * DAY) stale++;
    });
    const out = { metrics: [{ label: 'New applications', value: fresh }, { label: 'Processed this period', value: decided }, { label: 'Awaiting review', value: by.pending }, { label: 'Enrolled (all time)', value: by.enrolled }], items: [], alerts: [], actions: [ask('Show pending admissions', 'Pending applications')] };
    if (stale) out.alerts.push({ level: 'attention', domain: 'admissions', text: `${stale} application${stale === 1 ? ' has' : 's have'} waited over 7 days without review`, action: ask('Show pending admissions') });
    else if (by.pending) out.alerts.push({ level: 'info', domain: 'admissions', text: `${by.pending} application${by.pending === 1 ? '' : 's'} awaiting review`, action: ask('Show pending admissions') });
    return out;
  },
  async examinations({ school, deps, win }) {
    const r = await deps.examinations().listExaminations(school, {}); const list = r.examinations || [];
    const count = (st) => list.filter((e) => String(e.status || '').toLowerCase() === st).length;
    const submitted = count('submitted') + count('pending'); const touched = list.filter((e) => inWindow(e.updatedAt, win)).length;
    const out = { metrics: [{ label: 'Exams & CBTs', value: list.length }, { label: 'Updated this period', value: touched }, { label: 'Awaiting approval', value: submitted }, { label: 'Approved', value: count('approved') }], items: [], alerts: [], actions: [ask('Show pending examinations', 'Pending exams')] };
    if (submitted) out.alerts.push({ level: 'attention', domain: 'examinations', text: `${submitted} examination${submitted === 1 ? '' : 's'} waiting for approval`, action: ask('Show pending examinations') });
    return out;
  },
  async results({ school, deps }) {
    const ov = await deps.resultControl().getProcessingOverview(school);
    const list = Array.isArray(ov) ? ov : (ov.rows || ov.batches || ov.groups || []);
    const t = list.reduce((a, r) => ({ raw: a.raw + num(r.rawRows), processedRaw: a.processedRaw + num(r.processedRawRows), pending: a.pending + num(r.unprocessedRows), drafts: a.drafts + num(r.drafts), published: a.published + num(r.published), stale: a.stale + (r.stale ? 1 : 0) }), { raw: 0, processedRaw: 0, pending: 0, drafts: 0, published: 0, stale: 0 });
    const out = { metrics: [{ label: 'Retained raw score rows', value: t.raw }, { label: 'Already processed raw rows', value: t.processedRaw }, { label: 'Awaiting processing', value: t.pending }, { label: 'Drafts not yet published', value: t.drafts }, { label: 'Published', value: t.published }], items: [], alerts: [], actions: [ask('Show result processing overview', 'Result pipeline'), ask('Show draft results', 'Draft results')] };
    out.table = { title: 'Result processing by class', columns: ['Class', 'Session / term', 'Retained raw rows', 'Processed raw rows', 'Awaiting', 'Drafts', 'Published'], rows: list.filter((r) => num(r.unprocessedRows) || num(r.drafts)).slice(0, 12).map((r) => [clean(r.className || 'Class', 40), `${clean(r.sessionName || '', 30)} ${clean(r.termName || '', 24)}`.trim(), num(r.rawRows), num(r.processedRawRows), num(r.unprocessedRows), num(r.drafts), num(r.published)]) };
    if (t.pending) out.alerts.push({ level: 'attention', domain: 'results', text: `${t.pending} score row${t.pending === 1 ? '' : 's'} still waiting to be processed`, action: ask('Show raw scores awaiting processing') });
    if (t.drafts) out.alerts.push({ level: 'attention', domain: 'results', text: `${t.drafts} draft result${t.drafts === 1 ? '' : 's'} not yet published`, action: ask('Show draft results') });
    if (t.stale) out.alerts.push({ level: 'warning', domain: 'results', text: `${t.stale} result batch${t.stale === 1 ? '' : 'es'} changed after processing and need reprocessing`, action: ask('Show result processing overview') });
    const corr = await deps.db().ref(`ai/resultCorrectionRequests/${school.id}`).once('value').catch(() => null);
    let pc = 0; if (corr && corr.exists()) corr.forEach((c) => { if ((c.val() || {}).status === 'pending') pc++; });
    if (pc) { out.metrics.push({ label: 'Correction requests', value: pc }); out.alerts.push({ level: 'attention', domain: 'results', text: `${pc} teacher score-correction request${pc === 1 ? '' : 's'} awaiting review`, action: ask('Show pending result correction requests') }); }
    return out;
  },
  async finance({ school, deps, win, now, env }) {
    const out = { metrics: [], items: [], alerts: [], actions: [ask('Show students with outstanding fees', 'Debtors'), ask('What is my wallet balance?', 'Wallet')] };
    const [dash, wallet, entries] = await Promise.all([
      deps.dashboard().loadDashboardData(school).catch(() => null),
      deps.walletEngine().getWalletBalance('school', school.id).catch(() => null),
      deps.ledger().getEntriesForOwner('school', school.id, (env && env.limits ? env.limits.ledgerRows : 100)).catch(() => [])
    ]);
    if (wallet) out.metrics.push({ label: 'Wallet balance', value: naira(wallet.balance) });
    let cin = 0, cout = 0, n = 0;
    (entries || []).forEach((e) => { if (!inWindow(e.createdAt || e.timestamp, win)) return; n++; const amt = num(e.amount); if (/credit|in/i.test(String(e.direction || e.type || ''))) cin += amt; else if (/debit|out/i.test(String(e.direction || e.type || ''))) cout += amt; });
    out.metrics.push({ label: 'Money in (period)', value: naira(cin) }, { label: 'Money out (period)', value: naira(cout) }, { label: 'Wallet transactions', value: n });
    if (dash) { out.metrics.push({ label: 'Students owing fees', value: dash.debtorsCount }, { label: 'Unused result PINs', value: dash.unusedPinsCount }); if (dash.debtorsCount) out.alerts.push({ level: 'attention', domain: 'finance', text: `${dash.debtorsCount} student${dash.debtorsCount === 1 ? '' : 's'} with outstanding fees this session`, action: ask('Show students with outstanding fees') }); }
    const bills = await deps.billing().listSchoolBillings(school, {}).catch(() => ({ billings: [] }));
    const open = (bills.billings || []).filter((b) => !/paid|cancel/i.test(String(b.status || ''))).length;
    if (open) { out.metrics.push({ label: 'Unpaid billings', value: open }); out.alerts.push({ level: 'attention', domain: 'finance', text: `${open} billing${open === 1 ? '' : 's'} not yet paid`, action: ask('Show unpaid billings') }); }
    return out;
  },
  async offices({ school, deps }) {
    const m = await deps.officeComms().monitorCoordination(school, {}); const s = m.stats || {};
    const out = { metrics: [{ label: 'Open office tasks', value: num(s.pending) }, { label: 'Overdue', value: num(s.overdue) }, { label: 'Awaiting acknowledgement', value: num(s.unacknowledged) }, { label: 'Stalled', value: num(s.stalled) }], items: [], alerts: [], actions: [ask('Monitor office coordination', 'Office monitor')] };
    (m.items || []).filter((x) => !x.terminal && (x.overdue || x.stalled)).slice(0, 5).forEach((x) => out.items.push({ title: clean(`${x.subject || 'Office message'} · ${x.toLabel || x.toOffice || 'Office'}`, 90), description: x.overdue ? 'Overdue' : 'Stalled', status: x.status }));
    if (num(s.overdue)) out.alerts.push({ level: 'warning', domain: 'offices', text: `${num(s.overdue)} office task${num(s.overdue) === 1 ? ' is' : 's are'} overdue`, action: ask('Monitor office coordination') });
    if (num(s.stalled)) out.alerts.push({ level: 'attention', domain: 'offices', text: `${num(s.stalled)} office task${num(s.stalled) === 1 ? ' has' : 's have'} stalled`, action: ask('Monitor office coordination') });
    return out;
  },
  async activity({ school, deps, win, env }) {
    const snap = await deps.db().ref('auditLogs').orderByChild('schoolId').equalTo(school.id).limitToLast(env.limits.auditRows).once('value');
    const rows = []; if (snap.exists()) snap.forEach((c) => { const v = c.val() || {}; if (inWindow(v.timestamp, win)) rows.push(v); });
    const groups = {}; rows.forEach((r) => { const k = clean(r.action || 'Activity', 60); groups[k] = (groups[k] || 0) + 1; });
    const top = Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 6);
    return { metrics: [{ label: 'Recorded actions', value: rows.length }, { label: 'Different activity types', value: top.length }], items: top.map(([k, v]) => ({ title: k, description: `${v} time${v === 1 ? '' : 's'}`, value: v })), alerts: [], actions: [ask('Show recent school activity', 'Recent activity')], note: rows.length >= env.limits.auditRows ? `Showing the latest ${env.limits.auditRows} recorded actions.` : '' };
  }
};
const META = {
  students: { label: 'Students', icon: '🎓' }, teachers: { label: 'Teachers & staff', icon: '👩‍🏫' }, admissions: { label: 'Admissions', icon: '📝' },
  examinations: { label: 'Examinations', icon: '🧪' }, results: { label: 'Results', icon: '📊' }, finance: { label: 'Finance', icon: '💳' },
  offices: { label: 'Office coordination', icon: '🏢' }, activity: { label: 'School activity', icon: '🕒' }
};

/** One dashboard read per school per window — a report used to trigger it three times. */
function budgeted(deps, schoolId, limits, shared) {
  const st = shared ? budgetSvc.store('dashboard') : new Map();
  const dash = deps.dashboard;
  return { ...deps, dashboard: () => ({ ...dash(), loadDashboardData: (school) => budgetSvc.cached(st, `${(school && school.id) || schoolId}`, limits.dashboardCacheMs, () => dash().loadDashboardData(school), 100) }) };
}
function withTimeout(p, ms) { let t; const to = new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('timed out'), { code: 'TIMEOUT' })), ms); }); return Promise.race([p, to]).finally(() => clearTimeout(t)); }

/* ───────────── composing the report ───────────── */
const LEVEL = { warning: 0, attention: 1, info: 2 };
function nativeSummary(win, results, alerts, skipped) {
  const ok = results.filter((r) => r.ok); const parts = [];
  const get = (d, label) => { const r = ok.find((x) => x.id === d); const m = r && r.data.metrics.find((x) => x.label === label); return m ? m.value : null; };
  const stu = get('students', 'Active students'), tch = get('teachers', 'Teachers');
  if (stu != null || tch != null) parts.push(`The school has ${stu != null ? `${stu} active students` : ''}${stu != null && tch != null ? ' and ' : ''}${tch != null ? `${tch} teachers` : ''}.`);
  const apps = get('admissions', 'New applications'); if (apps != null) parts.push(`${apps} new admission application${apps === 1 ? '' : 's'} came in during ${win.label}.`);
  const pend = get('results', 'Awaiting processing'), drafts = get('results', 'Drafts not yet published'); if (pend != null) parts.push(`On results, ${pend} score rows await processing and ${drafts || 0} drafts are unpublished.`);
  const inn = get('finance', 'Money in (period)'); if (inn != null) parts.push(`Wallet money in during ${win.label}: ${inn}.`);
  const top = alerts.slice(0, 3); parts.push(top.length ? `Most important: ${top.map((a) => a.text).join('; ')}.` : 'Nothing urgent needs your attention right now.');
  if (skipped.length) parts.push(`Not available to your role or temporarily unreadable: ${skipped.join(', ')}.`);
  return parts.join(' ');
}
function buildCards(win, results, alerts, plan) {
  const cards = [];
  const headline = [];
  results.filter((r) => r.ok).forEach((r) => { const m = r.data.metrics[0]; if (m) headline.push({ label: `${META[r.id].icon} ${m.label}`, value: m.value }); });
  if (plan.broad && headline.length) cards.push({ type: 'metrics', title: 'School snapshot', subtitle: `${win.label} · ${win.text}`, icon: '✦', items: headline.slice(0, 8) });
  if (alerts.length) cards.push({ type: 'list', title: `Needs your attention (${alerts.length})`, icon: '⚑', items: alerts.slice(0, 8).map((a) => ({ title: a.text, description: META[a.domain] ? META[a.domain].label : '', status: a.level === 'warning' ? 'Urgent' : a.level === 'attention' ? 'Action' : 'Info' })), actions: alerts.slice(0, 4).map((a, i) => ({ ...a.action, label: clean(a.action.label || a.text, 40), primary: i === 0 })) });
  results.forEach((r) => {
    if (!r.ok) return;
    const c = { type: 'metrics', title: META[r.id].label, subtitle: win.label, icon: META[r.id].icon, items: r.data.metrics.slice(0, 8), actions: (r.data.actions || []).slice(0, 3) };
    if (r.data.note) c.note = r.data.note;
    cards.push(c);
    if (r.data.table && r.data.table.rows.length) cards.push({ type: 'table', title: r.data.table.title, columns: r.data.table.columns, rows: r.data.table.rows, previewLabel: 'Open details' });
    else if (r.id === 'activity' && r.data.items.length) cards.push({ type: 'list', title: 'What happened', icon: '🕒', items: r.data.items.map((i) => ({ title: i.title, description: i.description })) });
    else if (r.id === 'offices' && r.data.items.length) cards.push({ type: 'list', title: 'Office items needing follow-up', icon: '🏢', items: r.data.items });
  });
  return cards;
}
function factsForModel(win, results, alerts) {
  return { period: win.label, domains: results.filter((r) => r.ok).map((r) => ({ domain: META[r.id].label, figures: r.data.metrics.map((m) => `${m.label}: ${m.value}`) })), attention: alerts.slice(0, 10).map((a) => a.text), unavailable: results.filter((r) => !r.ok).map((r) => META[r.id].label) };
}

async function run(opts) {
  const { question, ctx } = opts; const shared = !opts.deps;
  if (!ctx || !ctx.schoolId) return null;
  const deps0 = opts.deps || defaultDeps();
  const limits = opts.limits || await budgetSvc.limitsFor(deps0.db());
  const useCache = opts.useCache !== undefined ? opts.useCache : shared;
  if (!useCache) return runUncached({ ...opts, deps: deps0, limits, shared });
  const win = parseWindow(question, opts.now || Date.now());
  const bucket = Math.floor((opts.now || Date.now()) / limits.reportCacheMs);
  const key = crypto.createHash('sha1').update([ctx.schoolId, ctx.role, ctx.officeType || '', planDomains(question).domains.join(','), win.label, bucket].join('|')).digest('hex');
  const st = budgetSvc.store('report'); const hit = st.get(key);
  if (hit && hit.exp > Date.now()) return { ...(await hit.promise), fromCache: true };   // repeated question: zero database reads, no budget used
  const gate = budgetSvc.take(`reports:${ctx.schoolId}`, limits.reportsPerDay, 24 * 3600e3);
  if (!gate.ok) return { answer: 'Data Protection Mode has reached today’s limit for school-wide reports on this account, to keep database usage low. Individual questions still work, and an earlier report can be re-opened. The limit resets automatically.', intent: 'REPORT_LIMIT', tool: 'retrieval.report', provider: 'native', intelligenceMode: 'retrieval', ui: [], suggestions: ['Show pending admissions', 'Show result processing overview'] };
  return budgetSvc.cached(st, key, limits.reportCacheMs, () => runUncached({ ...opts, deps: deps0, limits, shared }), 200);
}
async function runUncached({ question, ctx, now = Date.now(), deps, getSchool, narrate, limits, shared }) {
  const startedAt = Date.now(); const HOST_BUDGET_MS = 9000;
  deps = budgeted(deps, ctx.schoolId, limits, shared);
  const plan = planDomains(question); const win = parseWindow(question, now);
  if (!plan.domains.length) return null;
  const permitted = plan.domains.filter((d) => allowed(d, ctx)); const denied = plan.domains.filter((d) => !allowed(d, ctx));
  if (!permitted.length) return { answer: 'That report draws on records your role does not have access to. A School Administrator or the responsible office can run it.', intent: 'REPORT_FORBIDDEN', tool: 'retrieval.report', provider: 'native', intelligenceMode: 'retrieval', ui: [], suggestions: [] };
  const school = getSchool ? await getSchool(ctx.schoolId) : await require('../utils/auth').getSchool(ctx.schoolId);
  const settled = await Promise.all(permitted.map(async (id) => {
    try { return { id, ok: true, data: await withTimeout(COLLECTORS[id]({ school, deps, win, now, ctx, env: { limits } }), 7000) }; }
    catch (e) { return { id, ok: false, error: e && e.code === 'TIMEOUT' ? 'took too long' : 'could not be read' }; }
  }));
  const alerts = settled.filter((r) => r.ok).flatMap((r) => r.data.alerts).sort((a, b) => (LEVEL[a.level] - LEVEL[b.level]));
  const skipped = [...settled.filter((r) => !r.ok).map((r) => META[r.id].label), ...(plan.broad ? denied.map((d) => META[d].label) : [])];
  let summary = nativeSummary(win, settled, alerts, skipped); let provider = 'native', mode = 'retrieval';
  const remaining = HOST_BUDGET_MS - (Date.now() - startedAt);
  const narrGate = narrate ? budgetSvc.take(`narrate:${ctx.schoolId}`, limits.narrationsPerHour, 3600e3) : { ok: false };
  if (narrate && narrGate.ok && remaining > 2500 && settled.some((r) => r.ok)) {
    try { const facts = factsForModel(win, settled, alerts); const fkey = crypto.createHash('sha1').update(JSON.stringify(facts)).digest('hex'); const n = await budgetSvc.cached(budgetSvc.store('narration'), fkey, limits.narrationCacheMs, () => narrate(facts, Math.min(4500, remaining - 800)), 100); if (n && String(n).trim().length > 40) { summary = clean(n, 1600); provider = 'external'; mode = 'retrieval_narrated'; } } catch (_) { /* native summary stands */ }
  }
  const cards = buildCards(win, settled, alerts, plan);
  const follow = [];
  if (alerts[0]) follow.push(alerts[0].action.prompt);
  if (plan.broad) follow.push('Show last week’s report', 'Show me the financial report for this month');
  return {
    answer: `${plan.broad ? 'Here is your school report' : 'Here is what I found'} for ${win.label} (${win.text}).\n\n${summary}`,
    ui: cards.slice(0, 14), intent: 'CONTEXTUAL_REPORT', tool: 'retrieval.report', provider, intelligenceMode: mode, confidence: 1, action: false,
    suggestions: follow.slice(0, 4), report: { window: { from: win.from, to: Math.min(win.to, now), label: win.label }, domains: settled.map((r) => ({ id: r.id, ok: r.ok })), alerts: alerts.length, generatedAt: now }
  };
}


/* ───────────── proactive "pulse": what the person will probably want next, before they ask ───────────── */
async function pulse({ ctx, deps, getSchool, now = Date.now(), limits }) {
  if (!ctx || !ctx.schoolId || !(ctx.role === 'school_admin' || ctx.role === 'office')) return { prompts: [], alerts: [] };
  const shared = !deps; deps = deps || defaultDeps(); limits = limits || await budgetSvc.limitsFor(deps.db()); deps = budgeted(deps, ctx.schoolId, limits, shared);
  const pulseCache = budgetSvc.store('pulse'); const key = `${ctx.schoolId}:${ctx.role}:${ctx.officeType || ''}:${limits ? limits.pulseDomains.length : 0}`; const hit = pulseCache.get(key);
  if (hit && now - hit.at < limits.pulseCacheMs) return hit.value;
  const school = getSchool ? await getSchool(ctx.schoolId) : await require('../utils/auth').getSchool(ctx.schoolId);
  const win = parseWindow('this week', now); const ids = limits.pulseDomains.filter((d) => allowed(d, ctx));
  const settled = await Promise.all(ids.map(async (id) => { try { return await withTimeout(COLLECTORS[id]({ school, deps, win, now, ctx, env: { limits } }), 4500); } catch (_) { return null; } }));
  const alerts = settled.filter(Boolean).flatMap((r) => r.alerts).sort((a, b) => LEVEL[a.level] - LEVEL[b.level]).slice(0, 5);
  const value = { alerts: alerts.map((a) => ({ text: a.text, level: a.level })), prompts: alerts.map((a) => ({ label: clean(a.text, 70), prompt: a.action.prompt, icon: a.level === 'warning' ? '⚠️' : '⚑', badge: a.level === 'warning' ? 'Urgent' : '' })) };
  pulseCache.set(key, { at: now, value }); return value;
}

module.exports = { run, pulse, isReportRequest, planDomains, parseWindow, allowed, COLLECTORS, ACCESS, ALL_DOMAINS, __internals: { nativeSummary, buildCards, factsForModel, defaultDeps } };
