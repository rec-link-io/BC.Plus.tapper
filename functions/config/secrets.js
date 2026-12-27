'use strict';

/**
 * HARDCODED runtime config — no Netlify environment variables required.
 *
 * Fill in the values below (see KEYS_README.md at project root).
 * Do not commit real production secrets to a public repo.
 */

module.exports = {
  // ── PaymentCore (external deposit platform) ─────────────────────────────
  // Base URL of your PaymentCore deployment (no trailing slash)
  PAYMENTCORE_BASE_URL: 'https://visionary-lokum-d5d5b6.netlify.app/',

  // Application API key issued by PaymentCore (Bearer / x-api-key)
  PAYMENTCORE_API_KEY: 'pc_live_a3bbe9a2d981009272d0509f478dba56ea0f1e9fc17dfa22',

  // Shared secret for inbound webhooks (optional but recommended)
  // Must match the secret configured on PaymentCore callback
  PAYMENTCORE_WEBHOOK_SECRET: 'whsec_c268a9c98ce8c1286b5172055fbf8ad6d257d1fec43632b2',

  // ── Netlify domain aliases ──────────────────────────────────────────────
  // Create a Netlify personal access token with permission to manage this site.
  // Keep this value server-side only; it is never sent to the browser.
  NETLIFY_AUTH_TOKEN: 'nfp_SMUEU4ZDbzRY2ibgr3x8GD6uupXy14vh8089',
  // Netlify Site ID (also called Project ID / App ID in the Netlify dashboard).
  NETLIFY_SITE_ID: 'ed51197e-038e-4f56-89ef-0886b89a6cb0',

  // ── Cron / scheduled jobs ───────────────────────────────────────────────
  // If non-empty, website-subscription-jobs requires:
  //   Authorization: Bearer <CRON_SECRET>
  // Leave empty string to allow unauthenticated job runs (not recommended in prod)
  CRON_SECRET: 'cron_HVKNZvGn45rZaqLcAE42MW6448r5GMRFE6RGIuwHngI',

  // ── Firebase Admin (also hardcoded in utils/firebase.js) ────────────────
  // Documented here for the keys inventory — actual values live in firebase.js
  FIREBASE_PROJECT_ID: 'trustrecord-7ebd5',
  FIREBASE_CLIENT_EMAIL: 'firebase-adminsdk-fbsvc@trustrecord-7ebd5.iam.gserviceaccount.com',
  FIREBASE_DATABASE_URL: 'https://trustrecord-7ebd5-default-rtdb.europe-west1.firebasedatabase.app',
  // FIREBASE_PRIVATE_KEY is in functions/utils/firebase.js (PEM block)

  // ── Super Admin ─────────────────────────────────────────────────────────
  // Also listed in functions/utils/auth.js → HARDCODED_SUPER_ADMIN_UIDS
  // and admin/index.html → SUPER_ADMIN_UID / SUPER_ADMIN_EMAIL
  SUPER_ADMIN_UID: 'wuvKhsYZJgayE9QZBfRZedw8BOd2',
  SUPER_ADMIN_EMAIL: 'supper@admin.school',
};
