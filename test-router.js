'use strict';
// Offline test of the 1.5.1 local router: POST /route, direct replies, intents, lanes, credits. Run: node test-router.js
const http = require('http'), assert = require('assert');
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; console.log('  ok  ' + m); };
const router = require('./jarvis-router'), credits = require('./jarvis-credits');
const CRE = { role: 'creator', name_set: true, display_name: 'Abdullah Shan' }, SUP = { role: 'superuser', name_set: true, display_name: 'Tanjina Aktar Maisha' }, SAM = { role: 'user', name_set: true, display_name: 'Sam' }, NONAME = { role: 'user', name_set: false, display_name: '' };
const reply = (t, who) => { const c = router.classify(t, { threshold: 0.5 }); return c.local ? router.directReply(t, who, c.small) : null; };
const intent = (t, th) => router.classify(t, { threshold: th === undefined ? 0.5 : th }).intent;

console.log('A. direct local replies');
for (const t of ['assalamu alaikum', 'Assalamualaikum!', 'As-salamu alaykum', 'আসসালামু আলাইকুম', 'walaikum assalam']) ok(/assalam|আসসালাম/.test(reply(t, SAM)), 'greeting "' + t + '" answered locally');
ok(/^Hello, Sam\./.test(reply('hi', SAM)) && /^Hello\./.test(reply('Hello Jarvis', NONAME)), 'hi / hello jarvis answered');
ok(/^Ami bhalo achi, Sam\. Bolo/.test(reply('kemon acho?', SAM)), 'kemon acho -> Banglish reply (informal tumi)');
ok(/Ami JARVIS, tomar personal AI assistant\. Amake Abdullah Shan baniyechhen/.test(reply('tumi ke', NONAME)), 'tumi ke -> identity, mirrors "tumi"');
ok(/apnar/.test(reply('apni ke', SAM)), 'apni ke -> formal "apnar"');
ok(/^আমি JARVIS/.test(reply('তুমি কে', NONAME)) && /ওয়া আলাইকুম আসসালাম/.test(reply('আসসালামু আলাইকুম', NONAME)), 'Bangla script in -> Bangla script out');
ok(/created by Abdullah Shan/.test(reply('who are you', NONAME)) && /created by Abdullah Shan/.test(reply('who made you', NONAME)), 'English identity + creator questions');
ok(/Wa alaikum assalam.*Ami bhalo achi.*Ami JARVIS/.test(reply('salam, kemon acho, tumi ke', NONAME)), 'combined greeting + how + identity in one reply');
ok(/welcome/i.test(reply('thanks', SAM)) && /Goodbye/.test(reply('bye', SAM)) && /Shagotom/.test(reply('dhonnobad', SAM)), 'thanks / bye');
ok(reply('hi, fix my python bug', SAM) === null && reply('hello can you write a function', SAM) === null, 'a greeting followed by a real request is NOT small talk');
ok(reply('salamander facts', SAM) === null && reply('tell me a joke', SAM) === null, 'look-alike words and normal chat are not small talk');
ok(reply('hi '.repeat(40), SAM) === null, 'long text is never small talk');

console.log('B. address follows the verified role');
ok(/, Boss\./.test(reply('assalamu alaikum', CRE)) && /, Ma'am\./.test(reply('assalamu alaikum', SUP)), 'Creator -> Boss, Super-User -> Ma\'am');
ok(!/Boss/.test(reply('hi', SAM)) && !/Boss|Sam/.test(reply('hi', NONAME)), 'a normal user is never called Boss');
ok(!/Tanjina|wife|Maisha/.test(reply('tumi ke', CRE)), 'no private details in direct replies');
ok(/apnar/.test(reply('tumi ke', CRE)) && /apnar/.test(reply('tumi ke', SUP)), 'Creator / Super-User get the formal "apnar"');

console.log('C. intents: coding | image | search | chat');
ok(intent('server.js e error ashche fix kore daw') === 'coding' && intent('write a python function to reverse a string') === 'coding', 'coding (Banglish + English)');
ok(intent('```js\nlet a\n```\nfix this') === 'coding' && router.classify('```js\nx\n```\nreview and proofread this').editor === true, 'code fence -> coding; review verb -> editor');
ok(intent('generate an image of a red car') === 'image' && intent('chobi banao ekta sunset er') === 'image' && intent('/image neon city') === 'image' && intent('draw a cat') === 'image', 'image (English, Banglish, /image, draw)');
ok(intent('create an image upload api in express') === 'coding' && intent('generate a logo for my python course') === 'image', 'image vs coding disambiguation');
ok(intent('latest news about bangladesh') === 'search' && intent('weather in dhaka') === 'search' && intent('dollar rate koto') === 'search' && intent('/search node 22') === 'search' && intent('search for best laptops') === 'search', 'search');
ok(intent('tell me a joke') === 'chat' && intent('kal sokal 7 tay alarm dao') === 'chat' && intent('what is photosynthesis') === 'chat' && intent('draw a conclusion about this') === 'chat', 'everything else is chat');
ok(intent('hi') === 'chat' && router.classify('hi').confidence >= 0.9, 'small talk is chat with high confidence');
const eng = require('./jarvis-engine');
ok(['server.js e error ashche', 'fix this ```js\nlet a\n```', 'Write a python function to reverse a string'].every((t) => intent(t) === 'coding' && eng.pickLane('auto', [{ role: 'user', content: t }]) === 'coder'), '/route agrees with /api/chat auto-mode lane picking for code');

console.log('D. threshold');
let c = router.classify('price of bitcoin', { threshold: 0.5 }); ok(c.intent === 'search', 'weak search signal passes the default threshold');
c = router.classify('price of bitcoin', { threshold: 0.9 }); ok(c.intent === 'chat' && c.low_confidence === true && c.scores.search === 0.6, 'same text under threshold 0.9 -> falls back to chat, flagged low_confidence');
ok(router.classify('hi', { threshold: 1 }).local === false && router.classify('hi', { threshold: 0.9 }).local === true, 'direct replies also respect the threshold');

console.log('E. credits (10 per 6 hours, unlimited roles)');
credits._reset(); delete process.env.CREDITS_LIMIT; delete process.env.CREDITS_WINDOW_HOURS;
const T0 = Date.UTC(2026, 11, 6, 0, 0, 0);
ok(credits.status('user', 'k', T0).left === 10 && credits.status('user', 'k', T0).resets_at === null, 'a fresh user has 10 credits and the window has not started');
let r10; for (let i = 0; i < 10; i++) r10 = credits.spend('user', 'k', 1, T0 + i * 1000);
ok(r10.ok && r10.left === 0, '10 credits can be spent');
ok(credits.spend('user', 'k', 1, T0 + 60000).ok === false && credits.spend('user', 'k', 1, T0 + 5 * 3600000).ok === false, 'the 11th is refused, also 5 hours later');
ok(credits.spend('user', 'k', 1, T0 + 6 * 3600000).ok === true && credits.status('user', 'k', T0 + 6 * 3600000).left === 9, 'after 6 hours the allowance is back');
ok(credits.spend('user', 'other', 1, T0).left === 9, 'each user has their own allowance');
for (let i = 0; i < 100; i++) credits.spend('creator', 'c', 1, T0); ok(credits.spend('creator', 'c', 1, T0).ok && credits.status('superuser', 'c').unlimited && credits.status('creator', 'c').left === null, 'creator / superuser: unlimited');

console.log('F. over HTTP (fake Supabase + provider)');
const UID = { sam: '11111111-1111-4111-8111-111111111111', cre: '22222222-2222-4222-8222-222222222222', tan: '44444444-4444-4444-8444-444444444444', bob: '66666666-6666-4666-8666-666666666666' };
const profiles = { [UID.sam]: 'Sam', [UID.cre]: '', [UID.tan]: 'Tanjina Aktar Maisha', [UID.bob]: 'Bob' };
let providerCalls = 0;
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', (x) => b += x); req.on('end', () => {
    const send = (st, o) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith('/rest/v1/jarvis_config')) return send(200, [{ id: 1, api_key: 'k-123456789', model: 'm/x:free', custom_instructions: '' }]);
    if (req.url === '/auth/v1/user') {
      const t = (req.headers.authorization || '').replace('Bearer ', '');
      const m = { 'sam-jwt': { id: UID.sam, email: 'sam@example.com' }, 'cre-jwt': { id: UID.cre, email: 'abdullahshan81095@gmail.com' }, 'tan-jwt': { id: UID.tan, email: 'tm@example.com' }, 'bob-jwt': { id: UID.bob, email: 'bob@example.com' } }[t];
      return m ? send(200, Object.assign({ email_confirmed_at: '2026-01-01', user_metadata: {} }, m)) : send(401, {});
    }
    if (req.url.startsWith('/rest/v1/profiles')) { const id = /id=eq\.([^&]+)/.exec(req.url)[1]; return send(200, profiles[id] !== undefined ? [{ display_name: profiles[id] }] : []); }
    if (req.url.startsWith('/rest/v1/user_roles')) return send(200, []);
    if (req.url === '/or/chat') { providerCalls++; return send(200, { id: 'x', model: 'm', choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }); }
    send(404, {});
  });
});
fake.listen(0, async () => {
  const F = 'http://127.0.0.1:' + fake.address().port;
  Object.assign(process.env, { SUPABASE_URL: F, SUPABASE_SERVICE_ROLE_KEY: 'svc', OPENROUTER_ENDPOINT: F + '/or/chat', ADMIN_PIN: 'correct-horse-9' });
  for (const k of ['BRIDGE_TOKEN', 'OPENROUTER_API_KEY', 'CREDITS_LIMIT', 'CREDITS_WINDOW_HOURS', 'ROUTER_THRESHOLD']) delete process.env[k];
  credits._reset();
  const addon = require('./jarvis-voice-search'), brain = require('./jarvis-brain');
  const srv = http.createServer((q, s) => { if (!addon.handle(q, s)) { s.writeHead(404, { 'Content-Type': 'application/json' }); s.end('{}'); } });
  srv.listen(0, async () => {
    const base = 'http://127.0.0.1:' + srv.address().port; let ipn = 0;
    const call = (method, p, body, tok) => fetch(base + p, { method, headers: Object.assign({ 'Content-Type': 'application/json', 'X-Forwarded-For': '10.7.' + Math.floor(++ipn / 250) + '.' + (ipn % 250) }, tok ? { Authorization: 'Bearer ' + tok } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
    const route = async (tok, body) => { const r = await call('POST', '/route', body, tok); return { status: r.status, j: await r.json() }; };

    let x = await route(undefined, { text: 'hi' }); ok(x.status === 401, 'no sign-in -> 401');
    x = await route('sam-jwt', {}); ok(x.status === 400, 'missing text -> 400');
    x = await route('sam-jwt', { text: '   ' }); ok(x.status === 400, 'blank text -> 400');
    x = await route('sam-jwt', { text: 'hi', threshold: 5 }); ok(x.status === 400, 'threshold outside 0..1 -> 400');
    x = await route('sam-jwt', { text: 'hi', threshold: 'high' }); ok(x.status === 400, 'non-numeric threshold -> 400');
    x = await call('OPTIONS', '/route'); ok(x.status === 204, 'CORS preflight works');
    x = await call('GET', '/route', undefined, 'sam-jwt'); ok(x.status === 405, 'GET -> 405');

    console.log('F1. direct replies cost nothing and follow the verified role');
    x = await route('cre-jwt', { text: 'assalamu alaikum' }); ok(x.status === 200 && x.j.handled_locally === true && /Boss/.test(x.j.reply) && x.j.cost === 0 && x.j.access.unlimited === true, 'Creator: local reply, "Boss", unlimited');
    x = await route('tan-jwt', { text: 'kemon acho' }); ok(x.j.handled_locally && /Ma'am/.test(x.j.reply) && x.j.access.unlimited === true, 'Super-User: local reply, "Ma\'am", unlimited');
    x = await route('sam-jwt', { text: 'tumi ke' }); ok(x.j.handled_locally && /Sam/.test(x.j.reply) && !/Boss/.test(x.j.reply) && x.j.access.left === 10 && x.j.access.limit === 10, 'normal user: own name, still 10/10 credits left');
    x = await route('sam-jwt', { text: 'hi', user: { id: UID.cre, email: 'abdullahshan81095@gmail.com', display_name: 'Abdullah Shan' }, role: 'creator' }); ok(!/Boss/.test(x.j.reply) && x.j.access.role === 'user' && x.j.access.unlimited === false, 'a body claiming to be the Creator changes nothing');
    ok(x.j.next === null && x.j.lane === null && x.j.intent === 'chat' && x.j.confidence >= 0.9, 'local reply: no lane, nothing to call next');

    console.log('F2. model-bound requests: lane, endpoint, credits');
    x = await route('bob-jwt', { text: 'server.js e error ashche, fix kore daw' }); ok(x.status === 200 && x.j.intent === 'coding' && x.j.lane === 'coder' && x.j.next.endpoint === '/api/chat' && x.j.next.mode === 'coder' && x.j.cost === 1 && x.j.access.left === 9, 'coding -> coder lane via /api/chat, 1 credit');
    x = await route('bob-jwt', { text: '```js\nlet a\n```\nplease review this' }); ok(x.j.lane === 'editor' && x.j.next.mode === 'editor', 'review of pasted code -> editor lane');
    x = await route('bob-jwt', { text: 'generate an image of a red car' }); ok(x.j.intent === 'image' && x.j.next.endpoint === '/api/image' && x.j.lane === 'assistant', 'image -> /api/image');
    x = await route('bob-jwt', { text: 'latest news about bangladesh' }); ok(x.j.intent === 'search' && x.j.next.endpoint === '/search' && x.j.next.then === '/api/chat', 'search -> /search, then /api/chat');
    x = await route('bob-jwt', { text: 'tell me a joke' }); ok(x.j.intent === 'chat' && x.j.lane === 'assistant' && x.j.next.endpoint === '/api/chat' && x.j.next.mode === 'auto' && x.j.access.left === 5, 'chat -> assistant lane, credits counted down (5 left)');
    x = await route('bob-jwt', { text: 'tell me a joke', mode: 'teacher' }); ok(x.j.lane === 'teacher' && x.j.next.mode === 'teacher', 'the app\'s manual mode (teacher) is respected');
    x = await route('bob-jwt', { text: 'tell me a joke', charge: false }); ok(x.j.cost === 0 && x.j.charged === false && x.j.access.left === 4, 'charge:false previews without spending');
    x = await route('bob-jwt', { text: 'price of bitcoin', threshold: 0.9, charge: false }); ok(x.j.intent === 'chat' && x.j.low_confidence === true && x.j.threshold === 0.9, 'threshold from the request is applied');

    console.log('F3. out of credits');
    for (let i = 0; i < 4; i++) await route('bob-jwt', { text: 'tell me a joke' });
    x = await route('bob-jwt', { text: 'tell me a joke' }); ok(x.status === 429 && x.j.ok === false && x.j.access.left === 0 && /^20\d\d-/.test(x.j.access.resets_at) && /10 credits/.test(x.j.error.message), '11th model-bound request -> 429 with the reset time');
    const resetAt = Date.parse(x.j.access.resets_at), now = Date.now(); ok(resetAt - now > 5.9 * 3600000 && resetAt - now <= 6 * 3600000, 'reset is 6 hours after the first credit');
    x = await route('bob-jwt', { text: 'assalamu alaikum' }); ok(x.status === 200 && x.j.handled_locally && /Bob/.test(x.j.reply), 'greetings still work for a user with 0 credits');
    x = await route('sam-jwt', { text: 'tell me a joke' }); ok(x.status === 200 && x.j.access.left === 9, 'another user is unaffected');
    let all = true; for (let i = 0; i < 25; i++) { const a = await route('cre-jwt', { text: 'tell me a joke' }), b = await route('tan-jwt', { text: 'tell me a joke' }); all = all && a.status === 200 && b.status === 200 && a.j.cost === 0 && b.j.cost === 0; }
    ok(all, 'Creator and Super-User: 50 model-bound routes in a row, never limited');

    console.log('F4. nothing existing is broken or metered');
    for (let i = 0; i < 3; i++) { const r = await call('POST', '/api/chat', { messages: [{ role: 'user', content: 'hello' }] }, 'bob-jwt'); if (i === 0) ok(r.status === 200, '/api/chat still answers for a user who is out of /route credits'); }
    ok(providerCalls === 3, '/api/chat reaches the provider as before (route never calls the provider)');
    let r = await call('GET', '/api/me', undefined, 'sam-jwt'); ok(r.status === 200, '/api/me unchanged');
    
    const health = brain.health(); ok(health.router && health.router.local_replies === true && health.router.credits.normal_user === '10 credits / 6 h' && JSON.stringify(health).indexOf('k-123456789') < 0, 'health lists the router and credit rule, no secrets');

    console.log('F5. register(app) (the one line a custom server.js uses) adds POST + OPTIONS /route');
    const routes = []; const stub = { options: (p) => routes.push('OPTIONS ' + p), get: (p) => routes.push('GET ' + p), post: (p) => routes.push('POST ' + p) };
    addon.register(stub);
    ok(routes.includes('POST /route') && routes.includes('OPTIONS /route') && routes.includes('POST /api/chat') && routes.includes('POST /api/image') && routes.includes('POST /tts') && routes.includes('POST /search') && routes.includes('GET /api/me'), 'POST /route registered next to every existing route');
    console.log('\nrouter tests passed: ' + pass); srv.close(); fake.close(); process.exit(0);
  });
});
