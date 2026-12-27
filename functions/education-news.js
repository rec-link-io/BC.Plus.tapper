'use strict';

const { success, error, cors } = require('./utils/responses');
const eduService = require('./services/educationhub');

// Public, read-only.
// GET /education-news?category=waec&limit=20
// GET /education-news?q=waec+timetable   (search mode)

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'GET') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  try {
    const { category, limit, q } = event.queryStringParameters || {};
    const result = q ? await eduService.searchNews({ q }) : await eduService.getNews({ category, limit });
    return success(result);
  } catch (err) {
    console.error('education-news error:', err);
    return error('Error loading news. Please refresh.', 500, 'SERVER_ERROR');
  }
};
