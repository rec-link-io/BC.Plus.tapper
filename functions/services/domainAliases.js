'use strict';

/**
 * School-owned custom domain aliases.
 * The Netlify token is only ever read on the server. Firebase keeps a global
 * hostname -> website slug mapping (for the existing branded-domain resolver)
 * and a school-scoped ownership index for the manager UI.
 */
const { db } = require('../utils/firebase');
const secrets = require('../config/secrets');
const websiteSubscription = require('./websiteSubscription');

const PLATFORM_DOMAINS = [
  'school.trustrecord.school',
  'admin.trustrecord.school',
  'myschool.trustrecord.school',
  'schoolcore.trustrecord.school',
  'superadmin.trustrecord.school',
];
const NETLIFY_API = 'https://api.netlify.com/api/v1';

function normalizeHost(value) {
  let host = String(value || '').trim().toLowerCase();
  host = host.replace(/^https?:\/\//i, '').replace(/^\/\//, '');
  host = host.split('/')[0].split('?')[0].split('#')[0].replace(/:\d+$/, '').replace(/\.$/, '');
  return host;
}

function validHost(host) {
  return host.length <= 253 &&
    /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/.test(host);
}

function domainKey(host) {
  return Buffer.from(host, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function netlifyConfig() {
  const token = process.env.NETLIFY_AUTH_TOKEN || secrets.NETLIFY_AUTH_TOKEN || '';
  const siteId = process.env.NETLIFY_SITE_ID || secrets.NETLIFY_SITE_ID || '';
  if (!token || /REPLACE|YOUR_/i.test(token) || !siteId || /REPLACE|YOUR_/i.test(siteId)) {
    throw new Error('Netlify is not configured. Set NETLIFY_AUTH_TOKEN and NETLIFY_SITE_ID in Netlify environment variables, then redeploy.');
  }
  return { token, siteId };
}

async function netlifyRequest(method, path, body) {
  const { token } = netlifyConfig();
  const response = await fetch(`${NETLIFY_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await response.text();
  let json = {};
  try { json = raw ? JSON.parse(raw) : {}; } catch (_) { json = { message: raw }; }
  if (!response.ok) {
    const detail = json.message || json.error || json.error_description || `HTTP ${response.status}`;
    throw new Error(`Netlify API: ${detail}`);
  }
  return json;
}

async function getNetlifySite() {
  const { siteId } = netlifyConfig();
  return netlifyRequest('GET', `/sites/${encodeURIComponent(siteId)}`);
}

async function replaceAliases(aliases) {
  const { siteId } = netlifyConfig();
  return netlifyRequest('PATCH', `/sites/${encodeURIComponent(siteId)}`, {
    domain_aliases: aliases,
  });
}

async function getOwnedWebsite(schoolId) {
  const [sub, record] = await Promise.all([
    websiteSubscription.getSubscription(schoolId),
    websiteSubscription.getWebsiteSchool(schoolId),
  ]);
  const slug = String(sub.websiteSlug || '').trim().toLowerCase();
  if (!slug || !record.website) throw new Error('Create your school website first before adding a domain.');
  if (String(record.website.schoolCoreId || '').toUpperCase() !== String(schoolId).toUpperCase()) {
    throw new Error('The website ownership record does not match this school account. Contact support before adding a domain.');
  }
  return { slug, website: record.website, active: !!sub.active };
}

async function listSchoolDomains(schoolId) {
  const snap = await db.ref(`schoolDomains/${schoolId}`).once('value');
  const value = snap.val() || {};
  return Object.entries(value).map(([key, row]) => ({ key, ...(row || {}) }))
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

async function addSchoolDomain(school, input) {
  const schoolId = String(school && school.id || '').trim();
  if (!schoolId) throw new Error('School account could not be resolved.');
  const { slug, active } = await getOwnedWebsite(schoolId);
  if (!active) throw new Error('An active website subscription is required before connecting a domain.');

  const host = normalizeHost(input);
  if (!validHost(host)) throw new Error('Enter a valid domain name only, without https://, a path, or a port.');
  if (PLATFORM_DOMAINS.includes(host) || host === 'trustrecord.school' || host.endsWith('.trustrecord.school') || host === 'trustrecord.co' || host.endsWith('.trustrecord.co')) {
    throw new Error('That hostname is reserved for the TrustRecord platform and cannot be assigned to an individual school.');
  }
  if (host.endsWith('.netlify.app')) throw new Error('Use a domain you own, not a Netlify subdomain.');

  const key = domainKey(host);
  const globalRef = db.ref(`domains/${key}`);
  const ownershipRef = db.ref(`schoolDomains/${schoolId}/${key}`);
  const now = Date.now();
  const mapping = { host, schoolId: slug, ownerSchoolId: schoolId, createdAt: now, provider: 'netlify' };
  const priorSnap = await globalRef.once('value');
  const priorValue = priorSnap.val();
  const preservePriorClaim = !!(priorValue && typeof priorValue === 'object' &&
    (priorValue.ownerSchoolId === schoolId || (!priorValue.ownerSchoolId && String(priorValue.schoolId || '') === slug)));
  let addedToNetlifyNow = false;

  // Claim the global hostname before making the external Netlify change. This
  // prevents two schools from concurrently claiming the same hostname.
  const claim = await globalRef.transaction(current => {
    if (current == null) return mapping;
    if (typeof current === 'object' && current.ownerSchoolId === schoolId && current.schoolId === slug) return current;
    // Older mapper records without ownerSchoolId can only be adopted when the
    // exact existing school slug is the same.
    if (typeof current === 'object' && !current.ownerSchoolId && String(current.schoolId || '') === slug) {
      return { ...current, ...mapping, createdAt: current.createdAt || now };
    }
    return;
  }, undefined, false);
  if (!claim.committed) throw new Error('This domain is already registered to another school or platform record.');

  try {
    const site = await getNetlifySite();
    const aliases = Array.isArray(site.domain_aliases) ? site.domain_aliases.map(normalizeHost).filter(Boolean) : [];
    const primary = normalizeHost(site.custom_domain || '');
    if (host === primary) throw new Error('This domain is already the primary domain for the Netlify site.');
    if (!aliases.includes(host)) {
      if (aliases.length >= 50) throw new Error('This Netlify site has reached the recommended 50 domain-alias limit. Remove an unused alias or contact Netlify about a higher-capacity arrangement.');
      await replaceAliases([...aliases, host]);
      addedToNetlifyNow = true;
    }
    await ownershipRef.set({ host, schoolId: slug, createdAt: claim.snapshot.val()?.createdAt || now, provider: 'netlify' });
    return { host, schoolId: slug, netlifyAdded: true, message: 'Domain saved to Firebase and added to Netlify. Complete the DNS records shown by Netlify for the domain to become live.' };
  } catch (error) {
    // Roll back a newly-added Netlify alias and a newly-created Firebase claim.
    // Preserve pre-existing mappings that this school already owned.
    if (addedToNetlifyNow) {
      try {
        const latestSite = await getNetlifySite();
        const latestAliases = Array.isArray(latestSite.domain_aliases) ? latestSite.domain_aliases.map(normalizeHost).filter(Boolean) : [];
        await replaceAliases(latestAliases.filter(alias => alias !== host));
      } catch (rollbackError) { console.error('[Domain Alias] Netlify rollback failed:', rollbackError.message); }
    }
    const latest = await globalRef.once('value');
    const row = latest.val();
    if (!preservePriorClaim && row && typeof row === 'object' && row.ownerSchoolId === schoolId) await globalRef.remove();
    if (!preservePriorClaim) await ownershipRef.remove();
    throw error;
  }
}

async function deleteSchoolDomain(school, input) {
  const schoolId = String(school && school.id || '').trim();
  const host = normalizeHost(input);
  if (!validHost(host)) throw new Error('A valid domain name is required.');
  const key = domainKey(host);
  const ownRef = db.ref(`schoolDomains/${schoolId}/${key}`);
  const globalRef = db.ref(`domains/${key}`);
  const [ownSnap, globalSnap] = await Promise.all([ownRef.once('value'), globalRef.once('value')]);
  if (!ownSnap.exists()) throw new Error('This domain is not in your school account.');
  const mapping = globalSnap.val();
  if (!mapping || typeof mapping !== 'object' || mapping.ownerSchoolId !== schoolId) {
    throw new Error('Domain ownership could not be verified. No changes were made.');
  }

  const site = await getNetlifySite();
  const aliases = Array.isArray(site.domain_aliases) ? site.domain_aliases.map(normalizeHost).filter(Boolean) : [];
  const next = aliases.filter(alias => alias !== host);
  if (next.length !== aliases.length) await replaceAliases(next);

  await Promise.all([ownRef.remove(), globalRef.remove()]);
  return { host, message: 'Domain alias removed from Netlify and its Firebase mapping deleted.' };
}

async function syncPlatformDomains() {
  const site = await getNetlifySite();
  const aliases = Array.isArray(site.domain_aliases) ? site.domain_aliases.map(normalizeHost).filter(Boolean) : [];
  const primary = normalizeHost(site.custom_domain || '');
  const missing = PLATFORM_DOMAINS.filter(host => host !== primary && !aliases.includes(host));
  if (aliases.length + missing.length > 50) {
    throw new Error(`Netlify currently has ${aliases.length} aliases. Adding the ${missing.length} platform hostnames would exceed the recommended 50-alias limit.`);
  }
  if (missing.length) await replaceAliases([...aliases, ...missing]);
  return {
    primaryDomain: primary || null,
    aliases: [...aliases, ...missing],
    platformDomains: PLATFORM_DOMAINS.map(host => ({ host, page: host === 'school.trustrecord.school' ? 'myschool-white-label.html' : host === 'admin.trustrecord.school' ? 'admin-landing.html' : host === 'myschool.trustrecord.school' ? 'myschool.html' : host === 'schoolcore.trustrecord.school' ? 'schoolcore-landing.html' : 'super-admin.html', added: host === primary || aliases.includes(host) || missing.includes(host) })),
    addedNow: missing,
    message: missing.length ? 'Platform hostnames have been added to Netlify.' : 'All platform hostnames are already present in Netlify.',
  };
}

module.exports = { PLATFORM_DOMAINS, normalizeHost, domainKey, listSchoolDomains, addSchoolDomain, deleteSchoolDomain, syncPlatformDomains };
