'use strict';

// Legacy free result-verification endpoint retired.
// The supported public verification flow is now verify-record.js, which
// accepts a Result ID or Certificate ID and returns a minimal verification
// summary without exposing the full academic result.
const { error, cors } = require('./utils/responses');

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'POST') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');
  return error(
    'This legacy verification method is no longer available. Use the TrustRecord Verification Portal with a Result ID or Certificate ID.',
    410,
    'LEGACY_VERIFICATION_RETIRED'
  );
};
