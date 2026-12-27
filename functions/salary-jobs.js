'use strict';

/**
 * Daily automated teacher salary runner.
 * Netlify invokes this scheduled function once per day; the salary engine
 * decides which monthly/weekly/biweekly schedules are due.
 */
const salaryService = require('./services/salary');

exports.handler = async () => {
  try {
    const result = await salaryService.processDueSalaries();
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ success: true, ...result }),
    };
  } catch (err) {
    console.error('[SalaryJob] failed:', err);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ success: false, error: err.message }),
    };
  }
};

exports.config = {
  schedule: '@daily',
};
