'use strict';
const { getReceipt } = require('./services/receipts');
const reply = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });

exports.handler = async (event) => {
  require('./utils/cache').init(event);
  const { ref = '', t = '' } = event.queryStringParameters || {};
  if (!/^[A-Za-z0-9_-]{4,120}$/.test(ref) || !t) return reply(404, { approved: false });
  try {
    const out = await getReceipt(ref, t);
    return out ? reply(200, out) : reply(404, { approved: false });
  } catch (e) {
    console.error(`[payment-receipt] ${ref}: ${e.message}`);
    return reply(200, { approved: false });
  }
};
