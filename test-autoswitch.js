'use strict';
// Offline test of Auto Switch + per-lane API keys. Run: node test-autoswitch.js
const http = require('http'), assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; console.log('  ok  ' + m); };
const PNG = 'data:image/png;base64,' + Buffer.from('x').toString('base64');
const sb = { row: { id: 1, model: 'row/single:free', custom_instructions: 'Call me boss.' } }, or = { seen: [], badKeys: new Set() };
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c); req.on('end', () => {
    const send = (st, o) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/auth/v1/user') {
      const a = req.headers.authorization;
      if (a === 'Bearer good-jwt') return send(200, { id: '11111111-1111-4111-8111-111111111111', email: 'sam@example.com', email_confirmed_at: '2026-01-01', user_metadata: { display_name: 'Sam' } });
      if (a === 'Bearer creator-jwt') return send(200, { id: '22222222-2222-4222-8222-222222222222', email: 'abdullahshan81095@gmail.com', email_confirmed_at: '2026-01-01', user_metadata: {} });
      return send(401, {});
    }
    if (req.url.startsWith('/rest/v1/jarvis_config')) {
      if (req.method === 'GET') return send(200, [sb.row]);
      Object.assign(sb.row, JSON.parse(b)[0]); res.writeHead(201); return res.end();
    }
    if (req.url.startsWith('/rest/v1/')) return send(200, []);
    if (req.url === '/or/chat') {
      const body = JSON.parse(b), key = (req.headers.authorization || '').replace('Bearer ', ''); or.seen.push({ key, model: body.model });
      if (or.badKeys.has(key)) return send(401, { error: { message: 'bad key ' + key } });
      if (body.modalities) return send(200, { model: body.model, choices: [{ message: { role: 'assistant', content: 'Done.', images: [{ type: 'image_url', image_url: { url: PNG } }] } }] });
      return send(200, { model: body.model, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
    }
    send(404, {});
  });
});
fake.listen(0, () => {
  const F = 'http://127.0.0.1:' + fake.address().port, dl = fs.mkdtempSync(path.join(os.tmpdir(), 'ja-'));
  Object.assign(process.env, { SUPABASE_URL: F, SUPABASE_SERVICE_ROLE_KEY: 'service-secret', OPENROUTER_ENDPOINT: F + '/or/chat', OPENROUTER_API_KEY: 'shared-key-0001', ADMIN_PIN: 'correct-horse-9', DOWNLOAD_DIR: dl, PUBLIC_URL: 'https://bridge.test',
    CODING_API_KEY: 'coding-key-1111', IMAGE_API_KEY: 'image-key-2222' });
  for (const k of ['CHAT_API_KEY', 'BRIDGE_TOKEN', 'AUTO_MODEL_SWITCH', 'JARVIS_ROUTING']) delete process.env[k];
  const brain = require('./jarvis-brain'), addon = require('./jarvis-voice-search'), M = brain.MODELS;
  M.coding = 'my/coder:free'; M.chat = 'my/chat:free'; M.image = 'my/image';
  const server = http.createServer((q, s) => { if (!addon.handle(q, s)) { s.writeHead(404); s.end(); } });
  server.listen(0, async () => {
    const base = 'http://127.0.0.1:' + server.address().port; let ipn = 0;
    const call = (method, p, body, h) => fetch(base + p, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Forwarded-For': '10.2.0.' + (++ipn) }, h || {}), body: body === undefined ? undefined : JSON.stringify(body) });
    const chat = async (text, jwt) => { const r = await call('POST', '/api/chat', { messages: [{ role: 'user', content: text }] }, { Authorization: 'Bearer ' + (jwt || 'good-jwt') }); return { r, j: await r.json() }; };
    const last = () => or.seen[or.seen.length - 1];
    const adm = { 'X-Admin-Pin': 'correct-horse-9', Authorization: 'Bearer creator-jwt' };

    console.log('A. Auto Switch ON: each lane uses its own key, otherwise the shared key');
    let { r, j } = await chat('fix this python bug'); ok(last().key === 'coding-key-1111' && last().model === 'my/coder:free', 'coding -> CODING_API_KEY + coding model');
    ({ j } = await chat('good morning')); ok(last().key === 'shared-key-0001' && last().model === 'my/chat:free', 'chat (CHAT_API_KEY not set) -> falls back to the shared OpenRouter key');
    ({ j } = await chat('/img a red car')); ok(last().key === 'image-key-2222' && last().model === 'my/image' && j.jarvis.ok === true, 'image -> IMAGE_API_KEY + image model');
    ok(!JSON.stringify(j).includes('image-key-2222'), 'lane keys never appear in responses');
    process.env.CHAT_API_KEY = 'chat-key-3333'; ({ j } = await chat('tell me a story')); ok(last().key === 'chat-key-3333', 'CHAT_API_KEY used once it is set');
    delete process.env.CODING_API_KEY; await chat('write a bash script'); ok(last().key === 'shared-key-0001', 'CODING_API_KEY removed -> coding falls back to the shared key');
    process.env.CODING_API_KEY = 'coding-key-1111';
    ({ r, j } = await chat('hello', 'creator-jwt')); ok(r.status === 200, 'creator chat still works');

    console.log('B. a bad lane key is named, not leaked');
    or.badKeys.add('coding-key-1111'); ({ r, j } = await chat('fix this python bug'));
    ok(r.status === 502 && /CODING_API_KEY/.test(j.error.message) && !JSON.stringify(j).includes('coding-key-1111'), 'rejected coding key -> message names CODING_API_KEY, no key in output');
    or.badKeys.add('image-key-2222'); ({ j } = await chat('/img a cat')); ok(j.jarvis.ok === false && /IMAGE_API_KEY/.test(j.choices[0].message.content) && !JSON.stringify(j).includes('image-key-2222'), 'rejected image key -> friendly message naming IMAGE_API_KEY');
    or.badKeys.clear();

    console.log('C. only lane keys, no shared key');
    delete process.env.OPENROUTER_API_KEY; brain._reset();
    ({ r } = await chat('fix this python bug')); ok(r.status === 200 && last().key === 'coding-key-1111', 'coding works with only CODING_API_KEY');
    process.env.CHAT_API_KEY = ''; delete process.env.CHAT_API_KEY;
    ({ r, j } = await chat('hello')); ok(r.status === 503 && /CHAT_API_KEY/.test(j.error.message), 'chat with no key anywhere -> 503 that names CHAT_API_KEY');
    process.env.OPENROUTER_API_KEY = 'shared-key-0001'; brain._reset();

    console.log('D. Auto Switch OFF');
    process.env.AUTO_MODEL_SWITCH = 'off'; brain._reset();
    ({ j } = await chat('fix this python bug')); ok(last().key === 'shared-key-0001' && last().model === 'row/single:free' && !j.jarvis, 'env off -> one model, one shared key, lane keys ignored');
    ({ j } = await chat('/img a cat')); ok(last().model === 'row/single:free', 'env off -> /img is just a normal chat message');
    delete process.env.AUTO_MODEL_SWITCH; brain._reset();

    console.log('E. Creator can flip it live');
    ({ r, j } = await call('GET', '/api/admin/config', undefined, adm).then(async (x) => ({ r: x, j: await x.json() })));
    ok(r.status === 200 && j.config.auto_switch === true && j.config.auto_switch_source === 'default' && j.config.lanes.coding.key_hint === '••••1111' && j.config.lanes.chat.key_source.startsWith('shared'), 'GET shows Auto Switch state and masked per-lane keys');
    ok(!JSON.stringify(j).includes('coding-key-1111') && !JSON.stringify(j).includes('image-key-2222') && !JSON.stringify(j).includes('shared-key-0001'), 'no full key anywhere in admin output');
    r = await call('POST', '/api/admin/config', { auto_switch: false }, { Authorization: 'Bearer good-jwt', 'X-Admin-Pin': 'correct-horse-9' }); ok(r.status === 403, 'a normal user cannot flip Auto Switch');
    r = await call('POST', '/api/admin/config', { auto_switch: false }, adm); j = await r.json(); ok(r.status === 200 && sb.row.auto_switch === false && j.config.auto_switch === false && j.config.auto_switch_source === 'creator-setting', 'Creator turns Auto Switch OFF (saved)');
    ({ j } = await chat('fix this python bug')); ok(last().model === 'row/single:free' && last().key === 'shared-key-0001', 'next chat immediately uses the single model + shared key');
    r = await call('POST', '/api/admin/config', { auto_switch: true }, adm); ({ j } = await chat('fix this python bug')); ok(r.status === 200 && last().model === 'my/coder:free' && last().key === 'coding-key-1111', 'Creator turns it back ON');
    r = await call('POST', '/api/admin/config', { test: true, lane: 'coding' }, adm); j = await r.json(); ok(j.ok === true && j.lane === 'coding' && last().key === 'coding-key-1111' && last().model === 'my/coder:free', 'Test button can check a lane\'s own key + model');
    r = await call('GET', '/health'); j = await r.json(); ok(j.brain.auto_switch === true && j.brain.lanes.coding.key === 'dedicated' && j.brain.lanes.chat.key === 'shared' && !JSON.stringify(j).includes('-key-'), '/health reports Auto Switch + dedicated/shared per lane, no secrets');
    console.log('\nauto-switch tests passed: ' + pass); server.close(); fake.close(); process.exit(0);
  });
});
