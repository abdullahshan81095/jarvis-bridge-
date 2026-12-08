'use strict';
/**
 * Mizuku "brain" for your Render bridge:
 *
 *   POST /api/chat   (aliases: /chat, /v1/chat/completions)   AI proxy. The OpenRouter key never leaves the server.
 *   POST /api/image                                           Photo generator (see jarvis-image.js). Sign-in required.
 *   POST /route                                               Local router (see jarvis-router.js): direct replies to greetings / identity questions,
 *                                                             else intent coding | image | search | chat + the lane / endpoint to call next. Sign-in required.
 *   GET  /api/me                                              Who am I? role + display name, resolved by the server from the sign-in token.
 *   POST /api/me                                              Save my own display name ({ display_name }).
 *   GET  /api/admin/config                                    Creator only: a CREATOR sign-in session AND the X-Admin-Pin. Shows the config, key masked.
 *   POST /api/admin/config                                    Creator only (same two locks). Change key / model / instructions.
 *
 * The active configuration lives in the Supabase table `jarvis_config` (single row, id = 1; see supabase/jarvis_config.sql),
 * so it survives app uninstalls and works from any phone. Environment variables are the fallback.
 * `custom_instructions` + a server-built per-user identity block (see jarvis-identity.js) form the first `system` message on EVERY chat request.
 *
 * Environment variables (Render -> Environment):
 *   SUPABASE_URL                 https://<project>.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY    the secret (service_role) key. Server only, never in the app.
 *   OPENROUTER_API_KEY           fallback key when the table has none
 *   OPENROUTER_MODEL             fallback model     (default nvidia/nemotron-3-ultra-550b-a55b:free)
 *   OPENROUTER_ENDPOINT          fallback endpoint  (default https://openrouter.ai/api/v1/chat/completions)
 *   ADMIN_PIN  (or ADMIN_SECRET) your creator PIN/secret for /api/admin/config. Use 10+ characters, plain ASCII.
 *   BRIDGE_TOKEN                 optional shared secret that is also accepted for /api/chat
 *   SUPABASE_ANON_KEY            optional: publishable key used to verify users' sessions (defaults to the service key)
 *   ALLOWED_LLM_HOSTS            optional: extra hosts the admin may point the endpoint to (default: only openrouter.ai)
 *   CREATOR_EMAILS / CREATOR_USER_IDS / CREATOR_IDENTIFIERS / CREATOR_EMAIL_DOMAINS / SUPERUSER_EMAILS / SUPERUSER_NAME_MATCH / CREATOR_CONTEXT
 *                                optional identity rules, see jarvis-identity.js
 */
const crypto = require('crypto');
const { env, setCors, sendJson, fail, readJson, clientIp, limited } = require('./jarvis-common');
const identity = require('./jarvis-identity');
const engine = require('./jarvis-engine');
const common = require('./jarvis-common');
// A partly uploaded update (new brain, old engine) used to fail every chat with no explanation.
const missing = ['usableModel', 'badModel', 'validModel', 'looksSecret', 'redact'].filter((n) => typeof engine[n] !== 'function');
const mismatch = missing.length ? 'Server files are from different versions: jarvis-engine.js is missing ' + missing.join(', ') + '. Upload the whole render-bridge-addon folder.' : '';
if (mismatch) console.error('[startup] ' + mismatch);
if (typeof common.crash !== 'function') throw new Error('jarvis-common.js is out of date. Upload the whole render-bridge-addon folder.');
const imageMod = require('./jarvis-image');
const routerMod = require('./jarvis-router');

const DEFAULTS = {
  endpoint: 'https://openrouter.ai/api/v1/chat/completions',
  model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  custom_instructions: 'Call me boss. You are my AI personal assistant, created by Abdullah Shan (your creator). You help me with coding, managing my YouTube channel, daily tasks, ethical hacking, and building tools (such as Termux tools). My name is Shan, and Tanjina Aktar Maisha is my wife whom I love very much. Always stay helpful, accurate, and aligned with my instructions.',
};
const MAX_INSTRUCTIONS = 8000;
const CHAT_BODY_LIMIT = 12 * 1024 * 1024;   // photos arrive as base64
const CONFIG_TTL = 20000;
const CHAT_PATHS = new Set(['/api/chat', '/chat', '/v1/chat/completions']);
const ADMIN_PATH = '/api/admin/config';
const ME_PATH = '/api/me';
const IMAGE_PATH = '/api/image';
const ROUTE_PATH = '/route';

/* ---------------------------------------------------------------- Supabase + config */
const sbUrl = () => env('SUPABASE_URL', '').replace(/\/+$/, '');
const sbKey = () => env('SUPABASE_SERVICE_ROLE_KEY', '');
const sbOn = () => !!(sbUrl() && sbKey());
const sbHeaders = (extra) => Object.assign({ apikey: sbKey(), Authorization: 'Bearer ' + sbKey(), 'Content-Type': 'application/json' }, extra || {});
const clean = (v) => (typeof v === 'string' ? v.trim() : '');
const adminPin = () => clean(env('ADMIN_PIN', '') || env('ADMIN_SECRET', ''));

let cache = null;   // { at, cfg }
async function getConfig(force) {
  if (!force && cache && Date.now() - cache.at < CONFIG_TTL) return cache.cfg;
  let row = null;
  if (sbOn()) {
    try {
      const r = await fetch(sbUrl() + '/rest/v1/jarvis_config?id=eq.1&select=*', { headers: sbHeaders(), signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error('supabase ' + r.status);
      row = (await r.json())[0] || null;
    } catch (e) {
      if (cache) { cache.at = Date.now() - CONFIG_TTL + 5000; return cache.cfg; }   // keep serving the last good config, retry in 5 s
    }
  }
  const envKey = clean(env('OPENROUTER_API_KEY', '')), rowKey = clean(row && row.api_key);
  const cfg = {
    endpoint: clean(row && row.endpoint) || clean(env('OPENROUTER_ENDPOINT', '')) || DEFAULTS.endpoint,
    model: [clean(row && row.model), clean(env('OPENROUTER_MODEL', ''))].find((m) => engine.usableModel(m, clean(row && row.endpoint) || clean(env('OPENROUTER_ENDPOINT', '')) || DEFAULTS.endpoint)) || DEFAULTS.model,
    api_key: rowKey || envKey,
    key_source: rowKey ? 'supabase' : (envKey ? 'env' : 'none'),
    custom_instructions: row && typeof row.custom_instructions === 'string' ? row.custom_instructions.trim() : DEFAULTS.custom_instructions,
    updated_at: (row && row.updated_at) || null,
    source: row ? 'supabase' : 'env',
  };
  cache = { at: Date.now(), cfg };
  return cfg;
}

/** What the admin may see. The key itself is never included, only the last 4 characters. */
function publicView(cfg) {
  const k = cfg.api_key || '';
  return {
    endpoint: cfg.endpoint, model: cfg.model, custom_instructions: cfg.custom_instructions,
    api_key_set: !!k, api_key_hint: k ? '••••' + k.slice(-4) : '', key_source: cfg.key_source,
    source: cfg.source, updated_at: cfg.updated_at, persistent: sbOn(), max_instructions: MAX_INSTRUCTIONS,
  };
}

/* ---------------------------------------------------------------- who is calling */
const safeEq = (a, b) => { const h = (x) => crypto.createHash('sha256').update(String(x)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const TOKEN_TTL = 60000;
const verified = new Map();   // sha256(token) -> { exp, user, profile, roleRow }; avoids asking Supabase on every message
const tokenId = (t) => crypto.createHash('sha256').update(t).digest('hex');

async function sbJson(path, headers) {
  const r = await fetch(sbUrl() + path, { headers, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('supabase ' + r.status);
  return r.json();
}

/**
 * Checks the Authorization header.
 *   { ok:true,  via:'session', user, profile, roleRow }   a real, verified Mizuku sign-in (Supabase verified the token)
 *   { ok:true,  via:'bridge' | 'open' }                    shared BRIDGE_TOKEN or open mode: no verified person, never a creator
 *   { ok:false }                                           not allowed
 * Identity comes from the VERIFIED token. Whatever the app says about itself in the request body is only a display-name hint.
 */
async function authenticate(req) {
  const bridge = clean(env('BRIDGE_TOKEN', ''));
  if (!bridge && !sbOn()) return { ok: true, via: 'open' };      // nothing to check against: open (rate limited). /health says so.
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || ''), token = m ? m[1].trim() : '';
  if (!token) return { ok: false };
  if (bridge && safeEq(token, bridge)) return { ok: true, via: 'bridge' };
  if (!sbOn()) return { ok: false };
  const id = tokenId(token), now = Date.now(), hit = verified.get(id);
  if (hit && hit.exp > now) return { ok: true, via: 'session', user: hit.user, profile: hit.profile, roleRow: hit.roleRow };
  let user;
  try {
    const r = await fetch(sbUrl() + '/auth/v1/user', { headers: { apikey: clean(env('SUPABASE_ANON_KEY', '')) || sbKey(), Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return { ok: false };
    user = await r.json();
  } catch (e) { return { ok: false }; }
  if (!user || !user.id || !identity.UUID_RE.test(String(user.id))) return { ok: false };
  // profile (display name) and role (creator / superuser) come from tables only the server may read the role of
  let profile = null, roleRow = null;
  const h = sbHeaders();
  const [p, ro] = await Promise.allSettled([
    sbJson('/rest/v1/profiles?id=eq.' + user.id + '&select=display_name', h),
    sbJson('/rest/v1/user_roles?user_id=eq.' + user.id + '&select=role', h),
  ]);
  if (p.status === 'fulfilled') profile = p.value[0] || null;
  if (ro.status === 'fulfilled') roleRow = ro.value[0] || null;
  if (verified.size > 500) verified.clear();
  verified.set(id, { exp: now + TOKEN_TTL, user, profile, roleRow });
  return { ok: true, via: 'session', user, profile, roleRow };
}

function identityFor(auth, body) {
  const hint = body && body.user && typeof body.user === 'object' ? { display_name: body.user.display_name || body.user.name || '' } : null;
  return identity.resolveIdentity({ user: auth.user || null, profile: auth.profile || null, roleRow: auth.roleRow || null, hint });
}

/* ---------------------------------------------------------------- the model call */
async function callModel(cfg, payload) {
  if (!engine.validModel(payload.model)) payload = Object.assign({}, payload, { model: DEFAULTS.model });   // final guard: every model call passes here
  const scrub = (s) => { s = engine.redact(s == null ? '' : s); return cfg.api_key ? s.split(cfg.api_key).join('[hidden]') : s; };
  let r;
  try {
    r = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.api_key, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://jarvis.local', 'X-Title': 'Mizuku' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(110000),
    });
  } catch (e) { return { status: 504, error: 'The AI provider did not answer in time. Try again.', upstream: 0 }; }
  let j = null;
  try { j = await r.json(); } catch (e) { /* not json */ }
  const upstreamMsg = scrub(j && j.error && (j.error.message || (typeof j.error === 'string' ? j.error : '')) || '');
  if (!r.ok || (j && j.error)) {
    const st = r.status;
    if (st === 401 || st === 403) return { status: 502, error: 'The AI provider rejected the server\'s API key. The creator must update it in Creator Brain Control.', upstream: st };
    if (st === 402) return { status: 502, error: 'The AI provider says the account is out of credits.', upstream: st };
    if (st === 429) return { status: 429, error: upstreamMsg || 'The AI provider is rate limiting. Try again in a moment.', upstream: st };
    return { status: 502, error: upstreamMsg || 'The AI provider returned an error (' + st + ').', upstream: st };
  }
  if (!j || !Array.isArray(j.choices) || !j.choices[0]) return { status: 502, error: 'The AI provider returned an empty answer.', upstream: -1 };
  return { status: 200, json: { id: j.id, model: j.model, choices: j.choices, usage: j.usage } };
}

/* ---------------------------------------------------------------- speed + language defaults (1.6) */
const LANG_DEFAULT = 'LANGUAGE: Default to English. Reply in English to English messages, greetings and general questions. If the user writes in Bangla (Bengali script), reply in clear, natural Bangla; if they write Banglish (Bangla in Latin letters), reply in natural Banglish; if they write another language, reply in that language. Follow the language of the latest user message. Keep code, file names and commands in English.';
const KEEP_TURNS = 16;                 // last N user/assistant messages sent to the model
/** Smaller prompts answer faster: keep the system messages and the last KEEP_TURNS others; shorten long OLD text replies (never the last 4, never images). */
function compactMessages(msgs) {
  const sysMsgs = msgs.filter((m) => m.role === 'system');
  let rest = msgs.filter((m) => m.role !== 'system');
  if (rest.length > KEEP_TURNS) rest = rest.slice(-KEEP_TURNS);
  const n = rest.length;
  rest = rest.map((m, i) => (typeof m.content === 'string' && i < n - 4 && m.content.length > 4000)
    ? { role: m.role, content: m.content.slice(0, 2400) + '\n...[older text shortened]...\n' + m.content.slice(-800) } : m);
  return sysMsgs.concat(rest);
}

async function chat(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method !== 'POST') return fail(res, 405, 'POST only');
  if (limited(req, 40, 'chat')) return fail(res, 429, 'too many requests, slow down');
  const auth = await authenticate(req);
  if (!auth.ok) return fail(res, 401, 'Please sign in to Mizuku first.');
  let body;
  try { body = await readJson(req, CHAT_BODY_LIMIT); } catch (e) { return fail(res, e.message === 'body too large' ? 413 : 400, e.message); }
  const input = body && body.messages;
  if (!Array.isArray(input) || !input.length || input.length > 200) return fail(res, 400, 'messages must be a list of 1 to 200 items');
  const msgs = [];
  for (const m of input) {
    if (!m || !['system', 'user', 'assistant'].includes(m.role) || !(typeof m.content === 'string' || Array.isArray(m.content))) return fail(res, 400, 'each message needs a role and content');
    msgs.push({ role: m.role, content: m.content });
  }
  const cfg = await getConfig();
  const lane = engine.pickLane(body.mode, msgs);
  const hasImages = msgs.some((m) => Array.isArray(m.content) && m.content.some((p) => p && p.type === 'image_url'));
  const route = engine.plan(cfg, lane, hasImages);   // coder/editor: CODING_API_KEY first, general key as fallback; models switch only with AUTO_MODEL_SWITCH
  if (!route.chain.length) return fail(res, 503, 'The Mizuku brain has no API key yet. The creator can add one in Creator Brain Control.');
  const who = identityFor(auth, body);
  const hasLang = msgs.some((m) => m.role === 'system' && typeof m.content === 'string' && /LANGUAGE:/i.test(m.content));   // the app already sent its own language rule
  const sys = identity.buildSystemPrompt(cfg.custom_instructions, who) + engine.laneBlock(lane) + (hasLang ? '' : '\n\n' + LANG_DEFAULT);   // creator's base text + this user's identity + lane rules, always first
  const payload = { stream: false, max_tokens: Math.min(32000, Math.max(16, parseInt(body.max_tokens) || 8192)),
    messages: [{ role: 'system', content: sys }].concat(compactMessages(msgs)) };
  if (typeof body.temperature === 'number') payload.temperature = Math.min(2, Math.max(0, body.temperature));
  else if (lane === 'coder' || lane === 'editor') payload.temperature = 0.2;   // steadier code
  if (typeof body.top_p === 'number') payload.top_p = Math.min(1, Math.max(0, body.top_p));
  let out, used;
  const kept = route.chain.filter((c) => engine.usableModel(c.model, c.endpoint));
  if (kept.length) route.chain = kept;
  for (let i = 0; i < route.chain.length; i++) {
    used = route.chain[i];
    out = await callModel(used, Object.assign({ model: used.model }, payload));
    if (out.status === 200 || i + 1 >= route.chain.length) break;
    if (!engine.shouldSwitch(out, used, route.chain[i + 1], route.autoSwitch)) break;
  }
  // last resort when the provider rejects the configured id: the built-in default, then OpenRouter's free router
  if (out.status !== 200 && engine.badModel(out) && /openrouter\.ai/i.test(used.endpoint)) {
    for (const model of [DEFAULTS.model, 'openrouter/free']) {
      console.warn('[brain] model rejected: ' + used.model + ' -> trying ' + model);
      used = Object.assign({}, used, { label: 'recovery', model });
      out = await callModel(used, Object.assign({ model }, payload));
      if (out.status === 200 || !engine.badModel(out)) break;
    }
  }
  if (out.status !== 200) return fail(res, out.status, out.error);
  out.json.jarvis = { lane, route: used.label, switched: used !== route.chain[0] };   // no secrets: just which lane / route answered
  return sendJson(res, 200, out.json);
}

/* ---------------------------------------------------------------- creator / admin */
const fails = new Map(); let globalFails = [];
/** Two locks: (1) a verified sign-in whose role is "creator", (2) the ADMIN_PIN. Returns the creator identity or null (response already sent). */
async function adminGuard(req, res) {
  const pin = adminPin();
  if (!pin) { fail(res, 503, 'Admin is switched off: set ADMIN_PIN on the server first.'); return null; }
  if (limited(req, 30, 'admin')) { fail(res, 429, 'too many requests, slow down'); return null; }
  if (!sbOn()) { fail(res, 503, 'Creator Brain Control needs Supabase to check who you are: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the server.'); return null; }
  const auth = await authenticate(req);
  const who = auth.ok && auth.via === 'session' ? identityFor(auth, null) : null;
  if (!who || who.role !== 'creator') { fail(res, 403, 'Only the Creator can open Creator Brain Control. Sign in as the Creator account.'); return null; }
  const ip = clientIp(req), now = Date.now(), win = 15 * 60 * 1000;
  const mine = (fails.get(ip) || []).filter((t) => now - t < win); globalFails = globalFails.filter((t) => now - t < win);
  if (mine.length >= 5 || globalFails.length >= 50) { fail(res, 429, 'Too many wrong PINs. Wait 15 minutes.'); return null; }
  const given = String(req.headers['x-admin-pin'] || '').trim();
  if (!given || !safeEq(given, pin)) {
    mine.push(now); globalFails.push(now); fails.set(ip, mine);
    if (fails.size > 1000) for (const k of fails.keys()) { if (!fails.get(k).some((t) => now - t < win)) fails.delete(k); }
    fail(res, 401, 'Wrong PIN.'); return null;
  }
  fails.delete(ip);
  return who;
}

function allowedHost(hostname) {
  const extra = env('ALLOWED_LLM_HOSTS', '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return ['openrouter.ai'].concat(extra).includes(hostname.toLowerCase());
}

async function admin(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'GET or POST only');
  if (!(await adminGuard(req, res))) return;
  if (req.method === 'GET') return sendJson(res, 200, { ok: true, config: publicView(await getConfig(true)) });

  let body;
  try { body = await readJson(req); } catch (e) { return fail(res, 400, e.message); }
  const cur = await getConfig(true);

  if (body.test === true) {
    if (!cur.api_key) return fail(res, 400, 'No API key is set yet.');
    const out = await callModel(cur, { model: cur.model, stream: false, max_tokens: 24, messages: [{ role: 'user', content: 'Reply with the single word: online' }] });
    if (out.status !== 200) return sendJson(res, 200, { ok: false, error: out.error });
    const c = out.json.choices[0];
    return sendJson(res, 200, { ok: true, model: out.json.model || cur.model, reply: String((c.message && c.message.content) || '').slice(0, 80) });
  }

  const patch = {};
  if (body.clear_api_key === true) patch.api_key = '';
  if (typeof body.api_key === 'string' && body.api_key.trim()) {
    const k = body.api_key.trim();
    if (k.length < 10 || k.length > 400 || /\s/.test(k)) return fail(res, 400, 'That does not look like an API key.');
    patch.api_key = k;
  }
  if (typeof body.model === 'string' && body.model.trim()) {
    const m = body.model.trim();
    if (!/^[A-Za-z0-9._:\/-]{3,120}$/.test(m)) return fail(res, 400, 'Model ID may only use letters, digits and . _ : / -');
    if (engine.looksSecret(m)) return fail(res, 400, 'That looks like an API key, not a model ID. Put keys in the API key field only.');
    patch.model = m;
  }
  if (typeof body.endpoint === 'string' && body.endpoint.trim()) {
    let u; try { u = new URL(body.endpoint.trim()); } catch (e) { return fail(res, 400, 'Endpoint is not a valid URL.'); }
    if (u.protocol !== 'https:') return fail(res, 400, 'Endpoint must use https.');
    if (!allowedHost(u.hostname)) return fail(res, 400, 'Endpoint host "' + u.hostname + '" is not allowed (it would receive your API key). Add it to ALLOWED_LLM_HOSTS on the server first.');
    patch.endpoint = u.toString();
  }
  if (typeof body.custom_instructions === 'string') patch.custom_instructions = body.custom_instructions.trim();
  if (typeof body.append_instructions === 'string' && body.append_instructions.trim()) {
    const base = ('custom_instructions' in patch ? patch.custom_instructions : cur.custom_instructions).replace(/\s+$/, '');
    patch.custom_instructions = (base ? base + '\n' : '') + body.append_instructions.trim();
  }
  if ('custom_instructions' in patch && patch.custom_instructions.length > MAX_INSTRUCTIONS) return fail(res, 400, 'Custom instructions are too long (max ' + MAX_INSTRUCTIONS + ' characters).');
  if (!Object.keys(patch).length) return fail(res, 400, 'Nothing to update.');
  if (!sbOn()) return fail(res, 503, 'Changes can only be saved permanently with Supabase. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the server.');

  let r;
  try {
    r = await fetch(sbUrl() + '/rest/v1/jarvis_config?on_conflict=id', {
      method: 'POST', headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify([Object.assign({ id: 1 }, patch, { updated_at: new Date().toISOString() })]), signal: AbortSignal.timeout(10000),
    });
  } catch (e) { return fail(res, 504, 'Could not reach Supabase.'); }
  if (!r.ok) return fail(res, 502, 'Supabase refused the save (' + r.status + '). Did you run supabase/jarvis_config.sql, and is SUPABASE_SERVICE_ROLE_KEY the secret key?');
  cache = null;
  return sendJson(res, 200, { ok: true, changed: Object.keys(patch), config: publicView(await getConfig(true)) });
}

/* ---------------------------------------------------------------- who am I (safe for every signed-in user) */
const meView = (w) => ({ id: w.id, role: w.role, is_creator: w.role === 'creator', is_superuser: w.role === 'superuser', display_name: w.display_name, name_set: w.name_set, verified: w.verified });

async function me(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'GET or POST only');
  if (limited(req, 60, 'me')) return fail(res, 429, 'too many requests, slow down');
  const auth = await authenticate(req);
  if (!auth.ok) return fail(res, 401, 'Please sign in to Mizuku first.');
  if (req.method === 'GET') return sendJson(res, 200, { ok: true, me: meView(identityFor(auth, null)) });

  if (auth.via !== 'session') return fail(res, 401, 'Sign in to save your name.');
  let body;
  try { body = await readJson(req); } catch (e) { return fail(res, 400, e.message); }
  const name = identity.cleanName(body && body.display_name);
  if (name.length < 2) return fail(res, 400, 'Please give a name of at least 2 characters.');
  if (identity.reservedName(name)) return fail(res, 400, 'That name cannot be used. Please choose your own name.');
  let r;
  try {
    r = await fetch(sbUrl() + '/rest/v1/profiles?on_conflict=id', {
      method: 'POST', headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify([{ id: auth.user.id, display_name: name, updated_at: new Date().toISOString() }]), signal: AbortSignal.timeout(10000),
    });
  } catch (e) { return fail(res, 504, 'Could not reach Supabase.'); }
  if (!r.ok) return fail(res, 502, 'Supabase refused the save (' + r.status + ').');
  verified.clear();
  const next = Object.assign({}, auth, { profile: { display_name: name } });
  return sendJson(res, 200, { ok: true, me: meView(identityFor(next, null)) });
}

/* ---------------------------------------------------------------- wiring */
const guarded = (fn) => (req, res) => { if (mismatch && req.method !== 'OPTIONS') { setCors(res); return fail(res, 500, mismatch); } Promise.resolve(fn(req, res)).catch((e) => common.crash(req, res, e)); };
const imageH = guarded(imageMod.create({ authenticate, getConfig, callModel }));
const routeH = guarded(routerMod.create({ authenticate, identityFor }));   // POST /route: local replies + intent routing (jarvis-router.js)
const chatH = guarded(chat), adminH = guarded(admin), meH = guarded(me);

/** Plain http: returns true when it handled the request. */
function handle(req, res) {
  const path = (req.url || '').split('?')[0];
  if (CHAT_PATHS.has(path)) { chatH(req, res); return true; }
  if (path === ADMIN_PATH) { adminH(req, res); return true; }
  if (path === ME_PATH) { meH(req, res); return true; }
  if (path === IMAGE_PATH) { imageH(req, res); return true; }
  if (path === ROUTE_PATH) { routeH(req, res); return true; }
  return false;
}

/** Express: adds the same routes. Use express.json({ limit: '12mb' }) if you parse bodies globally. */
function register(app) {
  for (const p of CHAT_PATHS) { app.options(p, chatH); app.post(p, chatH); }
  app.options(ADMIN_PATH, adminH); app.get(ADMIN_PATH, adminH); app.post(ADMIN_PATH, adminH);
  app.options(ME_PATH, meH); app.get(ME_PATH, meH); app.post(ME_PATH, meH);
  app.options(IMAGE_PATH, imageH); app.post(IMAGE_PATH, imageH);
  app.options(ROUTE_PATH, routeH); app.post(ROUTE_PATH, routeH);
  return app;
}

/** Safe to show on /health (no secrets). */
function health() {
  return { supabase: sbOn(), admin: !!adminPin(), chat_auth: clean(env('BRIDGE_TOKEN', '')) || sbOn() ? 'required' : 'open', identity: 'per-user', creator_lock: sbOn() ? 'session+pin' : 'needs-supabase', engine: engine.health(), router: routerMod.health(), image:!!(clean(env('IMAGE_API_KEY', '')) || clean(env('OPENROUTER_API_KEY', ''))) };
}

module.exports = { compactMessages, LANG_DEFAULT, handle, register, health, getConfig, publicView, DEFAULTS, authenticate, identityFor, adminGuard, _reset: () => { cache = null; verified.clear(); fails.clear(); globalFails = []; } };
