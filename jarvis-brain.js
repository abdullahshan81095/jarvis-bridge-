'use strict';
/**
 * JARVIS "brain" for your Render bridge:
 *
 *   POST /api/chat   (aliases: /chat, /v1/chat/completions)   AI proxy. The OpenRouter key never leaves the server.
 *   GET  /api/me                                              Who am I? role + display name, resolved by the server from the sign-in token.
 *   POST /api/me                                              Save my own display name ({ display_name }).
 *   GET  /api/admin/config                                    Creator only: a CREATOR sign-in session AND the X-Admin-Pin. Shows the config, key masked.
 *   POST /api/admin/config                                    Creator only (same two locks). Change key / model / instructions.
 *
 * The active configuration lives in the Supabase table `jarvis_config` (single row, id = 1; see supabase/jarvis_config.sql),
 * so it survives app uninstalls and works from any phone. Environment variables are the fallback.
 * `custom_instructions` + a server-built per-user identity block (see jarvis-identity.js) form the first `system` message on EVERY chat request.
 *
 * AUTO SWITCH (AUTO_MODEL_SWITCH, default on): per-message routing to a coding / chat / image model, each with its own optional key
 *   CODING_API_KEY, CHAT_API_KEY, IMAGE_API_KEY (each falls back to the shared OpenRouter key). Creator can flip it live via /api/admin/config { auto_switch: true|false }.
 * SMART ROUTING (see MODELS below): image requests -> image model, code/technical -> coding model, everything else -> fast free chat model. All via OpenRouter, one key.
 *
 * Environment variables (Render -> Environment):
 *   AUTO_MODEL_SWITCH            on (default) | off. off = always use the single model + shared key from Creator Brain Control / OPENROUTER_*
 *   CODING_API_KEY / CHAT_API_KEY / IMAGE_API_KEY   optional per-lane keys (used only when Auto Switch is on)
 *   JARVIS_ROUTING               legacy alias: 'off' also turns Auto Switch off when AUTO_MODEL_SWITCH is not set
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
const fs = require('fs');
const os = require('os');
const path = require('path');
const { env, setCors, sendJson, fail, readJson, clientIp, limited } = require('./jarvis-common');
const identity = require('./jarvis-identity');


/* ================================================================ MODEL ROUTING CONFIG
 * Put your OpenRouter model IDs here. All of them use the ONE key OPENROUTER_API_KEY (or the key saved in Creator Brain Control).
 * JARVIS picks the lane from each message: image request -> `image`, code / technical -> `coding`, anything else -> `chat`.
 * A value that still ends in _HERE (not filled in yet) is ignored and the built-in default from SAFE_DEFAULTS is used, so chat never breaks.
 * Set env JARVIS_ROUTING=off to disable routing and use the single model from Creator Brain Control / OPENROUTER_MODEL (old 1.4 behaviour).
 */
const MODELS = {
  coding: 'CODING_MODEL_ID_HERE',     // coding / technical tasks
  chat: 'CHAT_MODEL_ID_HERE',         // normal conversation
  image: 'IMAGE_MODEL_ID_HERE',       // image generation (must be an image-output model on your OpenRouter account)
  vision: '',                         // optional: model for chats where a photo is attached (must accept image input). Empty = built-in default
  imageModalities: ['image', 'text'], // use ['image'] for image-only models (e.g. FLUX)
  // Optional: tried in order if a lane's model is rate limited / unavailable (never on bad key or no credits)
  fallbacks: { coding: [], chat: [], vision: [], image: [] },
};
const SAFE_DEFAULTS = {
  coding: 'nvidia/nemotron-3-ultra-550b-a55b:free',
  chat: 'openrouter/free',
  image: 'google/gemini-2.5-flash-image',
  vision: 'openrouter/free',
};
const isUnset = (v) => !v || typeof v !== 'string' || /_HERE$/.test(v.trim());
/** The model ID actually used for a lane: your value, or the safe default when the placeholder was not replaced. */
const modelFor = (lane) => (isUnset(MODELS[lane]) ? SAFE_DEFAULTS[lane] : MODELS[lane].trim());
const fallbackChain = (lane) => {
  const own = (MODELS.fallbacks[lane] || []).filter((m) => !isUnset(m));
  const auto = lane === 'coding' ? [modelFor('chat')] : lane === 'chat' ? [SAFE_DEFAULTS.coding] : [];
  return [modelFor(lane)].concat(own, own.length ? [] : auto).filter((m, i, a) => m && a.indexOf(m) === i);
};
const IMAGE_MAX_PROMPT = 2000;
const IMAGE_TIMEOUT = 110000;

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
    model: clean(row && row.model) || clean(env('OPENROUTER_MODEL', '')) || DEFAULTS.model,
    api_key: rowKey || envKey,
    key_source: rowKey ? 'supabase' : (envKey ? 'env' : 'none'),
    custom_instructions: row && typeof row.custom_instructions === 'string' ? row.custom_instructions.trim() : DEFAULTS.custom_instructions,
    auto_switch: row && typeof row.auto_switch === 'boolean' ? row.auto_switch : null,   // null = follow the environment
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
    auto_switch: autoOn(cfg), auto_switch_source: autoSource(cfg),
    lanes: Object.fromEntries(LANES.map((l) => { const k = laneKey(cfg, l); return [l, { model: modelFor(l), key_env: LANE_ENV[l], key_source: k.source, key_hint: k.key ? '••••' + k.key.slice(-4) : '' }]; })),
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
 *   { ok:true,  via:'session', user, profile, roleRow }   a real, verified JARVIS sign-in (Supabase verified the token)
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
  const scrub = (s) => { s = String(s == null ? '' : s); return cfg.api_key ? s.split(cfg.api_key).join('[hidden]') : s; };
  let r;
  try {
    r = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + cfg.api_key, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://jarvis.local', 'X-Title': 'JARVIS' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(110000),
    });
  } catch (e) { return { status: 504, error: 'The AI provider did not answer in time. Try again.' }; }
  let j = null;
  try { j = await r.json(); } catch (e) { /* not json */ }
  const upstreamMsg = scrub(j && j.error && (j.error.message || (typeof j.error === 'string' ? j.error : '')) || '');
  if (!r.ok || (j && j.error)) {
    const st = r.status;
    if (st === 401 || st === 403) return { status: 502, fatal: true, error: cfg.lane_env ? 'The AI provider rejected the key in ' + cfg.lane_env + ' on the server. The creator must update that Render environment variable.' : 'The AI provider rejected the server\'s API key. The creator must update it in Creator Brain Control.' };
    if (st === 402) return { status: 502, fatal: true, error: 'The AI provider says the account is out of credits.' };
    if (st === 429) return { status: 429, error: upstreamMsg || 'The AI provider is rate limiting. Try again in a moment.' };
    return { status: 502, error: upstreamMsg || 'The AI provider returned an error (' + st + ').' };
  }
  if (!j || !Array.isArray(j.choices) || !j.choices[0]) return { status: 502, error: 'The AI provider returned an empty answer.' };
  return { status: 200, json: { id: j.id, model: j.model, choices: j.choices, usage: j.usage } };
}


/* ---------------------------------------------------------------- smart task routing */
const IMG_CMD = /^\s*\/(img|image|imagine|draw)\b[:\s]*/i;
const IMG_NOUN = /\b(images?|pictures?|pics?|photos?|logos?|posters?|wallpapers?|thumbnails?|illustrations?|artworks?|portraits?|chobi|sobi|chhobi)\b|ছবি|চিত্র|লোগো|পোস্টার|থাম্বনেইল/i;
const IMG_VERB = /\b(generate|create|make|draw|paint|design|render|produce|show me|give me|need|want|banaw|banao|banau|banaw|baniye|bananor|banabo|bana|ako|anko|aanko|aka|ankho|dao|den|de)\b|বানাও|বানিয়ে|আঁক|আকো|দাও|দেখাও/i;
const IMG_DRAW = /\b(draw|sketch|paint)\s+(me\s+|us\s+)?(a|an|the|my|some)\b/i;
const NOT_IMG = /\b(analy[sz]e|describe|explain|what('?s| is)\s+(in|on)|read|ocr|summari[sz]e|translate|extract|attached|upload(ed)?|caption)\b.*\b(image|picture|photo|file|screenshot)\b|\(attached \d+ image/i;
const CODE_HINT = /```|কোড|প্রোগ্রাম|স্ক্রিপ্ট|\b(matplotlib|opencv|pillow|canvas|svg|code|coding|python|javascript|typescript|node(js)?|react|html|css|sql|bash|shell|termux|script|function|class|method|api|json|regex|compile|compiler|debug|bug|error|exception|stack ?trace|npm|pip|git|github|docker|linux|android|kotlin|java|c\+\+|c#|rust|golang|php|ethical hack(ing)?|pentest|exploit|nmap|payload|algorithm|database|supabase|server|endpoint|deploy|render\.com|regexp|unit test|refactor|implement|programming|developer|syntax|library|framework|cli|command line|ssh|firewall|kali|metasploit|wireshark)\b/i;
const IMG_CODE_CONTEXT = /\b(python|javascript|code|script|function|canvas|opencv|pil|pillow|matplotlib|library|program|api|css|html|svg|react|java|node|sql|class|bash)\b/i;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (p && p.type === 'text' ? String(p.text || '') : '')).join('\n');
  return '';
}
const hasImageInput = (content) => Array.isArray(content) && content.some((p) => p && p.type === 'image_url');
const lastUser = (msgs) => { for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') return msgs[i]; return null; };

/** -> { lane: 'image' | 'coding' | 'vision' | 'chat', prompt? } decided from the newest user message (and, for coding, a little recent context). */
function classifyTask(msgs) {
  const m = lastUser(msgs);
  if (!m) return { lane: 'chat' };
  const text = textOf(m.content).trim();
  const cmd = IMG_CMD.exec(text);
  if (cmd) { const prompt = text.slice(cmd[0].length).trim(); return { lane: 'image', prompt, explicit: true }; }
  const photo = hasImageInput(m.content);
  const wantsImage = !NOT_IMG.test(text) && !photo && text.length < 1500 &&
    ((IMG_NOUN.test(text) && IMG_VERB.test(text)) || IMG_DRAW.test(text)) && !IMG_CODE_CONTEXT.test(text);
  if (wantsImage) return { lane: 'image', prompt: text };
  if (photo) return { lane: 'vision' };
  const recent = msgs.filter((x) => x.role === 'user').slice(-3).map((x) => textOf(x.content)).join('\n').slice(0, 4000);
  if (CODE_HINT.test(text) || (text.length < 80 && CODE_HINT.test(recent) && !/^(thanks|thank you|ok|okay|hi|hello|hey)\b/i.test(text))) return { lane: 'coding' };
  return { lane: 'chat' };
}

const OFF = /^(off|0|false|no|disabled)$/i;
/** Auto Switch: the Creator's saved toggle (Supabase) wins, then AUTO_MODEL_SWITCH, then the legacy JARVIS_ROUTING, default ON. */
function autoOn(cfg) {
  if (cfg && typeof cfg.auto_switch === 'boolean') return cfg.auto_switch;
  const e = clean(env('AUTO_MODEL_SWITCH', '')) || clean(env('JARVIS_ROUTING', ''));
  return !(e && OFF.test(e));
}
const autoSource = (cfg) => (cfg && typeof cfg.auto_switch === 'boolean' ? 'creator-setting' : (clean(env('AUTO_MODEL_SWITCH', '')) ? 'AUTO_MODEL_SWITCH' : (clean(env('JARVIS_ROUTING', '')) ? 'JARVIS_ROUTING' : 'default')));

/* ---------------------------------------------------------------- per-lane API keys (Auto Switch only) */
const LANES = ['coding', 'chat', 'image'];
const LANE_ENV = { coding: 'CODING_API_KEY', chat: 'CHAT_API_KEY', image: 'IMAGE_API_KEY', vision: 'CHAT_API_KEY' };
/** The key for a lane: its own env key if set, otherwise the shared key (cfg.api_key = Creator-saved key, else OPENROUTER_API_KEY). */
function laneKey(cfg, lane) {
  const own = clean(env(LANE_ENV[lane] || '', ''));
  if (own) return { key: own, source: LANE_ENV[lane], dedicated: true };
  return { key: cfg.api_key || '', source: cfg.key_source === 'none' ? 'none' : 'shared (' + (cfg.key_source === 'supabase' ? 'Creator Brain Control' : 'OPENROUTER_API_KEY') + ')', dedicated: false };
}
/** Same config, but with this lane's key. callModel / generateImage then use it and scrub it from errors. */
function laneCfg(cfg, lane) {
  const k = laneKey(cfg, lane);
  return Object.assign({}, cfg, { api_key: k.key, lane_env: k.dedicated ? k.source : '' });
}

/** Calls the lane's model, then its fallbacks. Bad key / no credits stops immediately (another model would fail the same way). */
async function callLane(cfg0, lane, payloadBase) {
  const cfg = laneCfg(cfg0, lane), chain = fallbackChain(lane);
  let last = null;
  for (const model of chain) {
    const out = await callModel(cfg, Object.assign({}, payloadBase, { model }));
    if (out.status === 200) { out.lane = lane; out.requested_model = model; return out; }
    last = out;
    if (out.fatal) break;
  }
  return last || { status: 502, error: 'No model is configured for this task.' };
}

/* ---------------------------------------------------------------- image generation (OpenRouter, same key) */
const IMG_DIR = () => env('DOWNLOAD_DIR', path.join(os.tmpdir(), 'jarvis-downloads'));
const originOf = (req) => (env('PUBLIC_URL', '') || ((req.headers['x-forwarded-proto'] || 'https').toString().split(',')[0] + '://' + (req.headers['x-forwarded-host'] || req.headers.host || 'localhost'))).replace(/\/+$/, '');
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp' };

/** data: URL -> file under /downloads (small, shareable link). Falls back to the data URL itself if the disk is unavailable. */
function storeImage(req, url) {
  const m = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(url || '');
  if (!m) return /^https:\/\//i.test(url || '') ? { url } : null;
  const ext = EXT[m[1].toLowerCase()];
  if (!ext) return { url };
  try {
    const dir = IMG_DIR(); fs.mkdirSync(dir, { recursive: true });
    const name = 'jarvis-image-' + crypto.randomBytes(6).toString('hex') + '.' + ext;
    fs.writeFileSync(path.join(dir, name), Buffer.from(m[2].replace(/\s+/g, ''), 'base64'));
    return { url: originOf(req) + '/downloads/' + name, filename: name };
  } catch (e) { return { url }; }
}

function addressForm(who) {
  if (who.role === 'creator') return 'Boss';
  if (who.role === 'superuser') return "Ma'am";
  return who.name_set ? who.display_name : '';
}

async function generateImage(req, cfg0, prompt, who) {
  const cfg = laneCfg(cfg0, 'image');
  const scrub = (x) => { x = String(x == null ? '' : x); return cfg.api_key ? x.split(cfg.api_key).join('[hidden]') : x; };
  const models = fallbackChain('image');
  let reason = '';
  for (const model of models) {
    let r, j = null;
    try {
      r = await fetch(cfg.endpoint, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + cfg.api_key, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://jarvis.local', 'X-Title': 'JARVIS' },
        body: JSON.stringify({ model, stream: false, modalities: MODELS.imageModalities, messages: [{ role: 'user', content: prompt }] }),
        signal: AbortSignal.timeout(IMAGE_TIMEOUT),
      });
      try { j = await r.json(); } catch (e) { /* not json */ }
    } catch (e) { reason = 'the image model did not answer in time'; continue; }
    if (!r.ok || (j && j.error)) {
      const msg = scrub(j && j.error && (j.error.message || (typeof j.error === 'string' ? j.error : '')) || '');
      if (r.status === 401 || r.status === 403) { reason = cfg.lane_env ? 'the key in ' + cfg.lane_env + ' was rejected' : "the server's OpenRouter key was rejected"; break; }
      if (r.status === 402) { reason = 'the account behind ' + (cfg.lane_env || 'the OpenRouter key') + ' has no credits for image models'; break; }
      reason = r.status === 404 || /no endpoints|not found|does not support|modalit/i.test(msg) ? 'the image model "' + model + '" is not available on this OpenRouter account' : (msg || 'the image model returned an error (' + r.status + ')');
      continue;
    }
    const msgObj = j && j.choices && j.choices[0] && j.choices[0].message || {};
    const raw = (Array.isArray(msgObj.images) ? msgObj.images : []).map((i) => (i && i.image_url && (i.image_url.url || i.image_url)) || (i && i.url) || '').filter((u) => typeof u === 'string' && u);
    if (!raw.length && Array.isArray(msgObj.content)) for (const part of msgObj.content) { const u = part && part.image_url && part.image_url.url; if (u) raw.push(u); }
    const stored = raw.slice(0, 4).map((u) => storeImage(req, u)).filter(Boolean);
    if (stored.length) return { ok: true, model: (j && j.model) || model, images: stored, note: textOf(msgObj.content).trim().slice(0, 500), usage: j.usage };
    reason = 'the image model replied without an image';
  }
  return { ok: false, reason: reason || 'no image model is configured' };
}

async function imageReply(req, res, cfg, task, who) {
  const prompt = String(task.prompt || '').replace(/\s+/g, ' ').trim().slice(0, IMAGE_MAX_PROMPT);
  const call = addressForm(who), hi = call ? call + ', ' : '';
  const respond = (content, extra) => sendJson(res, 200, Object.assign({
    id: 'jarvis-img-' + crypto.randomBytes(5).toString('hex'), model: extra.model || modelFor('image'),
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  }, extra.body || {}, { jarvis: Object.assign({ task: 'image' }, extra.meta || {}) }));
  if (!prompt) return respond(hi + 'tell me what to draw, for example: /img a red sports car at sunset.', { meta: { ok: false, reason: 'empty prompt' } });
  const out = await generateImage(req, cfg, prompt, who);
  if (!out.ok) {
    return respond(hi + "I couldn't generate that image right now: " + out.reason + '. I can describe the picture in words instead, or you can ask the Creator to change the image model (MODELS.image in jarvis-brain.js).',
      { meta: { ok: false, reason: out.reason, model: modelFor('image') } });
  }
  const links = out.images.map((im, i) => '![JARVIS image ' + (i + 1) + '](' + im.url + ')\n' + (im.url.startsWith('data:') ? '' : im.url)).join('\n\n').trim();
  return respond(hi + "here's your image.\n\n" + links + (out.note ? '\n\n' + out.note : ''),
    { model: out.model, body: { usage: out.usage }, meta: { ok: true, model: out.model, images: out.images.map((i) => i.url) } });
}

async function chat(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method !== 'POST') return fail(res, 405, 'POST only');
  if (limited(req, 40, 'chat')) return fail(res, 429, 'too many requests, slow down');
  const auth = await authenticate(req);
  if (!auth.ok) return fail(res, 401, 'Please sign in to JARVIS first.');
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
  const who = identityFor(auth, body);
  const auto = autoOn(cfg), task = auto ? classifyTask(msgs) : { lane: null };
  const keyLane = task.lane === 'vision' ? 'chat' : task.lane;
  if (!(auto && keyLane ? laneKey(cfg, keyLane).key : cfg.api_key)) return fail(res, 503, 'The JARVIS brain has no API key yet. The creator can add one in Creator Brain Control' + (auto && keyLane ? ' or set ' + LANE_ENV[keyLane] + ' on the server.' : '.'));
  if (task.lane === 'image') return imageReply(req, res, cfg, task, who);
  const sys = identity.buildSystemPrompt(cfg.custom_instructions, who);   // creator's base text + this user's identity block, always first
  const payload = { model: cfg.model, stream: false, max_tokens: Math.min(32000, Math.max(16, parseInt(body.max_tokens) || 8192)),
    messages: [{ role: 'system', content: sys }].concat(msgs) };
  if (typeof body.temperature === 'number') payload.temperature = Math.min(2, Math.max(0, body.temperature));
  if (typeof body.top_p === 'number') payload.top_p = Math.min(1, Math.max(0, body.top_p));
  const out = task.lane ? await callLane(cfg, task.lane, payload) : await callModel(cfg, payload);
  if (out.status !== 200) return fail(res, out.status, out.error);
  if (task.lane) out.json.jarvis = { task: task.lane, model: out.json.model || out.requested_model, key: laneKey(cfg, keyLane).source };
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
    const tl = ['coding', 'chat'].includes(body.lane) ? body.lane : null;   // optional: test a lane's own key + model
    const tc = tl ? laneCfg(cur, tl) : cur;
    if (!tc.api_key) return fail(res, 400, 'No API key is set yet.');
    const out = await callModel(tc, { model: tl ? modelFor(tl) : cur.model, stream: false, max_tokens: 24, messages: [{ role: 'user', content: 'Reply with the single word: online' }] });
    if (out.status !== 200) return sendJson(res, 200, { ok: false, error: out.error });
    const c = out.json.choices[0];
    return sendJson(res, 200, { ok: true, lane: tl, model: out.json.model || (tl ? modelFor(tl) : cur.model), reply: String((c.message && c.message.content) || '').slice(0, 80) });
  }

  const patch = {};
  if (typeof body.auto_switch === 'boolean') patch.auto_switch = body.auto_switch;
  if (body.clear_api_key === true) patch.api_key = '';
  if (typeof body.api_key === 'string' && body.api_key.trim()) {
    const k = body.api_key.trim();
    if (k.length < 10 || k.length > 400 || /\s/.test(k)) return fail(res, 400, 'That does not look like an API key.');
    patch.api_key = k;
  }
  if (typeof body.model === 'string' && body.model.trim()) {
    const m = body.model.trim();
    if (!/^[A-Za-z0-9._:\/-]{3,120}$/.test(m)) return fail(res, 400, 'Model ID may only use letters, digits and . _ : / -');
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
  if (!r.ok) return fail(res, 502, 'Supabase refused the save (' + r.status + '). Did you run supabase/jarvis_config.sql' + ('auto_switch' in patch ? ' and supabase/jarvis_auto_switch.sql' : '') + ', and is SUPABASE_SERVICE_ROLE_KEY the secret key?');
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
  if (!auth.ok) return fail(res, 401, 'Please sign in to JARVIS first.');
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
const guarded = (fn) => (req, res) => { Promise.resolve(fn(req, res)).catch(() => { if (!res.headersSent) fail(res, 500, 'internal error'); else res.end(); }); };
const chatH = guarded(chat), adminH = guarded(admin), meH = guarded(me);

/** Plain http: returns true when it handled the request. */
function handle(req, res) {
  const path = (req.url || '').split('?')[0];
  if (CHAT_PATHS.has(path)) { chatH(req, res); return true; }
  if (path === ADMIN_PATH) { adminH(req, res); return true; }
  if (path === ME_PATH) { meH(req, res); return true; }
  return false;
}

/** Express: adds the same routes. Use express.json({ limit: '12mb' }) if you parse bodies globally. */
function register(app) {
  for (const p of CHAT_PATHS) { app.options(p, chatH); app.post(p, chatH); }
  app.options(ADMIN_PATH, adminH); app.get(ADMIN_PATH, adminH); app.post(ADMIN_PATH, adminH);
  app.options(ME_PATH, meH); app.get(ME_PATH, meH); app.post(ME_PATH, meH);
  return app;
}

/** Safe to show on /health (no secrets). */
function health() {
  return { supabase: sbOn(), admin: !!adminPin(), chat_auth: clean(env('BRIDGE_TOKEN', '')) || sbOn() ? 'required' : 'open', identity: 'per-user', creator_lock: sbOn() ? 'session+pin' : 'needs-supabase', auto_switch: autoOn(cache && cache.cfg), lanes: autoOn(cache && cache.cfg) ? Object.fromEntries(LANES.map((l) => [l, { model: modelFor(l), key: clean(env(LANE_ENV[l], '')) ? 'dedicated' : 'shared' }])) : 'off' };
}

module.exports = { handle, register, health, MODELS, modelFor, classifyTask, autoOn, laneKey, getConfig, publicView, DEFAULTS, authenticate, identityFor, adminGuard, _reset: () => { cache = null; verified.clear(); fails.clear(); globalFails = []; } };
