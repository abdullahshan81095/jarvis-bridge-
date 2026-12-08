'use strict';
/**
 * Mizuku local router (1.5.1): replaces the separate Python / FastAPI model service. No dependencies, no network, no model file.
 *
 *   POST /route   { text, threshold?, mode?, charge? }   (sign-in required, same as /api/chat)
 *
 *   1. Short greetings / identity questions (assalamu alaikum, hi, kemon acho, tumi ke, who made you, thanks, bye)
 *      are answered right here, for free, in the user's language (English, Banglish or Bangla script).
 *   2. Everything else is classified as  coding | image | search | chat  and mapped to the Mizuku 1.5 lane and endpoint
 *      the app should call next (/api/chat with a lane, /api/image, /search).
 *
 * Authority comes from the verified sign-in (jarvis-brain.authenticate + jarvis-identity), never from the request body:
 *   creator / superuser  unlimited.      normal user  CREDITS_LIMIT per CREDITS_WINDOW_HOURS (jarvis-credits.js), 1 credit per model-bound route.
 *   Local direct replies cost 0 credits, so they still work after a normal user has used up the allowance.
 *
 * Response (200):
 *   { ok, intent, confidence, threshold, scores, handled_locally, reply?, lane, next: { endpoint, mode }, cost, access, matched }
 * Out of credits (429): same shape with ok:false, error.message, access.resets_at; no model-bound work should follow.
 */
const { env, setCors, sendJson, fail, readJson, clientIp, limited } = require('./jarvis-common');
const engine = require('./jarvis-engine');
const credits = require('./jarvis-credits');

const MAX_TEXT = 4000;
const DEFAULT_THRESHOLD = 0.5;
const INTENTS = ['coding', 'image', 'search', 'chat'];

/* ------------------------------------------------------------------ text helpers */
function normalize(s) {
  return String(s == null ? '' : s).normalize('NFC')
    .replace(/[\u200b-\u200f\u2028-\u202e\ufeff]/g, '')
    .toLowerCase()
    .replace(/['’‘`]/g, '')                     // what's -> whats, ma'am -> maam
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')               // punctuation, emoji -> space (Bangla marks are kept)
    .replace(/\s+/g, ' ').trim();
}
/** Whole-word matcher that also works for Bangla script (\b does not). */
const W = (src, flags) => new RegExp('(?<![\\p{L}\\p{M}\\p{N}])(?:' + src + ')(?![\\p{L}\\p{M}\\p{N}])', flags || 'iu');

/* ------------------------------------------------------------------ small talk (answered locally) */
// "as salamu alaykum" / "assalamu alaikum" / "walaikum assalam" are first folded into one token.
const FOLD = [
  [/(?<![a-z])w?a?\s*al[ae]*[iy]kum\s*(?:as+|a)?\s*salam\w*/g, ' walaikumassalam '],
  [/(?<![a-z])(?:as+\s+salamu?|as+|assalamu?|salamu?|salaam)\s+(?:u\s+|o\s+)?(?:wa\s+)?al[ae]*[iy]kum/g, ' assalamualaikum '],
];
const SMALL = [
  ['salam', 'walaikumassalam|as+alam\\w*|salamu\\w*|salaam|salam|আস?\\s?সালামু?\\s*(?:ও|ওয়া)?\\s*আলাইকুম|ওয়ালাইকুম\\s*(?:আস)?সালাম|সালাম'],
  ['bye', 'bye+|goodbye|good\\s*bye|see\\s*(?:you|ya)|allah\\s*hafez|khuda\\s*hafez|khoda\\s*hafez|good\\s*night|shu[bv]ho\\s*ratri|বিদায়|আল্লাহ\\s*হাফেজ|খোদা\\s*হাফেজ|শুভ\\s*রাত্রি'],
  ['thanks', 'thanks?|thank\\s*(?:you|u)|thx|tysm|dhonn?[oy]?badh?|dhanyabad|shukriya|shukria|ধন্যবাদ|শুক্রিয়া|থ্যাংক\\s*ইউ|থ্যাঙ্কস'],
  ['maker', '(?:tomake|apnake|tomay|apnaye)\\s*ke\\s*(?:banaise|banaiche|baniyechhe|baniyeche|baniyese|banalo)|who\\s*(?:made|created|built|developed|programmed)\\s*(?:you|u)|who\\s*is\\s*your\\s*(?:creator|owner|developer|maker)|whos\\s*your\\s*(?:creator|owner|developer|maker)|tomar\\s*(?:malik|creator|owner)\\s*ke|(?:তোমাকে|আপনাকে)\\s*কে\\s*(?:বানিয়েছে|বানাইছে|বানাল)|(?:তোমার|আপনার)\\s*(?:মালিক|স্রষ্টা)\\s*কে'],
  ['identity', '(?:tumi|tmi|apni|tui)\\s*ke(?:\\s*(?:go|ho|bolo))?|ke\\s*(?:tumi|apni)|(?:tomar|apnar|tor)\\s*nam\\s*ki|who\\s*are\\s*(?:you|u)|what\\s*is\\s*your\\s*name|whats\\s*your\\s*name|what\\s*are\\s*you|introduce\\s*yourself|tell\\s*me\\s*about\\s*yourself|are\\s*you\\s*(?:mizuku|jarvis)|(?:tumi|apni)\\s*ki\\s*(?:mizuku|jarvis|ai|bot)|(?:তুমি|আপনি|তুই)\\s*কে|(?:তোমার|আপনার)\\s*নাম\\s*(?:কি|কী)'],
  ['how', 'kemon\\s*(?:acho|achho|aso|asho|achen|ache)|kemn\\s*(?:acho|achen)|kmn\\s*(?:acho|aso|achen)|ki\\s*khobor|ki\\s*obostha|how\\s*(?:are|r)\\s*(?:you|u|ya)|how\\s*do\\s*you\\s*do|hows\\s*it\\s*going|how\\s*is\\s*it\\s*going|how\\s*are\\s*things|whats\\s*up|wassup|sup|কেমন\\s*আছ(?:ো|েন|িস)?|(?:কি|কী)\\s*খবর'],
  ['hello', 'hi+|hii+|hello+|helo|hey+|heya|hola|yo|namaskar|good\\s*(?:morning|afternoon|evening)|gm|shu[bv]ho\\s*(?:sokal|shondha)|হ্যালো|হ্যাল্লো|হাই|হেই|নমস্কার|শুভ\\s*(?:সকাল|সন্ধ্যা)'],
].map(([id, src]) => [id, W(src, 'giu')]);
const FILLER = new Set(['mizuku', 'jarvis', 'jarbis', 'jarvish', 'jarvice', 'boss', 'bhai', 'bro', 'sir', 'maam', 'mam', 'madam', 'ok', 'okay', 'ji', 'dear', 'please', 'plz', 'pls', 'tumi', 'apni', 'tmi', 'ki', 'ar', 'r', 'ei', 'the', 'a', 'there', 'you', 'u', 'ami', 'jarvis', 'জারভিস', 'বস', 'ভাই', 'তুমি', 'আপনি', 'কি', 'কী', 'স্যার', 'ম্যাম', 'আর', 'প্লিজ']);

/** Which small-talk rules does the text hit, and is that ALL it says? ("hi, fix my python bug" is not small talk.) */
function smallTalk(text) {
  let t = normalize(text);
  if (!t || t.length > 80) return { ids: [], pure: false, leftover: t };
  for (const [re, to] of FOLD) t = t.replace(re, to);
  const ids = [];
  for (const [id, re] of SMALL) {
    re.lastIndex = 0;
    if (re.test(t)) { ids.push(id); re.lastIndex = 0; t = t.replace(re, ' '); }
  }
  const leftover = t.split(' ').filter((w) => w && !FILLER.has(w));
  return { ids, pure: ids.length > 0 && leftover.length === 0, leftover: leftover.join(' ') };
}

const BANGLISH = /(?<![a-z])(?:kemon|kemn|kmn|acho|achho|aso|asho|achen|khobor|obostha|tumi|tmi|apni|tomar|apnar|tomake|apnake|tomay|dhonnobad|dhonyobad|dhanyabad|shukriya|shuvo|shubho|namaskar|banaise|baniyechhe)(?![a-z])/i;
function languageOf(text) {
  if (/[ঀ-৿]/.test(text)) return 'bn';
  if (BANGLISH.test(text)) return 'bn-latn';
  return 'en';
}

const ORDER = ['salam', 'hello', 'how', 'identity', 'maker', 'thanks', 'bye'];
const SAY = {
  en: { salam: 'Wa alaikum assalam', hello: 'Hello', how: "I'm doing great and ready to help", identity: "I'm Mizuku, your personal AI assistant, created by Abdullah Shan", maker: 'I was created by Abdullah Shan', thanks: "You're welcome", bye: "Goodbye! I'm here whenever you need me", ask: 'What can I do for you?' },
  'bn-latn': { salam: 'Wa alaikum assalam', hello: 'Hello', how: 'Ami bhalo achi', identity: (f) => 'Ami Mizuku, ' + (f ? 'apnar' : 'tomar') + ' personal AI assistant. Amake Abdullah Shan baniyechhen', maker: 'Amake Abdullah Shan baniyechhen', thanks: 'Shagotom, aro kichu lagle bolo', bye: 'Allah hafez! Dorkar hole abar daak diyo', ask: (f) => (f ? 'Bolun, ki korte pari?' : 'Bolo, ki korte pari?') },
  bn: { salam: 'ওয়া আলাইকুম আসসালাম', hello: 'হ্যালো', how: 'আমি ভালো আছি', identity: 'আমি Mizuku, আপনার ব্যক্তিগত AI সহকারী। আমাকে আবদুল্লাহ শান তৈরি করেছেন', maker: 'আমাকে আবদুল্লাহ শান তৈরি করেছেন', thanks: 'স্বাগতম, আরও কিছু লাগলে বলুন', bye: 'আল্লাহ হাফেজ! দরকার হলে আবার ডাকবেন', ask: 'বলুন, কী করতে পারি?' },
};

/** Address by the VERIFIED role: Boss (creator), Ma'am (superuser), the user's own name, or nobody. Regular users are never "Boss". */
function addressOf(who) {
  if (!who) return '';
  if (who.role === 'creator') return 'Boss';
  if (who.role === 'superuser') return "Ma'am";
  return who.name_set ? who.display_name : '';
}

/** The local answer, or null when the message is more than small talk. `who` = identity from jarvis-identity (role, display_name, name_set). */
function directReply(text, who, st) {
  st = st || smallTalk(text);
  if (!st.pure) return null;
  const lang = languageOf(text), S = SAY[lang];
  const formal = !!who && who.role !== 'user' || /apni|আপনি|আপনার/i.test(text);
  const pick = (k) => { const v = S[k]; return typeof v === 'function' ? v(formal) : v; };
  const ids = ORDER.filter((k) => st.ids.includes(k));
  // "hello" next to "assalamu alaikum" is redundant; "bye" and "thanks" end the chat, so no follow-up question for them
  const parts = ids.filter((k) => !(k === 'hello' && ids.includes('salam'))).map(pick);
  if (!parts.length) return null;
  const addr = addressOf(who);
  if (addr) parts[0] += ', ' + addr;
  const closing = !ids.includes('bye') && !ids.includes('thanks') && !ids.includes('identity') && !ids.includes('maker');
  return parts.join('. ') + (lang === 'bn' ? '।' : '.') + ((closing || ids.includes('identity')) && !ids.includes('bye') ? ' ' + pick('ask') : '');
}

/* ------------------------------------------------------------------ intent scores */
const TECH = W('code|coding|bugs?|debug\\w*|error|errors|exception|stack\\s*trace|traceback|syntax|compile\\w*|npm|pip|node|nodejs|express|react|vue|api|endpoint|sql|query|regex|function|class|variable|array|loop|script|server|database|supabase|deploy\\w*|git|github|docker|termux|python|javascript|typescript|java|kotlin|html|css|json|framework|library|repo|backend|frontend|apk|gradle|refactor|algorithm|leetcode|কোড|স্ক্রিপ্ট|এরর|ফাংশন|প্রোগ্রাম', 'giu');
const CODE_STRONG = /```|\[Attached file: [^\]]+\]|traceback \(most recent|\bat \S+ \([^)]*:\d+:\d+\)|\b(?:type|reference|syntax|range)error\b|cannot read propert|undefined is not|file "[^"]+", line \d+|unexpected token|command not found|module not found|err_\w+|\bnpm err/i;
const CODE_BUILD = W('(?:write|create|build|make|implement|code|likh\\w*|bana\\w*|koro|korun|দাও|লিখ\\w*|বানাও)(?:\\s+\\w+){0,4}?\\s+(?:code|script|function|app|website|web\\s*site|bot|api|program|tool|server|class|component|page)|(?:code|script|function|app|website|bot|api|program)\\s+(?:likh\\w*|bana\\w*|koro|korun|লিখ\\w*|বানাও)', 'iu');
const EDIT_VERB = W('review|proofread|rewrite|refactor|edit|clean\\s*up|improve|optimi[sz]e', 'iu');

const IMG_NOUN = 'image|images|picture|pictures|photo|photos|logo|wallpaper|poster|thumbnail|illustration|portrait|banner|avatar|sticker|artwork|drawing|painting|cartoon|ছবি';
const IMG_STRONG = [
  [/^\s*\/(?:image|img|imagine)\b/i, 0.98],
  [/^\s*(?:please\s+|plz\s+)?(?:draw|paint|sketch)\s+(?:me\s+)?(?:an?|the|some)\s+(?!conclusion|line|breath|attention|blank|distinction|comparison|parallel)\S+/i, 0.7],
  [W('(?:generate|create|make|draw|design|paint|render|produce|imagine|sketch|show\\s+me|give\\s+me)(?:\\s+\\S+){0,4}?\\s+(?:' + IMG_NOUN + ')', 'iu'), 0.9],
  [W('(?:' + IMG_NOUN + ')\\s+(?:of|for)\\s+\\S+', 'iu'), 0.55],
  [W('(?:chobi|chobir|pic|photo|logo|poster|wallpaper)\\s*(?:ta\\s*)?(?:banao|banaw|banan|baniye\\s*(?:dao|den)|ano|aka|anko|ankun|generate|create)|(?:ekta|ekti)\\s*(?:chobi|logo|poster|wallpaper|photo)|ছবি\\s*(?:বানাও|আঁকো?|এঁকে\\s*দাও|তৈরি\\s*কর\\w*|বানিয়ে\\s*দাও)', 'iu'), 0.92],
];
const IMG_CODE_CONTEXT = W('upload\\w*|resiz\\w*|compress\\w*|convert\\w*|processing|component|library|function|script|api|endpoint|canvas|opencv|pillow|code|program|class|method|tag|src|css|html|dataset|classifier', 'iu');

const SEARCH_RULES = [
  [/^\s*\/search\b/i, 0.98],
  [/^\s*(?:please\s+|plz\s+)?(?:search|google|look\s*up|lookup)\s+(?:for\s+|up\s+)?\S+/i, 0.85],
  [W('news|breaking|headlines?|weather|forecast|temperature\\s+in|live\\s*score|score\\s*of|who\\s*won|match\\s*result|stock\\s*price|share\\s*price|exchange\\s*rate|dollar\\s*rate|bitcoin\\s*price|release\\s*date|trending|খবর|আবহাওয়া|দাম\\s*(?:কত|কি|কী)|আজকের|আজকের\\s*খবর|সর্বশেষ|লেটেস্ট|ajker\\s*(?:khobor|dam|weather|rate|news)|dam\\s*(?:koto|ki)|rate\\s*koto|abohawa|aj\\s*(?:er|ker)\\s*(?:khobor|news)', 'iu'), 0.75],
  [W('latest|current(?:ly)?|right\\s*now|todays|this\\s*(?:week|month|year)|price\\s*of|how\\s*much\\s*(?:is|does|are)|who\\s*is\\s*the\\s*(?:current\\s*)?(?:president|prime\\s*minister|ceo|captain|governor)|nowadays|up\\s*to\\s*date|recent(?:ly)?', 'iu'), 0.6],
];

/** Scores in [0,1] for coding / image / search, plus the signals that fired. */
function score(raw) {
  const text = String(raw == null ? '' : raw).slice(0, MAX_TEXT);
  const matched = [];
  const s = { coding: 0, image: 0, search: 0 };

  // coding: reuses the 1.5 engine hint, so /route and /api/chat (auto mode) agree on what "looks like code"
  const techHits = new Set((text.match(TECH) || []).map((x) => x.toLowerCase())).size;
  const strong = CODE_STRONG.test(text);
  if (strong) { s.coding = 0.95; matched.push('code:strong'); }
  else if (techHits) { s.coding = techHits === 1 ? 0.55 : techHits === 2 ? 0.75 : 0.9; matched.push('code:keywords=' + techHits); }
  if (!strong && CODE_BUILD.test(text)) { s.coding = Math.min(0.95, Math.max(s.coding, 0.55) + 0.15); matched.push('code:build-request'); }
  if (engine._CODE_HINT.test(text) && s.coding < 0.6) { s.coding = 0.6; matched.push('code:engine-hint'); }
  const codeFiles = /```|\[Attached file: [^\]]+\]/.test(text);

  // image
  for (const [re, w] of IMG_STRONG) if (re.test(text)) { s.image = Math.max(s.image, w); matched.push('image'); }
  if (s.image && s.image < 0.98 && !codeFiles && IMG_CODE_CONTEXT.test(text) && !/^\s*(?:draw|\/)/i.test(text)) { s.image = Math.max(0, s.image - 0.45); matched.push('image:code-context'); }
  if (codeFiles) s.image = Math.min(s.image, 0.3);

  // search
  let hits = 0;
  for (const [re, w] of SEARCH_RULES) if (re.test(text)) { s.search = Math.max(s.search, w); hits++; matched.push('search:' + w); }
  if (hits > 1) s.search = Math.min(0.92, s.search + 0.1 * (hits - 1));
  if (codeFiles) s.search = Math.min(s.search, 0.4);

  for (const k of Object.keys(s)) s[k] = Math.round(s[k] * 100) / 100;
  return { scores: s, matched, codeFiles };
}

/**
 * Pure classifier. threshold: a winning intent below it falls back to "chat" (low_confidence = true).
 * -> { intent, confidence, scores, matched, small }
 */
function classify(text, opts) {
  opts = opts || {};
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : DEFAULT_THRESHOLD;
  const st = smallTalk(text);
  if (st.pure) {
    const conf = 0.97;
    return { intent: 'chat', confidence: conf, scores: { coding: 0, image: 0, search: 0, chat: conf }, matched: st.ids.map((i) => 'smalltalk:' + i), small: st, local: conf >= threshold };
  }
  const { scores, matched, codeFiles } = score(text);
  // tie-break: image > coding > search (an explicit "draw / generate an image" beats a stray tech word, already handled by the code-context penalty)
  const best = ['image', 'coding', 'search'].reduce((a, k) => (scores[k] > scores[a] ? k : a), 'image');
  let intent = 'chat', confidence;
  if (scores[best] > 0 && scores[best] >= threshold) { intent = best; confidence = scores[best]; }
  else confidence = Math.round(Math.max(0.5, 1 - scores[best]) * 100) / 100;
  const low = scores[best] > 0 && scores[best] < threshold;
  const editor = intent === 'coding' && codeFiles && EDIT_VERB.test(String(text).slice(0, MAX_TEXT));
  return { intent, confidence, scores: Object.assign({}, scores, { chat: confidence }), matched, small: st, low_confidence: low || undefined, editor, local: false };
}

/** Where the app goes next. `mode` is what /api/chat takes (coder / editor / teacher keep working; anything else = auto). */
function nextStep(c, mode) {
  const m = String(mode || '').toLowerCase();
  const manual = m === 'coder' || m === 'editor' || m === 'teacher' ? m : '';
  if (c.intent === 'image') return { endpoint: '/api/image', mode: null };
  if (c.intent === 'search') return { endpoint: '/search', mode: null, then: '/api/chat' };
  const want = manual || (c.intent === 'coding' ? (c.editor ? 'editor' : 'coder') : 'auto');
  return { endpoint: '/api/chat', mode: want };
}

/* ------------------------------------------------------------------ HTTP handler */
function create(deps) {
  return async function route(req, res) {
    setCors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') return fail(res, 405, 'POST only');
    if (limited(req, 60, 'route')) return fail(res, 429, 'too many requests, slow down');
    const auth = await deps.authenticate(req);
    if (!auth.ok) return fail(res, 401, 'Please sign in to Mizuku first.');
    let body; try { body = await readJson(req, 64 * 1024); } catch (e) { return fail(res, e.message === 'body too large' ? 413 : 400, e.message); }
    body = body && typeof body === 'object' ? body : {};
    if (typeof body.text !== 'string' || !body.text.trim()) return fail(res, 400, 'text must be a non-empty string');
    let threshold = parseFloat(env('ROUTER_THRESHOLD', String(DEFAULT_THRESHOLD)));
    if (!(threshold >= 0 && threshold <= 1)) threshold = DEFAULT_THRESHOLD;
    if (body.threshold !== undefined && body.threshold !== null) {
      if (typeof body.threshold !== 'number' || !(body.threshold >= 0 && body.threshold <= 1)) return fail(res, 400, 'threshold must be a number from 0 to 1');
      threshold = body.threshold;
    }
    const text = body.text.slice(0, MAX_TEXT);
    const who = deps.identityFor(auth, body);                       // verified role: nothing in the body can raise it
    const key = auth.via === 'session' && auth.user ? 'u:' + auth.user.id : 'ip:' + clientIp(req);
    const role = credits.roleFor(auth, who);                          // credit role: verified account only (never the body, never a look-alike name)
    const c = classify(text, { threshold });
    const out = { ok: true, intent: c.intent, confidence: c.confidence, threshold, scores: c.scores, matched: c.matched };
    if (c.low_confidence) out.low_confidence = true;

    // 1. small talk: answered here, 0 credits
    if (c.local && body.local !== false) {                          // local:false = the app has an attachment / image request: never answer it as small talk
      const reply = directReply(text, who, c.small);
      if (reply) {
        return sendJson(res, 200, Object.assign(out, { handled_locally: true, reply, lane: null, next: null, cost: 0, access: Object.assign({ role: who.role }, await credits.status(role, key)) }));
      }
    }

    // 2. model-bound: 1 credit for normal users (creator / superuser unlimited). charge:false = preview only.
    const next = nextStep(c, body.mode);
    const lane = c.intent === 'image' || c.intent === 'search' ? 'assistant' : engine.pickLane(next.mode, [{ role: 'user', content: text }]);
    const charge = body.charge !== false;
    const acc = charge ? await credits.spend(role, key, 1, c.intent + ':' + lane) : Object.assign({ ok: true }, await credits.status(role, key));
    const access = Object.assign({ role: who.role }, acc); delete access.ok;
    Object.assign(out, { handled_locally: false, lane, next, cost: charge && !credits.unlimited(role) ? 1 : 0, charged: charge, access });
    if (!acc.ok) {
      out.ok = false; out.cost = 0; out.error = { message: 'You have used all ' + acc.limit + ' credits. They come back at ' + acc.resets_at + '.' };
      return sendJson(res, 429, out);
    }
    if (charge && !credits.unlimited(role)) next.credit_receipt = credits.issueReceipt(key);   // paid: a metered downstream call that sends this back is not charged again
    return sendJson(res, 200, out);
  };
}

function health() { return { local_replies: true, intents: INTENTS, threshold_default: DEFAULT_THRESHOLD, credits: credits.health() }; }

module.exports = { create, classify, directReply, smallTalk, languageOf, nextStep, normalize, addressOf, health, INTENTS, DEFAULT_THRESHOLD };
