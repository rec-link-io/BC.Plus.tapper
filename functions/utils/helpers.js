/**
 * utils/helpers.js
 */

const crypto = require("crypto");
const { ValidationError } = require("./validators");

/**
 * Generate a short, human-shareable school ID, e.g. "SCH-7F3K9Q".
 * Not meant to be a security token — just an easy-to-read login handle.
 */
function generateSchoolId() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I ambiguity
  let code = "";
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return `SCH-${code}`;
}

/**
 * Turn a school name into a URL-safe slug.
 * "Trust Record School" -> "trust-record-school"
 * Collapses whitespace/punctuation, strips accents, lowercases.
 */
function generateSlug(schoolName) {
  return String(schoolName || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip accents
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

const ALLOWED_LOGO_MIME_TYPES = new Set(["image/png", "image/jpeg"]);
const MAX_LOGO_BYTES = 1 * 1024 * 1024; // 1MB

/**
 * Validate and decode a base64 data-URL logo string coming from the client.
 *
 * Never trusts the frontend's own validation/compression — re-checks:
 *  - it's actually a data URL with a recognized image MIME type
 *  - the base64 payload decodes cleanly
 *  - the decoded byte size is within the limit
 *  - the decoded bytes actually start with the right magic numbers for
 *    that MIME type (so a renamed/mislabeled file can't sneak through)
 *
 * Returns { mimeType, buffer } on success, or throws ValidationError.
 */
function validateAndDecodeLogo(logoBase64) {
  if (!logoBase64) return null;

  const dataUrlMatch = /^data:([^;]+);base64,(.+)$/.exec(logoBase64.trim());

  if (!dataUrlMatch) {
    throw new ValidationError("logo", "Logo must be a valid base64-encoded image");
  }

  const [, mimeType, payload] = dataUrlMatch;

  if (!ALLOWED_LOGO_MIME_TYPES.has(mimeType.toLowerCase())) {
    throw new ValidationError("logo", "Logo must be a PNG or JPEG image");
  }

  // Reject malformed base64 (non-alphabet characters, bad padding)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload) || payload.length % 4 !== 0) {
    throw new ValidationError("logo", "Logo image data is corrupted");
  }

  let buffer;
  try {
    buffer = Buffer.from(payload, "base64");
  } catch (e) {
    throw new ValidationError("logo", "Could not decode logo image");
  }

  if (!buffer || buffer.length === 0) {
    throw new ValidationError("logo", "Logo image is empty");
  }

  if (buffer.length > MAX_LOGO_BYTES) {
    throw new ValidationError("logo", "Logo image must be smaller than 1MB");
  }

  // Verify magic numbers match the declared MIME type
  const isPng = buffer.length > 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const isJpeg = buffer.length > 3 &&
    buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;

  if (mimeType.toLowerCase() === "image/png" && !isPng) {
    throw new ValidationError("logo", "File does not appear to be a valid PNG");
  }
  if (mimeType.toLowerCase() === "image/jpeg" && !isJpeg) {
    throw new ValidationError("logo", "File does not appear to be a valid JPEG");
  }

  return { mimeType: mimeType.toLowerCase(), buffer, sizeBytes: buffer.length };
}

module.exports = {
  generateSchoolId,
  generateSlug,
  validateAndDecodeLogo,
  MAX_LOGO_BYTES,
  ALLOWED_LOGO_MIME_TYPES
};
