'use strict';
// Offline test: fake ElevenLabs + Tavily servers, then exercise /tts and /search. Run: node test.js
const http = require('http'), assert = require('assert');
let seen = {};
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c); req.on('end', () => {
    seen = { url: req.url, key: req.headers['xi-api-key'], auth: req.headers.authorization, body: b };
    if (req.url.startsWith('/v1/text-to-speech/')) {
      if (req.url.includes('badvoice00000')) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"detail":{"message":"voice not found"}}'); }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); return res.end(Buffer.from('ID3-fake-audio'));
    }
    if (req.url === '/search') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ answer: 'Paris.', results: [{ title: 'France', url: 'https://x.test/f', content: 'Capital Paris' }] })); }
    res.writeHead(404); res.end();
  });
});
fake.listen(0, async () => {
  const fp = fake.address().port;
  process.env.ELEVENLABS_BASE = 'http://127.0.0.1:' + fp; process.env.TAVILY_BASE = 'http://127.0.0.1:' + fp;
  const addon = require('./jarvis-voice-search');
  const app = http.createServer((q, s) => { if (!addon.handle(q, s)) { s.writeHead(404); s.end(); } });
  app.listen(0, async () => {
    const base = 'http://127.0.0.1:' + app.address().port, post = (p, b, h) => fetch(base + p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, h || {}), body: JSON.stringify(b) });
    let r = await post('/tts', { text: 'hi' }); assert.equal(r.status, 503, 'no key -> 503');
    process.env.ELEVENLABS_API_KEY = 'sk-test';
    r = await post('/tts', { text: 'Hello sir', model_id: 'eleven_multilingual_v2' });
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'audio/mpeg'); assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.equal(Buffer.from(await r.arrayBuffer()).toString(), 'ID3-fake-audio');
    assert.ok(seen.url.includes('/fjnwTZkKtQOJaYzGLa6n'), 'default voice id used'); assert.equal(seen.key, 'sk-test');
    r = await post('/tts', { text: '' }); assert.equal(r.status, 400);
    r = await post('/tts', { text: 'x', voice_id: 'badvoice00000' }); assert.equal(r.status, 404); assert.match((await r.json()).error.message, /voice not found/);
    process.env.VOICE_ID = 'ENVVOICE123456'; r = await post('/tts', { text: 'x', voice_id: 'badvoice00000' }); assert.equal(r.status, 200); assert.ok(seen.url.includes('ENVVOICE123456'), 'env VOICE_ID wins'); delete process.env.VOICE_ID;
    process.env.BRIDGE_TOKEN = 'secret'; r = await post('/tts', { text: 'x' }); assert.equal(r.status, 401);
    r = await post('/tts', { text: 'x' }, { Authorization: 'Bearer secret' }); assert.equal(r.status, 200); delete process.env.BRIDGE_TOKEN;
    r = await fetch(base + '/tts', { method: 'OPTIONS' }); assert.equal(r.status, 204);
    process.env.TAVILY_API_KEY = 'tvly'; r = await post('/search', { query: 'capital of France' });
    const j = await r.json(); assert.equal(r.status, 200); assert.equal(j.answer, 'Paris.'); assert.equal(j.sources[0].url, 'https://x.test/f'); assert.equal(seen.auth, 'Bearer tvly');
    r = await post('/search', { query: '' }); assert.equal(r.status, 400);
    r = await fetch(base + '/health'); assert.equal((await r.json()).ok, true);
    console.log('render add-on: all tests passed'); app.close(); fake.close(); process.exit(0);
  });
});
