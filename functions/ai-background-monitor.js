'use strict';

const backgroundIntelligence = require('./services/backgroundIntelligence');

// Invoked by Netlify's scheduled-function runtime; this is not a public HTTP endpoint.
exports.handler = async () => {
  const result = await backgroundIntelligence.runScheduledCycle();
  console.log('[TrustRecord AI Background Monitor]', JSON.stringify(result));
  return { statusCode: 200, body: JSON.stringify(result) };
};
