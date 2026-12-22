// Interactive quotes with live owner alerts. No packages to install.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const { PORT = 3000, OWNER_KEY = '', BUSINESS_NAME = 'Your Business', NTFY_TOPIC = '',
  N8N_WEBHOOK_URL = '', DB_FILE = 'quotes.db', NTFY_SERVER = 'https://ntfy.sh' } = process.env;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const RETURN_GAP = Number(process.env.RETURN_GAP_MS || 60 * 60 * 1000);   // "came back" needs an hour's gap
const CHANGE_WAIT = Number(process.env.CHANGE_WAIT_MS || 10 * 1000);      // wait until they stop switching
if (OWNER_KEY.length < 12) { console.error('Set OWNER_KEY (12+ characters) in .env first.'); process.exit(1); }

const db = new DatabaseSync(DB_FILE);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS quotes(id TEXT PRIMARY KEY, customer TEXT NOT NULL, phone TEXT NOT NULL, job TEXT NOT NULL,
  place TEXT NOT NULL, base INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'sent', expires INTEGER NOT NULL,
  last_seen INTEGER, accepted TEXT, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS extras(id INTEGER PRIMARY KEY, quote_id TEXT NOT NULL REFERENCES quotes(id), name TEXT NOT NULL,
  price INTEGER NOT NULL, chosen INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, quote_id TEXT NOT NULL REFERENCES quotes(id), type TEXT NOT NULL,
  total INTEGER NOT NULL, at INTEGER NOT NULL);`);

// ---- money is stored in pence, so nothing is ever rounded wrongly
const gbp = p => new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', minimumFractionDigits: p % 100 ? 2 : 0 }).format(p / 100);
const getQuote = id => db.prepare('SELECT * FROM quotes WHERE id=?').get(id);
const getExtras = id => db.prepare('SELECT id,name,price,chosen FROM extras WHERE quote_id=? ORDER BY id').all(id);
const totalOf = q => q.base + getExtras(q.id).reduce((t, e) => t + (e.chosen ? e.price : 0), 0);
const log = (q, type) => db.prepare('INSERT INTO events(quote_id,type,total,at) VALUES(?,?,?,?)').run(q.id, type, totalOf(q), Date.now());
const expired = q => q.status !== 'accepted' && Date.now() > q.expires;

// ---- alerts. A failed alert is retried, and never breaks the customer's page.
async function post(url, options) {
  for (const wait of [0, 2000, 10000]) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    try { const r = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) }); if (r.ok) return; console.error('Alert refused:', r.status); }
    catch (e) { console.error('Alert failed:', e.message); }
  }
}
function alertOwner(q, type) {
  const first = q.customer.split(' ')[0], total = gbp(totalOf(q));
  const [title, message] = {
    opened: ['Quote opened', `${first} is viewing ${q.job}`],
    returned: ['Back for another look', `${first} reopened ${q.job}`],
    changed: ['Options changed', `${first} is now at ${total} on ${q.job}`],
    accepted: ['Quote accepted', `${first} said yes at ${total} on ${q.job}`],
  }[type];
  const link = `${BASE_URL}/owner#${q.id}`;
  if (NTFY_TOPIC) post(NTFY_SERVER, { method: 'POST', body: JSON.stringify({ topic: NTFY_TOPIC, title, message, click: link, priority: type === 'changed' ? 3 : 4 }) });
  if (N8N_WEBHOOK_URL) post(N8N_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: type, title, message, quoteId: q.id, customer: q.customer, phone: q.phone, job: q.job, total: totalOf(q) / 100, link }) });
}
const pending = new Map();
function alertChangeSoon(q) {
  clearTimeout(pending.get(q.id));
  pending.set(q.id, setTimeout(() => { pending.delete(q.id); const now = getQuote(q.id); if (now.status !== 'accepted') { log(now, 'changed'); alertOwner(now, 'changed'); } }, CHANGE_WAIT));
}

// ---- helpers
const fail = (code, message) => Object.assign(new Error(message), { code });
const hash = s => crypto.createHash('sha256').update(s).digest();
const isOwner = req => crypto.timingSafeEqual(hash(req.headers['x-owner-key'] || ''), hash(OWNER_KEY));
const pence = v => { const n = Math.round(Number(v) * 100); if (!Number.isFinite(n) || n < 0 || n > 1e10) throw fail(400, 'Prices must be numbers of 0 or more.'); return n; };
const text = (v, name, max = 80) => { const s = String(v ?? '').trim(); if (!s || s.length > max) throw fail(400, `${name} is missing or too long.`); return s; };
async function body(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 20000) throw fail(413, 'Too much data.'); }
  let b; try { b = JSON.parse(s || '{}'); } catch { throw fail(400, 'That was not valid data.'); }
  if (!b || typeof b !== 'object') throw fail(400, 'That was not valid data.');
  return b;
}
const hits = new Map(); setInterval(() => hits.clear(), 60000).unref();
function limit(req, name, max) {
  const k = name + req.socket.remoteAddress, n = (hits.get(k) || 0) + 1; hits.set(k, n);
  if (n > max) throw fail(429, 'Too many tries. Wait a minute.');
}
const publicView = q => ({ business: BUSINESS_NAME, customer: q.customer.split(' ')[0], job: q.job, place: q.place, base: q.base, total: totalOf(q),
  status: expired(q) ? 'expired' : q.status, expires: q.expires, extras: getExtras(q.id).map(e => ({ ...e, chosen: !!e.chosen })) });

function createQuote(b) {
  const id = crypto.randomBytes(16).toString('base64url');       // 128 random bits: not guessable
  const days = Math.min(365, Math.max(1, Number(b.validDays) || 30));
  const row = [id, text(b.customer, 'Customer name'), text(b.phone, 'Phone number', 30), text(b.job, 'Job'), text(b.place, 'Place'), pence(b.base), Date.now() + days * 864e5, Date.now()];
  if (!/^[+\d][\d ()-]{5,}$/.test(row[2])) throw fail(400, 'Phone number looks wrong.');
  if (!Array.isArray(b.extras) || b.extras.length > 12) throw fail(400, 'Use up to 12 extras.');
  const extras = b.extras.map(e => [text(e?.name, 'Extra name'), pence(e?.price)]);
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO quotes(id,customer,phone,job,place,base,expires,created) VALUES(?,?,?,?,?,?,?,?)').run(...row);
    for (const e of extras) db.prepare('INSERT INTO extras(quote_id,name,price) VALUES(?,?,?)').run(id, ...e);
    log(getQuote(id), 'created'); db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { id, link: `${BASE_URL}/q/${id}` };
}

async function api(req, path) {
  if (path[1] === 'owner') {
    limit(req, 'owner', 60);
    if (!isOwner(req)) { limit(req, 'badkey', 8); throw fail(401, 'Wrong owner password.'); }
    if (req.method === 'POST') return createQuote(await body(req));
    return db.prepare('SELECT * FROM quotes ORDER BY created DESC LIMIT 100').all().map(q => ({ ...publicView(q), id: q.id, customer: q.customer, phone: q.phone, link: `${BASE_URL}/q/${q.id}`,
      events: db.prepare('SELECT type,total,at FROM events WHERE quote_id=? ORDER BY id').all(q.id) }));
  }
  const q = path[1] === 'quote' && getQuote(path[2] || ''); if (!q) throw fail(404, 'Quote not found.');
  if (req.method === 'GET') return publicView(q);               // looking up a quote is NOT counted as an open
  if (req.method !== 'POST') throw fail(405, 'Not allowed.');
  limit(req, 'quote', 120);
  const b = await body(req);
  if (path[3] === 'seen') {                                      // sent by the page once it is visible on screen
    const type = !q.last_seen ? 'opened' : Date.now() - q.last_seen > RETURN_GAP ? 'returned' : null;
    db.prepare('UPDATE quotes SET last_seen=? WHERE id=?').run(Date.now(), q.id);
    if (type) { log(q, type); alertOwner(q, type); }
    return { ok: true };
  }
  if (q.status === 'accepted') return publicView(q);            // locked once accepted
  if (expired(q)) throw fail(410, 'This quote has expired.');
  const ids = new Set(Array.isArray(b.extras) ? b.extras.map(Number) : []);
  let changed = false;
  for (const e of getExtras(q.id)) { const want = ids.has(e.id) ? 1 : 0; if (want !== e.chosen) { changed = true; db.prepare('UPDATE extras SET chosen=? WHERE id=?').run(want, e.id); } }
  if (path[3] === 'choose') { if (changed) alertChangeSoon(q); return publicView(q); }
  if (path[3] === 'accept') {
    clearTimeout(pending.get(q.id)); pending.delete(q.id);
    const copy = { at: new Date().toISOString(), base: q.base, extras: getExtras(q.id).filter(e => e.chosen).map(({ name, price }) => ({ name, price })), total: totalOf(q) };
    db.prepare("UPDATE quotes SET status='accepted', accepted=? WHERE id=?").run(JSON.stringify(copy), q.id);
    log(q, 'accepted'); alertOwner(q, 'accepted');
    return publicView(getQuote(q.id));
  }
  throw fail(404, 'Not found.');
}

// pages can sit in a "public" folder or right next to this file
const page = name => {
  const inFolder = new URL(`./public/${name}`, import.meta.url);
  return fs.readFileSync(fs.existsSync(inFolder) ? inFolder : new URL(`./${name}`, import.meta.url));
};
export const server = http.createServer(async (req, res) => {
  const send = (code, type, data) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' }); res.end(data); };
  try {
    const path = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean);
    if (path[0] === 'api') return send(200, 'application/json', JSON.stringify(await api(req, path)));
    if (path[0] === 'q' && path.length === 2) return send(200, 'text/html; charset=utf-8', page('quote.html'));
    if (path[0] === 'owner' || !path.length) return send(200, 'text/html; charset=utf-8', page('owner.html'));
    const asset = { 'fonts.css': 'text/css', 'host.woff2': 'font/woff2', 'mono.woff2': 'font/woff2' }[path[0]];
    if (asset && path.length === 1) return send(200, asset, page(path[0]));
    throw fail(404, 'Not found.');
  } catch (e) { if (!e.code || typeof e.code !== 'number') console.error(e); const c = typeof e.code === 'number' ? e.code : 500; send(c, 'application/json', JSON.stringify({ error: c === 500 ? 'Something went wrong.' : e.message })); }
}).listen(PORT, () => console.log(`Running. Owner page: ${BASE_URL}/owner`));
