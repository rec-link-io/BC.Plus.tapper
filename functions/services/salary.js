'use strict';

/**
 * Teacher salary schedules — School Wallet → Teacher Wallet (internal only).
 * Withdrawals remain separate (manual admin approval).
 */

const { db } = require('../utils/firebase');
const walletEngine = require('./walletEngine');

function now() {
  return Date.now();
}

function genId(prefix) {
  return `${prefix}${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

/**
 * Upsert salary schedule for a teacher at a school.
 * data: { teacherId, amount, frequency, payoutDay, effectiveFrom, status }
 * frequency: monthly | weekly | biweekly
 * payoutDay: 1-28 for monthly (day of month)
 */
async function upsertSalarySchedule(school, data, actor) {
  const teacherId = String(data.teacherId || '').trim();
  if (!teacherId) throw new Error('teacherId required.');
  const amount = Number(data.amount);
  if (!(amount > 0)) throw new Error('Salary amount must be positive.');
  const frequency = data.frequency || 'monthly';
  const payoutDay = Math.min(28, Math.max(1, parseInt(data.payoutDay, 10) || 25));
  const status = data.status === 'inactive' ? 'inactive' : 'active';

  const teacherSnap = await db.ref(`teachers/${school.id}/${teacherId}`).once('value');
  if (!teacherSnap.exists()) throw new Error('Teacher not found in this school.');

  const scheduleId = data.scheduleId || teacherId;
  const record = {
    scheduleId,
    schoolId: school.id,
    teacherId,
    teacherName: teacherSnap.val().fullName || teacherSnap.val().name || teacherId,
    amount,
    currency: 'NGN',
    frequency,
    payoutDay,
    effectiveFrom: data.effectiveFrom || now(),
    status,
    updatedAt: now(),
    updatedBy: actor || null,
    createdAt: data.createdAt || now(),
  };

  await db.ref(`teacherSalarySchedules/${school.id}/${scheduleId}`).set(record);
  return { success: true, schedule: record };
}

async function listSalarySchedules(school) {
  const snap = await db.ref(`teacherSalarySchedules/${school.id}`).once('value');
  const list = [];
  if (snap.exists()) {
    snap.forEach((c) => list.push(c.val()));
  }
  list.sort((a, b) => String(a.teacherName || '').localeCompare(String(b.teacherName || '')));
  return { schedules: list };
}

async function listSalaryPayments(school, { teacherId, limit = 50 } = {}) {
  const snap = await db.ref(`teacherSalaryPayments/${school.id}`).once('value');
  let list = [];
  if (snap.exists()) {
    snap.forEach((c) => {
      const v = c.val();
      if (teacherId && v.teacherId !== teacherId) return;
      list.push(v);
    });
  }
  list.sort((a, b) => (b.paidAt || b.createdAt || 0) - (a.paidAt || a.createdAt || 0));
  return { payments: list.slice(0, limit) };
}

/**
 * Run due salary schedules for one school (or all if school null for job).
 * Statuses: SCHEDULED → PROCESSING → PAID | INSUFFICIENT_FUNDS | FAILED
 */
async function processDueSalaries({ schoolId, asOf } = {}) {
  const t = asOf || now();
  const currentDate = new Date(t);
  const day = currentDate.getDate();

  function startOfDay(ts) {
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  function isoWeekKey(ts) {
    const d = new Date(startOfDay(ts));
    const dayNum = d.getDay() || 7;
    d.setDate(d.getDate() + 4 - dayNum);
    const yearStart = new Date(d.getFullYear(), 0, 1);
    const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
  }

  let schoolIds = [];
  if (schoolId) {
    schoolIds = [schoolId];
  } else {
    const snap = await db.ref('teacherSalarySchedules').once('value');
    if (snap.exists()) snap.forEach((c) => schoolIds.push(c.key));
  }

  const results = { paid: 0, insufficient: 0, skipped: 0, failed: 0, details: [] };

  for (const sid of schoolIds) {
    const schSnap = await db.ref(`teacherSalarySchedules/${sid}`).once('value');
    if (!schSnap.exists()) continue;

    const entries = [];
    schSnap.forEach((c) => entries.push(c.val()));

    for (const schedule of entries) {
      if (!schedule || schedule.status !== 'active') {
        results.skipped++;
        continue;
      }
      const frequency = String(schedule.frequency || 'monthly').toLowerCase();
      const effectiveFrom = Number(schedule.effectiveFrom || schedule.createdAt || t);
      const elapsedDays = Math.floor((startOfDay(t) - startOfDay(effectiveFrom)) / 86400000);
      let due = false;
      let periodKey = '';

      if (elapsedDays < 0) {
        results.skipped++;
        continue;
      }

      if (frequency === 'weekly') {
        due = elapsedDays % 7 === 0;
        periodKey = `W-${isoWeekKey(t)}`;
      } else if (frequency === 'biweekly') {
        due = elapsedDays % 14 === 0;
        periodKey = `BW-${startOfDay(effectiveFrom)}-${Math.floor(elapsedDays / 14)}`;
      } else {
        due = Number(schedule.payoutDay) === day;
        periodKey = `${currentDate.getFullYear()}-${String(currentDate.getMonth() + 1).padStart(2, '0')}`;
      }

      if (!due) {
        results.skipped++;
        continue;
      }

      const paymentId = `${schedule.teacherId}_${frequency}_${periodKey}`;
      const payRef = db.ref(`teacherSalaryPayments/${sid}/${paymentId}`);
      const existing = await payRef.once('value');
      if (existing.exists() && ['PAID', 'PROCESSING'].includes(existing.val().status)) {
        results.skipped++;
        continue;
      }

      await payRef.set({
        paymentId,
        schoolId: sid,
        teacherId: schedule.teacherId,
        amount: schedule.amount,
        periodKey,
        status: 'PROCESSING',
        scheduleId: schedule.scheduleId,
        createdAt: now(),
      });

      const schoolBal = await walletEngine.getWalletBalance('school', sid);
      if (schoolBal.balance < schedule.amount) {
        await payRef.update({
          status: 'INSUFFICIENT_FUNDS',
          schoolBalance: schoolBal.balance,
          updatedAt: now(),
        });
        results.insufficient++;
        results.details.push({
          schoolId: sid,
          teacherId: schedule.teacherId,
          status: 'INSUFFICIENT_FUNDS',
        });
        continue;
      }

      const reference = genId('SAL');
      try {
        // transferWallet debits school then credits teacher, with compensating
        // credit back to school if the teacher credit fails.
        await walletEngine.transferWallet({
          from: { accountType: 'school', ownerId: sid },
          to: { accountType: 'teacher', ownerId: schedule.teacherId },
          amount: schedule.amount,
          category: 'teacher_salary',
          description: `Salary ${periodKey} → ${schedule.teacherId}`,
          reference,
          actor: 'salary_scheduler',
          source: 'salary',
        });
        await payRef.update({
          status: 'PAID',
          paidAt: now(),
          reference,
          updatedAt: now(),
        });
        results.paid++;
        results.details.push({
          schoolId: sid,
          teacherId: schedule.teacherId,
          status: 'PAID',
          reference,
        });
      } catch (err) {
        await payRef.update({
          status: 'FAILED',
          error: err.message,
          updatedAt: now(),
        });
        results.failed++;
        results.details.push({
          schoolId: sid,
          teacherId: schedule.teacherId,
          status: 'FAILED',
          error: err.message,
        });
      }
    }
  }

  return results;
}

/** Manual run for one teacher (school admin). */
async function paySalaryNow(school, data, actor) {
  const teacherId = String(data.teacherId || '').trim();
  if (!teacherId) throw new Error('teacherId required.');

  const schSnap = await db.ref(`teacherSalarySchedules/${school.id}/${teacherId}`).once('value');
  const schedule = schSnap.exists()
    ? schSnap.val()
    : {
        teacherId,
        amount: Number(data.amount),
        scheduleId: teacherId,
      };

  if (!(Number(schedule.amount) > 0)) throw new Error('No salary amount configured.');

  const periodKey =
    data.periodKey ||
    `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-manual`;
  const paymentId = `${teacherId}_${periodKey}_${Date.now().toString(36)}`;

  const schoolBal = await walletEngine.getWalletBalance('school', school.id);
  if (schoolBal.balance < schedule.amount) {
    return {
      success: false,
      status: 'INSUFFICIENT_FUNDS',
      schoolBalance: schoolBal.balance,
      required: schedule.amount,
      message: 'School wallet has insufficient balance. Salary not paid.',
    };
  }

  const reference = genId('SAL');
  await walletEngine.transferWallet({
    from: { accountType: 'school', ownerId: school.id },
    to: { accountType: 'teacher', ownerId: teacherId },
    amount: schedule.amount,
    category: 'teacher_salary',
    description: `Manual salary → ${teacherId}`,
    reference,
    actor: actor || 'school_admin',
    source: 'salary',
  });

  const record = {
    paymentId,
    schoolId: school.id,
    teacherId,
    amount: schedule.amount,
    periodKey,
    status: 'PAID',
    paidAt: now(),
    reference,
    manual: true,
    createdAt: now(),
  };
  await db.ref(`teacherSalaryPayments/${school.id}/${paymentId}`).set(record);

  return { success: true, status: 'PAID', payment: record };
}

async function getTeacherSalaryView({ schoolId, teacherId }) {
  const [schedSnap, paySnap, bal] = await Promise.all([
    db.ref(`teacherSalarySchedules/${schoolId}/${teacherId}`).once('value'),
    db.ref(`teacherSalaryPayments/${schoolId}`).once('value'),
    walletEngine.getWalletBalance('teacher', teacherId),
  ]);
  const payments = [];
  if (paySnap.exists()) {
    paySnap.forEach((c) => {
      const v = c.val();
      if (v.teacherId === teacherId) payments.push(v);
    });
  }
  payments.sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0));
  return {
    schedule: schedSnap.exists() ? schedSnap.val() : null,
    payments,
    wallet: bal,
  };
}

module.exports = {
  upsertSalarySchedule,
  listSalarySchedules,
  listSalaryPayments,
  processDueSalaries,
  paySalaryNow,
  getTeacherSalaryView,
};
