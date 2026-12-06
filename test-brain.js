'use strict';
// Offline test of the AI proxy + creator admin route against a fake Supabase and a fake OpenRouter. Run: node test-brain.js
const http = require('http'), assert = require('assert');
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; console.log('  ok  ' + m); };

const sb = { row: { id: 1, endpoint: '', api_key: '', model: 'row/model:free', custom_instructions: 'Call me boss. Row instructions.', updated_at: '2026-01-01T00:00:00Z' }, down: false, writes: [], reads: 0 };
const or = { seen: [], mode: 'ok' };
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c); req.on('end', () => {
    const send = (st, o) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/rest/v1/jarvis_config')) {
      if (sb.down) return send(500, { message: 'down' });
      if (req.headers.authorization !== 'Bearer service-secret') return send(401, { message: 'no' });
      if (req.method === 'GET') { sb.reads++; return send(200, sb.row ? [sb.row] : []); }
      const patch = JSON.parse(b)[0]; sb.writes.push(patch); sb.row = Object.assign({}, sb.row || {}, patch); res.writeHead(201); return res.end();
    }
    if (req.url === '/auth/v1/user') {
      const a = req.headers.authorization;
      if (a === 'Bearer good-jwt') return send(200, { id: '11111111-1111-4111-8111-111111111111', email: 'sam@example.com', email_confirmed_at: '2026-01-01', user_metadata: { display_name: 'Sam' } });
      if (a === 'Bearer creator-jwt') return send(200, { id: '22222222-2222-4222-8222-222222222222', email: 'abdullahshan81095@gmail.com', email_confirmed_at: '2026-01-01', user_metadata: {} });
      return send(401, { msg: 'bad jwt' });
    }
    if (req.url.startsWith('/rest/v1/profiles') || req.url.startsWith('/rest/v1/user_roles')) return send(200, []);
    if (req.url === '/or/chat') {
      or.seen.push({ auth: req.headers.authorization, body: JSON.parse(b) });
      if (req.headers.authorization === 'Bearer bad-key-123456') return send(401, { error: { message: 'No auth credentials found for bad-key-123456' } });
      return send(200, { id: 'x', model: 'm', choices: [{ message: { role: 'assistant', content: 'online' }, finish_reason: 'stop' }], usage: { total_tokens: 3 }, secret_leak: 'should-not-pass' });
    }
    send(404, {});
  });
});

fake.listen(0, async () => {
  const fp = fake.address().port, F = 'http://127.0.0.1:' + fp;
  Object.assign(process.env, { SUPABASE_URL: F, SUPABASE_SERVICE_ROLE_KEY: 'service-secret', OPENROUTER_ENDPOINT: F + '/or/chat', ADMIN_PIN: 'correct-horse-9' });
  delete process.env.OPENROUTER_API_KEY; delete process.env.BRIDGE_TOKEN;
  const addon = require('./jarvis-voice-search'), brain = require('./jarvis-brain');
  const app = http.createServer((q, s) => { if (!addon.handle(q, s)) { s.writeHead(404); s.end(); } });
  app.listen(0, async () => {
    const base = 'http://127.0.0.1:' + app.address().port;
    let ipn = 0;
    const call = (method, p, body, h) => fetch(base + p, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.0.' + (h && h.ip || ++ipn) }, h || {}), body: body === undefined ? undefined : JSON.stringify(body) });
    const user = { Authorization: 'Bearer good-jwt', ip: 99 }, adm = (extra) => Object.assign({ 'X-Admin-Pin': 'correct-horse-9', Authorization: 'Bearer creator-jwt' }, extra || {});
    const chatBody = { messages: [{ role: 'system', content: 'CLIENT SYSTEM' }, { role: 'user', content: 'hi' }], model: 'attacker/model', max_tokens: 100 };

    console.log('A. who may chat');
    let r = await call('GET', '/health'); let j = await r.json();
    ok(j.ok && j.brain.supabase === true && j.brain.admin === true && j.brain.chat_auth === 'required', '/health reports brain status without secrets');
    r = await call('POST', '/api/chat', chatBody); ok(r.status === 401, 'no login -> 401');
    r = await call('POST', '/api/chat', chatBody, { Authorization: 'Bearer forged' }); ok(r.status === 401, 'forged token -> 401');
    r = await call('POST', '/api/chat', chatBody, user); ok(r.status === 503 && /no API key/.test((await r.json()).error.message), 'valid user but no key anywhere -> clear 503');

    console.log('B. proxy uses config, prepends instructions, hides the key');
    process.env.OPENROUTER_API_KEY = 'env-key-abcdef'; brain._reset();
    r = await call('POST', '/api/chat', chatBody, user); j = await r.json(); const txt = JSON.stringify(j);
    ok(r.status === 200 && j.choices[0].message.content === 'online', 'chat answered through the proxy');
    const s1 = or.seen[or.seen.length - 1];
    ok(s1.auth === 'Bearer env-key-abcdef', 'table has no key -> falls back to OPENROUTER_API_KEY');
    ok(s1.body.model === 'row/model:free', 'model comes from the table, the client cannot choose it');
    ok(s1.body.messages[0].role === 'system' && s1.body.messages[0].content.startsWith('BASE INSTRUCTIONS') && s1.body.messages[0].content.includes('Call me boss. Row instructions.') && s1.body.messages[0].content.includes('IDENTITY & AUTHORITY'), 'custom_instructions + identity block are the FIRST system message');
    ok(s1.body.messages[1].content === 'CLIENT SYSTEM' && s1.body.messages.length === 3, 'the app\'s own messages follow it');
    ok(!txt.includes('env-key-abcdef') && !('secret_leak' in j), 'response never contains the key or unknown upstream fields');
    for (const p of ['/chat', '/v1/chat/completions']) { r = await call('POST', p, chatBody, user); ok(r.status === 200, p + ' alias works'); }
    r = await call('POST', '/api/chat', { messages: 'x' }, user); ok(r.status === 400, 'bad messages -> 400');
    r = await fetch(base + '/api/chat', { method: 'OPTIONS' }); ok(r.status === 204 && /X-Admin-Pin/.test(r.headers.get('access-control-allow-headers')), 'CORS preflight allows the admin header');

    console.log('C. creator admin route');
    r = await call('GET', '/api/admin/config'); ok(r.status === 403, 'no sign-in -> 403');
    r = await call('GET', '/api/admin/config', undefined, { 'X-Admin-Pin': 'correct-horse-9' }); ok(r.status === 403, 'the right PIN without a creator sign-in is not enough');
    r = await call('GET', '/api/admin/config', undefined, Object.assign({ 'X-Admin-Pin': 'correct-horse-9' }, user)); ok(r.status === 403, 'a normal user with the right PIN is refused');
    r = await call('GET', '/api/admin/config', undefined, { Authorization: 'Bearer creator-jwt', ip: 49 }); ok(r.status === 401, 'creator session without the PIN -> 401');
    r = await call('GET', '/api/admin/config', undefined, adm({ ip: 50 })); j = await r.json();
    ok(r.status === 200 && j.config.api_key_hint === '••••cdef' && !JSON.stringify(j).includes('env-key-abcdef'), 'GET shows only the last 4 characters of the key');
    ok(j.config.custom_instructions === 'Call me boss. Row instructions.' && j.config.model === 'row/model:free', 'GET shows instructions and model');
    for (let i = 0; i < 5; i++) await call('GET', '/api/admin/config', undefined, { 'X-Admin-Pin': 'nope', Authorization: 'Bearer creator-jwt', ip: 60 });
    r = await call('GET', '/api/admin/config', undefined, adm({ ip: 60 })); ok(r.status === 429, '5 wrong PINs lock that IP out (even with the right PIN)');
    r = await call('GET', '/api/admin/config', undefined, adm({ ip: 61 })); ok(r.status === 200, 'other IPs are not affected');

    r = await call('POST', '/api/admin/config', { api_key: 'sk-or-v1-NEWSECRET5678', model: 'vendor/new-model:free' }, adm()); j = await r.json();
    ok(r.status === 200 && sb.row.api_key === 'sk-or-v1-NEWSECRET5678' && sb.row.model === 'vendor/new-model:free', 'POST saved key + model to Supabase');
    ok(!JSON.stringify(j).includes('NEWSECRET') && j.config.api_key_hint === '••••5678', 'POST response masks the new key');
    r = await call('POST', '/api/chat', chatBody, user);
    const s2 = or.seen[or.seen.length - 1]; ok(s2.auth === 'Bearer sk-or-v1-NEWSECRET5678' && s2.body.model === 'vendor/new-model:free', 'next chat uses the new key and model immediately (cache busted)');
    r = await call('POST', '/api/admin/config', { append_instructions: 'Always answer in Banglish.' }, adm());
    ok(r.status === 200 && sb.row.custom_instructions === 'Call me boss. Row instructions.\nAlways answer in Banglish.' && sb.row.api_key === 'sk-or-v1-NEWSECRET5678', 'append adds a new line and leaves the key untouched');
    r = await call('POST', '/api/chat', chatBody, user); ok(or.seen[or.seen.length - 1].body.messages[0].content.includes('Always answer in Banglish.'), 'appended line is active on the next chat');
    r = await call('POST', '/api/admin/config', { custom_instructions: 'Replaced.' }, adm()); ok(r.status === 200 && sb.row.custom_instructions === 'Replaced.', 'full replace works');
    r = await call('POST', '/api/admin/config', { api_key: '' , model: '' }, adm()); ok(r.status === 400, 'blank key/model fields mean "keep", nothing to update -> 400');
    r = await call('POST', '/api/admin/config', { endpoint: 'https://evil.example.com/steal' }, adm()); ok(r.status === 400 && /not allowed/.test((await r.json()).error.message), 'endpoint outside the allow-list is refused (protects the key)');
    r = await call('POST', '/api/admin/config', { endpoint: 'http://openrouter.ai/x' }, adm()); ok(r.status === 400, 'http endpoint refused');
    r = await call('POST', '/api/admin/config', { endpoint: 'https://openrouter.ai/api/v1/chat/completions' }, adm()); ok(r.status === 200, 'openrouter endpoint accepted');
    r = await call('POST', '/api/admin/config', { model: 'bad model!' }, adm()); ok(r.status === 400, 'bad model id refused');
    r = await call('POST', '/api/admin/config', { custom_instructions: 'x'.repeat(8001) }, adm()); ok(r.status === 400, 'over-long instructions refused');
    r = await call('POST', '/api/admin/config', { api_key: 'short' }, adm()); ok(r.status === 400, 'implausible key refused');
    sb.row.endpoint = F + '/or/chat';   // (point the stored endpoint at the fake again; the allow-list only guards the admin route)
    brain._reset();
    r = await call('POST', '/api/admin/config', { test: true }, adm()); j = await r.json(); ok(j.ok === true && j.reply === 'online', 'Test button: one tiny call with the stored config');

    console.log('D. failures are explained, never leaked');
    sb.row.api_key = 'bad-key-123456'; brain._reset();
    r = await call('POST', '/api/chat', chatBody, user); j = await r.json();
    ok(r.status === 502 && /creator/i.test(j.error.message) && !JSON.stringify(j).includes('bad-key-123456'), 'provider rejects the key -> friendly 502 without the key');
    sb.row.api_key = 'sk-or-v1-NEWSECRET5678'; brain._reset();
    sb.down = true; brain._reset(); process.env.OPENROUTER_API_KEY = 'env-key-abcdef';
    r = await call('POST', '/api/chat', chatBody, user); ok(r.status === 200 && /Abdullah Shan/.test(JSON.stringify(or.seen[or.seen.length - 1].body.messages[0])) && or.seen[or.seen.length - 1].auth === 'Bearer env-key-abcdef', 'Supabase down + no cache -> env key and built-in instructions still work');
    r = await call('POST', '/api/admin/config', { model: 'a/b' }, adm()); ok(r.status === 502, 'saving while Supabase is down reports an error, not silent success');
    sb.down = false; brain._reset();

    console.log('E. optional shared token, and open mode');
    process.env.BRIDGE_TOKEN = 'bridge-secret'; r = await call('POST', '/api/chat', chatBody, { Authorization: 'Bearer bridge-secret' }); ok(r.status === 200, 'BRIDGE_TOKEN is also accepted'); delete process.env.BRIDGE_TOKEN;
    delete process.env.ADMIN_PIN; r = await call('GET', '/api/admin/config', undefined, adm()); ok(r.status === 503, 'no ADMIN_PIN set -> admin is off');
    process.env.ADMIN_PIN = 'correct-horse-9';
    const saveUrl = process.env.SUPABASE_URL; delete process.env.SUPABASE_URL; brain._reset();
    r = await call('POST', '/api/admin/config', { model: 'a/b' }, adm()); ok(r.status === 503 && /Supabase/.test((await r.json()).error.message), 'without Supabase the admin cannot pretend to save');
    r = await call('POST', '/api/chat', chatBody); ok(r.status === 200, 'with neither Supabase nor token configured chat is open (env-only mode)');
    process.env.SUPABASE_URL = saveUrl;

    console.log('\nbrain tests passed: ' + pass); app.close(); fake.close(); process.exit(0);
  });
});
