'use strict';

/**
 * Pricing Engine (Financial Core — Phase 2)
 *
 * Central read/write for platform-configurable prices.
 * Defaults match the implementation brief; Super Admin can override.
 *
 * Paths:
 *   platformSettings/pinPricing
 *   platformSettings/websitePricing
 *   platformSettings/fx
 *   platformSettings/walletFees  (reserved for later phases)
 */

const { db } = require('../utils/firebase');
const { requireFields } = require('../utils/validators');
const { logPlatformAudit } = require('./audit');

/** Brief defaults — never treat as permanent; always prefer DB when set */
const DEFAULTS = {
  pin: {
    pricePerPin: 850, // NGN
    minBatch: 1,
    currency: 'NGN',
  },
  website: {
    monthlyPrice: 2.5, // USD
    annualStandardPrice: 30, // USD
    annualDiscountedPrice: 26, // USD
    currency: 'USD',
  },
  transcript: {
    fee: 10000, // NGN charged to the school wallet per issued transcript (Super Admin configurable)
    currency: 'NGN',
  },
  fx: {
    // NGN per 1 USD — MUST be configured by Super Admin before website debit
    usdToNgn: null,
    currencyPair: 'USD_NGN',
    updatedAt: null,
  },
  walletFees: {
    // Reserved — do not default to 850
    studentPaymentFee: 0,
    teacherWithdrawalFee: 0,
    adminWithdrawalFee: 0,
    walletFundingFee: 0,
    currency: 'NGN',
  },
};

async function readNode(path) {
  const snap = await db.ref(path).once('value');
  return snap.exists() ? snap.val() : null;
}

/**
 * Full pricing snapshot used by other engines.
 */
async function getPricing() {
  const [pin, website, fx, walletFees, transcript] = await Promise.all([
    readNode('platformSettings/pinPricing'),
    readNode('platformSettings/websitePricing'),
    readNode('platformSettings/fx'),
    readNode('platformSettings/walletFees'),
    readNode('platformSettings/transcriptPricing'),
  ]);

  return {
    pin: {
      pricePerPin: Number(pin?.pricePerPin) > 0 ? Number(pin.pricePerPin) : DEFAULTS.pin.pricePerPin,
      minBatch: Number(pin?.minBatch) > 0 ? Number(pin.minBatch) : DEFAULTS.pin.minBatch,
      currency: (pin?.currency || DEFAULTS.pin.currency).toUpperCase(),
    },
    website: {
      monthlyPrice:
        Number(website?.monthlyPrice) > 0 ? Number(website.monthlyPrice) : DEFAULTS.website.monthlyPrice,
      annualStandardPrice:
        Number(website?.annualStandardPrice) > 0
          ? Number(website.annualStandardPrice)
          : DEFAULTS.website.annualStandardPrice,
      annualDiscountedPrice:
        Number(website?.annualDiscountedPrice) > 0
          ? Number(website.annualDiscountedPrice)
          : DEFAULTS.website.annualDiscountedPrice,
      currency: (website?.currency || DEFAULTS.website.currency).toUpperCase(),
    },
    transcript: {
      fee: transcript && Number(transcript.fee) >= 0 && transcript.fee !== '' && transcript.fee !== null ? Number(transcript.fee) : DEFAULTS.transcript.fee,
      currency: 'NGN',
    },
    fx: {
      usdToNgn: Number(fx?.usdToNgn) > 0 ? Number(fx.usdToNgn) : null,
      currencyPair: fx?.currencyPair || DEFAULTS.fx.currencyPair,
      updatedAt: fx?.updatedAt || null,
      configured: Number(fx?.usdToNgn) > 0,
    },
    walletFees: {
      studentPaymentFee: Number(walletFees?.studentPaymentFee) >= 0 ? Number(walletFees.studentPaymentFee) : 0,
      teacherWithdrawalFee:
        Number(walletFees?.teacherWithdrawalFee) >= 0 ? Number(walletFees.teacherWithdrawalFee) : 0,
      adminWithdrawalFee: Number(walletFees?.adminWithdrawalFee) >= 0 ? Number(walletFees.adminWithdrawalFee) : 0,
      walletFundingFee: Number(walletFees?.walletFundingFee) >= 0 ? Number(walletFees.walletFundingFee) : 0,
      currency: (walletFees?.currency || 'NGN').toUpperCase(),
    },
    defaults: DEFAULTS,
  };
}

/**
 * Convert USD amount to NGN using Super Admin FX rate.
 * Throws if FX is not configured — never silently treat $ as ₦.
 */
async function convertUsdToNgn(usdAmount) {
  const amount = Number(usdAmount);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('Invalid USD amount.');
  }
  const pricing = await getPricing();
  if (!pricing.fx.configured || !pricing.fx.usdToNgn) {
    throw new Error(
      'USD→NGN exchange rate is not configured. Super Admin must set platformSettings/fx.usdToNgn before charging website subscriptions from a NGN wallet.'
    );
  }
  const ngn = Math.round(amount * pricing.fx.usdToNgn * 100) / 100;
  return {
    usd: amount,
    ngn,
    rate: pricing.fx.usdToNgn,
    currency: 'NGN',
  };
}

async function updateWebsitePricing(data, userEmail) {
  requireFields(data, ['monthlyPrice', 'annualStandardPrice', 'annualDiscountedPrice']);
  const monthlyPrice = Number(data.monthlyPrice);
  const annualStandardPrice = Number(data.annualStandardPrice);
  const annualDiscountedPrice = Number(data.annualDiscountedPrice);
  const currency = String(data.currency || 'USD').toUpperCase();

  if (!(monthlyPrice > 0)) throw new Error('Invalid monthly website price.');
  if (!(annualStandardPrice > 0)) throw new Error('Invalid annual standard price.');
  if (!(annualDiscountedPrice > 0)) throw new Error('Invalid annual discounted price.');
  if (annualDiscountedPrice > annualStandardPrice) {
    throw new Error('Discounted annual price cannot exceed standard annual price.');
  }

  const payload = {
    monthlyPrice,
    annualStandardPrice,
    annualDiscountedPrice,
    currency,
    updatedAt: Date.now(),
    updatedBy: userEmail || '',
  };

  await db.ref('platformSettings/websitePricing').set(payload);
  await logPlatformAudit('website_pricing_updated', { ...payload, approvedBy: userEmail });
  return payload;
}

async function updateFxRate(data, userEmail) {
  requireFields(data, ['usdToNgn']);
  const usdToNgn = Number(data.usdToNgn);
  if (!(usdToNgn > 0)) throw new Error('usdToNgn must be a positive number (NGN per 1 USD).');

  const payload = {
    usdToNgn,
    currencyPair: 'USD_NGN',
    updatedAt: Date.now(),
    updatedBy: userEmail || '',
  };

  await db.ref('platformSettings/fx').set(payload);
  await logPlatformAudit('fx_rate_updated', { ...payload, approvedBy: userEmail });
  return payload;
}

async function updateWalletFees(data, userEmail) {
  const payload = {
    studentPaymentFee: Number(data.studentPaymentFee) >= 0 ? Number(data.studentPaymentFee) : 0,
    teacherWithdrawalFee: Number(data.teacherWithdrawalFee) >= 0 ? Number(data.teacherWithdrawalFee) : 0,
    adminWithdrawalFee: Number(data.adminWithdrawalFee) >= 0 ? Number(data.adminWithdrawalFee) : 0,
    walletFundingFee: Number(data.walletFundingFee) >= 0 ? Number(data.walletFundingFee) : 0,
    currency: String(data.currency || 'NGN').toUpperCase(),
    updatedAt: Date.now(),
    updatedBy: userEmail || '',
  };

  await db.ref('platformSettings/walletFees').set(payload);
  await logPlatformAudit('wallet_fees_updated', { ...payload, approvedBy: userEmail });
  return payload;
}

async function updateTranscriptPricing(data, userEmail) {
  const fee = Number(data && data.fee);
  if (!Number.isFinite(fee) || fee < 0) throw new Error('Transcript fee must be a number of 0 or more (NGN).');
  const payload = { fee: Math.round(fee * 100) / 100, currency: 'NGN', updatedAt: Date.now(), updatedBy: userEmail || '' };
  await db.ref('platformSettings/transcriptPricing').set(payload);
  await logPlatformAudit('transcript_pricing_updated', { ...payload, approvedBy: userEmail });
  return payload;
}

/** Fee (NGN) charged to a school wallet each time a transcript is issued. */
async function getTranscriptFee() {
  const pricing = await getPricing();
  return pricing.transcript;
}

/** Pin price helper used by future refactors of pins.js (pins still use own constant until migrated). */
async function getPinPrice() {
  const pricing = await getPricing();
  return pricing.pin;
}

/** Website plan price in USD. plan = 'monthly' | 'annual' */
async function getWebsitePlanPriceUsd(plan) {
  const pricing = await getPricing();
  const p = String(plan || '').toLowerCase();
  if (p === 'monthly') return { plan: 'monthly', amountUsd: pricing.website.monthlyPrice, currency: 'USD' };
  if (p === 'annual' || p === 'yearly') {
    return { plan: 'annual', amountUsd: pricing.website.annualDiscountedPrice, currency: 'USD' };
  }
  throw new Error('Website plan must be monthly or annual.');
}

module.exports = {
  DEFAULTS,
  getPricing,
  convertUsdToNgn,
  updateWebsitePricing,
  updateFxRate,
  updateWalletFees,
  updateTranscriptPricing,
  getTranscriptFee,
  getPinPrice,
  getWebsitePlanPriceUsd,
};
