'use strict';
// Scheduled every 5 minutes (see netlify.toml).
const { runSync } = require('./services/paymentSync');
exports.handler = async () => ({ statusCode: 200, body: JSON.stringify(await runSync()) });
