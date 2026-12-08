'use strict';
/**
 * Mizuku engine (1.5): lanes + per-lane prompts + key/model routing with fallback.
 *
 *   pickLane(mode, messages)             'coder' | 'editor' | 'teacher' | 'assistant'
 *   laneBlock(lane)                      extra system text appended to the first system message ('' for teacher)
 *   plan(cfg, lane, hasImages)           { chain: [{label,endpoint,api_key,model}], autoSwitch }
 *   shouldSwitch(out, cur, next, auto)   should a failed call move on to the next candidate?
 *
 * Environment (all optional, set on Render):
 *   CODING_API_KEY            key used for the coder/editor lanes. Falls back to the general brain key
 *                             (Creator Brain Control, then OPENROUTER_API_KEY).
 *   CODING_MODEL              model for the coder/editor lanes (default: the general model)
 *   CODING_ENDPOINT           https chat-completions URL for CODING_API_KEY (default: the general endpoint)
 *   AUTO_MODEL_SWITCH=true    when a model is rate limited / down / empty, try the next model in the list
 *   CODING_FALLBACK_MODELS    comma list tried after CODING_MODEL (only with AUTO_MODEL_SWITCH)
 *   FAST_MODELS=a,b           tried first for everyday chat (only with AUTO_MODEL_SWITCH)
 *   FALLBACK_MODELS           comma list tried after the general model (only with AUTO_MODEL_SWITCH)
 */
const { env } = require('./jarvis-common');

const flag = (k) => /^(1|true|yes|on)$/i.test(String(env(k, '')).trim());
const csv = (k) => String(env(k, '')).split(',').map((s) => s.trim()).filter(Boolean);
const clean = (v) => (typeof v === 'string' ? v.trim() : '');
const SAFE_URL = /^(?:https:\/\/|http:\/\/(?:127\.0\.0\.1|localhost)[:/])/i;   // https only; plain http just for loopback
const MODEL_RE = /^[A-Za-z0-9._:\/-]{3,120}$/;
/** API keys and tokens fit the model-id characters, so they are recognised by shape and never sent (or shown) as a model. */
const TOKEN_SRC = '(?:AQ\\.|AIza|sk-|sk_|gsk_|hf_|nvapi-|xai-|r8_|sbp_|sb_secret_|sb_publishable_|eyJ)[A-Za-z0-9._-]{12,}';
const looksSecret = (m) => new RegExp('^\\s*(?:Bearer\\s+)?' + TOKEN_SRC).test(m || '') || /^[A-Za-z0-9_]{32,}$/.test(m || '');
const redact = (s) => String(s || '').replace(new RegExp('\\b' + TOKEN_SRC, 'g'), '[hidden key]');
const validModel = (m) => (MODEL_RE.test(m || '') && !looksSecret(m) ? m : '');
/** Rejects leftover placeholders, and ids without "vendor/" on OpenRouter, which answers "not a valid model ID". */
const usableModel = (m, endpoint) => (validModel(m) && !/your[-_]|placeholder|model[-_]id/i.test(m) && (!/openrouter\.ai/i.test(endpoint || '') || m.includes('/')) ? m : '');
const badModel = (out) => !!(out && /not a valid model|invalid model|model not found|no endpoints found/i.test(out.error || ''));

/* ------------------------------------------------------------------ lanes */
const CODE_HINT = /```|\[Attached file: [^\]]+\.(?:js|ts|py|html|css|json|java|kt|cs|php|sql|sh|yml|yaml|xml)\]|\b(?:bug|bugs|error|exception|stack ?trace|traceback|syntax|compile|npm|pip|node|nodejs|express|react|api|endpoint|sql|query|regex|function|script|server\.js|supabase|deploy|git|docker|termux|python|javascript|typescript|html|css|json)\b|(?:কোড|স্ক্রিপ্ট|এরর)/i;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (p && p.type === 'text' && typeof p.text === 'string' ? p.text : '')).join(' ');
  return '';
}
function lastUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) if (messages[i] && messages[i].role === 'user') return textOf(messages[i].content).slice(0, 4000);
  return '';
}

/** The app sends its mode (auto / coder / editor / teacher). In auto mode, code-looking requests still get the coder lane. */
function pickLane(mode, messages) {
  const m = String(mode || '').toLowerCase();
  if (m === 'coder' || m === 'editor' || m === 'teacher') return m;
  return CODE_HINT.test(lastUserText(messages)) ? 'coder' : 'assistant';
}

const BLOCKS = {
  coder: [
    'ENGINE: CODER LANE. You are a senior software engineer acting as the user\'s cloud coding assistant (Node.js/Express on Render, Supabase, OpenRouter, vanilla JS/HTML PWAs, Android WebView/Kotlin, Python, Termux).',
    '1. Diagnose first. For any bug, error or "why" question, start with "Cause:" in one to three lines naming the ROOT cause. If you cannot be sure, name the most likely cause and the single check that confirms it. Never patch by guessing.',
    '2. Then give the fix as complete, runnable code: the whole file or whole function with its imports. No placeholders, no "rest of code here", no truncation. Put the file name alone on the line before each fenced block (for example server.js).',
    '3. After the code add "What changed:" with 2 to 5 short bullets (what + why). Do not touch unrelated code.',
    '4. Mention only what applies: security (secrets in client code, missing auth or validation, injection, CORS), env/config (exact variable name and where it goes: Render environment vs the app), and edge cases (empty or null input, timeouts, rate limits, failure paths).',
    '5. Add "Run/test:" with the exact command or steps when it helps.',
    'Style: short sentences, no greetings, no filler, easy to read on a phone. Never invent APIs, packages or env names; say so when unsure. Never put real secrets in code, use environment variables. Ethical-hacking help is fine for systems the user owns or is authorized to test; decline malware, ransomware, credential theft or attacks on other people.',
  ].join('\n'),
  editor: [
    'ENGINE: EDITOR LANE. Review, debug or edit what the user gives you without rewriting what already works.',
    '1. "Issues:" a numbered list; each item = where, what is wrong, and type (bug / security / edge case / style) in one line.',
    '2. Return the full corrected file(s) in fenced blocks with the file name alone on the line before each block. Keep the original structure, naming and formatting; change only what is needed.',
    '3. "What changed:" bullets, each with what + why. Say clearly if something is risky or you were unsure.',
    '4. For prose (captions, emails, essays): keep the author\'s voice and language, fix clarity and grammar, show the final text first, then a short list of changes.',
    'Flag security, env/config and edge-case problems you notice even if not asked, briefly. No filler.',
  ].join('\n'),
  assistant: [
    'ENGINE: DAILY ASSISTANT LANE. Be a fast, practical daily helper: planning, study, messages / emails / captions, decisions, YouTube and Instagram ideas, quick explanations.',
    '- Answer first, then at most three short supporting points and one concrete next step. Ask at most one question, only when truly blocked.',
    '- For alarms, timers, reminders, calls, texts, opening apps or playing videos, use the DEVICE ACTIONS format and never claim it is already done.',
    '- For drafts (message, email, caption, title, description) give the ready-to-send text, then at most one alternative tone.',
    '- Use the current date and time given in these instructions for today / tomorrow / tonight; never guess dates.',
    '- Do not invent facts, prices or news; when current information is needed, suggest the /search command.',
    '- Keep replies short enough to speak aloud; avoid tables.',
  ].join('\n'),
};
function laneBlock(lane) { return BLOCKS[lane] ? '\n\n' + BLOCKS[lane] : ''; }

/* ------------------------------------------------------- key + model routing */
function hostOf(u) { try { return new URL(u).hostname.toLowerCase(); } catch (e) { return ''; } }

function plan(cfg, lane, hasImages) {
  const autoSwitch = flag('AUTO_MODEL_SWITCH');
  const base = { label: 'default', endpoint: cfg.endpoint, api_key: cfg.api_key, model: cfg.model };
  const chain = [];
  if ((lane === 'coder' || lane === 'editor') && !hasImages) {
    const ckey = clean(env('CODING_API_KEY', ''));
    let ep = clean(env('CODING_ENDPOINT', ''));
    if (!SAFE_URL.test(ep)) ep = '';
    if (ep && !ckey && hostOf(ep) !== hostOf(cfg.endpoint)) ep = '';      // never send the general key to another host
    const endpoint = ep || cfg.endpoint, key = ckey || cfg.api_key;
    const model = validModel(clean(env('CODING_MODEL', ''))) || cfg.model;
    chain.push({ label: 'coding', endpoint, api_key: key, model });
    if (autoSwitch) for (const m of csv('CODING_FALLBACK_MODELS').filter(validModel)) chain.push({ label: 'coding-fallback', endpoint, api_key: key, model: m });
  }
  // everyday chat: try the quick models first (needs AUTO_MODEL_SWITCH); the general brain stays as backup
  if (autoSwitch && !hasImages && !['coder', 'editor', 'teacher'].includes(lane)) {
    for (const m of csv('FAST_MODELS').filter(validModel)) chain.push({ label: 'fast', endpoint: base.endpoint, api_key: base.api_key, model: m });
  }
  chain.push(base);                                                        // the general brain is always the last resort
  if (autoSwitch) for (const m of csv('FALLBACK_MODELS').filter(validModel)) chain.push({ label: 'fallback', endpoint: base.endpoint, api_key: base.api_key, model: m });
  const seen = new Set();
  return { autoSwitch, chain: chain.filter((c) => c.api_key && !seen.has(c.endpoint + '|' + c.api_key + '|' + c.model) && seen.add(c.endpoint + '|' + c.api_key + '|' + c.model)) };
}

/** out.upstream: HTTP status from the provider, 0 = timeout, -1 = empty answer. */
function shouldSwitch(out, cur, next, autoSwitch) {
  if (badModel(out)) return true;                                           // a wrong id never fixes itself: always move on
  const up = out && out.upstream;
  if (up === undefined) return false;
  const modelProblem = up === 0 || up === -1 || up === 404 || up === 429 || up >= 500;
  const keyProblem = up === 401 || up === 402 || up === 403;
  const otherAccount = cur.api_key !== next.api_key || cur.endpoint !== next.endpoint;
  if (otherAccount) return modelProblem || keyProblem;                     // dedicated coding key failed -> general key
  return !!autoSwitch && (modelProblem || up === 402);                     // same key: only when AUTO_MODEL_SWITCH is on
}

function health() {
  return { model_guard: '2.6', lanes: ['coder', 'editor', 'assistant', 'teacher'], coding_key: !!clean(env('CODING_API_KEY', '')), coding_model: validModel(clean(env('CODING_MODEL', ''))) || 'general', auto_model_switch: flag('AUTO_MODEL_SWITCH') };
}

module.exports = { looksSecret, redact, usableModel, badModel, SAFE_URL, pickLane, laneBlock, plan, shouldSwitch, health, validModel, flag, csv, textOf, _CODE_HINT: CODE_HINT };
