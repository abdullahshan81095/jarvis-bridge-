'use strict';
/**
 * JARVIS backend, one file, zero npm dependencies (Node 18+).
 * Deploy on Render (Web Service, build: none, start: node server.js) or run locally: node server.js
 *
 *   GET    /health                         status, active model, key configured?, storage info
 *   POST   /api/chat                       OpenRouter proxy (aliases: /chat, /v1/chat/completions)
 *   GET    /api/admin/config               creator only (X-Admin-Pin): view model + systemPrompt
 *   POST   /api/admin/config               creator only (X-Admin-Pin): change model / systemPrompt live
 *   POST   /api/generate-pdf               real .pdf (wrapped text, page breaks, page numbers)
 *   POST   /api/generate-html              styled .html document
 *   POST   /api/generate-file              .txt / .md / .json
 *   GET    /api/files                      list generated files (creator only)
 *   GET    /api/files/:filename            download (Content-Disposition: attachment)
 *   DELETE /api/files/:filename            delete (creator only)
 *   anything else                          handed to ./jarvis-voice-search (/tts, /search) if that file exists
 *
 * ENVIRONMENT (Render -> Environment)
 *   OPENROUTER_API_KEY   required for chat. Stays on the server, never sent to the app.
 *   JARVIS_MODEL         default model (default nvidia/nemotron-3-ultra-550b-a55b:free)
 *   ADMIN_PIN            creator PIN for /api/admin/config, /api/files list+delete. 10+ plain ASCII characters.
 *   APP_URL              public URL of this server, used in downloadUrl (e.g. https://jarvis-bridge.onrender.com)
 *   -- optional --
 *   JARVIS_SYSTEM_PROMPT first-boot system prompt          BRIDGE_TOKEN   shared secret accepted for chat/generate
 *   SUPABASE_URL + SUPABASE_ANON_KEY   if both set, chat/generate need a signed-in JARVIS user (verified with Supabase)
 *   ALLOW_MODEL_OVERRIDE (default true; set false so clients cannot pick pricier models)
 *   OPENROUTER_ENDPOINT, STORAGE_DIR, CONFIG_FILE, MAX_FILES (default 300), ALLOWED_ORIGIN (default *)
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const crypto = require('crypto');

/* ============================================================ settings */
const VERSION = '2.0.0';
const PORT = Number(process.env.PORT) || 8787;
const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || path.join(__dirname, 'generated_files'));
const CONFIG_FILE = path.resolve(process.env.CONFIG_FILE || path.join(__dirname, 'jarvis_config.json'));
const OPENROUTER_ENDPOINT = process.env.OPENROUTER_ENDPOINT || 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_MODEL = process.env.JARVIS_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b:free';
const DEFAULT_PROMPT = process.env.JARVIS_SYSTEM_PROMPT ||
  'Call me boss. You are my AI personal assistant, created by Abdullah Shan (your creator). You help me with coding, managing my YouTube channel, daily tasks, ethical hacking, and building tools (such as Termux tools). My name is Shan, and Tanjina Aktar Maisha is my wife whom I love very much. Always stay helpful, accurate, and aligned with my instructions.';
const MODEL_RE = /^[A-Za-z0-9._:\/-]{3,120}$/;
const MAX_PROMPT = 8000;
const MAX_FILES = Math.max(10, Number(process.env.MAX_FILES) || 300);
const MAX_GENERATED_BYTES = 5 * 1024 * 1024;
const FORMATS = {   // every file type this server will create, serve or delete
  pdf: 'application/pdf', html: 'text/html; charset=utf-8', txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8', json: 'application/json; charset=utf-8',
};
const env = (k) => String(process.env[k] || '').trim();
const startedAt = Date.now();

/* ============================================================ small helpers */
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', env('ALLOWED_ORIGIN') || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Pin');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length');
  res.setHeader('Access-Control-Max-Age', '86400');
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJson(req, limit) {
  limit = limit || 2 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) { req.resume(); return reject(new HttpError(413, 'Request body too large.')); }
    const chunks = []; let size = 0, over = false;
    req.on('data', (c) => { if (over) return; size += c.length; if (size > limit) { over = true; chunks.length = 0; reject(new HttpError(413, 'Request body too large.')); } else chunks.push(c); });
    req.on('end', () => {
      if (over) return;
      if (!size) return resolve({});
      try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(); resolve(j); }
      catch (e) { reject(new HttpError(400, 'Body must be a JSON object.')); }
    });
    req.on('error', reject);
  });
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '?').split(',')[0].trim();
const safeEq = (a, b) => { const h = (x) => crypto.createHash('sha256').update(String(x)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Small in-memory rate limit per IP and bucket (a leaked URL cannot drain your OpenRouter credits or fill the disk).
const hits = new Map();
function rate(req, bucket, perMin) {
  const k = bucket + '|' + clientIp(req), now = Date.now(), arr = (hits.get(k) || []).filter((t) => now - t < 60000);
  arr.push(now); hits.set(k, arr);
  if (hits.size > 3000) for (const [key, v] of hits) if (!v.some((t) => now - t < 60000)) hits.delete(key);
  if (arr.length > perMin) throw new HttpError(429, 'Too many requests, slow down.');
}

/* Minimal JSON-over-HTTP(S) client (built-in modules only). */
function request(urlStr, { method = 'GET', headers = {}, body, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr), lib = u.protocol === 'http:' ? http : https;
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const h = Object.assign({}, headers); if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = data.length; }
    const rq = lib.request({ hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method, headers: h }, (r) => {
      const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => resolve({ status: r.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    rq.setTimeout(timeoutMs, () => rq.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    rq.on('error', reject); if (data) rq.write(data); rq.end();
  });
}

/* ============================================================ live config (model + system prompt) */
const config = { model: DEFAULT_MODEL, systemPrompt: DEFAULT_PROMPT, updatedAt: null, persisted: false };
(function loadConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (typeof j.model === 'string' && MODEL_RE.test(j.model)) config.model = j.model;
    if (typeof j.systemPrompt === 'string') config.systemPrompt = j.systemPrompt;
    config.updatedAt = j.updatedAt || null; config.persisted = true;
  } catch (e) { /* first run: defaults */ }
})();
function saveConfig() {
  config.updatedAt = new Date().toISOString();
  try {
    const tmp = CONFIG_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ model: config.model, systemPrompt: config.systemPrompt, updatedAt: config.updatedAt }, null, 2));
    fs.renameSync(tmp, CONFIG_FILE); config.persisted = true;
  } catch (e) { config.persisted = false; console.error('[config] could not save to disk:', e.message); }
}
function configView() {
  const k = env('OPENROUTER_API_KEY');
  return {
    model: config.model, systemPrompt: config.systemPrompt, custom_instructions: config.systemPrompt,   // second name = what the app's Creator panel uses
    endpoint: OPENROUTER_ENDPOINT, api_key_set: !!k, api_key_hint: k ? '••••' + k.slice(-4) : '', key_source: k ? 'env' : 'none',
    persistent: config.persisted, max_instructions: MAX_PROMPT, updated_at: config.updatedAt, defaultModel: DEFAULT_MODEL,
  };
}

/* ============================================================ auth */
const sbVerified = new Map();
async function requireUser(req) {   // chat + file generation
  const bridge = env('BRIDGE_TOKEN'), sbUrl = env('SUPABASE_URL').replace(/\/+$/, ''), sbKey = env('SUPABASE_ANON_KEY');
  if (!bridge && !(sbUrl && sbKey)) return;                      // nothing configured: open, but rate limited
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || ''), token = m ? m[1].trim() : '';
  if (token) {
    if (bridge && safeEq(token, bridge)) return;
    if (sbUrl && sbKey) {
      const id = crypto.createHash('sha256').update(token).digest('hex');
      if ((sbVerified.get(id) || 0) > Date.now()) return;
      try {
        const r = await request(sbUrl + '/auth/v1/user', { headers: { apikey: sbKey, Authorization: 'Bearer ' + token }, timeoutMs: 8000 });
        if (r.status === 200 && JSON.parse(r.text).id) { if (sbVerified.size > 500) sbVerified.clear(); sbVerified.set(id, Date.now() + 60000); return; }
      } catch (e) { /* treat as not signed in */ }
    }
  }
  throw new HttpError(401, 'Please sign in to JARVIS first.');
}
const failedPins = new Map(); let globalFails = [];
function requireAdmin(req) {
  const pin = env('ADMIN_PIN') || env('ADMIN_SECRET');
  if (!pin) throw new HttpError(503, 'Admin is switched off: set ADMIN_PIN on the server.');
  const ip = clientIp(req), now = Date.now(), win = 15 * 60 * 1000;
  const mine = (failedPins.get(ip) || []).filter((t) => now - t < win); globalFails = globalFails.filter((t) => now - t < win);
  if (mine.length >= 5 || globalFails.length >= 50) throw new HttpError(429, 'Too many wrong PINs. Wait 15 minutes.');
  const given = String(req.headers['x-admin-pin'] || '').trim();
  if (!given || !safeEq(given, pin)) { mine.push(now); globalFails.push(now); failedPins.set(ip, mine); throw new HttpError(401, 'Wrong PIN.'); }
  failedPins.delete(ip);
}

/* ============================================================ OpenRouter */
async function callOpenRouter(payload) {
  const key = env('OPENROUTER_API_KEY');
  if (!key) throw new HttpError(503, 'OPENROUTER_API_KEY is not set on the server.');
  let r;
  try {
    r = await request(OPENROUTER_ENDPOINT, { method: 'POST', body: payload, timeoutMs: 110000,
      headers: { Authorization: 'Bearer ' + key, 'HTTP-Referer': env('APP_URL') || 'https://jarvis.local', 'X-Title': 'JARVIS' } });
  } catch (e) { throw new HttpError(504, 'The AI provider did not answer in time. Try again.'); }
  let j = null; try { j = JSON.parse(r.text); } catch (e) { /* not json */ }
  const scrub = (s) => String(s || '').split(key).join('[hidden]');
  const upstream = scrub(j && j.error && (j.error.message || (typeof j.error === 'string' ? j.error : '')));
  if (r.status < 200 || r.status >= 300 || (j && j.error)) {
    if (r.status === 401 || r.status === 403) throw new HttpError(502, 'The AI provider rejected the server API key. The creator must update OPENROUTER_API_KEY.');
    if (r.status === 402) throw new HttpError(502, 'The AI provider says the account is out of credits.');
    if (r.status === 429) throw new HttpError(429, upstream || 'The AI provider is rate limiting. Try again shortly.');
    throw new HttpError(502, upstream || 'The AI provider returned an error (' + r.status + ').');
  }
  if (!j || !Array.isArray(j.choices) || !j.choices[0]) throw new HttpError(502, 'The AI provider returned an empty answer.');
  const first = j.choices[0].message; const text = first && typeof first.content === 'string' ? first.content : '';
  return { reply: text, id: j.id, model: j.model || payload.model, choices: j.choices, usage: j.usage };
}

async function handleChat(req, res) {
  rate(req, 'chat', 40);
  await requireUser(req);
  const body = await readJson(req, 12 * 1024 * 1024);   // photos arrive as base64
  let history;
  if (Array.isArray(body.messages)) {
    if (!body.messages.length || body.messages.length > 200) throw new HttpError(400, 'messages must hold 1 to 200 items.');
    history = body.messages.map((m) => {
      if (!m || !['system', 'user', 'assistant'].includes(m.role) || !(typeof m.content === 'string' || Array.isArray(m.content))) throw new HttpError(400, 'Each message needs a role (system/user/assistant) and content.');
      return { role: m.role, content: m.content };
    });
  } else if (typeof body.message === 'string' && body.message.trim()) {
    history = [{ role: 'user', content: body.message }];
  } else throw new HttpError(400, 'Send "message" (string) or "messages" (array).');

  let model = config.model;
  if (typeof body.model === 'string' && body.model.trim() && env('ALLOW_MODEL_OVERRIDE').toLowerCase() !== 'false') {
    if (!MODEL_RE.test(body.model.trim())) throw new HttpError(400, 'Invalid model id.');
    model = body.model.trim();
  }
  // The creator's system prompt is always first. A per-request systemPrompt is only ADDED after it, never replaces it.
  const system = [];
  if (config.systemPrompt.trim()) system.push({ role: 'system', content: config.systemPrompt.trim() });
  if (typeof body.systemPrompt === 'string' && body.systemPrompt.trim()) system.push({ role: 'system', content: body.systemPrompt.trim().slice(0, MAX_PROMPT) });
  const payload = { model, stream: false, messages: system.concat(history), max_tokens: Math.min(32000, Math.max(16, parseInt(body.max_tokens) || 8192)) };
  if (typeof body.temperature === 'number') payload.temperature = Math.min(2, Math.max(0, body.temperature));
  if (typeof body.top_p === 'number') payload.top_p = Math.min(1, Math.max(0, body.top_p));
  sendJson(res, 200, Object.assign({ success: true }, await callOpenRouter(payload)));
}

/* ============================================================ admin config */
async function handleAdminConfig(req, res) {
  requireAdmin(req);
  if (req.method === 'GET') return sendJson(res, 200, { success: true, ok: true, config: configView() });
  const body = await readJson(req);
  if (body.test === true) {   // "Test brain": one tiny call with the live config
    try {
      const out = await callOpenRouter({ model: config.model, stream: false, max_tokens: 24, messages: [{ role: 'user', content: 'Reply with the single word: online' }] });
      return sendJson(res, 200, { success: true, ok: true, model: out.model, reply: out.reply.slice(0, 80) });
    } catch (e) { return sendJson(res, 200, { success: true, ok: false, error: e.message }); }
  }
  if (typeof body.api_key === 'string' && body.api_key.trim()) throw new HttpError(400, 'The API key is not changed here. Set OPENROUTER_API_KEY in Render -> Environment.');
  let changed = [];
  if (typeof body.model === 'string' && body.model.trim()) {
    if (!MODEL_RE.test(body.model.trim())) throw new HttpError(400, 'Model ID may only use letters, digits and . _ : / -');
    config.model = body.model.trim(); changed.push('model');
  }
  let prompt = typeof body.systemPrompt === 'string' ? body.systemPrompt : (typeof body.custom_instructions === 'string' ? body.custom_instructions : null);
  if (prompt !== null) { config.systemPrompt = prompt.trim(); changed.push('systemPrompt'); }
  if (typeof body.append_instructions === 'string' && body.append_instructions.trim()) {
    config.systemPrompt = (config.systemPrompt.replace(/\s+$/, '') + '\n' + body.append_instructions.trim()).trim(); if (!changed.includes('systemPrompt')) changed.push('systemPrompt');
  }
  if (config.systemPrompt.length > MAX_PROMPT) throw new HttpError(400, 'System prompt is too long (max ' + MAX_PROMPT + ' characters).');
  if (!changed.length) throw new HttpError(400, 'Nothing to update. Send model and/or systemPrompt.');
  saveConfig();
  sendJson(res, 200, { success: true, ok: true, changed, config: configView() });
}

/* ============================================================ PDF writer (Helvetica, no dependencies) */
const HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,
  667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,
  556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];   // widths of ASCII 32..126
const WIN1252 = { 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2026: 0x85, 0x20AC: 0x80, 0x2122: 0x99 };
function toWinAnsi(str) {   // Latin text only: the 14 built-in PDF fonts cannot draw Bangla, Arabic, emoji, etc.
  let out = '', lost = 0;
  for (const ch of String(str).replace(/\r/g, '').replace(/\t/g, '    ')) {
    const c = ch.codePointAt(0);
    if (c === 10 || (c >= 32 && c <= 126) || (c >= 160 && c <= 255)) out += ch;
    else if (WIN1252[c]) out += String.fromCharCode(WIN1252[c]);
    else if (c > 255) { out += '?'; lost++; }
  }
  return { text: out, lost };
}
const glyphW = (code) => (code >= 32 && code <= 126 ? HELV[code - 32] : 556);
function textW(s, size, bold) { let w = 0; for (let i = 0; i < s.length; i++) w += glyphW(s.charCodeAt(i)); return (w * size / 1000) * (bold ? 1.08 : 1); }
function wrap(text, size, bold, maxW) {
  const out = []; let line = '';
  const push = () => { out.push(line); line = ''; };
  for (const word of text.split(/ +/)) {
    if (!word) continue;
    const trial = line ? line + ' ' + word : word;
    if (textW(trial, size, bold) <= maxW) { line = trial; continue; }
    if (line) push();
    let w = word;
    while (textW(w, size, bold) > maxW) {   // a single word longer than the line: cut it
      let n = w.length; while (n > 1 && textW(w.slice(0, n), size, bold) > maxW) n--;
      out.push(w.slice(0, n)); w = w.slice(n);
    }
    line = w;
  }
  if (line || !out.length) push();
  return out;
}
const pdfStr = (s) => '(' + s.replace(/[\\()]/g, '\\$&') + ')';

function buildPdf(title, content) {
  const W = 595.28, H = 841.89, M = 56, maxW = W - 2 * M;
  const t = toWinAnsi(title), c = toWinAnsi(content), lost = t.lost + c.lost;
  const items = [];   // {text, bold, size, x, gap}
  const add = (text, size, bold, x, gap) => wrap(text, size, bold, maxW - x).forEach((ln, i) => items.push({ text: ln, bold, size, x, gap: i ? 0 : gap }));
  if (t.text.trim()) { add(t.text.trim(), 20, true, 0, 0); items.push({ text: '', size: 11, gap: 0, blank: true }); }
  for (const raw of c.text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    let m;
    if (!line.trim()) items.push({ text: '', size: 11, gap: 0, blank: true });
    else if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) add(m[2], [18, 15, 13][m[1].length - 1], true, 0, 6);
    else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) add('\x95 ' + m[1], 11, false, 12, 0);
    else add(line.replace(/^\s+/, ''), 11, false, 0, 0);
  }
  // paginate
  const pages = [[]]; let y = H - M;
  for (const it of items) {
    const lh = it.blank ? 8 : it.size * 1.4, need = lh + (it.gap || 0);
    if (y - need < M + 14) { pages.push([]); y = H - M; }
    y -= need; if (!it.blank) pages[pages.length - 1].push({ it, y: y + it.size * 0.25 });
  }
  const n = pages.length, objs = [];   // objs[i] = body of object i+1
  const infoNo = 5 + 2 * n;
  objs[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[1] = '<< /Type /Pages /Kids [' + pages.map((_, i) => (5 + 2 * i) + ' 0 R').join(' ') + '] /Count ' + n + ' >>';
  objs[2] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pages.forEach((pg, i) => {
    let s = '';
    for (const { it, y: yy } of pg) s += 'BT /' + (it.bold ? 'F2' : 'F1') + ' ' + it.size + ' Tf ' + (M + it.x).toFixed(2) + ' ' + yy.toFixed(2) + ' Td ' + pdfStr(it.text) + ' Tj ET\n';
    const label = 'Page ' + (i + 1) + ' of ' + n;
    s += 'BT /F1 9 Tf ' + ((W - textW(label, 9, false)) / 2).toFixed(2) + ' ' + (M - 26).toFixed(2) + ' Td ' + pdfStr(label) + ' Tj ET\n';
    objs[4 + 2 * i] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + W + ' ' + H + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' + (6 + 2 * i) + ' 0 R >>';
    objs[5 + 2 * i] = '<< /Length ' + Buffer.byteLength(s, 'latin1') + ' >>\nstream\n' + s + 'endstream';
  });
  objs[infoNo - 1] = '<< /Title ' + pdfStr(t.text.trim().slice(0, 120) || 'JARVIS document') + ' /Producer (JARVIS) /Creator (JARVIS) >>';
  const parts = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')], offsets = []; let pos = parts[0].length;
  objs.forEach((o, i) => { const b = Buffer.from((i + 1) + ' 0 obj\n' + o + '\nendobj\n', 'latin1'); offsets.push(pos); pos += b.length; parts.push(b); });
  let xref = 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
  offsets.forEach((o) => { xref += String(o).padStart(10, '0') + ' 00000 n \n'; });
  parts.push(Buffer.from(xref + 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R /Info ' + infoNo + ' 0 R >>\nstartxref\n' + pos + '\n%%EOF\n', 'latin1'));
  return { buffer: Buffer.concat(parts), pages: n, lost };
}

/* ============================================================ HTML document builder */
function inlineMd(s) { return esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>'); }
function mdToHtml(src) {
  const out = []; let list = false, code = null, para = [];
  const flushPara = () => { if (para.length) { out.push('<p>' + para.map(inlineMd).join('<br>') + '</p>'); para = []; } };
  const closeList = () => { if (list) { out.push('</ul>'); list = false; } };
  for (const line of String(src).replace(/\r/g, '').split('\n')) {
    if (/^```/.test(line)) { if (code === null) { flushPara(); closeList(); code = []; } else { out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>'); code = null; } continue; }
    if (code !== null) { code.push(line); continue; }
    let m;
    if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { flushPara(); closeList(); out.push('<h' + m[1].length + '>' + inlineMd(m[2]) + '</h' + m[1].length + '>'); }
    else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) { flushPara(); if (!list) { out.push('<ul>'); list = true; } out.push('<li>' + inlineMd(m[1]) + '</li>'); }
    else if (!line.trim()) { flushPara(); closeList(); }
    else { closeList(); para.push(line); }
  }
  if (code !== null) out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>');
  flushPara(); closeList(); return out.join('\n');
}
function htmlPage(title, bodyHtml) {
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">\n<title>' + esc(title) + '</title>\n<style>\n' +
    ':root{--bg:#fff;--fg:#1c1d22;--dim:#666b78;--accent:#d6203f;--card:#f6f6f9;--line:#e3e4ea}\n@media(prefers-color-scheme:dark){:root{--bg:#0e0e13;--fg:#ecedf2;--dim:#9a9fae;--accent:#ff4d6a;--card:#171820;--line:#2a2c38}}\n' +
    '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:17px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans","Noto Sans Bengali",sans-serif}\n' +
    'main{max-width:760px;margin:0 auto;padding:32px 20px 64px}h1{font-size:2rem;line-height:1.2;margin:0 0 .6em;color:var(--accent)}h2,h3,h4{line-height:1.3;margin:1.6em 0 .5em}\n' +
    'p{margin:.8em 0}ul{padding-left:1.3em}li{margin:.25em 0}code{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:.1em .35em;font:.9em ui-monospace,Menlo,Consolas,monospace}\n' +
    'pre{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;overflow:auto}pre code{border:0;padding:0;background:none}\n' +
    'footer{margin-top:3em;padding-top:1em;border-top:1px solid var(--line);color:var(--dim);font-size:.85rem}@media print{body{background:#fff;color:#000}footer{display:none}}\n' +
    '</style></head><body><main>\n<h1>' + esc(title) + '</h1>\n' + bodyHtml + '\n<footer>Generated by JARVIS · ' + new Date().toISOString().slice(0, 10) + '</footer>\n</main></body></html>\n';
}

/* ============================================================ generated files */
function ensureStorage() { fs.mkdirSync(STORAGE_DIR, { recursive: true }); }
function makeFilename(hint, ext) {
  let b = String(hint || '').normalize('NFKC').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-').replace(/\.{2,}/g, '.').replace(/^[.\-_]+|[.\-_]+$/g, '').slice(0, 60);
  return (b || 'jarvis') + '-' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex') + '.' + ext;
}
function validFilename(name) {   // path-traversal guard: plain file name, known extension, nothing else
  if (typeof name !== 'string' || name.length > 140 || name.includes('..') || name.startsWith('.')) return null;
  if (!/^[\p{L}\p{M}\p{N}._-]+$/u.test(name)) return null;
  const ext = path.extname(name).slice(1).toLowerCase();
  return FORMATS[ext] ? { name, ext } : null;
}
function fileInDir(name) {
  const v = validFilename(name); if (!v) throw new HttpError(400, 'Invalid file name.');
  const full = path.resolve(STORAGE_DIR, v.name);
  if (path.dirname(full) !== STORAGE_DIR) throw new HttpError(400, 'Invalid file name.');
  let st; try { st = fs.lstatSync(full); } catch (e) { throw new HttpError(404, 'File not found.'); }
  if (!st.isFile()) throw new HttpError(404, 'File not found.');
  return { full, st, ext: v.ext, name: v.name };
}
function baseUrl(req) { return env('APP_URL').replace(/\/+$/, '') || ((req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() + '://' + (req.headers['x-forwarded-host'] || req.headers.host || 'localhost')); }
const downloadUrl = (req, name) => baseUrl(req) + '/api/files/' + encodeURIComponent(name);
function listFiles() {
  ensureStorage();
  return fs.readdirSync(STORAGE_DIR).map((name) => { const v = validFilename(name); if (!v) return null; try { const st = fs.lstatSync(path.join(STORAGE_DIR, name)); return st.isFile() ? { name, ext: v.ext, size: st.size, mtime: st.mtimeMs } : null; } catch (e) { return null; } }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
}
function prune() { listFiles().slice(MAX_FILES).forEach((f) => { try { fs.unlinkSync(path.join(STORAGE_DIR, f.name)); } catch (e) { /* ignore */ } }); }
function saveGenerated(req, hint, ext, buffer, extra) {
  if (buffer.length > MAX_GENERATED_BYTES) throw new HttpError(413, 'The generated file would be larger than 5 MB.');
  ensureStorage();
  const filename = makeFilename(hint, ext);
  fs.writeFileSync(path.join(STORAGE_DIR, filename), buffer, { flag: 'wx' });
  prune();
  return Object.assign({ success: true, filename, format: ext, sizeBytes: buffer.length, downloadUrl: downloadUrl(req, filename) }, extra || {});
}
const textField = (body) => { const v = body.content !== undefined ? body.content : body.text; return Array.isArray(v) ? v.join('\n') : v; };

async function handleGenerate(req, res, kind) {
  rate(req, 'gen', 30);
  await requireUser(req);
  const body = await readJson(req, 6 * 1024 * 1024);
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
  const hint = body.filename || title || 'jarvis';
  if (kind === 'pdf') {
    const content = textField(body);
    if (typeof content !== 'string' || !content.trim()) throw new HttpError(400, 'Send "content" (text) for the PDF.');
    const pdf = buildPdf(title, content);
    const extra = { pages: pdf.pages };
    if (pdf.lost) extra.warning = pdf.lost + ' character(s) outside Latin text (for example Bangla or emoji) cannot be drawn by built-in PDF fonts and were replaced with "?". Use /api/generate-html for full Unicode.';
    return sendJson(res, 200, saveGenerated(req, hint, 'pdf', pdf.buffer, extra));
  }
  if (kind === 'html') {
    let page;
    if (typeof body.html === 'string' && body.html.trim()) page = /<html[\s>]/i.test(body.html) ? body.html : htmlPage(title || 'JARVIS document', body.html);
    else { const content = textField(body); if (typeof content !== 'string' || !content.trim()) throw new HttpError(400, 'Send "content" (text or markdown) or "html".'); page = htmlPage(title || 'JARVIS document', mdToHtml(content)); }
    return sendJson(res, 200, saveGenerated(req, hint, 'html', Buffer.from(page, 'utf8')));
  }
  // generic: txt / md / json
  let ext = String(body.format || path.extname(String(body.filename || '')).slice(1) || 'txt').toLowerCase().replace(/^\./, '');
  if (ext === 'markdown') ext = 'md';
  if (!['txt', 'md', 'json'].includes(ext)) throw new HttpError(400, 'format must be txt, md or json (use /api/generate-pdf or /api/generate-html for those).');
  let data = body.content !== undefined ? body.content : body.text;
  if (ext === 'json') {
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { throw new HttpError(400, 'content is not valid JSON.'); } }
    if (data === undefined) throw new HttpError(400, 'Send "content" (JSON value or JSON text).');
    data = JSON.stringify(data, null, 2);
  } else {
    if (Array.isArray(data)) data = data.join('\n');
    if (typeof data !== 'string' || !data.length) throw new HttpError(400, 'Send "content" (text).');
  }
  sendJson(res, 200, saveGenerated(req, hint, ext, Buffer.from(data + '\n', 'utf8')));
}

function handleListFiles(req, res) {
  requireAdmin(req);
  const files = listFiles();
  sendJson(res, 200, { success: true, count: files.length, totalBytes: files.reduce((a, f) => a + f.size, 0),
    files: files.map((f) => ({ filename: f.name, format: f.ext, sizeBytes: f.size, createdAt: new Date(f.mtime).toISOString(), downloadUrl: downloadUrl(req, f.name) })) });
}
function handleDownload(req, res, name) {
  rate(req, 'dl', 120);
  const f = fileInDir(name);
  res.writeHead(200, {
    'Content-Type': FORMATS[f.ext], 'Content-Length': f.st.size,
    'Content-Disposition': 'attachment; filename="' + f.name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '') + '"; filename*=UTF-8\'\'' + encodeURIComponent(f.name),
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox', 'Cache-Control': 'private, no-store',
  });
  if (req.method === 'HEAD') return res.end();
  const s = fs.createReadStream(f.full); s.on('error', () => res.destroy()); s.pipe(res);
}
function handleDelete(req, res, name) {
  requireAdmin(req);
  const f = fileInDir(name); fs.unlinkSync(f.full);
  sendJson(res, 200, { success: true, deleted: f.name });
}

/* ============================================================ health */
function handleHealth(req, res) {
  let storage = { dir: path.basename(STORAGE_DIR), exists: false, writable: false, fileCount: 0, totalBytes: 0, note: 'On Render free plans the disk is wiped on every redeploy/restart. Download files you want to keep.' };
  try { ensureStorage(); const files = listFiles(); fs.accessSync(STORAGE_DIR, fs.constants.W_OK); storage = Object.assign(storage, { exists: true, writable: true, fileCount: files.length, totalBytes: files.reduce((a, f) => a + f.size, 0) }); }
  catch (e) { storage.exists = fs.existsSync(STORAGE_DIR); }
  sendJson(res, 200, {
    status: 'ok', service: 'jarvis-bridge', version: VERSION, uptimeSeconds: Math.round((Date.now() - startedAt) / 1000), time: new Date().toISOString(),
    model: config.model, openrouterKeyConfigured: !!env('OPENROUTER_API_KEY'), adminConfigured: !!(env('ADMIN_PIN') || env('ADMIN_SECRET')),
    chatAuth: env('BRIDGE_TOKEN') || (env('SUPABASE_URL') && env('SUPABASE_ANON_KEY')) ? 'required' : 'open', configPersisted: config.persisted,
    addon: !!addon, storage,
  });
}

/* ============================================================ optional add-on (/tts, /search ...) */
let addon = null;
try { addon = require('./jarvis-voice-search'); if (!addon || typeof addon.handle !== 'function') addon = null; }
catch (e) { if (e.code !== 'MODULE_NOT_FOUND') console.warn('[addon] could not load ./jarvis-voice-search:', e.message); addon = null; }

/* ============================================================ router */
const CHAT_PATHS = new Set(['/api/chat', '/chat', '/v1/chat/completions']);
const allow = (req, methods) => { if (!methods.includes(req.method)) { const e = new HttpError(405, 'Method not allowed. Use ' + methods.join(' or ') + '.'); e.allow = methods.join(', '); throw e; } };

const server = http.createServer(async (req, res) => {
  setCors(res);
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const p = (new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '')) || '/';

    if (p === '/health') { allow(req, ['GET', 'HEAD']); return handleHealth(req, res); }
    if (p === '/') { allow(req, ['GET', 'HEAD']); return sendJson(res, 200, { service: 'jarvis-bridge', version: VERSION, docs: ['GET /health', 'POST /api/chat', 'GET|POST /api/admin/config', 'POST /api/generate-pdf|html|file', 'GET /api/files', 'GET|DELETE /api/files/:filename'] }); }
    if (CHAT_PATHS.has(p)) { allow(req, ['POST']); return await handleChat(req, res); }
    if (p === '/api/admin/config') { allow(req, ['GET', 'POST']); return await handleAdminConfig(req, res); }
    if (p === '/api/generate-pdf') { allow(req, ['POST']); return await handleGenerate(req, res, 'pdf'); }
    if (p === '/api/generate-html') { allow(req, ['POST']); return await handleGenerate(req, res, 'html'); }
    if (p === '/api/generate-file') { allow(req, ['POST']); return await handleGenerate(req, res, 'file'); }
    if (p === '/api/files') { allow(req, ['GET']); return handleListFiles(req, res); }
    if (p.startsWith('/api/files/')) {
      let name; try { name = decodeURIComponent(p.slice('/api/files/'.length)); } catch (e) { throw new HttpError(400, 'Invalid file name.'); }
      allow(req, ['GET', 'HEAD', 'DELETE']);
      return req.method === 'DELETE' ? handleDelete(req, res, name) : handleDownload(req, res, name);
    }
    if (addon) { try { if (addon.handle(req, res)) return; } catch (e) { console.error('[addon] error:', e.message); throw new HttpError(500, 'Add-on error.'); } }
    throw new HttpError(404, 'Not found.');
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (!(e instanceof HttpError)) console.error('[error]', req.method, req.url, e && e.stack || e);
    if (res.headersSent) return res.end();
    if (e.allow) res.setHeader('Allow', e.allow);
    sendJson(res, status, { success: false, error: { message: e instanceof HttpError ? e.message : 'Internal server error.' } });
  }
});
server.keepAliveTimeout = 65000; server.headersTimeout = 70000;
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { console.log('[jarvis] ' + sig + ', shutting down'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10000).unref(); });

try { ensureStorage(); } catch (e) { console.warn('[storage] cannot create ' + STORAGE_DIR + ':', e.message); }
if (require.main === module) {
  server.listen(PORT, () => {
    console.log('JARVIS backend ' + VERSION + ' on :' + PORT + ' | model ' + config.model + ' | storage ' + STORAGE_DIR + (addon ? ' | add-on loaded' : ''));
    if (!env('OPENROUTER_API_KEY')) console.warn('  ! OPENROUTER_API_KEY is not set: /api/chat will answer 503.');
    if (!(env('ADMIN_PIN') || env('ADMIN_SECRET'))) console.warn('  ! ADMIN_PIN is not set: admin routes and the file list are switched off.');
    if (!env('APP_URL')) console.warn('  ! APP_URL is not set: downloadUrl is built from the request host.');
  });
}
module.exports = server;
