'use strict';

const { success, error, cors } = require('./utils/responses');
const eduService = require('./services/educationhub');

// Public, read-only. GET /education-categories

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'GET') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  try {
    const result = await eduService.getCategories();
    return success(result);
  } catch (err) {
    console.error('education-categories error:', err);
    return error('Error loading categories. Please refresh.', 500, 'SERVER_ERROR');
  }
};
