'use strict';

/**
 * School Shop Engine (Phase 5)
 * Products + orders paid from student wallet.
 *
 * Paths:
 *   shopProducts/{schoolId}/{productId}
 *   shopOrders/{schoolId}/{orderId}
 *   shopOrdersByStudent/{studentId}/{orderId}
 */

const { db } = require('../utils/firebase');
const { requireFields, validateAmount } = require('../utils/validators');
const walletEngine = require('./walletEngine');
const pricing = require('./pricing');

function now() {
  return Date.now();
}

function genId(prefix) {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

async function createProduct(school, data, userEmail) {
  requireFields(data, ['name', 'price']);
  const price = validateAmount(data.price);
  const productId = genId('PRD');
  const product = {
    productId,
    schoolId: school.id,
    name: String(data.name).trim().substring(0, 120),
    description: String(data.description || '').trim().substring(0, 500),
    category: String(data.category || 'general').trim().substring(0, 60),
    price,
    currency: 'NGN',
    stock: data.stock != null ? Math.max(0, parseInt(data.stock, 10) || 0) : null,
    image: data.image || null,
    status: data.status === 'inactive' ? 'inactive' : 'active',
    createdBy: userEmail || '',
    createdAt: now(),
    updatedAt: now(),
  };
  await db.ref(`shopProducts/${school.id}/${productId}`).set(product);
  return { success: true, product };
}

async function updateProduct(school, data, userEmail) {
  requireFields(data, ['productId']);
  const ref = db.ref(`shopProducts/${school.id}/${data.productId}`);
  const snap = await ref.once('value');
  if (!snap.exists()) throw new Error('Product not found.');
  const patch = { updatedAt: now(), updatedBy: userEmail || '' };
  ['name', 'description', 'category', 'image', 'status'].forEach((k) => {
    if (data[k] != null) patch[k] = data[k];
  });
  if (data.price != null) patch.price = validateAmount(data.price);
  if (data.stock != null) patch.stock = Math.max(0, parseInt(data.stock, 10) || 0);
  await ref.update(patch);
  return { success: true, productId: data.productId, ...patch };
}

async function listProducts(school, data = {}) {
  const snap = await db.ref(`shopProducts/${school.id}`).once('value');
  if (!snap.exists()) return { products: [] };
  let rows = Object.values(snap.val());
  if (data.activeOnly) rows = rows.filter((p) => p.status === 'active');
  rows.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  return { products: rows };
}

/**
 * Student purchases product(s) with wallet.
 * items: [{ productId, quantity }]
 */
async function createOrderFromWallet({ schoolId, studentId, items, actor }) {
  if (!schoolId || !studentId) throw new Error('schoolId and studentId required.');
  if (!Array.isArray(items) || items.length === 0) throw new Error('items required.');

  let total = 0;
  const lines = [];

  for (const item of items) {
    const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
    const snap = await db.ref(`shopProducts/${schoolId}/${item.productId}`).once('value');
    if (!snap.exists()) throw new Error(`Product not found: ${item.productId}`);
    const p = snap.val();
    if (p.status !== 'active') throw new Error(`Product inactive: ${p.name}`);
    if (p.stock != null && p.stock < qty) throw new Error(`Insufficient stock for ${p.name}`);
    const lineTotal = Number(p.price) * qty;
    total += lineTotal;
    lines.push({
      productId: p.productId,
      name: p.name,
      unitPrice: Number(p.price),
      quantity: qty,
      lineTotal,
    });
  }

  if (!(total > 0)) throw new Error('Order total must be positive.');

  // Atomic stock reservation BEFORE money movement
  for (const line of lines) {
    const pref = db.ref(`shopProducts/${schoolId}/${line.productId}/stock`);
    const tx = await pref.transaction((stock) => {
      if (stock == null) return stock; // unlimited inventory
      if (Number(stock) < line.quantity) return; // abort
      return Number(stock) - line.quantity;
    });
    // When stock was tracked and transaction aborted → insufficient
    if (!tx.committed) {
      await restoreStock(schoolId, lines, line.productId);
      throw new Error(`Insufficient stock for ${line.name}`);
    }
  }

  const feeCfg = await pricing.getPricing();
  const txFee = Number(feeCfg.walletFees?.studentPaymentFee || 0);
  const studentDebit = total + (txFee > 0 ? txFee : 0);

  const orderId = genId('ORD');
  const reference = `SHOP-${orderId}`;
  let studentDebited = 0;
  let schoolCredited = 0;
  let platformCredited = 0;

  try {
    await walletEngine.debitWallet({
      accountType: 'student',
      ownerId: studentId,
      amount: studentDebit,
      category: 'shop_purchase',
      description: `Shop order ${orderId}`,
      reference,
      relatedEntity: orderId,
      actor: actor || studentId,
      source: 'shopEngine',
    });
    studentDebited = studentDebit;

    await walletEngine.creditWallet({
      accountType: 'school',
      ownerId: schoolId,
      amount: total,
      category: 'shop_income',
      description: `Shop order ${orderId} from ${studentId}`,
      reference,
      relatedEntity: orderId,
      actor: actor || studentId,
      source: 'shopEngine',
    });
    schoolCredited = total;

    if (txFee > 0) {
      await walletEngine.creditWallet({
        accountType: 'platform',
        ownerId: 'PLATFORM',
        amount: txFee,
        category: 'wallet_transaction_fee',
        description: `Shop tx fee order ${orderId}`,
        reference,
        relatedEntity: orderId,
        actor: 'system',
        source: 'shopEngine',
      });
      platformCredited = txFee;
    }
  } catch (err) {
    await restoreStock(schoolId, lines, null);
    // Only reverse money that actually moved. Never credit student if debit never succeeded.
    if (studentDebited > 0 && schoolCredited === 0 && platformCredited === 0) {
      try {
        await walletEngine.creditWallet({
          accountType: 'student',
          ownerId: studentId,
          amount: studentDebited,
          category: 'shop_purchase_rollback',
          description: `Rollback shop order (debit only): ${err.message}`,
          reference,
          relatedEntity: orderId,
          actor: 'system',
          source: 'shopEngine',
        });
      } catch (_) {}
    } else if (studentDebited > 0 && (schoolCredited > 0 || platformCredited > 0)) {
      // Partial multi-leg failure: reverse what we can so funds are not stuck.
      try {
        if (schoolCredited > 0) {
          await walletEngine.debitWallet({
            accountType: 'school',
            ownerId: schoolId,
            amount: schoolCredited,
            category: 'shop_income_rollback',
            description: `Rollback shop income: ${err.message}`,
            reference,
            relatedEntity: orderId,
            actor: 'system',
            source: 'shopEngine',
          });
        }
        if (platformCredited > 0) {
          await walletEngine.debitWallet({
            accountType: 'platform',
            ownerId: 'PLATFORM',
            amount: platformCredited,
            category: 'wallet_transaction_fee_rollback',
            description: `Rollback shop fee: ${err.message}`,
            reference,
            relatedEntity: orderId,
            actor: 'system',
            source: 'shopEngine',
          });
        }
        await walletEngine.creditWallet({
          accountType: 'student',
          ownerId: studentId,
          amount: studentDebited,
          category: 'shop_purchase_rollback',
          description: `Rollback shop order: ${err.message}`,
          reference,
          relatedEntity: orderId,
          actor: 'system',
          source: 'shopEngine',
        });
      } catch (compErr) {
        console.error('[shop] compensation failed', reference, compErr.message);
      }
    }
    throw err;
  }

  const order = {
    orderId,
    schoolId,
    studentId,
    items: lines,
    total,
    transactionFee: txFee,
    studentDebited: studentDebit,
    currency: 'NGN',
    status: 'paid',
    reference,
    createdAt: now(),
    paidAt: now(),
  };

  const updates = {};
  updates[`shopOrders/${schoolId}/${orderId}`] = order;
  updates[`shopOrdersByStudent/${studentId}/${orderId}`] = {
    orderId,
    schoolId,
    total,
    status: 'paid',
    createdAt: order.createdAt,
  };
  await db.ref().update(updates);

  return { success: true, order };
}

async function restoreStock(schoolId, lines, stopBeforeProductId) {
  for (const line of lines) {
    if (stopBeforeProductId && line.productId === stopBeforeProductId) break;
    const pref = db.ref(`shopProducts/${schoolId}/${line.productId}/stock`);
    await pref.transaction((stock) => {
      if (stock == null) return stock;
      return Number(stock) + line.quantity;
    });
  }
}

async function listSchoolOrders(school, data = {}) {
  const snap = await db.ref(`shopOrders/${school.id}`).once('value');
  if (!snap.exists()) return { orders: [] };
  let rows = Object.values(snap.val());
  rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (data.limit) rows = rows.slice(0, Number(data.limit) || 50);
  return { orders: rows };
}

async function listStudentOrders(studentId) {
  const snap = await db.ref(`shopOrdersByStudent/${studentId}`).once('value');
  if (!snap.exists()) return { orders: [] };
  const meta = snap.val();
  const orders = [];
  for (const orderId of Object.keys(meta)) {
    const m = meta[orderId];
    const full = await db.ref(`shopOrders/${m.schoolId}/${orderId}`).once('value');
    if (full.exists()) orders.push(full.val());
    else orders.push(m);
  }
  orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { orders };
}

module.exports = {
  createProduct,
  updateProduct,
  listProducts,
  createOrderFromWallet,
  listSchoolOrders,
  listStudentOrders,
};
