'use strict';

const { success, error, cors } = require('./utils/responses');
const eduService = require('./services/educationhub');

// Public, read-only.
// GET /education-universities?id=<uniId>        (single university, full profile)
// GET /education-universities?q=<term>          (search)
// GET /education-universities?state=&limit=      (directory list — default)

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  if (event.httpMethod === 'OPTIONS') return cors();
  if (event.httpMethod !== 'GET') return error('Method not allowed', 405, 'METHOD_NOT_ALLOWED');

  try {
    const { id, q, state, limit } = event.queryStringParameters || {};
    let result;
    if (id) result = await eduService.getUniversityDetails({ id });
    else if (q) result = await eduService.searchUniversities({ q });
    else result = await eduService.getUniversityList({ state, limit });
    return success(result);
  } catch (err) {
    console.error('education-universities error:', err);
    const notFound = err.message === 'University not found.';
    return error(err.message || 'Error loading universities.', notFound ? 404 : 500, notFound ? 'NOT_FOUND' : 'SERVER_ERROR');
  }
};
