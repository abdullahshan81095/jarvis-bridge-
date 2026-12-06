'use strict';
/**
 * JARVIS credits (1.5.1): the "normal user" allowance.
 *
 *   Normal user       CREDITS_LIMIT credits (default 10) per CREDITS_WINDOW_HOURS (default 6).
 *                     The window starts at the first credit you spend; when it ends the full allowance is back.
 *   Creator/Superuser unlimited, never metered (decided by jarvis-identity.js from the verified sign-in, never from the request).
 *
 * Only POST /route spends credits (1 per model-bound request; local direct replies cost 0).
 * /api/chat, /api/image, /search and every other existing route are NOT metered by this module.
 *
 * State is in memory (same approach as the image daily limit): it resets when the Render server restarts or sleeps.
 */
const { env } = require('./jarvis-common');

const limit = () => Math.max(1, parseInt(env('CREDITS_LIMIT', '10'), 10) || 10);
const windowMs = () => Math.max(0.01, parseFloat(env('CREDITS_WINDOW_HOURS', '6')) || 6) * 3600 * 1000;
const UNLIMITED_ROLES = new Set(['creator', 'superuser']);
const unlimited = (role) => UNLIMITED_ROLES.has(role);

const buckets = new Map();   // key -> { start, used }

function fresh(key, now) {
  let b = buckets.get(key);
  if (!b || now - b.start >= windowMs()) { b = { start: now, used: 0 }; if (buckets.size > 5000) buckets.clear(); buckets.set(key, b); }
  return b;
}

/** What the caller may see. Never spends anything. */
function status(role, key, now) {
  now = now || Date.now();
  if (unlimited(role)) return { unlimited: true, limit: null, left: null, resets_at: null };
  const b = buckets.get(key), L = limit();
  if (!b || now - b.start >= windowMs()) return { unlimited: false, limit: L, left: L, resets_at: null };   // nothing spent yet: the window has not started
  return { unlimited: false, limit: L, left: Math.max(0, L - b.used), resets_at: new Date(b.start + windowMs()).toISOString() };
}

/** Try to spend `n` credits. Returns { ok, ...status }. Unlimited roles always succeed and are not recorded. */
function spend(role, key, n, now) {
  now = now || Date.now(); n = Math.max(0, n | 0);
  if (unlimited(role) || n === 0) return Object.assign({ ok: true }, status(role, key, now));
  const b = fresh(key, now);
  if (b.used + n > limit()) return Object.assign({ ok: false }, status(role, key, now));
  b.used += n;
  return Object.assign({ ok: true }, status(role, key, now));
}

function health() { return { normal_user: limit() + ' credits / ' + (windowMs() / 3600000) + ' h', unlimited_roles: Array.from(UNLIMITED_ROLES), metered_routes: ['/route'] }; }

module.exports = { status, spend, unlimited, health, limit, _reset: () => buckets.clear() };
