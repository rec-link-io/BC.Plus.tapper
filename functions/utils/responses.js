'use strict';

/**
 * Standard HTTP Response Builders
 *
 * All responses include CORS headers and a consistent JSON shape:
 *   Success: { success: true,  ...data }
 *   Error:   { success: false, error: "message", code: "ERROR_CODE" }
 */

const CORS = {
  'Content-Type':                'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':'Content-Type, Authorization',
};

function success(data = {}, statusCode = 200) {
  return {
    statusCode,
    headers: CORS,
    body: JSON.stringify({ success: true, ...data }),
  };
}

function error(message, statusCode = 400, code = 'ERROR') {
  return {
    statusCode,
    headers: CORS,
    body: JSON.stringify({ success: false, error: message, code }),
  };
}

const unauthorized  = (msg = 'Unauthorized. Please sign in again.')   => error(msg, 401, 'UNAUTHORIZED');
const forbidden     = (msg = 'You do not have permission to do this.') => error(msg, 403, 'FORBIDDEN');
const notFound      = (msg = 'Resource not found.')                    => error(msg, 404, 'NOT_FOUND');
const badRequest    = (msg = 'Invalid request.')                       => error(msg, 400, 'BAD_REQUEST');
const serverError   = (msg = 'An unexpected error occurred.')          => error(msg, 500, 'SERVER_ERROR');
const cors          = () => ({ statusCode: 200, headers: CORS, body: '' });

module.exports = { success, error, unauthorized, forbidden, notFound, badRequest, serverError, cors };
