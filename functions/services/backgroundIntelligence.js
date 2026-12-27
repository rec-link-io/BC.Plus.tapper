'use strict';

const crypto = require('crypto');
const { db } = require('../utils/firebase');
const providers = require('./aiProviders');
const { logAudit } = require('./audit');

const TERMINAL = new Set(['completed', 'approved', 'rejected', 'returned', 'withdrawn', 'acknowledged_final']);
const MAX_SCHOOLS_PER_RUN = 2;
const PROVIDER_TIMEOUT_MS = 8000;
const clean = (v, n = 500) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

function hash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function isDue(config, state, now) {
  if (!config || config.enabled !== true) return false;
  const interval = [1, 3, 6, 12, 24].includes(Number(config.intervalHours)) ? Number(config.intervalHours) : 6;
  return !state?.lastAttemptAt || now - Number(state.lastAttemptAt) >= interval * 3600000;
}
function compactSnapshot(schoolId, messages, auditRows, now) {
  const pending = messages.filter(m => !TERMINAL.has(String(m.status || '').toLowerCase()));
  const overdue = pending.filter(m => Number(m.dueAt || 0) > 0 && Number(m.dueAt) < now);
  const awaitingAcknowledgement = pending.filter(m => ['sent', 'seen'].includes(String(m.status || '').toLowerCase()) && m.kind !== 'request');
  const awaitingProgress = pending.filter(m => m.kind === 'instruction' && String(m.status || '').toLowerCase() === 'acknowledged');
  const stalled = pending.filter(m => {
    const age = now - Number(m.updatedAt || m.createdAt || now);
    const status = String(m.status || '').toLowerCase();
    return ((['sent', 'seen'].includes(status) && age >= 24 * 3600000) || (status === 'acknowledged' && m.kind === 'instruction' && age >= 72 * 3600000));
  });
  const dueSoon = pending.filter(m => Number(m.dueAt || 0) >= now && Number(m.dueAt || 0) <= now + 24 * 3600000);
  const activities = auditRows
    .filter(x => !/^AI background operational analysis/i.test(String(x.action || '')))
    .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0))
    .slice(0, 20)
    .map(x => ({ action: clean(x.action, 100), detail: clean(x.detail, 180), actor: clean(x.actorName || x.userEmail || x.user || '', 70), office: clean(x.officeName || x.office || '', 60), timestamp: Number(x.timestamp || 0) }));
  const item = m => ({ id: clean(m.id, 80), kind: clean(m.kind, 24), subject: clean(m.subject, 130), status: clean(m.status, 30), from: clean(m.fromOffice, 45), to: clean(m.toOffice, 45), priority: clean(m.priority, 20), createdAt: Number(m.createdAt || 0), updatedAt: Number(m.updatedAt || m.createdAt || 0), dueAt: Number(m.dueAt || 0) || null });
  const metrics = {
    messagesReviewed: messages.length,
    pending: pending.length,
    overdue: overdue.length,
    awaitingAcknowledgement: awaitingAcknowledgement.length,
    awaitingProgress: awaitingProgress.length,
    stalled: stalled.length,
    dueWithin24Hours: dueSoon.length,
    completedInWindow: messages.filter(m => TERMINAL.has(String(m.status || '').toLowerCase())).length,
  };
  const criticalItems = [...new Map([...overdue, ...stalled, ...awaitingProgress, ...dueSoon].map(m => [m.id, item(m)])).values()].slice(0, 35);
  return { schoolId, generatedAt: now, metrics, criticalItems, recentActivities: activities };
}
function hasMeaningfulSignals(snapshot) {
  const m = snapshot.metrics;
  return m.overdue > 0 || m.stalled > 0 || m.awaitingProgress > 0 || m.dueWithin24Hours > 0 || m.awaitingAcknowledgement >= 2 || snapshot.recentActivities.length >= 3;
}
function buildPrompt(school, snapshot) {
  return [
    'You are TrustRecord Background Operational Intelligence. Analyse one consolidated, server-collected school snapshot.',
    'Identify developing operational risks, delays, coordination gaps and early warning signals. Use only the supplied records. Do not invent facts, staff names, causes, dates or outcomes.',
    'Return a concise leadership report with: overallStatus (stable/watch/attention/critical), executiveSummary, alerts (maximum 5, each with title, severity, evidence, likelyImpact, recommendedNextStep), and outlook. If evidence is insufficient, say so. Recommendations are advisory only; do not claim to have sent messages or changed records.',
    `School: ${clean(school.schoolName || school.name || snapshot.schoolId, 120)} (${snapshot.schoolId})`,
    `Consolidated operational snapshot (JSON): ${JSON.stringify(snapshot)}`,
  ].join('\n\n');
}
async function callOnce(provider, apiKey, model, prompt) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Background AI provider timed out.')), PROVIDER_TIMEOUT_MS); });
  try {
    return await Promise.race([providers.callProvider(provider, apiKey, model, 'You are a careful operational risk analyst for a school management platform. Return grounded, concise analysis only.', prompt), timeout]);
  } finally { clearTimeout(timer); }
}
async function collect(schoolId, now) {
  const [messagesSnap, auditSnap, legacySnap] = await Promise.all([
    db.ref(`officeMessages/${schoolId}`).orderByChild('createdAt').limitToLast(250).once('value'),
    db.ref('auditLogs').orderByChild('schoolId').equalTo(schoolId).limitToLast(30).once('value'),
    db.ref(`auditLog/${schoolId}`).orderByChild('timestamp').limitToLast(30).once('value'),
  ]);
  const messages = [];
  if (messagesSnap.exists()) messagesSnap.forEach(c => { const v = c.val(); if (v && v.id) messages.push(v); });
  const audits = new Map();
  for (const snap of [auditSnap, legacySnap]) if (snap.exists()) snap.forEach(c => { const v = c.val() || {}; audits.set(`${v.action || ''}|${v.detail || ''}|${v.timestamp || 0}`, v); });
  return compactSnapshot(schoolId, messages, [...audits.values()], now);
}
async function processSchool(schoolId, aiConfig, now) {
  const config = aiConfig.backgroundMonitoring || {};
  const stateRef = db.ref(`aiBackgroundMonitoring/${schoolId}/state`);
  const state = (await stateRef.once('value')).val() || {};
  if (!isDue(config, state, now)) return { schoolId, status: 'not_due' };
  const provider = providers.canonical(aiConfig.activeProvider || 'native');
  if (provider === 'native' || aiConfig.enabled === false) {
    await stateRef.update({ lastAttemptAt: now, lastStatus: 'native_only', lastError: 'An external AI provider is not active. Native monitoring remains free.', checkedAt: now, nextCheckAt: now + 6 * 3600000 });
    return { schoolId, status: 'native_only' };
  }
  const providerConfig = aiConfig.providers?.[provider] || {};
  if (!providerConfig.apiKey || providerConfig.enabled === false) {
    await stateRef.update({ lastAttemptAt: now, lastStatus: 'provider_unavailable', lastError: 'The active AI provider is not configured.', checkedAt: now, nextCheckAt: now + 6 * 3600000 });
    return { schoolId, status: 'provider_unavailable' };
  }
  const lockRef = db.ref(`aiBackgroundMonitoring/${schoolId}/lock`);
  const lock = await lockRef.transaction(current => current && Number(current.expiresAt || 0) > now ? undefined : { token: crypto.randomBytes(12).toString('hex'), expiresAt: now + 15 * 60000 });
  if (!lock.committed) return { schoolId, status: 'locked' };
  const token = lock.snapshot.val().token;
  try {
    await stateRef.update({ lastAttemptAt: now, lastStatus: 'collecting', lastError: '' });
    const school = (await db.ref(`schools/${schoolId}`).once('value')).val();
    if (!school || school.status === 'suspended' || school.status === 'deleted') {
      await stateRef.update({ lastStatus: 'school_unavailable', lastError: 'The school is unavailable or suspended; background analysis was skipped.', checkedAt: now });
      return { schoolId, status: 'school_unavailable' };
    }
    const snapshot = await collect(schoolId, now);
    const fingerprint = hash({ metrics: snapshot.metrics, items: snapshot.criticalItems.map(x => [x.id, x.status, x.updatedAt, x.dueAt]), activities: snapshot.recentActivities.map(x => [x.action, x.detail, x.timestamp]) });
    if (fingerprint === state.lastFingerprint) {
      await stateRef.update({ lastStatus: 'no_change', checkedAt: now, lastError: '' });
      return { schoolId, status: 'no_change' };
    }
    if (!hasMeaningfulSignals(snapshot)) {
      await stateRef.update({ lastFingerprint: fingerprint, lastStatus: 'no_significant_signals', checkedAt: now, lastError: '' });
      return { schoolId, status: 'no_significant_signals' };
    }
    // Exactly one external provider call per eligible analysis cycle. No planner, fallback, or second-pass call.
    const report = await callOnce(provider, providerConfig.apiKey, providers.modelFor(provider, providerConfig.model), buildPrompt(school, snapshot));
    const reportText = clean(report, 9000);
    const reportId = `BG-${now.toString(36).toUpperCase()}-${fingerprint.slice(0, 10).toUpperCase()}`;
    const summary = reportText.replace(/\s+/g, ' ').slice(0, 850);
    const record = { id: reportId, schoolId, generatedAt: now, provider, model: providers.modelFor(provider, providerConfig.model), fingerprint, metrics: snapshot.metrics, report: reportText, summary, status: 'new', source: 'scheduled_background_analysis', actionsExecuted: false };
    await db.ref(`aiBackgroundMonitoring/${schoolId}/reports/${reportId}`).set(record);
    await stateRef.update({ lastFingerprint: fingerprint, lastAnalyzedAt: now, lastStatus: 'analysis_ready', lastSummary: summary, lastReportId: reportId, lastProvider: provider, lastMetrics: snapshot.metrics, lastError: '', checkedAt: now });
    await logAudit(schoolId, 'AI background operational analysis completed', `A consolidated background analysis identified ${snapshot.metrics.overdue} overdue, ${snapshot.metrics.stalled} stalled and ${snapshot.metrics.awaitingProgress} awaiting-progress item(s).`, 'TrustRecord AI', { office: 'school_administration', officeName: 'School Administration', actorName: 'TrustRecord AI', actorRole: 'system', entityId: reportId, metadata: { reportId, provider, alertStatus: 'new' } });
    return { schoolId, status: 'analysis_ready', reportId, provider };
  } catch (error) {
    await stateRef.update({ lastStatus: 'failed', lastError: clean(error.message, 240), checkedAt: now });
    return { schoolId, status: 'failed', error: clean(error.message, 180) };
  } finally {
    const current = (await lockRef.once('value')).val();
    if (current?.token === token) await lockRef.remove();
  }
}
async function runScheduledCycle(now = Date.now()) {
  const snap = await db.ref('ai/schools').once('value');
  if (!snap.exists()) return { processed: 0, results: [] };
  const candidates = [];
  snap.forEach(child => {
    const config = child.val() || {};
    if (config.backgroundMonitoring?.enabled === true) candidates.push({ schoolId: child.key, config, state: null });
  });
  candidates.sort((a, b) => Number(a.config.backgroundMonitoring?.lastScheduledAt || 0) - Number(b.config.backgroundMonitoring?.lastScheduledAt || 0));
  const results = [];
  for (const item of candidates.slice(0, MAX_SCHOOLS_PER_RUN)) {
    await db.ref(`ai/schools/${item.schoolId}/backgroundMonitoring/lastScheduledAt`).set(now);
    results.push(await processSchool(item.schoolId, item.config, now));
  }
  return { processed: results.length, enabledSchools: candidates.length, results };
}

module.exports = { runScheduledCycle, processSchool, collect, compactSnapshot, hasMeaningfulSignals, isDue, buildPrompt, __test: { hash, MAX_SCHOOLS_PER_RUN, PROVIDER_TIMEOUT_MS } };
