'use strict';

/**
 * Input Validators
 *
 * All validators throw descriptive errors on failure.
 * Callers can catch and return 400 responses accordingly.
 */

/**
 * Ensure all required fields exist and are non-empty in a data object.
 */
function requireFields(data, fields) {
  if (!data || typeof data !== 'object') throw new Error('Request data is missing.');
  const missing = fields.filter(f => {
    const v = data[f];
    return v === undefined || v === null || v === '';
  });
  if (missing.length > 0) {
    throw new Error(`Missing required field${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  }
}

/**
 * Validate and coerce a pin/item quantity.
 */
function validateQuantity(qty, min = 1, max = 500) {
  const n = parseInt(qty, 10);
  if (isNaN(n) || n < min || n > max) {
    throw new Error(`Quantity must be between ${min} and ${max}.`);
  }
  return n;
}

/**
 * Validate and coerce a monetary amount (positive integer, in Naira).
 */
function validateAmount(amount) {
  const n = parseInt(amount, 10);
  if (isNaN(n) || n < 1) {
    throw new Error('Amount must be a positive number.');
  }
  return n;
}

/**
 * Sanitise a string — trim, limit length, remove null bytes.
 */
function sanitizeString(str, maxLen = 200) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/\0/g, '').trim().substring(0, maxLen);
}

/**
 * Validate an email address.
 */
function validateEmail(email) {
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!re.test(String(email || ''))) throw new Error('Invalid email address.');
  return String(email).toLowerCase().trim();
}

/**
 * Ensure a value is a non-empty array.
 */
function requireArray(value, name = 'field', minLen = 1) {
  if (!Array.isArray(value) || value.length < minLen) {
    throw new Error(`${name} must be an array with at least ${minLen} item${minLen > 1 ? 's' : ''}.`);
  }
  return value;
}

/**
 * Validate a hex colour string (e.g. #5B6EF5).
 */
function validateColor(color) {
  if (!/^#[0-9A-Fa-f]{6}$/.test(String(color || ''))) {
    throw new Error('Invalid colour format. Use hex (e.g. #5B6EF5).');
  }
  return color;
}

/**
 * Validate a password's minimum strength requirement.
 * Used at registration time, before creating the Firebase Auth user.
 */
function validatePassword(pw) {
  if (!pw || String(pw).length < 8) {
    throw new Error('Password must be at least 8 characters.');
  }
  return pw;
}

/**
 * Validate and normalize a Nigerian phone number.
 *
 * Accepts:
 *   08031234567
 *   +2348031234567
 *   2348031234567
 *   with optional spaces/dashes, e.g. "0803 123 4567"
 *
 * Always returns the number normalized to +234XXXXXXXXXX so only one
 * format is ever stored in the database. Throws on invalid input —
 * bad prefixes, wrong length, letters, or obviously fake numbers
 * (all-same-digit patterns like 08000000000).
 */
function validatePhone(value) {
  const raw = String(value || '').trim();

  if (!raw) {
    throw new Error('Phone number is required.');
  }

  // Strip spaces, dashes, parens — keep digits and a leading +
  const stripped = raw.replace(/[\s\-()]/g, '');

  if (!/^\+?\d+$/.test(stripped)) {
    throw new Error('Phone number can only contain digits.');
  }

  let digits;
  if (stripped.startsWith('+234')) {
    digits = stripped.slice(1); // drop the +
  } else if (stripped.startsWith('234')) {
    digits = stripped;
  } else if (stripped.startsWith('0')) {
    digits = '234' + stripped.slice(1);
  } else {
    throw new Error('Enter a valid Nigerian phone number.');
  }

  // "234" + 10-digit local number = 13 digits total
  if (digits.length !== 13) {
    throw new Error('Phone number has an incorrect length.');
  }

  const localNumber = digits.slice(3);

  // Nigerian mobile numbers: local part starts with 7, 8, or 9
  if (!/^[789]\d{9}$/.test(localNumber)) {
    throw new Error("That doesn't look like a valid Nigerian mobile number.");
  }

  // Reject obviously fake numbers: all digits identical, or the 9 digits
  // after the network prefix all identical (e.g. 08000000000, 08111111111).
  // Deliberately narrow — real numbers can contain short sequential runs,
  // so we don't flag those.
  const trailingNine = localNumber.slice(1);
  const isAllSameDigit = /^(\d)\1{9}$/.test(localNumber);
  const isTrailingRepeated = /^(\d)\1{8}$/.test(trailingNine);

  if (isAllSameDigit || isTrailingRepeated) {
    throw new Error('Please enter a real phone number.');
  }

  return '+234' + localNumber;
}

module.exports = {
  requireFields,
  validateQuantity,
  validateAmount,
  sanitizeString,
  validateEmail,
  requireArray,
  validateColor,
  validatePassword,
  validatePhone,
};
