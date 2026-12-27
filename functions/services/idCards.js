'use strict';

const { db } = require('../utils/firebase');
const { logAudit } = require('./audit');
const { sanitizeString, validateColor } = require('../utils/validators');

const DEFAULT_TEMPLATE = {
  version: 1,
  primary: '#5b6ef5',
  accent: '#22c55e',
  text: '#102033',
  style: 'classic',
  pattern: 'none',
  photoShape: 'rounded',
  logo: '',
  signature: '',
  watermarkMode: 'none',
  watermark: '',
  opacity: 10,
  size: 70,
  rotation: -20,
  spacing: 24,
};

function cleanImage(value, field) {
  if (value === undefined || value === null || value === '') return '';
  const v = String(value);
  if (!/^data:image\/(png|jpe?g|webp);base64,/i.test(v)) {
    throw new Error(`${field} must be a PNG, JPEG or WebP image.`);
  }
  // Keep RTDB records bounded. Frontend compression should normally stay well below this.
  if (v.length > 900000) throw new Error(`${field} is too large. Use an image under 650KB after compression.`);
  return v;
}

function num(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanTemplate(input = {}) {
  const t = { ...DEFAULT_TEMPLATE };
  if (input.primary !== undefined) t.primary = validateColor(String(input.primary));
  if (input.accent !== undefined) t.accent = validateColor(String(input.accent));
  if (input.text !== undefined) t.text = validateColor(String(input.text));
  if (['classic','split','modern','minimal'].includes(input.style)) t.style = input.style;
  if (['none','diagonal','dots','grid'].includes(input.pattern)) t.pattern = input.pattern;
  if (['rounded','circle','square'].includes(input.photoShape)) t.photoShape = input.photoShape;
  if (['none','repeated','large'].includes(input.watermarkMode)) t.watermarkMode = input.watermarkMode;
  t.logo = cleanImage(input.logo, 'Logo');
  t.signature = cleanImage(input.signature, 'Signature');
  t.watermark = cleanImage(input.watermark, 'Watermark');
  t.opacity = num(input.opacity, 2, 35, DEFAULT_TEMPLATE.opacity);
  t.size = num(input.size, 25, 180, DEFAULT_TEMPLATE.size);
  t.rotation = num(input.rotation, -90, 90, DEFAULT_TEMPLATE.rotation);
  t.spacing = num(input.spacing, 8, 60, DEFAULT_TEMPLATE.spacing);
  t.updatedAt = Date.now();
  return t;
}

async function getIDCardTemplate(school) {
  const snap = await db.ref(`idCardTemplates/${school.id}`).once('value');
  return { template: { ...DEFAULT_TEMPLATE, ...(snap.exists() ? snap.val() : {}) } };
}

async function saveIDCardTemplate(school, data, userEmail) {
  const template = cleanTemplate(data && data.template ? data.template : data);
  await db.ref(`idCardTemplates/${school.id}`).set(template);
  await logAudit(school.id, 'ID card design updated', 'School Admin ID card template', userEmail);
  return { template, message: 'School Admin ID card design saved successfully.' };
}

module.exports = { getIDCardTemplate, saveIDCardTemplate };
