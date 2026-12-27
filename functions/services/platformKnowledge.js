'use strict';

/**
 * TrustRecord AI — platform self-knowledge (Phase 20).
 *
 * The assistant knows what TrustRecord is, what the platform contains, who can do what and how to do things.
 * Two uses:
 *   1. answer()         — deterministic answers to "what is TrustRecord / how do I … / what can you do",
 *                         so they work with NO AI key and can never be invented;
 *   2. promptSection()  — a compact, role-filtered briefing added to every provider prompt, so any connected
 *                         model (Gemini, ChatGPT, Claude, Grok) instantly "knows the system".
 * Every statement here is drawn from the platform's own pages and service catalogue. Nothing about pricing,
 * legal terms or live figures is stated — the assistant must look those up or say it does not know.
 */
const OFFICE_TYPES = (() => { try { return require('./officeCatalog').OFFICE_TYPES; } catch (_) { return {}; } })();

const IDENTITY = {
  name: 'TrustRecord',
  tagline: 'One Student. One Record. For Life.',
  what: 'TrustRecord is an education-technology brand building trusted digital infrastructure for schools and students: a permanent, verifiable academic identity that follows a student from primary school through university and into their working life.',
  founder: 'TrustRecord was founded by Justice Rowland.',
  base: 'It is based in Lagos, Nigeria.',
  flagship: 'Its flagship product is SchoolCore, an all-in-one school management system. Schools use SchoolCore to run admissions, student records, attendance, results, finance and communication — and through it they feed TrustRecord, the permanent academic identity network where every student owns one record for life.',
  values: ['Security — student data and academic records are protected at every layer.', 'Transparency — records are verifiable and auditable, free from hidden alterations.', 'Innovation — technology should make life easier for administrators, teachers and families.'],
  problem: 'Academic records are often trapped inside individual schools: paper files get lost, systems do not talk to each other, and universities and employers struggle to verify credentials. TrustRecord exists to fix that permanently.'
};

const MODULES = [
  { id: 'results', name: 'Results & report cards', text: 'Teachers submit scores; the school processes them into draft results, previews or corrects them, and publishes verified results with verification codes. Students and parents check results with a PIN, and anyone can verify a result.' },
  { id: 'transcripts', name: 'Transcripts & certificates', text: 'Official transcripts and certificates are generated from a student’s published records, can be requested, signed/stamped by the school, and verified publicly.' },
  { id: 'students', name: 'Students & enrolment', text: 'Each student has a permanent ID. Schools register, update, transfer, promote and graduate students (alumni) and manage portal passwords.' },
  { id: 'teachers', name: 'Teachers & staff', text: 'Teacher registration, subject and class assignment, form-teacher roles, timetable, clock-in/clock-out attendance, leave and HR records.' },
  { id: 'admissions', name: 'Admissions', text: 'Applications come in from the school website, are reviewed and moved through pending → reviewed → contacted → enrolled or declined.' },
  { id: 'exams', name: 'Examinations & CBT', text: 'Teachers draft exams and computer-based tests, the Examination Office approves them, students sit CBTs with attempt-integrity controls, and teachers mark and publish.' },
  { id: 'fees', name: 'Fees, wallet & finance', text: 'Fee structures, student payments, debtors, a school wallet, result-PIN purchases, withdrawals (approved by the platform), billing, procurement and a financial ledger.' },
  { id: 'offices', name: 'Office portals', text: 'Role-specific workspaces for each school office with their own responsibilities, an office communication centre, approvals and a central audit trail.' },
  { id: 'comms', name: 'Communication', text: 'School notices and announcements, newsletters, office-to-office messages with tracking and reminders.' },
  { id: 'website', name: 'School website & directory', text: 'Schools can publish a public website, appear in the Find School directory, and use a custom domain.' },
  { id: 'hub', name: 'Education Hub & partners', text: 'An education hub (news, universities, categories), a partner/commission programme, teacher network, and marketplace for result PINs.' },
  { id: 'ai', name: 'TrustRecord AI', text: 'This assistant: it answers questions from the school’s verified records, runs school-wide reports, and carries out supported actions after the person confirms them.' }
];

const ROLES = {
  school_admin: 'School Administrator — full control of the school: students, teachers, academics, results, fees, offices, settings and the AI Control Center.',
  office: 'Office user — a specific school office (for example Registrar, Examination, Bursar, Admissions, Principal). Each office sees and does only what its responsibilities allow.',
  teacher: 'Teacher — submits scores, takes attendance, manages exams and CBT marking, sees their classes and timetable, and requests score corrections.',
  student: 'Student — sees their own results, attendance, fees, timetable, announcements and CBTs.',
  result_checker: 'Result checker — a person who verified a result with a PIN and can ask about that verified result.',
  super_admin: 'Platform administrator — manages schools, wallets, withdrawals, pricing, partners and platform AI settings.',
  public: 'Visitor — can learn about TrustRecord, find a school, check or verify a result.'
};

const GUIDES = [
  { id: 'register_student', match: /\b(register|add|enrol+|enroll|create)\b.{0,25}\bstudent/i, roles: ['school_admin', 'office'], title: 'Register a student', steps: ['Just tell me: “Register student name: Amina Bello; class: JSS 1; gender: female”.', 'I show a summary and wait — you press Confirm.', 'Or in School Admin open Students → Register Student.'] },
  { id: 'publish_results', match: /\b(publish|process|upload)\b.{0,25}\bresults?|how .{0,20}results? (work|published)/i, roles: ['school_admin', 'teacher', 'office'], title: 'How results get published', steps: ['Teachers submit raw scores for their subjects.', 'The school processes them into draft results (you can preview and correct).', 'When correct, publish — only published results are final and visible to students.'] },
  { id: 'password', match: /\b(forgot|reset|change)\b.{0,20}password/i, roles: ['school_admin', 'office', 'teacher', 'student'], title: 'Passwords', steps: ['Students and teachers: the School Administrator (or Registrar for students) resets it — tell me “Reset password for student STU-123”.', 'The new login is shown once so it can be given to the person.'] },
  { id: 'transcript', match: /\btranscripts?\b/i, roles: ['school_admin', 'student', 'office'], title: 'Transcripts', steps: ['Students request a transcript from their portal; the school reviews, signs and issues it.', 'Anyone can verify an issued transcript on the Verify page.'] },
  { id: 'ai_connect', match: /\b(connect|add|set ?up|configure)\b.{0,25}\b(api key|ai|gemini|chatgpt|openai|claude|grok)\b/i, roles: ['school_admin', 'super_admin'], title: 'Connect an AI provider', steps: ['School Admin → AI Control Center → choose the provider, paste the key, press Save.', 'The key is tested immediately; if it works it is switched on automatically.', 'Without any key I still work in native mode using your school’s records.'] }
];

function officeList() { return Object.values(OFFICE_TYPES).slice(0, 30); }

/** Compact, role-filtered briefing for provider prompts. Static facts only. */
function promptSection(ctx = {}) {
  const role = String(ctx.role || 'public');
  const lines = [
    `About the platform: ${IDENTITY.name} — "${IDENTITY.tagline}". ${IDENTITY.what} ${IDENTITY.flagship}`,
    `Modules: ${MODULES.map((m) => `${m.name} (${m.text.split('.')[0]})`).join('; ')}.`,
    `Who uses it: ${ROLES[role] || ROLES.public}`
  ];
  if (['school_admin', 'office', 'super_admin'].includes(role)) lines.push(`School offices: ${officeList().join(', ')}.`);
  lines.push('You know this platform well. When asked about TrustRecord, SchoolCore, its features or how to do something, answer from this briefing and the verified facts. For anything not in the briefing or the facts (prices, policies, live figures) say you are not certain instead of guessing.');
  return lines.join('\n');
}

/* ───────────── deterministic answers ───────────── */
const rx = {
  whoAreYou: /\b(who|what)\s+(are|r)\s+you\b|\bintroduce yourself\b|\btell me about yourself\b|\bwhat is (trust ?record )?ai\b/i,
  whatIs: /\b(what|who)\s+(is|'s|are)\s+(trust\s?record|schoolcore|school\s?core|my\s?school)\b|\babout (trust\s?record|schoolcore)\b|\bwhat (does|do) (trust\s?record|schoolcore)\b|\btell me about (trust\s?record|schoolcore)\b/i,
  founder: /\b(who\s+(founded|created|built|owns|started)|founder\s+of|ceo\s+of)\b.{0,25}\b(trust\s?record|schoolcore|this (platform|app|system))\b/i,
  goals: /\b(mission|vision|goals?|purpose|values|why does trust\s?record exist|what problem)\b.{0,30}\b(trust\s?record|schoolcore|platform)?\b/i,
  can: /\bwhat (can|could|do) you (do|help|handle)\b|\bwhat (can|should) i (ask|say|do)\b|\bhow (can|do) you help\b|\byour (abilities|capabilities|features|skills)\b|\bshow me what you can do\b/i,
  features: /\b(features?|modules?|what (can|does) (the )?(platform|system|schoolcore) (do|have|offer))\b/i,
  offices: /\b(offices?|portals?)\b.{0,25}\b(available|exist|list|have|are there)\b|\bwhich offices\b|\blist (the )?offices\b/i,
  roles: /\b(who can use|who uses|who is (?:it|this|trust\s?record) for|user types?|types of users|kinds of users|roles? (?:on|in) the (?:platform|system))\b/i
};

function capabilityCards(ctx) {
  const role = ctx.role || 'public';
  const base = { type: 'list', title: 'What you can ask me', icon: '✦', items: [] };
  const add = (title, description, prompt) => base.items.push({ title, description, prompt });
  if (role === 'school_admin' || role === 'office') {
    add('A complete school report', 'Everything happening this week, across the whole school', 'Give me a complete report of everything happening in my school this week');
    add('Look anything up', 'Students, teachers, results, fees, admissions, exams, attendance', 'How many students do we have?');
    add('Do things for you', 'Register students and teachers, reset passwords, change admission status — you confirm first', 'Register student name: ; class: ; gender: ');
    add('Results pipeline', 'See what is unprocessed, drafted or published', 'Show result processing overview');
    add('Office coordination', 'See overdue or stalled office tasks', 'Monitor office coordination');
  } else if (role === 'teacher') {
    add('Your classes', 'Which classes and subjects you teach', 'Which classes do I teach?');
    add('Your timetable', 'Today’s lessons', 'What is on my timetable today?');
    add('Request a score correction', 'Ask the School Admin to review a score', 'Request score correction');
  } else if (role === 'student' || role === 'result_checker') {
    add('Your results', 'Latest results, strongest and weakest subjects', 'Show my latest result');
    add('Improve', 'Where to focus to do better', 'How can I improve?');
    add('Attendance & fees', 'See your attendance and fee status', 'What is my attendance?');
  } else {
    add('About TrustRecord', 'What the platform is and who it is for', 'What is TrustRecord?');
    add('Check a result', 'How to check or verify a result', 'How do I check a result?');
    add('Find a school', 'Search the school directory', 'How do I find a school?');
  }
  add('Learn about the platform', 'What TrustRecord is, its features and how to do things', 'What is TrustRecord and what can it do?');
  return base;
}

function answer(question, ctx = {}) {
  const q = String(question || '').trim(); if (!q || q.length > 300) return null;
  const role = ctx.role || 'public';
  const mk = (text, extra = {}) => ({ text, intent: 'PLATFORM_KNOWLEDGE', ...extra });
  if (rx.founder.test(q)) return mk(`${IDENTITY.founder} ${IDENTITY.base} ${IDENTITY.name}’s purpose: ${IDENTITY.problem}`, { suggestions: ['What is TrustRecord?', 'What can the platform do?'] });
  if (rx.whatIs.test(q)) {
    return mk(`${IDENTITY.name} — “${IDENTITY.tagline}”\n\n${IDENTITY.what}\n\n${IDENTITY.flagship}\n\n${IDENTITY.problem}\n\nWhat guides it: ${IDENTITY.values.join(' ')}`, { ui: [{ type: 'list', title: 'What the platform covers', icon: '▣', items: MODULES.map((m) => ({ title: m.name, description: m.text })) }], suggestions: ['What can you do for me?', 'Show me the offices'] });
  }
  if (rx.whoAreYou.test(q)) return mk(`I’m TrustRecord AI — the assistant built into ${IDENTITY.name}. I know the platform, your school’s verified records and what each person is allowed to do. I can answer questions, build school-wide reports, guide you through the system, and carry out supported actions once you confirm them. ${ROLES[role] ? `Right now I’m helping you as: ${ROLES[role]}` : ''}`, { ui: [capabilityCards(ctx)] });
  if (rx.can.test(q)) return mk('Here is what I can do for you. Tap any item, or just tell me what you need in your own words.', { ui: [capabilityCards(ctx)] });
  if (rx.goals.test(q) && /trust\s?record|platform|mission|vision|purpose/i.test(q)) return mk(`Mission: ${IDENTITY.what}\n\nWhy it exists: ${IDENTITY.problem}\n\nValues: ${IDENTITY.values.join(' ')}`);
  if (rx.offices.test(q) && ['school_admin', 'office', 'super_admin'].includes(role)) return mk(`The platform has ${officeList().length} office portals, each with its own responsibilities: ${officeList().join(', ')}.`, { ui: [{ type: 'list', title: 'School offices', icon: '🏢', items: officeList().map((n) => ({ title: n })) }] });
  if (rx.features.test(q) && /platform|system|schoolcore|trust ?record|feature|module/i.test(q)) return mk('Here is what the platform covers:', { ui: [{ type: 'list', title: 'Platform modules', icon: '▣', items: MODULES.map((m) => ({ title: m.name, description: m.text })) }] });
  if (rx.roles.test(q)) return mk('The platform serves these kinds of people:', { ui: [{ type: 'list', title: 'Who uses TrustRecord', icon: '👥', items: Object.entries(ROLES).map(([k, v]) => ({ title: k.replace(/_/g, ' '), description: v })) }] });
  const wantsHowTo = /\b(how|where|steps?|guide|explain|walk me|what is the process)\b/i.test(q) && !/[:=]/.test(q);
  for (const g of GUIDES) if (wantsHowTo && g.match.test(q) && g.roles.includes(role)) return mk(`${g.title}:\n${g.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`, { suggestions: ['What else can you do?'] });
  return null;
}

/** Floating, role-aware “you could ask…” prompts. `hour` lets the greeting feel timely. */
function suggestions(ctx = {}) {
  const role = ctx.role || 'public';
  if (role === 'school_admin') return [
    { label: 'Weekly school report', prompt: 'Give me a complete report of everything happening in my school this week', icon: '📈' },
    { label: 'What needs my attention?', prompt: 'What needs my attention today?', icon: '⚑' },
    { label: 'Result pipeline', prompt: 'Show result processing overview', icon: '📊' },
    { label: 'Pending admissions', prompt: 'Show pending admissions', icon: '📝' },
    { label: 'Finance this week', prompt: 'Give me a financial report for this week', icon: '💳' },
    { label: 'Register a student', prompt: 'Register student name: ; class: ; gender: ', icon: '🎓' },
    { label: 'What can you do?', prompt: 'What can you do for me?', icon: '✦' }
  ];
  if (role === 'office') return [
    { label: 'My office overview', prompt: 'Give me a report of what is happening for my office this week', icon: '📈' },
    { label: 'Pending tasks', prompt: 'Monitor office coordination', icon: '⚑' },
    { label: 'What can you do?', prompt: 'What can you do for me?', icon: '✦' }
  ];
  if (role === 'teacher') return [
    { label: 'My classes', prompt: 'Which classes do I teach?', icon: '🏫' }, { label: 'Today’s timetable', prompt: 'What is on my timetable today?', icon: '🕒' }, { label: 'What can you do?', prompt: 'What can you do for me?', icon: '✦' }
  ];
  if (role === 'student' || role === 'result_checker') return [
    { label: 'My latest result', prompt: 'Show my latest result', icon: '📊' }, { label: 'How can I improve?', prompt: 'How can I improve?', icon: '🚀' }, { label: 'My attendance', prompt: 'What is my attendance?', icon: '✅' }, { label: 'Announcements', prompt: 'Any school announcements?', icon: '📣' }
  ];
  if (role === 'super_admin') return [{ label: 'Platform overview', prompt: 'Give me an overview of the platform', icon: '📈' }, { label: 'What can you do?', prompt: 'What can you do for me?', icon: '✦' }];
  return [{ label: 'What is TrustRecord?', prompt: 'What is TrustRecord?', icon: '✦' }, { label: 'Check a result', prompt: 'How do I check a result?', icon: '📊' }, { label: 'Find a school', prompt: 'How do I find a school?', icon: '🏫' }];
}

module.exports = { answer, promptSection, suggestions, capabilityCards, IDENTITY, MODULES, ROLES, GUIDES };
