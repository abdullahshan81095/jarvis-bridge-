'use strict';
// Offline test of the 1.5 engine: lanes, CODING_API_KEY routing, AUTO_MODEL_SWITCH, photo generator. Run: node test-engine.js
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; console.log('  ok  ' + m); };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const engine = require('./jarvis-engine'), image = require('./jarvis-image');

console.log('A. lanes');
const U = (t) => [{ role: 'user', content: t }];
ok(engine.pickLane('coder', U('hi')) === 'coder' && engine.pickLane('editor', U('hi')) === 'editor' && engine.pickLane('teacher', U('hi')) === 'teacher', 'explicit modes win');
ok(engine.pickLane('auto', U('server.js e error ashche, fix kore daw')) === 'coder', 'auto + Banglish code question -> coder');
ok(engine.pickLane(undefined, U('Write a python function to reverse a string')) === 'coder', 'no mode + code request -> coder');
ok(engine.pickLane('auto', U('kal sokal 7 tay alarm dao')) === 'assistant' && engine.pickLane('auto', U('Good morning Jarvis')) === 'assistant', 'daily talk -> assistant');
ok(engine.pickLane('auto', [{ role: 'user', content: [{ type: 'text', text: 'fix this ```js\nlet a\n```' }] }]) === 'coder', 'vision-style content arrays are read too');
ok(/Cause:/.test(engine.laneBlock('coder')) && /What changed/.test(engine.laneBlock('coder')) && /Issues:/.test(engine.laneBlock('editor')) && /DEVICE ACTIONS/.test(engine.laneBlock('assistant')) && engine.laneBlock('teacher') === '', 'each lane has its own rules');

console.log('B. key + model plan');
const cfg = { endpoint: 'https://openrouter.ai/api/v1/chat/completions', api_key: 'gen-key-1234567', model: 'gen/model:free' };
const keys = ['CODING_API_KEY', 'CODING_MODEL', 'CODING_ENDPOINT', 'CODING_FALLBACK_MODELS', 'FALLBACK_MODELS', 'AUTO_MODEL_SWITCH'];
const reset = () => keys.forEach((k) => delete process.env[k]);
reset();
let p = engine.plan(cfg, 'coder', false);
ok(p.chain.length === 1 && p.chain[0].api_key === 'gen-key-1234567', 'no CODING_* set -> the general brain, one candidate');
process.env.CODING_API_KEY = 'code-key-1234567'; process.env.CODING_MODEL = 'code/model';
p = engine.plan(cfg, 'coder', false);
ok(p.chain[0].api_key === 'code-key-1234567' && p.chain[0].model === 'code/model' && p.chain[1].api_key === 'gen-key-1234567', 'CODING_API_KEY first, general key behind it');
ok(engine.plan(cfg, 'assistant', false).chain[0].api_key === 'gen-key-1234567', 'daily lane never uses the coding key');
ok(engine.plan(cfg, 'coder', true).chain[0].api_key === 'gen-key-1234567', 'photos in the chat -> general (vision) brain');
process.env.CODING_ENDPOINT = 'http://evil.example.com/v1';
ok(engine.plan(cfg, 'coder', false).chain[0].endpoint === cfg.endpoint, 'CODING_ENDPOINT must be https (or loopback)');
delete process.env.CODING_API_KEY; process.env.CODING_ENDPOINT = 'https://other.example.com/v1/chat/completions';
ok(engine.plan(cfg, 'coder', false).chain.every((c) => c.endpoint === cfg.endpoint), 'the general key is never sent to a different host');
reset(); process.env.CODING_MODEL = 'code/model'; process.env.CODING_FALLBACK_MODELS = 'fb/one, bad model!, fb/two'; process.env.FALLBACK_MODELS = 'gen/fb';
ok(engine.plan(cfg, 'coder', false).chain.length === 2, 'fallback lists are ignored while AUTO_MODEL_SWITCH is off');
process.env.AUTO_MODEL_SWITCH = 'true';
p = engine.plan(cfg, 'coder', false);
ok(p.chain.map((c) => c.model).join() === 'code/model,fb/one,fb/two,gen/model:free,gen/fb', 'AUTO_MODEL_SWITCH=true -> ordered list, invalid ids dropped, no duplicates');

console.log('C. when to switch');
const A = { api_key: 'a', endpoint: 'e', model: 'm1' }, A2 = { api_key: 'a', endpoint: 'e', model: 'm2' }, Bk = { api_key: 'b', endpoint: 'e', model: 'm1' };
ok(!engine.shouldSwitch({ upstream: 429 }, A, A2, false) && engine.shouldSwitch({ upstream: 429 }, A, A2, true), 'same key: rate limit switches only with AUTO_MODEL_SWITCH');
ok(engine.shouldSwitch({ upstream: 0 }, A, A2, true) && engine.shouldSwitch({ upstream: -1 }, A, A2, true) && engine.shouldSwitch({ upstream: 503 }, A, A2, true), 'timeout / empty / 5xx switch');
ok(!engine.shouldSwitch({ upstream: 400 }, A, A2, true) && !engine.shouldSwitch({ upstream: 401 }, A, A2, true), 'bad request or a rejected key never loops through models of the same key');
ok(engine.shouldSwitch({ upstream: 401 }, A, Bk, false) && engine.shouldSwitch({ upstream: 402 }, A, Bk, false), 'a rejected / empty coding key falls back to the general key without any flag');

console.log('D. image helpers');
ok(image.sniff(Buffer.from(PNG, 'base64')) === 'png' && image.sniff(Buffer.from('<svg onload=x>')) === '', 'only real PNG / JPEG / WEBP bytes are accepted');
ok(image.extractImage({ choices: [{ message: { images: [{ image_url: { url: 'data:image/png;base64,' + PNG } }] } }] }).ext === 'png', 'reads message.images[].image_url.url');
ok(image.extractImage({ choices: [{ message: { content: 'sure ' + 'data:image/png;base64,' + PNG } }] }).ext === 'png', 'falls back to a data URL inside the text');
ok(image.extractImage({ choices: [{ message: { images: [{ image_url: { url: 'data:image/png;base64,' + Buffer.from('<script>x</script>').toString('base64') } }] } }] }) === null, 'a fake "png" that is not an image is dropped');
ok(image.parseEnhancer('```json\n{"prompt":"a neon car","aspect_ratio":"16:9","refuse":false}\n```').aspect === '16:9' && image.parseEnhancer('nothing') === null, 'enhancer JSON is parsed defensively');

console.log('E. end to end (fake provider)');
const seen = []; let script = () => null;
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c); req.on('end', () => {
    const send = (st, o) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const body = b ? JSON.parse(b) : {}, rec = { url: req.url, auth: req.headers.authorization, body };
    seen.push(rec);
    const s = script(rec); if (s) return send(s[0], s[1]);
    if (req.url === '/img/chat') return send(200, { choices: [{ message: { content: 'here', images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + PNG } }] } }] });
    send(200, { id: 'x', model: body.model, choices: [{ message: { role: 'assistant', content: 'online' }, finish_reason: 'stop' }] });
  });
});
fake.listen(0, async () => {
  const F = 'http://127.0.0.1:' + fake.address().port, dl = fs.mkdtempSync(path.join(os.tmpdir(), 'jv-img-'));
  reset();
  for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) delete process.env[k];
  Object.assign(process.env, { BRIDGE_TOKEN: 'bridge-token-test-1', OPENROUTER_API_KEY: 'gen-key-1234567', OPENROUTER_ENDPOINT: F + '/or', OPENROUTER_MODEL: 'gen/model:free', DOWNLOAD_DIR: dl, IMAGE_API_KEY: 'img-key-1234567', IMAGE_ENDPOINT: F + '/img/chat', IMAGE_MODEL: 'img/model' });
  const addon = require('./jarvis-voice-search'), brain = require('./jarvis-brain');
  const app = http.createServer((q, s) => { if (!addon.handle(q, s)) { s.writeHead(404); s.end(); } });
  app.listen(0, async () => {
    const base = 'http://127.0.0.1:' + app.address().port; let ipn = 0;
    const call = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bridge-token-test-1', 'X-Forwarded-For': '10.1.0.' + (++ipn) }, body: JSON.stringify(body) });
    const chat = (mode, text, extra) => call('/api/chat', Object.assign({ mode, messages: [{ role: 'system', content: 'CLIENT' }, { role: 'user', content: text }] }, extra || {}));
    const last = () => seen[seen.length - 1];
    const fresh = (env) => { reset(); Object.assign(process.env, env || {}); brain._reset(); seen.length = 0; script = () => null; };
    try {
      let r, j;
      fresh(); r = await chat('auto', 'kal sokal 7 tay alarm dao'); j = await r.json();
      ok(r.status === 200 && j.jarvis.lane === 'assistant' && last().body.messages[0].content.includes('DAILY ASSISTANT LANE') && last().auth === 'Bearer gen-key-1234567', 'daily request -> assistant lane, general key');
      ok(last().body.messages[1].content === 'CLIENT' && last().body.model === 'gen/model:free', 'app messages still follow; model is chosen by the server');

      fresh({ CODING_API_KEY: 'code-key-1234567', CODING_MODEL: 'code/model' });
      r = await chat('coder', 'login route e 500 error'); j = await r.json();
      ok(r.status === 200 && last().auth === 'Bearer code-key-1234567' && last().body.model === 'code/model', 'coder mode uses CODING_API_KEY + CODING_MODEL');
      ok(last().body.messages[0].content.includes('CODER LANE') && last().body.temperature === 0.2 && j.jarvis.lane === 'coder' && j.jarvis.route === 'coding', 'coder prompt, low temperature, lane reported');
      r = await chat('auto', 'Fix this ```js\nconst a = \n``` bug'); ok(last().body.messages[0].content.includes('CODER LANE'), 'auto mode + code -> coder lane');
      r = await chat('editor', 'review my code'); ok(last().body.messages[0].content.includes('EDITOR LANE') && last().auth === 'Bearer code-key-1234567', 'editor lane also uses the coding key');
      r = await chat('teacher', 'explain gravity'); ok(!last().body.messages[0].content.includes('ENGINE:') && last().auth === 'Bearer gen-key-1234567', 'teacher mode keeps its own prompt and the general key');
      r = await call('/api/chat', { mode: 'coder', messages: [{ role: 'user', content: [{ type: 'text', text: 'what is in this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + PNG } }] }] });
      ok(r.status === 200 && last().auth === 'Bearer gen-key-1234567', 'a photo in the chat goes to the general (vision) brain');

      script = (q) => (q.auth === 'Bearer code-key-1234567' ? [401, { error: { message: 'bad key' } }] : null); seen.length = 0;
      r = await chat('coder', 'fix my bug'); j = await r.json();
      ok(r.status === 200 && seen.length === 2 && last().auth === 'Bearer gen-key-1234567' && j.jarvis.switched === true, 'rejected CODING_API_KEY -> falls back to the general key automatically');

      fresh({ CODING_MODEL: 'code/model' }); script = (q) => (q.body.model === 'code/model' ? [429, { error: { message: 'rate limited' } }] : null);
      r = await chat('coder', 'fix my bug'); ok(r.status === 429 && seen.length === 1, 'AUTO_MODEL_SWITCH off: a rate-limited model is not silently replaced');
      fresh({ CODING_MODEL: 'code/model', AUTO_MODEL_SWITCH: 'true' }); script = (q) => (q.body.model === 'code/model' ? [429, { error: { message: 'rate limited' } }] : null);
      r = await chat('coder', 'fix my bug'); j = await r.json();
      ok(r.status === 200 && seen.length === 2 && last().body.model === 'gen/model:free' && j.jarvis.switched, 'AUTO_MODEL_SWITCH on: switches to the next model and answers');
      fresh({ AUTO_MODEL_SWITCH: 'true' }); script = () => [200, { choices: [] }];
      r = await chat('auto', 'hello'); ok(r.status === 502 && seen.length === 1, 'when every candidate fails the user gets one clear error (single-candidate chain)');
      fresh(); r = await call('/health', undefined); // plain handler has /health in voice-search
      j = await (await fetch(base + '/health')).json();
      ok(j.brain.engine && j.brain.engine.lanes.includes('coder') && !JSON.stringify(j).includes('gen-key-1234567'), '/health lists the engine without secrets');

      console.log('F. photo generator');
      fresh(); script = (q) => (q.url === '/or' ? [200, { choices: [{ message: { content: '{"prompt":"A neon-lit cyberpunk street in the rain, cinematic, 35mm","aspect_ratio":"16:9","refuse":false}' } }] }] : null);
      r = await fetch(base + '/api/image', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"prompt":"cyberpunk city"}' }); ok(r.status === 401, 'no sign-in -> 401');
      r = await call('/api/image', { prompt: 'x' }); ok(r.status === 400, 'too short -> 400');
      r = await call('/api/image', { prompt: 'Ekta cyberpunk city rain er chobi banao' }); j = await r.json();
      const imgReq = seen.find((q) => q.url === '/img/chat');
      ok(r.status === 200 && j.ok && /\.png$/.test(j.filename) && fs.existsSync(path.join(dl, j.filename)) && j.downloadUrl.endsWith('/downloads/' + j.filename), 'Banglish request -> picture saved, download link returned');
      ok(imgReq && imgReq.auth === 'Bearer img-key-1234567' && imgReq.body.model === 'img/model' && imgReq.body.modalities.join() === 'image,text' && /cyberpunk street/.test(imgReq.body.messages[0].content) && imgReq.body.image_config.aspect_ratio === '16:9', 'image model gets the enhanced English prompt, the image key and the ratio');
      ok(!JSON.stringify(j).includes('img-key-1234567') && j.prompt_used.includes('cyberpunk'), 'the response shows the prompt used and never a key');
      fresh(); script = (q) => (q.url === '/or' ? [200, { choices: [{ message: { content: '{"prompt":"","refuse":true}' } }] }] : null);
      r = await call('/api/image', { prompt: 'something not allowed' }); ok(r.status === 422 && !seen.some((q) => q.url === '/img/chat'), 'unsafe request is refused before any image is drawn');
      fresh(); script = (q) => (q.url === '/or' ? [500, { error: { message: 'down' } }] : null);
      r = await call('/api/image', { prompt: 'a red apple on a table' }); ok(r.status === 200 && /red apple/.test(seen.find((q) => q.url === '/img/chat').body.messages[0].content), 'prompt enhancer down -> the original text is still drawn');
      fresh(); script = (q) => (q.url === '/img/chat' ? [200, { choices: [{ message: { content: 'sorry, no picture' } }] }] : null);
      r = await call('/api/image', { prompt: 'a red apple on a table', enhance: false }); ok(r.status === 502, 'a reply without a picture -> clear 502');
      fresh({ AUTO_MODEL_SWITCH: 'true', IMAGE_FALLBACK_MODELS: 'img/backup' }); script = (q) => (q.body.model === 'img/model' ? [429, { error: { message: 'busy' } }] : null);
      r = await call('/api/image', { prompt: 'a red apple on a table', enhance: false }); ok(r.status === 200 && seen.filter((q) => q.url === '/img/chat').length === 2, 'IMAGE_FALLBACK_MODELS tried only with AUTO_MODEL_SWITCH');
      fresh({ IMAGE_DAILY_LIMIT: '2' }); for (let i = 0; i < 2; i++) await call('/api/image', { prompt: 'a blue door in a wall', enhance: false });
      r = await call('/api/image', { prompt: 'a blue door in a wall', enhance: false }); ok(r.status === 429 && /Daily image limit/.test((await r.json()).error.message), 'daily image limit protects your credits');
      console.log('\nengine tests passed: ' + pass);
    } catch (e) { console.error('FAIL', e.message); process.exitCode = 1; }
    app.close(); fake.close(); fs.rmSync(dl, { recursive: true, force: true });
  });
});
