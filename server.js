'use strict';
/**
 * Mizuku 1.4 bridge (Render Web Service). Start command: node server.js
 *
 * Routes
 *   GET  /                              status page
 *   GET  /health                        health + brain status (no secrets)
 *   GET  /webhook   POST /webhook       webhook verification (hub.challenge) and receiver
 *   POST /generate-pdf                  create a PDF           (alias: /api/generate-pdf)
 *   POST /api/generate-html             create an HTML file
 *   POST /api/generate-file             create a txt / md / json file
 *   GET  /downloads/:filename           download a created file
 *   GET  /api/files   DELETE /api/files/:filename   list / delete server files (Creator session + ADMIN_PIN)
 *   POST /api/image                     photo generator (image model via OpenRouter)
 *   POST /route                         local router: direct greeting / identity replies + intent (coding|image|search|chat) -> lane / endpoint
 *   POST /api/chat  (aliases /chat, /v1/chat/completions)     AI proxy, per-user identity prompt
 *   GET/POST /api/me                    who am I / save my display name
 *   GET/POST /api/admin/config          Creator Brain Control (Creator session + ADMIN_PIN)
 *   POST /tts   POST /search            voice + web lookup
 *
 * If your live server.js already has its own /webhook, /generate-pdf or /downloads handlers, keep them and only add:
 *     require('./jarvis-voice-search').register(app);
 * (that one line adds every chat / identity / admin / tts / search route).
 */
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const addon = require('./jarvis-voice-search');
const brain = require('./jarvis-brain');
const { env, setCors, sendJson, fail, limited } = require('./jarvis-common');

const app = express();
app.set('trust proxy', 1);                       // Render sits behind a proxy
app.disable('x-powered-by');
app.use(express.json({ limit: '12mb' }));        // chat bodies can carry base64 photos; the brain routes re-check their own limits

const DIR = env('DOWNLOAD_DIR', path.join(os.tmpdir(), 'jarvis-downloads'));
fs.mkdirSync(DIR, { recursive: true });
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const TYPES = { pdf: 'application/pdf', html: 'text/html; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', json: 'application/json; charset=utf-8' };
const IMG_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };   // pictures made by /api/image; never accepted by the file-creation routes
const MAX_CONTENT = 400000;

/* ------------------------------------------------------------ basic routes */
app.get('/', (req, res) => {
  setCors(res);
  res.type('html').send('<!doctype html><meta charset="utf-8"><title>Mizuku bridge</title><body style="font-family:system-ui;background:#0b0710;color:#eee;padding:24px"><h2>Mizuku bridge is online</h2><p>Health check: <a style="color:#ff6b6b" href="/health">/health</a></p></body>');
});

app.get('/health', (req, res) => {
  sendJson(res, 200, { ok: true, service: 'jarvis-bridge', version: '1.4', tts: !!env('ELEVENLABS_API_KEY', ''), search: env('TAVILY_API_KEY', '') ? 'tavily' : 'wikipedia', brain: brain.health(), time: new Date().toISOString() });
});

app.options('/webhook', (req, res) => { setCors(res); res.sendStatus(204); });
app.get('/webhook', (req, res) => {              // Meta / WhatsApp style verification handshake
  setCors(res);
  const token = env('WEBHOOK_VERIFY_TOKEN', env('BRIDGE_TOKEN', ''));
  if (req.query['hub.mode'] === 'subscribe' && token && req.query['hub.verify_token'] === token) return res.status(200).send(String(req.query['hub.challenge'] || ''));
  if (!req.query['hub.mode']) return sendJson(res, 200, { ok: true, webhook: 'ready' });
  return fail(res, 403, 'verification failed');
});
app.post('/webhook', (req, res) => {             // receiver: acknowledge fast; wire your own processing here
  setCors(res);
  if (limited(req, 120, 'webhook')) return fail(res, 429, 'too many requests');
  console.log('webhook event', JSON.stringify(req.body || {}).slice(0, 500));
  sendJson(res, 200, { ok: true, received: true });
});

/* ------------------------------------------------------------ file creation */
const slug = (t) => String(t || 'jarvis').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'jarvis';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const origin = (req) => (env('PUBLIC_URL', '') || (req.protocol + '://' + req.get('host'))).replace(/\/+$/, '');

function makePdf(title, content) {
  let PDFDocument; try { PDFDocument = require('pdfkit'); } catch (e) { return Promise.reject(Object.assign(new Error('PDF support is not installed on the server (npm install pdfkit).'), { status: 503 })); }
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 56, bufferPages: true, info: { Title: title.slice(0, 120), Creator: 'Mizuku' } });
    const chunks = []; doc.on('data', (c) => chunks.push(c)); doc.on('error', reject);
    doc.on('end', () => resolve({ buf: Buffer.concat(chunks), pages }));
    doc.font('Helvetica-Bold').fontSize(20).text(title, { paragraphGap: 10 });
    for (const raw of String(content).split('\n')) {
      const line = raw.replace(/\s+$/, ''), h = /^(#{1,3})\s+(.*)$/.exec(line), b = /^\s*[-*•]\s+(.*)$/.exec(line);
      if (h) doc.moveDown(0.4).font('Helvetica-Bold').fontSize(h[1].length === 1 ? 17 : 14).text(h[2].replace(/\*\*/g, ''));
      else if (b) doc.font('Helvetica').fontSize(11).text('•  ' + b[1].replace(/\*\*/g, ''), { indent: 12 });
      else if (!line) doc.moveDown(0.5);
      else doc.font('Helvetica').fontSize(11).text(line.replace(/\*\*/g, ''));
    }
    var pages = doc.bufferedPageRange().count;
    doc.end();
  });
}

async function createFile(req, res, fmt) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (limited(req, 30, 'gen')) return fail(res, 429, 'too many requests, slow down');
  const auth = await brain.authenticate(req);
  if (!auth.ok) return fail(res, 401, 'Please sign in to Mizuku first.');
  const body = req.body || {};
  fmt = fmt || String(body.format || 'txt').toLowerCase();
  if (!TYPES[fmt]) return fail(res, 400, 'format must be one of: ' + Object.keys(TYPES).join(', '));
  const content = typeof body.content === 'string' ? body.content : '';
  if (!content.trim()) return fail(res, 400, 'content is empty');
  if (content.length > MAX_CONTENT) return fail(res, 413, 'content is too long');
  const title = String(body.title || 'Mizuku file').replace(/[\r\n]+/g, ' ').trim().slice(0, 120) || 'Mizuku file';
  let buf, pages, warning;
  try {
    if (fmt === 'pdf') ({ buf, pages } = await makePdf(title, content));
    else if (fmt === 'html') buf = Buffer.from('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title><style>body{font-family:system-ui,sans-serif;max-width:760px;margin:24px auto;padding:0 16px;line-height:1.6}pre{white-space:pre-wrap}</style></head><body><h1>' + esc(title) + '</h1><pre>' + esc(content) + '</pre></body></html>', 'utf8');
    else { buf = Buffer.from(content, 'utf8'); if (fmt === 'json') { try { JSON.parse(content); } catch (e) { warning = 'The content is not valid JSON; it was saved as written.'; } } }
  } catch (e) { return fail(res, e.status || 500, e.message || 'could not create the file'); }
  const filename = slug(title) + '-' + crypto.randomBytes(5).toString('hex') + '.' + fmt;
  try { fs.writeFileSync(path.join(DIR, filename), buf); } catch (e) { return fail(res, 500, 'could not store the file'); }
  const out = { success: true, filename, format: fmt, sizeBytes: buf.length, downloadUrl: origin(req) + '/downloads/' + filename };
  if (pages) out.pages = pages;
  if (warning) out.warning = warning;
  sendJson(res, 200, out);
}
const guard = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => { console.error(e); if (!res.headersSent) fail(res, 500, 'internal error'); });
for (const p of ['/generate-pdf', '/api/generate-pdf']) { app.options(p, guard((q, s) => createFile(q, s, 'pdf'))); app.post(p, guard((q, s) => createFile(q, s, 'pdf'))); }
app.options('/api/generate-html', guard((q, s) => createFile(q, s, 'html'))); app.post('/api/generate-html', guard((q, s) => createFile(q, s, 'html')));
app.options('/api/generate-file', guard((q, s) => createFile(q, s, null))); app.post('/api/generate-file', guard((q, s) => createFile(q, s, null)));

app.get('/downloads/:filename', (req, res) => {
  setCors(res);
  const name = req.params.filename;
  if (!SAFE_NAME.test(name) || name.includes('..')) return fail(res, 400, 'bad file name');
  const file = path.join(DIR, name), ext = name.split('.').pop().toLowerCase();
  if (!(TYPES[ext] || IMG_TYPES[ext]) || !fs.existsSync(file)) return fail(res, 404, 'file not found (free servers delete files when they restart)');
  res.setHeader('Content-Type', TYPES[ext] || IMG_TYPES[ext]); res.setHeader('Content-Disposition', (IMG_TYPES[ext] ? 'inline' : 'attachment') + '; filename="' + name + '"'); res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(file).pipe(res);
});

/* Creator-only file management: Creator sign-in AND ADMIN_PIN, same two locks as Creator Brain Control */
app.options('/api/files', (q, s) => { setCors(s); s.sendStatus(204); });
app.options('/api/files/:filename', (q, s) => { setCors(s); s.sendStatus(204); });
app.get('/api/files', guard(async (req, res) => {
  setCors(res); if (!(await brain.adminGuard(req, res))) return;
  const files = fs.readdirSync(DIR).filter((n) => SAFE_NAME.test(n) && (TYPES[n.split('.').pop().toLowerCase()] || IMG_TYPES[n.split('.').pop().toLowerCase()])).map((n) => {
    const st = fs.statSync(path.join(DIR, n)); return { filename: n, format: n.split('.').pop().toLowerCase(), sizeBytes: st.size, downloadUrl: origin(req) + '/downloads/' + n, createdAt: st.mtime.toISOString() };
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  sendJson(res, 200, { ok: true, count: files.length, totalBytes: files.reduce((s, f) => s + f.sizeBytes, 0), files });
}));
app.delete('/api/files/:filename', guard(async (req, res) => {
  setCors(res); if (!(await brain.adminGuard(req, res))) return;
  const name = req.params.filename;
  if (!SAFE_NAME.test(name) || name.includes('..')) return fail(res, 400, 'bad file name');
  try { fs.unlinkSync(path.join(DIR, name)); } catch (e) { return fail(res, 404, 'file not found'); }
  sendJson(res, 200, { ok: true, deleted: name });
}));

/* ------------------------------------------------------------ brain: /api/chat, /chat, /v1/chat/completions, /api/me, /api/admin/config, /tts, /search */
addon.register(app);

app.use((req, res) => fail(res, 404, 'no such route: ' + req.method + ' ' + req.path));
const port = process.env.PORT || 8787;
if (require.main === module) app.listen(port, () => console.log('Mizuku bridge 1.4 on :' + port));
module.exports = app;
