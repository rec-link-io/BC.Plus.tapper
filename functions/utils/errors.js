'use strict';

/**
 * Typed errors for the public school-auth endpoint.
 *
 * Goal: a wrong password, a disabled account, a Firebase credential problem and a
 * database rules problem must each reach the browser with their own `code`, instead of
 * all being flattened into a generic "network" or "permission" message.
 *
 * AppError      -> expected, user-facing outcome (bad password, account suspended ...).
 * classifyError -> turns anything else that was thrown into { status, code, message }.
 */

class AppError extends Error {
  constructor(message, status = 400, code = 'REQUEST_FAILED') {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

const INTERNAL_TYPES = [TypeError, ReferenceError, RangeError, SyntaxError];

function errText(err) {
  return `${err && err.code ? err.code + ' ' : ''}${err && err.message ? err.message : ''}`;
}

/**
 * Map a thrown value to an HTTP status, a stable machine code and a safe public message.
 * Never put stack traces, keys, or raw provider text in `message`.
 */
function classifyError(err) {
  if (err instanceof AppError) {
    return { status: err.status, code: err.code, message: err.message, expected: true };
  }

  const text = errText(err);

  // Firebase Realtime Database rules / IAM refusing the *server* (not the signed-in user).
  if (/PERMISSION_DENIED|permission[_ -]denied/i.test(text) && /database|firebase|reference|path|rules|PERMISSION_DENIED/i.test(text)) {
    return {
      status: 502, code: 'BACKEND_DB_PERMISSION_DENIED', expected: false,
      message: 'The school sign-in service could not read its database (permission denied on the server). This is a server configuration problem, not a problem with your password.'
    };
  }

  // Bad / revoked / mis-scoped service-account credentials.
  if (/invalid_grant|private key|PEM|service account|credential implementation|Could not load the default credentials|signBlob|iam\.serviceAccounts|insufficient permission|app\/invalid-credential|UNAUTHENTICATED/.test(text)) {
    return {
      status: 502, code: 'BACKEND_CREDENTIALS', expected: false,
      message: 'The school sign-in service could not authenticate with Firebase (server credentials problem). Please contact support.'
    };
  }

  // Server could not reach Firebase / Google at all.
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|network error|fetch failed|getaddrinfo/i.test(text)) {
    return {
      status: 503, code: 'BACKEND_UPSTREAM_UNREACHABLE', expected: false,
      message: 'The sign-in service could not reach Firebase just now. Please try again in a moment.'
    };
  }

  if (/quota|rate limit|too many requests|RESOURCE_EXHAUSTED/i.test(text)) {
    return {
      status: 503, code: 'BACKEND_QUOTA', expected: false,
      message: 'The sign-in service is temporarily over its usage limit. Please try again shortly.'
    };
  }

  if (/timeout|timed out|DEADLINE_EXCEEDED/i.test(text)) {
    return {
      status: 504, code: 'BACKEND_TIMEOUT', expected: false,
      message: 'The sign-in service took too long to respond. Please try again.'
    };
  }

  // Programming errors: never show the raw text to the user.
  if (INTERNAL_TYPES.some((T) => err instanceof T)) {
    return {
      status: 500, code: 'INTERNAL_ERROR', expected: false,
      message: 'Something went wrong on our side. Please try again, and quote the reference below if it keeps happening.'
    };
  }

  // Everything else is a plain Error thrown by the existing validators
  // ("Password must be at least 8 characters.", "Application not found." ...).
  // Those messages are already written for people, so pass them through as a 400.
  if (err && err.message) {
    return { status: 400, code: 'REQUEST_FAILED', message: String(err.message), expected: true };
  }

  return {
    status: 500, code: 'INTERNAL_ERROR', expected: false,
    message: 'Something went wrong on our side. Please try again.'
  };
}

module.exports = { AppError, classifyError };
