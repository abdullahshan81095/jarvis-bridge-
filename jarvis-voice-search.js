'use strict';
/**
 * JARVIS add-on for your Render bridge: POST /tts (ElevenLabs voice proxy) and POST /search (web lookup).
 * No dependencies (Node 18+). Works with Express (see register()) or plain http (see server.js).
 *
 * Environment variables (set them in Render -> Environment, never in the app):
 *   ELEVENLABS_API_KEY  required for /tts
 *   VOICE_ID            optional, default fjnwTZkKtQOJaYzGLa6n (when set it always wins over the app's voice_id)
 *   BRIDGE_TOKEN        optional shared secret; if set, requests need  Authorization: Bearer <token>
 *   TAVILY_API_KEY      optional, better /search; without it /search falls back to Wikipedia
 *   (AI brain variables: see jarvis-brain.js)
 *   ALLOWED_ORIGIN      optional, default *  (the APK page runs from file:// or https://appassets..., so * is needed)
 *   ELEVENLABS_BASE / TAVILY_BASE   optional overrides (used by the tests)
 */
const { env, setCors, sendJson, fail, readJson, authOk, limited } = require('./jarvis-common');
const brain = require('./jarvis-brain');
const DEFAULT_VOICE = 'fjnwTZkKtQOJaYzGLa6n';

async function tts(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method !== 'POST') return fail(res, 405, 'POST only');
  if (!authOk(req)) return fail(res, 401, 'unauthorized');
  if (limited(req, 40, 'tts')) return fail(res, 429, 'too many voice requests, slow down');
  const key = env('ELEVENLABS_API_KEY', '');
  if (!key) return fail(res, 503, 'ELEVENLABS_API_KEY is not set on the server');
  let body;
  try { body = await readJson(req); } catch (e) { return fail(res, 400, e.message); }
  const text = String(body.text || '').trim().slice(0, 3000);
  if (!text) return fail(res, 400, 'no text');
  const wanted = /^[A-Za-z0-9]{10,40}$/.test(String(body.voice_id || '')) ? String(body.voice_id) : '';
  const voice = env('VOICE_ID', wanted || DEFAULT_VOICE);
  const model = /^[\w.-]{3,40}$/.test(String(body.model_id || '')) ? String(body.model_id) : 'eleven_multilingual_v2';
  const payload = { text, model_id: model };
  if (body.voice_settings && typeof body.voice_settings === 'object') payload.voice_settings = body.voice_settings;
  let r;
  try {
    r = await fetch(env('ELEVENLABS_BASE', 'https://api.elevenlabs.io') + '/v1/text-to-speech/' + encodeURIComponent(voice), {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) { return fail(res, 504, 'the voice provider did not answer'); }
  if (!r.ok) {
    let msg = 'voice provider error ' + r.status;
    try { const j = await r.json(); const d = j.detail; msg = (d && (d.message || d)) || j.message || msg; } catch (e) { /* keep default */ }
    return fail(res, r.status, typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  const audio = Buffer.from(await r.arrayBuffer());
  res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'audio/mpeg', 'Content-Length': audio.length, 'Cache-Control': 'no-store' });
  res.end(audio);
}

async function wikipedia(q) {
  const lg = /[ঀ-৿]/.test(q) ? 'bn' : 'en';
  const u = 'https://' + lg + '.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=' + encodeURIComponent(q) +
    '&gsrlimit=3&prop=extracts%7Cinfo&exintro=1&explaintext=1&exchars=650&inprop=url&format=json';
  const r = await fetch(env('WIKI_BASE', u.split('/w/api.php')[0]) + '/w/api.php' + u.split('/w/api.php')[1], { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'JARVIS-bridge/1.0' } });
  if (!r.ok) throw new Error('wikipedia ' + r.status);
  const j = await r.json();
  const pages = Object.values((j.query && j.query.pages) || {}).sort((a, b) => a.index - b.index);
  return pages.map((p) => ({ title: p.title, url: p.fullurl, content: (p.extract || '').trim() }));
}

async function search(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method !== 'POST') return fail(res, 405, 'POST only');
  if (!authOk(req)) return fail(res, 401, 'unauthorized');
  if (limited(req, 60, 'search')) return fail(res, 429, 'too many searches, slow down');
  let body;
  try { body = await readJson(req); } catch (e) { return fail(res, 400, e.message); }
  const query = String(body.query || '').trim().slice(0, 400);
  if (!query) return fail(res, 400, 'no query');
  const max = Math.min(8, Math.max(1, parseInt(body.max_results) || 5));
  try {
    const tk = env('TAVILY_API_KEY', '');
    if (tk) {
      const r = await fetch(env('TAVILY_BASE', 'https://api.tavily.com') + '/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tk },
        body: JSON.stringify({ query, include_answer: true, max_results: max }), signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error('tavily ' + r.status);
      const j = await r.json();
      const results = (j.results || []).slice(0, max).map((x) => ({ title: x.title || '', url: x.url || '', content: (x.content || '').slice(0, 500) }));
      return sendJson(res, 200, { provider: 'tavily', answer: j.answer || '', results, sources: results.map((x) => ({ title: x.title, url: x.url })) });
    }
    const results = (await wikipedia(query)).slice(0, max);
    return sendJson(res, 200, { provider: 'wikipedia', answer: '', results, sources: results.map((x) => ({ title: x.title, url: x.url })) });
  } catch (e) { return fail(res, 502, 'search failed: ' + e.message); }
}

/** Express: register(app) adds /tts, /search and the AI brain routes (/api/chat, /chat, /v1/chat/completions, /api/admin/config). */
function register(app) {
  for (const [path, h] of [['/tts', tts], ['/search', search]]) { app.options(path, h); app.post(path, h); }
  brain.register(app);
  return app;
}

/** Plain http: returns true when it handled the request. */
function handle(req, res) {
  const path = (req.url || '').split('?')[0];
  if (brain.handle(req, res)) return true;
  if (path === '/tts') { tts(req, res); return true; }
  if (path === '/search') { search(req, res); return true; }
  if (path === '/health') { sendJson(res, 200, { ok: true, tts: !!env('ELEVENLABS_API_KEY', ''), search: env('TAVILY_API_KEY', '') ? 'tavily' : 'wikipedia', brain: brain.health() }); return true; }
  return false;
}

module.exports = { tts, search, register, handle, DEFAULT_VOICE };
