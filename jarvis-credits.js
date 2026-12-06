'use strict';
/**
 * JARVIS credits (1.5.2): the "normal user" allowance, now persistent.
 *
 *   Normal user       CREDITS_LIMIT credits (default 10) per CREDITS_WINDOW_HOURS (default 6).
 *                     The window starts at the first credit you spend; when it ends the full allowance is back.
 *   Creator/Superuser unlimited, never metered. Decided by roleFor(): ONLY from the verified sign-in
 *                     (Supabase-verified session + server-side role), never from anything in the request body.
 *
 * Only POST /route spends credits (1 per model-bound request; greetings / local direct replies cost 0).
 * /api/chat, /api/image, /search and the other routes are not metered by this module. If you ever meter one, charge it with
 * spendDownstream(): a request that carries the receipt issued by /route is already paid for and costs nothing.
 *
 * STORAGE
 *   Supabase (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY set): public.jarvis_user_credits (credits_used, window_started_at),
 *   changed only through the atomic function public.jarvis_spend_credits (supabase/credits.sql). Survives restarts and Render sleep.
 *   Memory fallback: used when those env vars are missing, for visitors with no Supabase account (bridge token / open mode), or while
 *   Supabase is failing (checked again after RETRY_MS). It never throws and never blocks a request.
 * Only small metadata goes to Supabase (user id, amount, a lane label, time). No chat text, photos or files.
 */
const crypto = require('crypto');
const { env } = require('./jarvis-common');

const limit = () => Math.max(1, parseInt(env('CREDITS_LIMIT', '10'), 10) || 10);
const windowMs = () => Math.max(0.01, parseFloat(env('CREDITS_WINDOW_HOURS', '6')) || 6) * 3600 * 1000;
const UNLIMITED_ROLES = new Set(['creator', 'superuser']);
const unlimited = (role) => UNLIMITED_ROLES.has(role);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emails = (k) => String(env(k, '')).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

/**
 * The role that counts for credits. Stricter than "what JARVIS calls you":
 *   - needs a real Supabase-verified session (via:'session' + verified user id); bridge-token / open / unsigned callers are always 'user'
 *   - creator    = identity says creator (user_roles row, CREATOR_USER_IDS or a CONFIRMED creator email: all server-side facts)
 *   - superuser  = user_roles row 'superuser', or a CONFIRMED email in SUPERUSER_EMAILS.
 *                  A display name that merely looks like Tanjina/Maisha earns the "Ma'am" greeting but NOT free credits.
 */
function roleFor(auth, who) {
  if (!auth || auth.via !== 'session' || !auth.user || !who || !who.verified || !UUID_RE.test(String(who.id || ''))) return 'user';
  if (who.role === 'creator') return 'creator';
  if (who.role === 'superuser') {
    if (auth.roleRow && auth.roleRow.role === 'superuser') return 'superuser';
    const u = auth.user, confirmed = !!(u.email_confirmed_at || u.confirmed_at);
    if (confirmed && u.email && emails('SUPERUSER_EMAILS').includes(String(u.email).trim().toLowerCase())) return 'superuser';
  }
  return 'user';
}

/* ------------------------------------------------------------------ memory (fallback + write-through cache) */
const buckets = new Map();   // key -> { start, used }
function fresh(key, now) {
  let b = buckets.get(key);
  if (!b || now - b.start >= windowMs()) { b = { start: now, used: 0 }; if (buckets.size > 5000) buckets.clear(); buckets.set(key, b); }
  return b;
}
function view(start, used, now) {
  const L = limit();
  if (start === null || now - start >= windowMs()) return { unlimited: false, limit: L, left: L, resets_at: null };   // nothing spent yet: the window has not started
  return { unlimited: false, limit: L, left: Math.max(0, L - used), resets_at: new Date(start + windowMs()).toISOString() };
}
function memStatus(key, now) { const b = buckets.get(key); return view(b ? b.start : null, b ? b.used : 0, now); }
function memSpend(key, n, now) {
  const b = fresh(key, now);
  if (b.used + n > limit()) return Object.assign({ ok: false }, memStatus(key, now));
  b.used += n;
  return Object.assign({ ok: true }, memStatus(key, now));
}

/* ------------------------------------------------------------------ Supabase */
const RETRY_MS = 20000;      // after a failure, stay on memory this long before trying Supabase again
const TIMEOUT_MS = 4000;
let downUntil = 0, lastWarn = 0;
const sbUrl = () => env('SUPABASE_URL', '').replace(/\/+$/, '');
const sbKey = () => env('SUPABASE_SERVICE_ROLE_KEY', '');
const sbOn = () => !!(sbUrl() && sbKey());
const dbUser = (key) => { const m = /^u:([0-9a-f-]{36})$/i.exec(String(key)); return m && UUID_RE.test(m[1]) ? m[1].toLowerCase() : null; };
const dbReady = (key) => !!dbUser(key) && sbOn() && Date.now() >= downUntil;

async function rpc(key, n, reason) {
  const r = await fetch(sbUrl() + '/rest/v1/rpc/jarvis_spend_credits', {
    method: 'POST',
    headers: { apikey: sbKey(), Authorization: 'Bearer ' + sbKey(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_user: dbUser(key), p_n: n, p_limit: limit(), p_window_seconds: Math.max(1, Math.round(windowMs() / 1000)), p_reason: String(reason || '').slice(0, 60) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!r.ok) throw new Error('supabase ' + r.status);
  const rows = await r.json(), row = Array.isArray(rows) ? rows[0] : rows;
  if (!row || typeof row.ok !== 'boolean') throw new Error('supabase: unexpected answer (did you run supabase/credits.sql?)');
  return row;
}
function dbFailed(e) {
  downUntil = Date.now() + RETRY_MS;
  if (Date.now() - lastWarn > 60000) { lastWarn = Date.now(); console.warn('[credits] Supabase unavailable, using memory for now: ' + (e && e.message)); }
}
/** Mirror the database row into memory so a later outage continues from the real balance. */
function fromRow(key, row, now) {
  const start = row.window_started_at ? Date.parse(row.window_started_at) : null, used = row.credits_used | 0;
  if (start === null || !isFinite(start)) buckets.delete(key); else buckets.set(key, { start, used });
  return view(start !== null && isFinite(start) ? start : null, used, now);
}

/* ------------------------------------------------------------------ public API (async) */
/** What the caller may see. Never spends anything. `role` must come from roleFor(). */
async function status(role, key, now) {
  now = now || Date.now();
  if (unlimited(role)) return { unlimited: true, limit: null, left: null, resets_at: null, source: 'role' };
  if (dbReady(key)) {
    try { return Object.assign(fromRow(key, await rpc(key, 0), now), { source: 'supabase' }); } catch (e) { dbFailed(e); }
  }
  return Object.assign(memStatus(key, now), { source: 'memory' });
}

/** Try to spend `n` credits. Returns { ok, ...status }. Unlimited roles always succeed and are never recorded. `reason` is a short label for the log. */
async function spend(role, key, n, reason, now) {
  now = now || Date.now(); n = Math.max(0, n | 0);
  if (unlimited(role) || n === 0) return Object.assign({ ok: true }, await status(role, key, now));
  if (dbReady(key)) {
    try {
      const row = await rpc(key, n, reason);
      return Object.assign({ ok: row.ok }, fromRow(key, row, now), { source: 'supabase' });
    } catch (e) { dbFailed(e); }
  }
  return Object.assign(memSpend(key, n, now), { source: 'memory' });
}

/* ---- receipts: /route pays once, downstream calls in the same chain (/search -> /api/chat, ...) ride on that payment ---- */
const RECEIPT_TTL = 10 * 60 * 1000;
const receipts = new Map();   // id -> { key, exp }
function issueReceipt(key) {
  const now = Date.now(), id = crypto.randomBytes(12).toString('hex');
  if (receipts.size > 5000) for (const [k, v] of receipts) if (v.exp < now) receipts.delete(k);
  receipts.set(id, { key, exp: now + RECEIPT_TTL });
  return id;
}
const receiptValid = (id, key) => { const r = receipts.get(String(id || '')); return !!r && r.exp > Date.now() && r.key === key; };

/** For any downstream endpoint you decide to meter later. A valid /route receipt for the same user means "already paid": cost 0. */
async function spendDownstream(role, key, n, reason, receipt) {
  if (receiptValid(receipt, key)) return Object.assign({ ok: true, covered_by_route: true }, await status(role, key));
  return spend(role, key, n, reason);
}

function health() {
  return {
    normal_user: limit() + ' credits / ' + (windowMs() / 3600000) + ' h', unlimited_roles: Array.from(UNLIMITED_ROLES), metered_routes: ['/route'],
    storage: sbOn() ? (Date.now() < downUntil ? 'memory (supabase temporarily failing)' : 'supabase') : 'memory (supabase env missing)',
  };
}

module.exports = { roleFor, status, spend, spendDownstream, issueReceipt, unlimited, health, limit, _reset: () => { buckets.clear(); receipts.clear(); downUntil = 0; } };
