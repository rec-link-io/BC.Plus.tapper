'use strict';

const { db } = require('./utils/firebase');
const crypto = require('crypto');
const { success, error, badRequest, cors } = require('./utils/responses');
const { rateLimit } = require('./utils/rateLimit');

const PIN_FORMAT = /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const IMAGE_LIMITS = { logo: 150 * 1024, background: 300 * 1024, seal: 100 * 1024 };

exports.handler = async event => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return badRequest('Invalid request body.'); }
  try {
    if (body.type === 'validate-pin') {
      await rateLimit(event, 'certificate-pin', { max: 15, windowSec: 600 });
      return validatePin(body.pin);
    }
    if (body.type === 'publish') {
      await rateLimit(event, 'certificate-publish', { max: 8, windowSec: 600 });
      return publish(body);
    }
    return badRequest('Invalid request type.');
  } catch (err) {
    if (err && err.statusCode === 429) return error(err.message, 429, 'RATE_LIMITED');
    console.error('General certificate error:', err);
    return error(err.message || 'Could not process certificate.', 400);
  }
};

async function validatePin(pin) {
  const key = String(pin || '').trim().toUpperCase();
  if (!PIN_FORMAT.test(key)) return badRequest('Enter a complete publishing PIN.');
  const snap = await db.ref(`platformPins/${key}`).once('value');
  if (!snap.exists()) return error('PIN not found.', 404, 'NOT_FOUND');
  const data = snap.val() || {};
  if (data.used) return error('This PIN has already been used.', 400, 'PIN_USED');
  if (!['publish', 'manual'].includes(data.type)) return error('This PIN is not valid for certificate publishing.', 400, 'WRONG_PIN_TYPE');
  return success({ valid: true });
}

function cleanText(value, max, required, label) {
  const out = String(value == null ? '' : value).trim().slice(0, max);
  if (required && !out) throw new Error(`${label} is required.`);
  return out;
}

function cleanImage(value, key) {
  if (!value) return '';
  const max = IMAGE_LIMITS[key] || 100 * 1024;
  const match = String(value).match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error(`Invalid ${key} image. Use PNG, JPG or WebP.`);
  if (Buffer.byteLength(match[2], 'base64') > max) throw new Error(`${key} image exceeds its allowed size.`);
  return value;
}

function randomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = n => Array.from({ length: n }, () => chars[crypto.randomInt(chars.length)]).join('');
  return `TRC-${part(4)}-${part(4)}-${part(4)}`;
}

async function publish(body) {
  const pin = String(body.pin || '').trim().toUpperCase();
  if (!PIN_FORMAT.test(pin)) return badRequest('Validate a complete publishing PIN first.');
  const input = body.certificate || {};
  const certificate = {
    template: ['classic', 'modern', 'elegant', 'participation', 'appreciation'].includes(input.template) ? input.template : 'classic',
    accent: /^#[0-9A-Fa-f]{6}$/.test(input.accent || '') ? input.accent : '#243b6b',
    textColor: /^#[0-9A-Fa-f]{6}$/.test(input.textColor || '') ? input.textColor : '#1d2440',
    font: ['classic', 'modern', 'elegant'].includes(input.font) ? input.font : 'classic',
    alignment: input.alignment === 'left' ? 'left' : 'center',
    issuer: cleanText(input.issuer, 120, true, 'Issuing organisation'),
    recipient: cleanText(input.recipient, 120, true, 'Recipient name'),
    heading: cleanText(input.heading, 100, true, 'Certificate heading'),
    programme: cleanText(input.programme, 160, true, 'Programme / achievement'),
    body: cleanText(input.body, 1200, true, 'Certificate wording'),
    issueDate: cleanText(input.issueDate, 20, true, 'Issue date'),
    location: cleanText(input.location, 120, false, 'Location'),
    note: cleanText(input.note, 180, false, 'Additional note'),
    logo: cleanImage(input.logo, 'logo'),
    background: cleanImage(input.background, 'background'),
    seal: cleanImage(input.seal, 'seal'),
    signatory1: {
      name: cleanText(input.signatory1 && input.signatory1.name, 100, false, 'Signatory 1'),
      title: cleanText(input.signatory1 && input.signatory1.title, 100, false, 'Signatory 1 title'),
      signature: cleanImage(input.signatory1 && input.signatory1.signature, 'signature')
    },
    signatory2: {
      name: cleanText(input.signatory2 && input.signatory2.name, 100, false, 'Signatory 2'),
      title: cleanText(input.signatory2 && input.signatory2.title, 100, false, 'Signatory 2 title'),
      signature: cleanImage(input.signatory2 && input.signatory2.signature, 'signature')
    }
  };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(certificate.issueDate) || Number.isNaN(Date.parse(`${certificate.issueDate}T00:00:00Z`))) return badRequest('Enter a valid issue date.');

  const pinRef = db.ref(`platformPins/${pin}`);
  const now = Date.now();
  const certificateId = `TRC-${now.toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const verificationCode = randomCode();
  const claim = await pinRef.transaction(current => {
    if (!current || current.used || !['publish', 'manual'].includes(current.type)) return;
    return { ...current, used: true, usedAt: now, usedFor: certificateId, usedBy: 'general_certificate' };
  });
  if (!claim.committed) return error('PIN not found, already used, or not valid for certificate publishing.', 400, 'PIN_UNAVAILABLE');

  const record = {
    certificateId, verificationCode, type: 'general_certificate', status: 'issued',
    certificate, issuedAt: now, source: 'trustrecord_digital_certificate'
  };
  try {
    const updates = {};
    updates[`generalCertificates/${certificateId}`] = record;
    updates[`certificateVerificationCodes/${verificationCode}`] = { certificateId, verificationCode, issuer: certificate.issuer, recipient: certificate.recipient, status: 'issued', issuedAt: now };
    await db.ref().update(updates);
  } catch (err) {
    await pinRef.update({ used: false, usedAt: null, usedFor: null, usedBy: null }).catch(() => {});
    throw err;
  }
  return success({ certificateId, verificationCode, issuedAt: now });
}
