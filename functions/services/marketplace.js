'use strict';

/**
 * My School — Pin Marketplace Service
 *
 * Handles the P2P pin marketplace:
 *   - Partners list pins for sale (no inventory — balance-based)
 *   - Buyers place orders (no account needed)
 *   - On payment confirmation → system deducts ₦850 from partner balance
 *     and generates a real PIN for the buyer's school/session/term
 *
 * Partner auth uses partnerId + password (plain text, stored in /partners)
 * Buyer auth: name + phone only (no account required)
 */

const { db }                             = require('../utils/firebase');
const { requireFields, sanitizeString }  = require('../utils/validators');
const { logPlatformAudit }               = require('./audit');

const PIN_COST    = 850;          // What My School charges per pin
const ORDER_TTL   = 15 * 60 * 1000; // 15 minutes in milliseconds

// ── HELPERS ──────────────────────────────────────────────────────────────────

function genPin() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let pin = '';
  for (let i = 0; i < 12; i++) {
    if (i === 4 || i === 8) pin += '-';
    pin += chars[Math.floor(Math.random() * chars.length)];
  }
  return pin;
}

function genId(prefix) {
  return `${prefix}${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
}

// ── PARTNER AUTH ──────────────────────────────────────────────────────────────

/**
 * Verify SC Partner credentials from request data.
 * Partners authenticate via partnerId + password — no Firebase token needed.
 */
async function verifyPartner(data) {
  const { verifyAgainstRecord, hashPassword } = require('../utils/passwords');
  const { rateLimit } = require('../utils/rateLimit');
  const partnerId = (data.partnerId || '').trim().toUpperCase();
  const password  = (data.password  || '').trim();

  if (!partnerId || !password) {
    throw new Error('Partner ID and password are required.');
  }

  await rateLimit(null, 'partner-login', { max: 10, windowSec: 600, extra: partnerId });
  const snap = await db.ref(`partners/${partnerId}`).once('value');
  if (!snap.exists()) throw new Error('Partner ID not found.');

  const partner = snap.val();
  if (partner.status !== 'active') {
    throw new Error('Your partner account is not active. Contact My School support.');
  }
  const check = await verifyAgainstRecord(password, partner);
  if (!check.ok) {
    throw new Error('Incorrect password.');
  }
  if (check.needsUpgrade) {
    // Upgrade legacy plain-text password to a scrypt hash on first good login.
    try { await db.ref(`partners/${partnerId}`).update({ passwordHash: await hashPassword(password), password: null }); }
    catch (e) { console.error('Partner password upgrade failed:', e.message); }
  }
  delete partner.password; delete partner.passwordHash;

  return { id: partnerId, ...partner };
}

// ── ATOMIC PARTNER BALANCE DEDUCTION ─────────────────────────────────────────

/**
 * Atomically deduct ₦850 from partner's earnings balance.
 * Uses Firebase Transaction — safe for concurrent orders.
 * Throws if insufficient balance.
 */
async function deductPartnerBalance(partnerId, amount, description) {
  const balRef = db.ref(`partnerEarnings/${partnerId}`);

  // Pre-read to avoid the serverless null-on-first-call issue
  const snap    = await balRef.once('value');
  const current = snap.exists()
    ? snap.val()
    : { balance: 0, totalEarned: 0, totalPaid: 0, pendingWithdrawal: 0 };

  const available = (current.balance || 0) - (current.pendingWithdrawal || 0);

  if (available < amount) {
    throw new Error(
      `Insufficient balance. You need ₦${amount.toLocaleString()} but only ` +
      `₦${available.toLocaleString()} is available. Fund your wallet first.`
    );
  }

  const result = await balRef.transaction(earnings => {
    if (!earnings) return undefined; // Safety abort — shouldn't happen after pre-read
    const bal = earnings.balance || 0;
    if (bal < amount) return undefined;
    return {
      ...earnings,
      balance:      bal - amount,
      totalPaid:    (earnings.totalPaid || 0) + amount,
      lastActivity: Date.now(),
    };
  });

  if (!result.committed) {
    throw new Error('Balance changed during processing. Please try again.');
  }

  const newBalance = result.snapshot.val().balance;

  // Record debit
  db.ref(`partnerTransactions/${partnerId}`).push({
    type:        'marketplace_pin_cost',
    amount,
    description,
    balanceAfter: newBalance,
    timestamp:   Date.now(),
  }).catch(e => console.error('[Marketplace] Transaction record failed:', e.message));

  return newBalance;
}

// ══════════════════════════════════════════════════════════════════════════════
// PARTNER ACTIONS (require verifyPartner first)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * Create a marketplace listing.
 * Partner sets their price (must be above ₦850).
 * Bank details are where buyers will send money.
 */
async function createMarketListing(data) {
  const partner = await verifyPartner(data);
  requireFields(data, ['pinType', 'pricePerPin', 'bankName', 'accountNumber', 'accountName']);

  const pricePerPin = parseInt(data.pricePerPin, 10);
  if (isNaN(pricePerPin) || pricePerPin < PIN_COST) {
    throw new Error(`Price must be at least ₦${PIN_COST} (your cost per pin).`);
  }
  if (pricePerPin > 10000) {
    throw new Error('Price cannot exceed ₦10,000 per pin.');
  }

  const pinType = data.pinType;
  if (!['result', 'fee'].includes(pinType)) {
    throw new Error('Pin type must be "result" or "fee".');
  }

  // Verify partner has at least enough balance for 1 pin
  const earnSnap = await db.ref(`partnerEarnings/${partner.id}`).once('value');
  const earnings = earnSnap.exists() ? earnSnap.val() : { balance: 0, pendingWithdrawal: 0 };
  const available = (earnings.balance || 0) - (earnings.pendingWithdrawal || 0);

  if (available < PIN_COST) {
    throw new Error(
      `You need at least ₦${PIN_COST} in your balance to create a listing. ` +
      `Current available balance: ₦${available.toLocaleString()}.`
    );
  }

  const id      = genId('LST');
  const listing = {
    id,
    partnerId:     partner.id,
    partnerName:   partner.name,
    partnerRating: 0,
    pinType,
    pricePerPin,
    pinCost:       PIN_COST,
    marginPerPin:  pricePerPin - PIN_COST,
    bankName:      sanitizeString(data.bankName,     50),
    accountNumber: sanitizeString(data.accountNumber,20),
    accountName:   sanitizeString(data.accountName,  100),
    description:   sanitizeString(data.description || '', 200),
    totalSales:    0,
    rating:        0,
    reviewCount:   0,
    status:        'active',
    createdAt:     Date.now(),
  };

  await db.ref(`marketplace/listings/${id}`).set(listing);

  return {
    success:   true,
    listingId: id,
    message:   'Listing created. Buyers can now find your listing on the marketplace.',
  };
}

async function pauseListing(data) {
  const partner = await verifyPartner(data);
  requireFields(data, ['listingId']);

  const snap = await db.ref(`marketplace/listings/${data.listingId}`).once('value');
  if (!snap.exists()) throw new Error('Listing not found.');
  if (snap.val().partnerId !== partner.id) throw new Error('This listing does not belong to you.');

  await db.ref(`marketplace/listings/${data.listingId}`).update({ status: 'paused' });
  return { success: true, message: 'Listing paused.' };
}

async function resumeListing(data) {
  const partner = await verifyPartner(data);
  requireFields(data, ['listingId']);

  const snap = await db.ref(`marketplace/listings/${data.listingId}`).once('value');
  if (!snap.exists()) throw new Error('Listing not found.');
  if (snap.val().partnerId !== partner.id) throw new Error('This listing does not belong to you.');

  await db.ref(`marketplace/listings/${data.listingId}`).update({ status: 'active' });
  return { success: true, message: 'Listing is now active.' };
}

async function deleteListing(data) {
  const partner = await verifyPartner(data);
  requireFields(data, ['listingId']);

  const snap = await db.ref(`marketplace/listings/${data.listingId}`).once('value');
  if (!snap.exists()) throw new Error('Listing not found.');
  if (snap.val().partnerId !== partner.id) throw new Error('This listing does not belong to you.');

  // Cannot delete if there are active orders
  const ordersSnap = await db.ref('marketplace/orders')
    .orderByChild('listingId').equalTo(data.listingId).once('value');

  if (ordersSnap.exists()) {
    const hasActive = Object.values(ordersSnap.val())
      .some(o => ['pending', 'buyer_paid'].includes(o.status));
    if (hasActive) throw new Error('Cannot delete listing with active orders. Wait for orders to complete or cancel them first.');
  }

  await db.ref(`marketplace/listings/${data.listingId}`).remove();
  return { success: true, message: 'Listing removed.' };
}

async function getPartnerListings(data) {
  const partner = await verifyPartner(data);

  const snap = await db.ref('marketplace/listings')
    .orderByChild('partnerId').equalTo(partner.id).once('value');

  const listings = [];
  if (snap.exists()) snap.forEach(c => listings.push({ key: c.key, ...c.val() }));
  listings.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  // Also return partner earnings for display
  const earnSnap  = await db.ref(`partnerEarnings/${partner.id}`).once('value');
  const earnings  = earnSnap.exists() ? earnSnap.val() : { balance: 0 };
  const available = (earnings.balance || 0) - (earnings.pendingWithdrawal || 0);

  return {
    success:          true,
    partner:          { id: partner.id, name: partner.name },
    listings,
    balance:          earnings.balance    || 0,
    available,
    pendingWithdrawal:earnings.pendingWithdrawal || 0,
  };
}

async function getPartnerOrders(data) {
  const partner = await verifyPartner(data);

  const snap = await db.ref('marketplace/orders')
    .orderByChild('partnerId').equalTo(partner.id).once('value');

  const orders = [];
  if (snap.exists()) snap.forEach(c => orders.push({ key: c.key, ...c.val() }));

  // Auto-expire timed-out orders
  const now = Date.now();
  const expired = orders.filter(o => o.status === 'pending' && now > (o.expiresAt || 0));
  await Promise.all(expired.map(o =>
    db.ref(`marketplace/orders/${o.key}`).update({ status: 'expired', expiredAt: now })
  ));

  // Re-mark expired in local array
  expired.forEach(o => { o.status = 'expired'; });

  orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  return { success: true, orders };
}

/**
 * THE CRITICAL ACTION:
 * Partner confirms they received payment.
 * System deducts ₦850 from partner balance and generates the actual PIN.
 * PIN is delivered to buyer via order chat.
 */
async function confirmMarketOrder(data) {
  const partner = await verifyPartner(data);
  requireFields(data, ['orderId']);

  const orderSnap = await db.ref(`marketplace/orders/${data.orderId}`).once('value');
  if (!orderSnap.exists()) throw new Error('Order not found.');

  const order = orderSnap.val();
  if (order.partnerId !== partner.id) throw new Error('This order does not belong to you.');
  if (order.status !== 'buyer_paid') {
    throw new Error(
      order.status === 'completed'  ? 'This order is already completed.' :
      order.status === 'expired'    ? 'This order has expired.' :
      order.status === 'cancelled'  ? 'This order was cancelled.' :
      `Order status is "${order.status}". Buyer must mark payment first.`
    );
  }
  if (Date.now() > (order.expiresAt || 0)) {
    await db.ref(`marketplace/orders/${data.orderId}`).update({ status: 'expired', expiredAt: Date.now() });
    throw new Error('This order has expired. Buyer must place a new order.');
  }

  // Verify school exists and is active
  const schoolSnap = await db.ref(`schools/${order.schoolId}`).once('value');
  if (!schoolSnap.exists()) throw new Error('School not found on My School. Cannot generate pin.');
  if (schoolSnap.val().status === 'suspended') throw new Error('School account is suspended. Cannot generate pin.');

  // Verify session + term exist for result pins
  if (order.pinType === 'result') {
    const [sessOk, termOk] = await Promise.all([
      db.ref(`sessions/${order.schoolId}/${order.sessionId}`).once('value'),
      db.ref(`terms/${order.schoolId}/${order.termId}`).once('value'),
    ]);
    if (!sessOk.exists()) throw new Error('Session not found at this school. Cannot generate pin.');
    if (!termOk.exists()) throw new Error('Term not found at this school. Cannot generate pin.');
  }

  // ATOMIC: Deduct ₦850 from partner balance — throws if insufficient
  const newBalance = await deductPartnerBalance(
    partner.id,
    PIN_COST,
    `Marketplace pin · Order ${data.orderId} · ${order.buyerName}`
  );

  // Generate the PIN
  const pin   = genPin();
  const pinId = genId('MPIN');
  const now   = Date.now();

  // Batch write everything atomically
  const updates = {};

  // Write real pin to the school's pin collection
  updates[`pins/${order.schoolId}/${pinId}`] = {
    pin,
    schoolId:  order.schoolId,
    sessionId: order.sessionId,
    termId:    order.termId    || null,
    used:      false,
    usedBy:    null,
    type:      order.pinType,
    source:    'marketplace',
    orderId:   data.orderId,
    createdAt: now,
  };

  // Mark order completed with pin
  updates[`marketplace/orders/${data.orderId}/status`]       = 'completed';
  updates[`marketplace/orders/${data.orderId}/pinDelivered`] = pin;
  updates[`marketplace/orders/${data.orderId}/completedAt`]  = now;

  await db.ref().update(updates);

  // Deliver PIN via order chat (system message)
  await db.ref(`marketplace/orderChats/${data.orderId}`).push({
    senderId:   'system',
    senderName: 'My School',
    type:       'pin_delivery',
    text:
      `✅ Payment confirmed by ${partner.name}!\n\n` +
      `Your result PIN is:\n\n` +
      `📌  ${pin}\n\n` +
      `Go to the student portal (student.schoolcore.ng), enter your child's Student ID and this PIN to unlock their results.\n\n` +
      `Keep this PIN safe. It can only be used once.`,
    timestamp: now,
  });

  // Update partner's marketplace stats
  db.ref(`marketplace/partnerStats/${partner.id}`).transaction(stats => {
    if (!stats) stats = { totalSales: 0, totalMargin: 0 };
    return {
      ...stats,
      totalSales:  (stats.totalSales  || 0) + 1,
      totalMargin: (stats.totalMargin || 0) + (order.pricePerPin - PIN_COST),
      lastSaleAt:  now,
    };
  });

  // Update listing total sales
  db.ref(`marketplace/listings/${order.listingId}/totalSales`).transaction(n => (n || 0) + 1);

  // Platform audit
  logPlatformAudit('marketplace_pin_generated', {
    partnerId: partner.id,
    partnerName: partner.name,
    orderId: data.orderId,
    schoolId: order.schoolId,
    buyerName: order.buyerName,
    pinType: order.pinType,
    priceCharged: order.pricePerPin,
    partnerCost: PIN_COST,
    partnerMargin: order.pricePerPin - PIN_COST,
  });

  return {
    success:    true,
    pin,
    newBalance,
    message:    `PIN delivered to ${order.buyerName}. ₦${PIN_COST} deducted from your balance.`,
  };
}

async function cancelOrderPartner(data) {
  const partner = await verifyPartner(data);
  requireFields(data, ['orderId', 'reason']);

  const snap = await db.ref(`marketplace/orders/${data.orderId}`).once('value');
  if (!snap.exists()) throw new Error('Order not found.');

  const order = snap.val();
  if (order.partnerId !== partner.id) throw new Error('This order does not belong to you.');
  if (!['pending', 'buyer_paid'].includes(order.status)) {
    throw new Error('Can only cancel pending or buyer_paid orders.');
  }

  await db.ref(`marketplace/orders/${data.orderId}`).update({
    status:           'cancelled',
    cancelledAt:      Date.now(),
    cancelledBy:      'partner',
    cancellationNote: sanitizeString(data.reason, 300),
  });

  // Notify buyer
  await db.ref(`marketplace/orderChats/${data.orderId}`).push({
    senderId:   'system',
    senderName: 'My School',
    type:       'cancellation',
    text:       `❌ Order cancelled by ${partner.name}.\n\nReason: ${data.reason}\n\nPlease place a new order with another partner.`,
    timestamp:  Date.now(),
  });

  return { success: true, message: 'Order cancelled.' };
}

async function sendOrderChatPartner(data) {
  const partner = await verifyPartner(data);
  requireFields(data, ['orderId', 'text']);

  const snap = await db.ref(`marketplace/orders/${data.orderId}`).once('value');
  if (!snap.exists()) throw new Error('Order not found.');
  if (snap.val().partnerId !== partner.id) throw new Error('This order does not belong to you.');

  await db.ref(`marketplace/orderChats/${data.orderId}`).push({
    senderId:   partner.id,
    senderName: partner.name,
    senderType: 'partner',
    text:       sanitizeString(data.text, 1000),
    timestamp:  Date.now(),
  });

  return { success: true };
}

async function getPartnerDashboard(data) {
  const partner = await verifyPartner(data);

  const [earnSnap, listSnap, orderSnap, statsSnap, txSnap] = await Promise.all([
    db.ref(`partnerEarnings/${partner.id}`).once('value'),
    db.ref('marketplace/listings').orderByChild('partnerId').equalTo(partner.id).once('value'),
    db.ref('marketplace/orders').orderByChild('partnerId').equalTo(partner.id).once('value'),
    db.ref(`marketplace/partnerStats/${partner.id}`).once('value'),
    db.ref(`partnerTransactions/${partner.id}`).limitToLast(20).once('value'),
  ]);

  const earnings = earnSnap.exists() ? earnSnap.val() : { balance: 0, pendingWithdrawal: 0 };
  const available = (earnings.balance || 0) - (earnings.pendingWithdrawal || 0);

  const listings = [];
  if (listSnap.exists()) listSnap.forEach(c => listings.push({ id: c.key, ...c.val() }));

  const orders = [];
  const now = Date.now();
  if (orderSnap.exists()) {
    orderSnap.forEach(c => {
      const o = { id: c.key, ...c.val() };
      if (o.status === 'pending' && now > (o.expiresAt || 0)) o.status = 'expired';
      orders.push(o);
    });
  }
  orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  const stats = statsSnap.exists() ? statsSnap.val() : { totalSales: 0, totalMargin: 0 };

  const transactions = [];
  if (txSnap.exists()) txSnap.forEach(c => transactions.unshift({ id: c.key, ...c.val() }));

  return {
    success: true,
    partner: { id: partner.id, name: partner.name, phone: partner.phone },
    balance: {
      total:     earnings.balance          || 0,
      available,
      pending:   earnings.pendingWithdrawal|| 0,
      earned:    earnings.totalEarned      || 0,
    },
    listings: listings.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
    orders:   orders.slice(0, 50),
    stats,
    transactions: transactions.slice(0, 20),
    pendingOrders: orders.filter(o => o.status === 'buyer_paid').length,
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// PUBLIC ACTIONS (no auth — buyer side)
// ══════════════════════════════════════════════════════════════════════════════

async function getListings(data) {
  const pinType = data.pinType || null;

  const snap = await db.ref('marketplace/listings')
    .orderByChild('status').equalTo('active').once('value');

  const listings = [];
  if (snap.exists()) {
    snap.forEach(c => {
      const v = c.val();
      if (pinType && v.pinType !== pinType) return;
      listings.push({
        id:            c.key,
        partnerId:     v.partnerId,
        partnerName:   v.partnerName,
        pinType:       v.pinType,
        pricePerPin:   v.pricePerPin,
        bankName:      v.bankName,
        accountNumber: maskAcct(v.accountNumber),  // masked for list view
        accountName:   v.accountName,
        totalSales:    v.totalSales   || 0,
        rating:        v.rating       || 0,
        reviewCount:   v.reviewCount  || 0,
        description:   v.description  || '',
        status:        v.status,
      });
    });
  }

  // Sort: highest rated first, then by most sales
  listings.sort((a, b) => {
    const ratingDiff = (b.rating || 0) - (a.rating || 0);
    return ratingDiff !== 0 ? ratingDiff : (b.totalSales || 0) - (a.totalSales || 0);
  });

  return { success: true, listings, total: listings.length };
}

function maskAcct(num) {
  if (!num) return '—';
  const s = String(num);
  return s.slice(0, 3) + '****' + s.slice(-3);
}

async function createOrder(data) {
  requireFields(data, ['listingId', 'buyerName', 'buyerPhone', 'schoolId', 'sessionId']);

  // Load listing
  const listSnap = await db.ref(`marketplace/listings/${data.listingId}`).once('value');
  if (!listSnap.exists()) throw new Error('Listing not found.');

  const listing = listSnap.val();
  if (listing.status !== 'active') throw new Error('This listing is no longer active.');

  // Verify school exists
  const schoolSnap = await db.ref(`schools/${data.schoolId}`).once('value');
  if (!schoolSnap.exists()) throw new Error('School ID not found on My School. Please check and try again.');
  if (schoolSnap.val().status === 'suspended') throw new Error('This school account is suspended.');

  // Verify student exists (if provided)
  if (data.studentId) {
    const stuSnap = await db.ref(`studentEnrollments/${data.studentId}/${data.schoolId}`).once('value');
    if (!stuSnap.exists()) throw new Error('Student not found in this school. Please check the Student ID.');
  }

  // Verify session
  const sessSnap = await db.ref(`sessions/${data.schoolId}/${data.sessionId}`).once('value');
  if (!sessSnap.exists()) throw new Error('Session not found at this school.');

  // Verify term for result pins
  if (listing.pinType === 'result') {
    if (!data.termId) throw new Error('Term is required for result pins.');
    const termSnap = await db.ref(`terms/${data.schoolId}/${data.termId}`).once('value');
    if (!termSnap.exists()) throw new Error('Term not found at this school.');
  }

  // Verify partner still has balance
  const earnSnap = await db.ref(`partnerEarnings/${listing.partnerId}`).once('value');
  const earnings = earnSnap.exists() ? earnSnap.val() : { balance: 0, pendingWithdrawal: 0 };
  const available = (earnings.balance || 0) - (earnings.pendingWithdrawal || 0);
  if (available < PIN_COST) throw new Error('This partner has insufficient balance. Please choose another dealer.');

  const orderId = genId('ORD');
  const now     = Date.now();

  // Get full bank details (unmasked) for this order
  const fullListing = listSnap.val();

  const order = {
    id:            orderId,
    listingId:     data.listingId,
    partnerId:     listing.partnerId,
    partnerName:   listing.partnerName,
    buyerName:     sanitizeString(data.buyerName,  100),
    buyerPhone:    sanitizeString(data.buyerPhone,  20),
    schoolId:      data.schoolId,
    studentId:     data.studentId || null,
    sessionId:     data.sessionId,
    termId:        data.termId    || null,
    pinType:       listing.pinType,
    pricePerPin:   listing.pricePerPin,
    // Bank details (full — for buyer to transfer to)
    bankName:      fullListing.bankName,
    accountNumber: fullListing.accountNumber,
    accountName:   fullListing.accountName,
    status:        'pending',
    pinDelivered:  null,
    paymentProof:  null,
    createdAt:     now,
    expiresAt:     now + ORDER_TTL,
    completedAt:   null,
    rating:        null,
    ratingComment: null,
  };

  await db.ref(`marketplace/orders/${orderId}`).set(order);

  // System message in order chat
  await db.ref(`marketplace/orderChats/${orderId}`).push({
    senderId:   'system',
    senderName: 'My School',
    type:       'order_created',
    text:
      `📋 Order created!\n\n` +
      `${listing.partnerName} will confirm your payment within 15 minutes.\n\n` +
      `Transfer ₦${listing.pricePerPin.toLocaleString()} to:\n` +
      `Bank: ${fullListing.bankName}\n` +
      `Account: ${fullListing.accountNumber}\n` +
      `Name: ${fullListing.accountName}\n\n` +
      `Reference: ${orderId}\n\n` +
      `After payment, click "I Have Paid" below.`,
    timestamp: now,
  });

  return {
    success:  true,
    orderId,
    order,
    message:  'Order created. You have 15 minutes to complete payment.',
  };
}

async function buyerMarkPaid(data) {
  requireFields(data, ['orderId', 'buyerPhone']);

  const snap = await db.ref(`marketplace/orders/${data.orderId}`).once('value');
  if (!snap.exists()) throw new Error('Order not found.');

  const order = snap.val();
  if (order.buyerPhone !== data.buyerPhone.trim()) throw new Error('Phone number does not match order.');
  if (order.status !== 'pending') {
    throw new Error(
      order.status === 'buyer_paid' ? 'You have already marked this order as paid. Waiting for partner to confirm.' :
      order.status === 'completed'  ? 'This order is already completed.' :
      order.status === 'expired'    ? 'This order has expired. Please place a new order.' :
      `Order status is "${order.status}".`
    );
  }
  if (Date.now() > (order.expiresAt || 0)) {
    await db.ref(`marketplace/orders/${data.orderId}`).update({ status: 'expired', expiredAt: Date.now() });
    throw new Error('Order has expired. Please place a new order.');
  }

  const updates = {
    [`marketplace/orders/${data.orderId}/status`]:      'buyer_paid',
    [`marketplace/orders/${data.orderId}/paidAt`]:      Date.now(),
    [`marketplace/orders/${data.orderId}/paymentProof`]:data.paymentProof || null,
  };
  await db.ref().update(updates);

  await db.ref(`marketplace/orderChats/${data.orderId}`).push({
    senderId:   'buyer',
    senderName: order.buyerName,
    senderType: 'buyer',
    type:       'payment_claim',
    text:       `✅ I have made the payment of ₦${order.pricePerPin.toLocaleString()}. Please confirm and release my PIN.`,
    timestamp:  Date.now(),
  });

  return {
    success: true,
    message: 'Payment marked. Waiting for partner to confirm and release your PIN.',
  };
}

async function getOrder(data) {
  requireFields(data, ['orderId']);

  const snap = await db.ref(`marketplace/orders/${data.orderId}`).once('value');
  if (!snap.exists()) throw new Error('Order not found.');

  const order = snap.val();

  // Load order chat
  const chatSnap = await db.ref(`marketplace/orderChats/${data.orderId}`).once('value');
  const messages = [];
  if (chatSnap.exists()) chatSnap.forEach(c => messages.push({ id: c.key, ...c.val() }));

  return { success: true, order: { id: data.orderId, ...order }, messages };
}

async function cancelOrderBuyer(data) {
  requireFields(data, ['orderId', 'buyerPhone']);

  const snap = await db.ref(`marketplace/orders/${data.orderId}`).once('value');
  if (!snap.exists()) throw new Error('Order not found.');

  const order = snap.val();
  if (order.buyerPhone !== data.buyerPhone.trim()) throw new Error('Phone number does not match order.');
  if (order.status !== 'pending') throw new Error('Can only cancel pending orders.');

  await db.ref(`marketplace/orders/${data.orderId}`).update({
    status:      'cancelled',
    cancelledAt: Date.now(),
    cancelledBy: 'buyer',
  });

  return { success: true, message: 'Order cancelled.' };
}

async function buyerSendChat(data) {
  requireFields(data, ['orderId', 'buyerPhone', 'buyerName', 'text']);

  const snap = await db.ref(`marketplace/orders/${data.orderId}`).once('value');
  if (!snap.exists()) throw new Error('Order not found.');
  if (snap.val().buyerPhone !== data.buyerPhone.trim()) throw new Error('Phone number does not match order.');

  await db.ref(`marketplace/orderChats/${data.orderId}`).push({
    senderId:   'buyer',
    senderName: sanitizeString(data.buyerName, 60),
    senderType: 'buyer',
    text:       sanitizeString(data.text, 1000),
    timestamp:  Date.now(),
  });

  return { success: true };
}

async function rateOrder(data) {
  requireFields(data, ['orderId', 'buyerPhone', 'rating']);

  const rating = parseInt(data.rating, 10);
  if (rating < 1 || rating > 5) throw new Error('Rating must be between 1 and 5.');

  const snap = await db.ref(`marketplace/orders/${data.orderId}`).once('value');
  if (!snap.exists()) throw new Error('Order not found.');

  const order = snap.val();
  if (order.buyerPhone !== data.buyerPhone.trim()) throw new Error('Phone number does not match order.');
  if (order.status !== 'completed') throw new Error('Can only rate completed orders.');
  if (order.rating) throw new Error('You have already rated this order.');

  const comment = sanitizeString(data.comment || '', 300);

  // Update order with rating
  await db.ref(`marketplace/orders/${data.orderId}`).update({
    rating,
    ratingComment: comment,
    ratedAt:       Date.now(),
  });

  // Update listing aggregate rating
  const listSnap = await db.ref(`marketplace/listings/${order.listingId}`).once('value');
  if (listSnap.exists()) {
    const l       = listSnap.val();
    const total   = (l.rating || 0) * (l.reviewCount || 0) + rating;
    const count   = (l.reviewCount || 0) + 1;
    const newRating = Math.round((total / count) * 10) / 10;
    await db.ref(`marketplace/listings/${order.listingId}`).update({
      rating:      newRating,
      reviewCount: count,
    });
  }

  return { success: true, message: 'Thank you for your rating!' };
}

module.exports = {
  // Partner actions
  createMarketListing,
  pauseListing,
  resumeListing,
  deleteListing,
  getPartnerListings,
  getPartnerOrders,
  getPartnerDashboard,
  confirmMarketOrder,
  cancelOrderPartner,
  sendOrderChatPartner,
  // Buyer actions (public)
  getListings,
  createOrder,
  buyerMarkPaid,
  getOrder,
  cancelOrderBuyer,
  buyerSendChat,
  rateOrder,
};
