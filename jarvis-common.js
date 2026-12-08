'use strict';
// Shared helpers for the Mizuku bridge add-ons (no dependencies, Node 18+).
const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', env('ALLOWED_ORIGIN', '*'));
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Pin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, obj) {
  setCors(res);
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
const fail = (res, status, message) => sendJson(res, status, { error: { message } });

function readJson(req, limit) {
  limit = limit || 64 * 1024;
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);   // Express already parsed it
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

function authOk(req) {
  const t = env('BRIDGE_TOKEN', '');
  return !t || (req.headers.authorization || '') === 'Bearer ' + t;
}

const clientIp = (req) => String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '?').split(',')[0].trim();

// Tiny in-memory rate limit (per IP, per bucket) so a leaked URL cannot drain your credits.
const buckets = new Map();
function limited(req, perMin, bucket) {
  const k = (bucket || '') + '|' + clientIp(req);
  const now = Date.now(), arr = (buckets.get(k) || []).filter((t) => now - t < 60000);
  arr.push(now); buckets.set(k, arr);
  if (buckets.size > 2000) for (const key of buckets.keys()) { if (!buckets.get(key).some((t) => now - t < 60000)) buckets.delete(key); }
  return arr.length > perMin;
}

module.exports = { env, setCors, sendJson, fail, readJson, authOk, clientIp, limited };

/** Turns an unexpected exception into a message that says what broke, with keys and URLs removed. Full stack goes to the log. */
function crash(req, res, e) {
  const ref = Date.now().toString(36).slice(-6), path = String((req && req.url) || '').split('?')[0];
  console.error('[error ' + ref + '] ' + path, (e && e.stack) || e);
  const why = String((e && e.message) || e).replace(/https?:\/\/\S+/g, '[url]').replace(/(?:AQ\.|AIza|sk-|gsk_|nvapi-|eyJ|sb_secret_)[A-Za-z0-9._-]{8,}/g, '[hidden key]').slice(0, 200);
  if (!res.headersSent) module.exports.fail(res, 500, 'Server error on ' + path + ': ' + why + ' (ref ' + ref + ', see Render logs)');
  else res.end();
}
module.exports.crash = crash;
