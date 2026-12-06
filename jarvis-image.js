'use strict';
/**
 * JARVIS photo generator (1.5):  POST /api/image   { prompt, aspect_ratio?, enhance? }
 *   -> { ok, filename, downloadUrl, format, sizeBytes, prompt_used, model }
 *
 * 1. (optional) the normal JARVIS brain rewrites a Bangla / Banglish / English request into one detailed English prompt
 *    and refuses unsafe requests.
 * 2. An image-output model on OpenRouter draws it (chat-completions with modalities ["image","text"]).
 * 3. The picture is checked, saved under DOWNLOAD_DIR and served by GET /downloads/<file>.
 *
 * Environment (Render):
 *   IMAGE_MODEL            image-output model id (default google/gemini-3.1-flash-image-preview; pick one from openrouter.ai/models, output = image)
 *   IMAGE_API_KEY          key for image calls (default: OPENROUTER_API_KEY, or the brain key when the brain talks to openrouter.ai)
 *   IMAGE_ENDPOINT         default https://openrouter.ai/api/v1/chat/completions
 *   IMAGE_FALLBACK_MODELS  comma list, tried only when AUTO_MODEL_SWITCH=true
 *   IMAGE_DAILY_LIMIT      images per signed-in user per day (default 30). Image models cost money.
 */
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { env, setCors, sendJson, fail, readJson, limited } = require('./jarvis-common');
const engine = require('./jarvis-engine');
const SAFE_URL = engine.SAFE_URL;

const DEFAULT_MODEL = 'google/gemini-3.1-flash-image-preview';
const DEFAULT_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const RATIOS = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']);
const MAX_BYTES = 12 * 1024 * 1024, TTL_MS = 24 * 3600 * 1000;
const dir = () => env('DOWNLOAD_DIR', path.join(os.tmpdir(), 'jarvis-downloads'));
const clean = (v) => (typeof v === 'string' ? v.trim() : '');
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch (e) { return ''; } };

const ENHANCER = 'You turn a user\'s image request (English, Bangla or Banglish) into ONE detailed English prompt for an image generator: subject, setting, style, lighting, colours, camera / composition. Keep the user\'s idea; do not add people, brands or text they did not ask for. If the user wants specific words inside the image, quote them exactly. ' +
  'Reply with JSON only: {"prompt":"...","aspect_ratio":"1:1|16:9|9:16|4:3|3:4","refuse":false}. Pick the ratio from the use (wallpaper / thumbnail 16:9, phone wallpaper / story 9:16, logo / profile 1:1). ' +
  'Set "refuse":true with an empty prompt for: sexual or nude content, anything sexualising or endangering minors, graphic gore, hateful imagery, realistic images or deepfakes of real named people, or exact copies of trademarked characters / logos.';

/** Pull the JSON object out of a model reply (it may be wrapped in fences or text). */
function parseEnhancer(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    return { prompt: clean(o.prompt).slice(0, 1500), aspect: RATIOS.has(clean(o.aspect_ratio)) ? clean(o.aspect_ratio) : '', refuse: o.refuse === true };
  } catch (e) { return null; }
}

/** Find the picture in an OpenRouter reply. Documented place: choices[0].message.images[].image_url.url (a data: URL). */
function extractImage(j) {
  const msg = j && j.choices && j.choices[0] && j.choices[0].message;
  if (!msg) return null;
  const urls = [];
  if (Array.isArray(msg.images)) for (const im of msg.images) { const u = im && (im.image_url && im.image_url.url || im.url); if (typeof u === 'string') urls.push(u); }
  if (Array.isArray(msg.content)) for (const p of msg.content) { const u = p && (p.image_url && p.image_url.url || p.url); if (typeof u === 'string') urls.push(u); }
  if (typeof msg.content === 'string') { const m = /data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+/.exec(msg.content); if (m) urls.push(m[0]); }
  for (const u of urls) {
    const m = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(u);
    if (!m) continue;
    const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    const kind = sniff(buf);
    if (kind && buf.length <= MAX_BYTES) return { buf, ext: kind };
  }
  return null;
}
/** Only real raster images are stored; the extension comes from the bytes, never from the model. */
function sniff(b) {
  if (b.length > 12 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return '';
}

const used = new Map();   // user id -> { day, n }
function overDaily(id) {
  const lim = Math.max(1, parseInt(env('IMAGE_DAILY_LIMIT', '30'), 10) || 30), day = new Date().toISOString().slice(0, 10);
  const u = used.get(id) || { day, n: 0 };
  if (u.day !== day) { u.day = day; u.n = 0; }
  if (u.n >= lim) { used.set(id, u); return true; }
  u.n++; used.set(id, u);
  if (used.size > 2000) used.clear();
  return false;
}

function sweep(d) {   // keep the free disk small: delete generated pictures older than 24 h
  try { const now = Date.now(); for (const n of fs.readdirSync(d)) if (n.startsWith('jarvis-image-')) { const p = path.join(d, n); if (now - fs.statSync(p).mtimeMs > TTL_MS) fs.unlinkSync(p); } } catch (e) { /* ignore */ }
}
const origin = (req) => (env('PUBLIC_URL', '') || ((req.protocol || String(req.headers['x-forwarded-proto'] || 'https').split(',')[0]) + '://' + (req.headers.host || 'localhost'))).replace(/\/+$/, '');

async function drawOnce(ep, key, model, prompt, aspect) {
  const body = { model, messages: [{ role: 'user', content: prompt }], modalities: ['image', 'text'], stream: false };
  if (aspect) body.image_config = { aspect_ratio: aspect };
  let r;
  try {
    r = await fetch(ep, { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://jarvis.local', 'X-Title': 'JARVIS' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
  } catch (e) { return { upstream: 0, error: 'The image service did not answer in time. Try again.' }; }
  let j = null; try { j = await r.json(); } catch (e) { /* not json */ }
  if (!r.ok || (j && j.error)) {
    const msg = String((j && j.error && (j.error.message || j.error)) || '').split(key).join('[hidden]').slice(0, 200);
    return { upstream: r.status, error: msg || 'The image service returned an error (' + r.status + ').' };
  }
  const img = extractImage(j);
  return img ? { img } : { upstream: -1, error: 'The model answered but did not return a picture. Try different wording or another IMAGE_MODEL.' };
}

function create(deps) {
  return async function image(req, res) {
    setCors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return fail(res, 405, 'POST only');
    if (limited(req, 6, 'image')) return fail(res, 429, 'too many requests, slow down');
    const auth = await deps.authenticate(req);
    if (!auth.ok) return fail(res, 401, 'Please sign in to JARVIS first.');
    let body; try { body = await readJson(req, 64 * 1024); } catch (e) { return fail(res, 400, e.message); }
    const raw = clean(body && body.prompt).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
    if (raw.length < 3 || raw.length > 1000) return fail(res, 400, 'Describe the image in 3 to 1000 characters.');

    const cfg = await deps.getConfig();
    const ep = clean(env('IMAGE_ENDPOINT', '')) || DEFAULT_ENDPOINT;
    const key = clean(env('IMAGE_API_KEY', '')) || (hostOf(cfg.endpoint) === 'openrouter.ai' && cfg.api_key) || clean(env('OPENROUTER_API_KEY', ''));
    if (!SAFE_URL.test(ep)) return fail(res, 503, 'IMAGE_ENDPOINT must be an https URL.');
    if (!key) return fail(res, 503, 'Image generation needs IMAGE_API_KEY or OPENROUTER_API_KEY on the server.');
    if (overDaily(auth.user ? auth.user.id : 'shared')) return fail(res, 429, 'Daily image limit reached. Try again tomorrow.');

    let prompt = raw, aspect = RATIOS.has(clean(body.aspect_ratio)) ? clean(body.aspect_ratio) : '';
    if (body.enhance !== false && cfg.api_key) {
      const out = await Promise.race([
        deps.callModel(cfg, { model: cfg.model, stream: false, max_tokens: 500, temperature: 0.4, messages: [{ role: 'system', content: ENHANCER }, { role: 'user', content: raw }] }),
        new Promise((r) => setTimeout(() => r({ status: 504 }), 25000)),
      ]);
      const e = out.status === 200 ? parseEnhancer(out.json.choices[0].message && out.json.choices[0].message.content) : null;
      if (e && e.refuse) return fail(res, 422, 'I cannot create that image. Try a different idea.');
      if (e && e.prompt) { prompt = e.prompt; if (!aspect) aspect = e.aspect; }
    }

    const models = [engine.validModel(clean(env('IMAGE_MODEL', ''))) || DEFAULT_MODEL];
    if (engine.flag('AUTO_MODEL_SWITCH')) for (const m of engine.csv('IMAGE_FALLBACK_MODELS')) if (engine.validModel(m) && !models.includes(m)) models.push(m);
    let result = null;
    for (let i = 0; i < models.length; i++) {
      result = await drawOnce(ep, key, models[i], prompt, aspect);
      if (result.upstream === 400 && aspect) result = await drawOnce(ep, key, models[i], prompt, '');   // model may not take image_config
      if (result.img) { result.model = models[i]; break; }
      const up = result.upstream;
      if (!(up === 0 || up === -1 || up === 404 || up === 429 || up >= 500 || up === 402)) break;
    }
    if (!result || !result.img) {
      const st = result && (result.upstream === 429 ? 429 : 502);
      return fail(res, st || 502, (result && result.error) || 'Image generation failed.');
    }

    const d = dir(); fs.mkdirSync(d, { recursive: true }); sweep(d);
    const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'image';
    const filename = 'jarvis-image-' + slug + '-' + crypto.randomBytes(5).toString('hex') + '.' + result.img.ext;
    try { fs.writeFileSync(path.join(d, filename), result.img.buf); } catch (e) { return fail(res, 500, 'could not store the image'); }
    return sendJson(res, 200, { ok: true, filename, format: result.img.ext, sizeBytes: result.img.buf.length, downloadUrl: origin(req) + '/downloads/' + filename, prompt_used: prompt, model: result.model });
  };
}

module.exports = { create, parseEnhancer, extractImage, sniff, ENHANCER };
