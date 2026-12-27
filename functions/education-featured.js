'use strict';

const { success, error, cors } = require('./utils/responses');
const eduService = require('./services/educationhub');

// Public, read-only. GET /education-featured?limit=5

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'GET') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  try {
    const { limit } = event.queryStringParameters || {};
    const result = await eduService.getFeaturedNews({ limit });
    return success(result);
  } catch (err) {
    console.error('education-featured error:', err);
    return error('Error loading featured news. Please refresh.', 500, 'SERVER_ERROR');
  }
};
