'use strict';

/**
 * TrustRecord AI provider layer (Phase 20 repair).
 *
 * Why connections used to fail, and what this file now does about it:
 *  - Pasted keys carried hidden spaces / quotes / "Bearer " prefixes  -> keys are sanitised before saving or use.
 *  - A key for one company was pasted under another company's name    -> the key prefix is checked and the
 *    person is told exactly which provider the key belongs to.
 *  - Retired model ids (e.g. claude-3-*, gemini-2.*) returned 404      -> legacy ids are migrated; if a model is
 *    still rejected the layer asks the provider what the key CAN use and retries automatically.
 *  - A slow provider hit the host's ~10 s limit with no message       -> every request has its own timeout and a
 *    clear "took too long" error; Gemini 3.x is sent with low thinking effort for fast answers.
 *  - Raw provider errors (quota, billing, region, bad key) were shown as-is -> they are classified with a plain
 *    explanation of what to do.
 * Gemini sends the key in the x-goog-api-key header, so it can never leak into a URL or log line.
 */

function clean(v, max = 1200) { return String(v == null ? '' : v).trim().slice(0, max); }

const GEMINI_DEFAULT = 'gemini-3.8-flash';          // GA, current Flash model
const GEMINI_CHAIN = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite'];
const ANTHROPIC_DEFAULT = 'claude-haiku-5-5';
const DEFAULTS = {
  native: 'schoolcore-native', openai: 'gpt-4o-mini', anthropic: ANTHROPIC_DEFAULT,
  google: GEMINI_DEFAULT, xai: 'grok-3-mini', claude: ANTHROPIC_DEFAULT, gemini: GEMINI_DEFAULT, grok: 'grok-3-mini'
};
const LABEL = { openai: 'ChatGPT / OpenAI', anthropic: 'Claude / Anthropic', google: 'Gemini / Google', xai: 'Grok / xAI' };
const ALIAS = { claude: 'anthropic', gemini: 'google', grok: 'xai' };
function canonical(p) { p = String(p || 'native').trim().toLowerCase(); return ALIAS[p] || p; }

function modelFor(p, m) {
  p = canonical(p);
  const requested = clean(m, 160).replace(/^models\//, '');
  if (p === 'google') {
    // Retired Gemini generations are upgraded transparently; any current/custom id is respected.
    if (!requested || /^gemini-(1\.|2\.|pro$|flash$)/i.test(requested)) return GEMINI_DEFAULT;
    return requested;
  }
  if (p === 'anthropic') {
    if (!requested || /^claude-(1|2|instant|3)/i.test(requested)) return ANTHROPIC_DEFAULT;   // claude-3-* are retired
    return requested;
  }
  return requested || DEFAULTS[p] || 'schoolcore-native';
}
function keyMask(k) { if (!k) return ''; k = String(k); return k.length <= 8 ? '••••••••' : k.slice(0, 4) + '••••••••' + k.slice(-4); }

/* ───────────── keys ───────────── */
function sanitizeKey(raw) {
  let k = String(raw == null ? '' : raw).trim();
  k = k.replace(/^(?:export\s+)?[A-Z_]*(?:API_?KEY|KEY|TOKEN)\s*=\s*/i, '');   // GEMINI_API_KEY=...
  k = k.replace(/^bearer\s+/i, '').replace(/^key\s*=\s*/i, '');
  k = k.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '');
  return k.replace(/[\s\u200B-\u200D\uFEFF]+/g, '').slice(0, 4000);
}
function detectKeyOwner(key) {
  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(key)) return 'google';
  if (/^sk-ant-/i.test(key)) return 'anthropic';
  if (/^xai-/i.test(key)) return 'xai';
  if (/^sk-/i.test(key)) return 'openai';
  return null;
}
/** Returns a plain-English problem, or '' when the key looks right for the chosen provider. */
function keyProblem(provider, key) {
  provider = canonical(provider);
  if (provider === 'native') return '';
  if (!key) return `No API key was provided for ${LABEL[provider] || provider}.`;
  if (/[^\x21-\x7E]/.test(key)) return 'The API key contains characters that are not allowed. Paste only the key itself.';
  if (key.length < 20) return 'That API key is too short — it looks incomplete. Copy the whole key.';
  const owner = detectKeyOwner(key);
  if (owner && owner !== provider) return `This looks like a ${LABEL[owner]} key, but ${LABEL[provider] || provider} is selected. Choose ${LABEL[owner]} as the provider, or paste a ${LABEL[provider]} key.`;
  return '';
}

/* ───────────── errors ───────────── */
function classify(provider, status, message, code) {
  const msg = String(message || ''); const p = canonical(provider);
  if (/insufficient_quota|exceeded your current quota|credit balance is too low|billing|out of credits|resource_exhausted|quota/i.test(msg + ' ' + code)) {
    return { code: 'QUOTA', hint: p === 'openai' ? 'Your OpenAI account has no available credit. Add a payment method / credit at platform.openai.com → Billing, then test again.' : p === 'anthropic' ? 'Your Anthropic account has no credit. Add credit in console.anthropic.com → Plans & Billing.' : p === 'google' ? 'This Gemini key has hit its quota. Check usage and billing in Google AI Studio.' : 'The account has no available credit or quota.' };
  }
  if (/api key not valid|api_key_invalid|invalid_api_key|incorrect api key|invalid x-api-key|authentication_error|invalid api key/i.test(msg + ' ' + code) || status === 401) return { code: 'KEY_INVALID', hint: 'The provider rejected this key. Create a fresh key and paste it again (no spaces).' };
  if (status === 403 || /permission|not allowed|not supported in your region|location is not supported|api has not been used|disabled/i.test(msg)) return { code: 'KEY_FORBIDDEN', hint: p === 'google' ? 'The key is not allowed to use the Gemini API. Use a key created in Google AI Studio (aistudio.google.com/apikey), and make sure the Generative Language API is enabled for its project and the key has no restriction blocking this server.' : 'The key does not have permission for this model or region. Check the provider dashboard.' };
  if (status === 404 || /model.*(not found|does not exist|not supported)|not_found|unknown model/i.test(msg)) return { code: 'MODEL_NOT_FOUND', hint: 'That model name is not available to this key.' };
  if (status === 429) return { code: 'RATE_LIMITED', hint: 'Too many requests right now. Wait a minute and try again.' };
  if (status >= 500) return { code: 'PROVIDER_DOWN', hint: 'The provider is having a temporary problem. Try again shortly.' };
  return { code: 'PROVIDER_ERROR', hint: '' };
}
function providerError(provider, status, body) {
  const b = (body && (body.error || body)) || {};
  const message = (typeof b === 'string' ? b : b.message) || `${LABEL[provider] || provider} request failed (${status}).`;
  const c = classify(provider, status, message, b.code || b.type || b.status || '');
  const e = new Error(`${LABEL[provider] || provider}: ${clean(message, 300)}${c.hint ? ` — ${c.hint}` : ''}`);
  return Object.assign(e, { status, code: c.code, hint: c.hint, providerMessage: message, retryModel: c.code === 'MODEL_NOT_FOUND' });
}
function timeoutError(provider, ms) { return Object.assign(new Error(`${LABEL[provider] || provider} took longer than ${Math.round(ms / 1000)} seconds to answer. Try again; if it keeps happening choose a faster model.`), { code: 'PROVIDER_TIMEOUT' }); }

async function http(provider, url, init, timeoutMs, fetchImpl) {
  const f = fetchImpl || fetch; const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const r = await f(url, { ...init, ...(ctl ? { signal: ctl.signal } : {}) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok !== false, status: r.status || (r.ok === false ? 400 : 200), json: j };
  } catch (e) {
    if (e && (e.name === 'AbortError' || /aborted/i.test(e.message || ''))) throw timeoutError(provider, timeoutMs);
    throw Object.assign(new Error(`Could not reach ${LABEL[provider] || provider}: ${clean(e && e.message, 120)}. Check the server's internet access.`), { code: 'NETWORK' });
  } finally { if (t) clearTimeout(t); }
}

/* ───────────── Gemini ───────────── */
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const gHeaders = (k) => ({ 'Content-Type': 'application/json', 'x-goog-api-key': k });
const isG3 = (m) => /^gemini-3/i.test(m);
function geminiCandidates(model) { const first = modelFor('google', model); return [first, ...GEMINI_CHAIN.filter(m => m !== first)]; }
const geminiOk = new Map();   // per warm function instance: key-fingerprint -> model that worked
const fp = (k) => String(k).slice(0, 6) + String(k).length + String(k).slice(-4);

function genConfig(model, opts) {
  const cfg = { maxOutputTokens: opts.maxOutputTokens || 4096 };
  if (isG3(model) && opts.thinking !== false) cfg.thinkingConfig = { thinkingLevel: opts.thinkingLevel || 'low' };
  if (opts.json) cfg.responseMimeType = 'application/json';
  return cfg;
}
async function geminiGenerate(apiKey, model, body, opts) {
  const timeout = opts.timeoutMs || 8500;
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  let r = await http('google', url, { method: 'POST', headers: gHeaders(apiKey), body: JSON.stringify(body) }, timeout, opts.fetch);
  // A model that does not understand thinkingConfig answers 400 — retry once without it.
  if (!r.ok && r.status === 400 && body.generationConfig && body.generationConfig.thinkingConfig && /thinking/i.test(JSON.stringify(r.json))) {
    const { thinkingConfig, ...rest } = body.generationConfig;
    r = await http('google', url, { method: 'POST', headers: gHeaders(apiKey), body: JSON.stringify({ ...body, generationConfig: rest }) }, timeout, opts.fetch);
  }
  if (!r.ok) throw providerError('google', r.status, r.json);
  return r.json;
}
const gParts = (j) => (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
async function listGeminiModels(apiKey, opts = {}) {
  const r = await http('google', `${GEMINI_BASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': apiKey } }, opts.timeoutMs || 6000, opts.fetch);
  if (!r.ok) throw providerError('google', r.status, r.json);
  return (r.json.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => String(m.name || '').replace(/^models\//, '')).filter(id => /^gemini-/.test(id) && !/(image|tts|embedding|live|robotics|computer|audio|vision)/i.test(id));
}
function bestFlash(ids) {
  const flash = ids.filter(i => /flash/.test(i) && !/lite/.test(i) && /^gemini-\d/.test(i));
  const ver = (i) => { const m = i.match(/^gemini-(\d+)(?:\.(\d+))?/); return m ? Number(m[1]) * 100 + Number(m[2] || 0) : 0; };
  return flash.sort((a, b) => ver(b) - ver(a) || (/preview/.test(a) ? 1 : -1))[0] || ids[0] || null;
}
async function callGemini(apiKey, model, system, user, opts = {}) {
  const warm = geminiOk.get(fp(apiKey));
  const order = warm && !opts.model_locked ? [warm, ...geminiCandidates(model).filter(m => m !== warm)] : geminiCandidates(model);
  const tried = []; let lastErr;
  for (const m of order) {
    try {
      const j = await geminiGenerate(apiKey, m, { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: genConfig(m, opts) }, opts);
      const text = gParts(j).filter(p => !p.thought).map(p => p.text || '').join('');
      if (text) { geminiOk.set(fp(apiKey), m); if (opts.report) opts.report.model = m; return text; }
      lastErr = new Error('Gemini returned an empty answer.'); tried.push(m);
    } catch (e) { lastErr = e; tried.push(m); if (!e.retryModel) throw e; }
  }
  // Every named model was refused: ask Google what this key can use, and take the newest Flash model.
  try {
    const ids = await listGeminiModels(apiKey, opts);
    const pick = bestFlash(ids.filter(i => !tried.includes(i)));
    if (pick) {
      const j = await geminiGenerate(apiKey, pick, { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: genConfig(pick, opts) }, opts);
      const text = gParts(j).filter(p => !p.thought).map(p => p.text || '').join('');
      if (text) { geminiOk.set(fp(apiKey), pick); if (opts.report) opts.report.model = pick; return text; }
    }
  } catch (e) { if (e.code !== 'MODEL_NOT_FOUND') lastErr = e; }
  throw lastErr || new Error('Gemini request failed.');
}

/* ───────────── OpenAI-compatible (OpenAI, xAI) ───────────── */
const needsCompletionTokens = (m) => /^(gpt-5|o\d|gpt-4\.1|chatgpt-5)/i.test(m);
async function callOpenAICompat(provider, base, apiKey, model, system, user, opts) {
  const timeout = opts.timeoutMs || 8500; const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  const build = (m, variant) => {
    const b = { model: m, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
    if (variant === 'completion' || (variant === 'auto' && provider === 'openai' && needsCompletionTokens(m))) b.max_completion_tokens = 1800; else b.max_tokens = 1800;
    if (!noTemp && !(provider === 'openai' && /^(gpt-5|o\d)/i.test(m))) b.temperature = 0.2;   // reasoning models only accept the default
    return b;
  };
  let variant = 'auto', m = model, picked = false, noTemp = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await http(provider, `${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(build(m, variant)) }, timeout, opts.fetch);
    if (r.ok) { if (opts.report) opts.report.model = m; return r.json.choices && r.json.choices[0] && r.json.choices[0].message && r.json.choices[0].message.content || 'No response was returned.'; }
    const text = JSON.stringify(r.json);
    if (r.status === 400 && /max_tokens/i.test(text) && /max_completion_tokens/i.test(text) && variant !== 'completion') { variant = 'completion'; continue; }
    if (r.status === 400 && /temperature/i.test(text) && /unsupported|does not support/i.test(text) && !noTemp) { noTemp = true; continue; }
    const err = providerError(provider, r.status, r.json);
    if (err.retryModel && !picked) {   // model retired/unknown: ask the provider which chat models this key has
      picked = true;
      const lm = await http(provider, `${base}/models`, { headers: { Authorization: `Bearer ${apiKey}` } }, 6000, opts.fetch).catch(() => null);
      const ids = lm && lm.ok ? (lm.json.data || []).map(x => x.id) : [];
      const pref = provider === 'openai' ? [/^gpt-5(\.\d+)?-mini$/, /^gpt-4\.1-mini$/, /^gpt-4o-mini$/, /^gpt-5(\.\d+)?$/, /^gpt-4o$/] : [/^grok-\d+(\.\d+)?-mini/, /^grok-\d/];
      const next = pref.map(rx => ids.find(i => rx.test(i))).find(Boolean);
      if (next && next !== m) { m = next; variant = 'auto'; continue; }
    }
    throw err;
  }
  throw new Error(`${LABEL[provider]} request failed.`);
}

/* ───────────── public API ───────────── */
async function callProvider(provider, apiKey, model, system, user, opts = {}) {
  provider = canonical(provider); model = modelFor(provider, model); apiKey = sanitizeKey(apiKey);
  if (provider === 'google') return callGemini(apiKey, model, system, user, opts);
  if (provider === 'openai') return callOpenAICompat('openai', 'https://api.openai.com/v1', apiKey, model, system, user, opts);
  if (provider === 'xai') return callOpenAICompat('xai', 'https://api.x.ai/v1', apiKey, model, system, user, opts);
  if (provider === 'anthropic') {
    const call = async (m) => http('anthropic', 'https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model: m, max_tokens: 1800, system, messages: [{ role: 'user', content: user }] }) }, opts.timeoutMs || 8500, opts.fetch);
    let r = await call(model);
    if (!r.ok && providerError('anthropic', r.status, r.json).retryModel && model !== ANTHROPIC_DEFAULT) { r = await call(ANTHROPIC_DEFAULT); if (r.ok && opts.report) opts.report.model = ANTHROPIC_DEFAULT; }
    else if (r.ok && opts.report) opts.report.model = model;
    if (!r.ok) throw providerError('anthropic', r.status, r.json);
    return (r.json.content || []).map(x => x.text || '').join('') || 'No response was returned.';
  }
  throw new Error(`Unsupported AI provider: ${provider}`);
}

async function testProvider(provider, apiKey, model, opts = {}) {
  provider = canonical(provider);
  if (provider === 'native') return { ok: true, provider, message: 'My School Native is ready.' };
  const key = sanitizeKey(apiKey); const problem = keyProblem(provider, key);
  if (problem) throw Object.assign(new Error(problem), { code: 'KEY_INVALID' });
  const started = Date.now(); const requested = modelFor(provider, model); const report = {};
  const answer = await callProvider(provider, key, requested, 'You are a connection test for My School. Reply with exactly: CONNECTION_OK', 'Connection test.', { ...opts, report, maxOutputTokens: 256, timeoutMs: opts.timeoutMs || 8500 });
  const used = report.model || requested;
  return {
    ok: true, provider, model: used, requestedModel: requested, switchedModel: used !== requested,
    latencyMs: Date.now() - started, response: clean(answer, 120),
    message: `${LABEL[provider] || provider} is connected and answering${used !== requested ? ` (your chosen model was unavailable, so ${used} was used and saved)` : ` using ${used}`}.`
  };
}

module.exports = { canonical, modelFor, keyMask, sanitizeKey, keyProblem, detectKeyOwner, callProvider, testProvider, listGeminiModels, classify, DEFAULTS, GEMINI_CHAIN, GEMINI_DEFAULT, LABEL };
