// Shared helpers for every API route: database pool, schema setup, auth, responses.
// Files starting with "_" are not turned into routes by Vercel.
import pg from 'pg';
import crypto from 'node:crypto';

// Return NUMERIC and BIGINT columns as JS numbers instead of strings.
pg.types.setTypeParser(1700, v => (v === null ? null : parseFloat(v)));
pg.types.setTypeParser(20, v => (v === null ? null : parseInt(v, 10)));
// Keep DATE columns as plain 'YYYY-MM-DD' strings (no timezone shifting).
pg.types.setTypeParser(1082, v => v);

let pool;
export function getPool() {
  if (!pool) {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    const local = /localhost|127\.0\.0\.1|\/var\/run|host=\//.test(url);
    pool = new pg.Pool({
      connectionString: url,
      ssl: local || /sslmode=disable/.test(url) ? false : { rejectUnauthorized: false },
      max: 3,
    });
  }
  return pool;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS products (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS batches (
  id            SERIAL PRIMARY KEY,
  product_id    INT NOT NULL REFERENCES products(id),
  total_cost    NUMERIC(14,2) NOT NULL CHECK (total_cost >= 0),
  qty           NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  delivered_on  DATE NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sales (
  id          SERIAL PRIMARY KEY,
  product_id  INT NOT NULL REFERENCES products(id),
  qty         NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  amount      NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
  sold_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sale_parts (
  sale_id   INT NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  batch_id  INT NOT NULL REFERENCES batches(id),
  qty       NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  PRIMARY KEY (sale_id, batch_id)
);
CREATE INDEX IF NOT EXISTS sale_parts_batch_idx ON sale_parts(batch_id);
CREATE TABLE IF NOT EXISTS expense_heads (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS expense_heads_name_lower_idx ON expense_heads (lower(name));
CREATE TABLE IF NOT EXISTS expenses (
  id          SERIAL PRIMARY KEY,
  head_id     INT NOT NULL REFERENCES expense_heads(id),
  spent_on    DATE NOT NULL,
  amount      NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  note        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS expenses_spent_on_idx ON expenses(spent_on);
CREATE UNIQUE INDEX IF NOT EXISTS products_name_lower_idx ON products (lower(name));
CREATE INDEX IF NOT EXISTS batches_product_idx ON batches(product_id);
CREATE INDEX IF NOT EXISTS sales_sold_at_idx ON sales(sold_at DESC);

-- settings changed from the app (passwords are stored hashed, never as text)
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS settings_log (
  id    SERIAL PRIMARY KEY,
  at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  what  TEXT NOT NULL
);

-- each record keeps its own edit deadline, so changing the edit window later
-- only affects records made after the change
ALTER TABLE sales    ADD COLUMN IF NOT EXISTS edit_until TIMESTAMPTZ;
ALTER TABLE batches  ADD COLUMN IF NOT EXISTS edit_until TIMESTAMPTZ;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS edit_until TIMESTAMPTZ;
UPDATE sales    SET edit_until = created_at + interval '24 hours' WHERE edit_until IS NULL;
UPDATE batches  SET edit_until = created_at + interval '24 hours' WHERE edit_until IS NULL;
UPDATE expenses SET edit_until = created_at + interval '24 hours' WHERE edit_until IS NULL;
ALTER TABLE sales    ALTER COLUMN edit_until SET DEFAULT now() + interval '24 hours';
ALTER TABLE batches  ALTER COLUMN edit_until SET DEFAULT now() + interval '24 hours';
ALTER TABLE expenses ALTER COLUMN edit_until SET DEFAULT now() + interval '24 hours';

-- optional note on a delivery (e.g. "return", "new stock")
ALTER TABLE batches  ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT '';

-- stock fixes after counting the shop: a shortage is a "sale" of kind 'adjust'
-- (no money, takes units out of the batches); units found extra are a batch
-- marked is_adjust. Neither counts as a sale or as stock bought.
ALTER TABLE sales    ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'sale';
ALTER TABLE sales    ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT '';
ALTER TABLE batches  ADD COLUMN IF NOT EXISTS is_adjust BOOLEAN NOT NULL DEFAULT false;
-- a shortage "under check": out of stock, but not taken off profit until it is explained
ALTER TABLE sales    ADD COLUMN IF NOT EXISTS pending BOOLEAN NOT NULL DEFAULT false;
`;

let schemaReady;
export function ensureSchema() {
  if (!schemaReady) {
    schemaReady = getPool().query(SCHEMA).catch(e => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

export async function query(text, params) {
  await ensureSchema();
  return getPool().query(text, params);
}

// Sales the admin saved with more units than were in stock keep the missing
// units "unplaced" (no sale_parts for them). When stock arrives (a delivery, or a
// deleted sale gives units back) this places them, oldest sale first, into the
// oldest batches that have units left. Returns how many units were placed.
export async function settleShort(c, productId) {
  const short = await c.query(`
    SELECT s.id, s.qty - COALESCE((SELECT SUM(qty) FROM sale_parts WHERE sale_id = s.id), 0) AS miss
      FROM sales s WHERE s.product_id = $1
       AND s.qty - COALESCE((SELECT SUM(qty) FROM sale_parts WHERE sale_id = s.id), 0) > 0.0005
     ORDER BY s.sold_at ASC, s.id ASC`, [productId]);
  if (!short.rowCount) return 0;
  const bs = await c.query(`
    SELECT b.id, b.qty - COALESCE((SELECT SUM(qty) FROM sale_parts WHERE batch_id = b.id), 0) AS rem
      FROM batches b WHERE b.product_id = $1 ORDER BY b.delivered_on ASC, b.id ASC`, [productId]);
  const avail = bs.rows.map(b => ({id: b.id, rem: Number(b.rem)})).filter(b => b.rem > 0.0005);
  let placed = 0;
  for (const s of short.rows) {
    let left = Number(s.miss);
    for (const b of avail) {
      if (left <= 0.0005) break;
      const take = Math.round(Math.min(left, b.rem) * 1000) / 1000;
      if (take <= 0) continue;
      await c.query(`INSERT INTO sale_parts(sale_id, batch_id, qty) VALUES ($1,$2,$3)
                     ON CONFLICT (sale_id, batch_id) DO UPDATE SET qty = sale_parts.qty + EXCLUDED.qty`, [s.id, b.id, take]);
      b.rem = Math.round((b.rem - take) * 1000) / 1000; left = Math.round((left - take) * 1000) / 1000; placed += take;
    }
  }
  return Math.round(placed * 1000) / 1000;
}

// Run fn(client) inside a transaction.
export async function tx(fn) {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- responses ----------
export function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') { try { return JSON.parse(req.body || '{}'); } catch { return {}; } }
    if (Buffer.isBuffer(req.body)) { try { return JSON.parse(req.body.toString() || '{}'); } catch { return {}; } }
    return req.body;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString();
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

// Wrap a handler: auth check, method routing, error handling.
// admin: true → every method of this route is admin-only.
export function route(handlers, { auth = true, admin = false } = {}) {
  return async (req, res) => {
    try {
      req.role = await getRole(req);
      if (auth && !req.role) return send(res, 401, { error: 'Not signed in' });
      if (admin && req.role !== 'admin') return send(res, 403, { error: 'Only the admin can do this' });
      const h = handlers[req.method];
      if (!h) return send(res, 405, { error: 'Method not allowed' });
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      const out = await h(req, res, body);
      if (!res.writableEnded) send(res, 200, out ?? { ok: true });
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      if (e && e.code === '23505') return send(res, 409, { error: 'That name already exists' });
      console.error(e);
      send(res, 500, { error: e.message === 'DATABASE_URL is not set' ? e.message : 'Server error' });
    }
  };
}

// ---------- settings (stored in the database) ----------
let cache = null, cacheAt = 0;
export async function getSettings(fresh = false) {
  if (!fresh && cache && Date.now() - cacheAt < 5000) return cache;
  // a random signing secret is created once and kept in the database
  await query(`INSERT INTO settings(key, value) VALUES ('secret', to_jsonb($1::text)) ON CONFLICT (key) DO NOTHING`,
    [crypto.randomBytes(32).toString('base64url')]);
  const r = await query(`SELECT key, value FROM settings`);
  cache = Object.fromEntries(r.rows.map(x => [x.key, x.value])); cacheAt = Date.now();
  return cache;
}
export async function deleteSetting(key, logText) {
  await query(`DELETE FROM settings WHERE key = $1`, [key]);
  if (logText) await query(`INSERT INTO settings_log(what) VALUES ($1)`, [logText]);
  cache = null;
}
export async function setSetting(key, value, logText) {
  await query(`INSERT INTO settings(key, value, updated_at) VALUES ($1, $2::jsonb, now())
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  if (logText) await query(`INSERT INTO settings_log(what) VALUES ($1)`, [logText]);
  cache = null;
}

// ---------- edit window (lock) ----------
// Sales, deliveries and expenses can be changed only until their own edit_until time,
// set when they are recorded = now + the edit window (hours) in force at that moment.
export const DEFAULT_LOCK_HOURS = 24, MIN_LOCK_HOURS = 1, MAX_LOCK_HOURS = 168;
export async function lockHours() {
  const v = Number((await getSettings()).lock_hours);
  return Number.isInteger(v) && v >= MIN_LOCK_HOURS && v <= MAX_LOCK_HOURS ? v : DEFAULT_LOCK_HOURS;
}
export const LOCK_SQL = `edit_until > now()`;
export const lockedMsg = what => `This ${what}'s edit time has ended, so it is locked and can't be changed or deleted.`;

// ---------- passwords ----------
// ADMIN_PASSWORD / SALESMAN_PASSWORD in Vercel are the starting passwords.
// The admin can change them in the app (stored hashed in the database).
// Changing a password in Vercel later always wins: that is the "forgot password" reset.
const fp = v => crypto.createHash('sha256').update('env:' + (v || '')).digest('base64url');
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('base64url');
  return { salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('base64url') };
}
function checkHash(pw, rec) {
  if (!rec || !rec.salt || !rec.hash) return false;
  const a = crypto.scryptSync(String(pw || ''), rec.salt, 32), b = Buffer.from(rec.hash, 'base64url');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function same(given, real) {
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(String(real)).digest();
  return crypto.timingSafeEqual(a, b);
}
// The record set in the app, if it is still current (Vercel value not changed since).
function appRec(s, role) {
  const rec = s[role + '_pw'];
  const env = role === 'admin' ? process.env.ADMIN_PASSWORD : process.env.SALESMAN_PASSWORD;
  return rec && rec.envFp === fp(env) ? rec : null;
}
export function passwordInfo(s) {
  const a = appRec(s, 'admin'), m = appRec(s, 'salesman');
  return {
    adminSetInApp: !!a,
    salesmanEnabled: m ? !m.off : !!process.env.SALESMAN_PASSWORD,
    salesmanSetInApp: !!(m && !m.off),
  };
}
async function isPassword(role, given) {
  const s = await getSettings(), rec = appRec(s, role);
  if (rec) return !rec.off && checkHash(given, rec);
  const env = role === 'admin' ? process.env.ADMIN_PASSWORD : process.env.SALESMAN_PASSWORD;
  if (!env) { if (role === 'admin') throw new HttpError(500, 'ADMIN_PASSWORD is not set'); return false; }
  if (role === 'salesman' && env === process.env.ADMIN_PASSWORD) return false;
  return same(given, env);
}
export const isAdminPassword = pw => isPassword('admin', pw);
// Which role does this password belong to? null if neither.
export async function roleForPassword(given) {
  if (await isPassword('admin', given)) return 'admin';
  if (await isPassword('salesman', given)) return 'salesman';
  return null;
}
export async function setPassword(role, newPw, logText) {
  const env = role === 'admin' ? process.env.ADMIN_PASSWORD : process.env.SALESMAN_PASSWORD;
  await setSetting(role + '_pw', { ...hashPw(newPw), envFp: fp(env) }, logText);
}
export async function turnOffSalesman(logText) {
  await setSetting('salesman_pw', { off: true, envFp: fp(process.env.SALESMAN_PASSWORD) }, logText);
}

// ---------- authenticator app (TOTP, RFC 6238: 6 digits, 30 seconds) ----------
// Works with Google Authenticator, Microsoft Authenticator, etc.
// Changing ADMIN_PASSWORD in Vercel also switches it off (recovery if the phone is lost).
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const byte of buf) { val = (val << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(str) {
  let bits = 0, val = 0; const out = [];
  for (const ch of String(str).replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(ch); if (i < 0) continue;
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export const newTotpSecret = () => b32encode(crypto.randomBytes(20));
function totpAt(secret, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0');
}
// Returns the matching time step (to stop the same code being reused), or -1.
export function checkTotp(secret, code, lastStep = -1) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c) || !secret) return -1;
  const now = Math.floor(Date.now() / 30000);
  for (const d of [0, -1, 1]) {           // allow 30 s clock difference either way
    const step = now + d;
    if (step > lastStep && crypto.timingSafeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(c))) return step;
  }
  return -1;
}
export function totpUri(secret) {
  return `otpauth://totp/${encodeURIComponent('Mian Building Materials:admin')}?secret=${secret}&issuer=${encodeURIComponent('Mian Building Materials')}&digits=6&period=30`;
}
// The authenticator in force (null if never set up, or reset by changing ADMIN_PASSWORD in Vercel).
export function totpRec(s) {
  const rec = s.totp;
  return rec && rec.secret && rec.envFp === fp(process.env.ADMIN_PASSWORD) ? rec : null;
}
export const envAdminFp = () => fp(process.env.ADMIN_PASSWORD);

// ---------- sessions (signed cookies) ----------
// yl_session = role.version.expiry.signature (30 days)
// yl_verify  = admin re-check for Settings: version.expiry.signature (10 minutes)
// Bumping the version signs everyone out.
const COOKIE = 'yl_session', VERIFY = 'yl_verify';
const DAYS = 30, VERIFY_MIN = 10;
const ROLES = ['admin', 'salesman'];

async function key() {
  const s = await getSettings();
  // changing a password in Vercel also changes the key → everyone signed out
  return crypto.createHash('sha256').update(['yard-ledger', s.secret, process.env.SESSION_SECRET || '', fp(process.env.ADMIN_PASSWORD), fp(process.env.SALESMAN_PASSWORD)].join('|')).digest();
}
async function sign(v) { return crypto.createHmac('sha256', await key()).update(v).digest('base64url'); }
async function version() { return Number((await getSettings()).session_version) || 1; }
export async function signOutEveryone(logText) { await setSetting('session_version', (await version()) + 1, logText); }

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
async function goodSig(value, sig) {
  try { const a = Buffer.from(sig), b = Buffer.from(await sign(value)); return a.length === b.length && crypto.timingSafeEqual(a, b); }
  catch { return false; }
}

// Returns 'admin', 'salesman' or null.
export async function getRole(req) {
  const c = cookies(req)[COOKIE];
  if (!c) return null;
  const [role, ver, exp, sig] = c.split('.');
  if (!ROLES.includes(role) || !ver || !exp || !sig || Number(exp) < Date.now()) return null;
  if (Number(ver) !== await version()) return null;
  if (role === 'salesman' && !passwordInfo(await getSettings()).salesmanEnabled) return null;
  return await goodSig(`${role}.${ver}.${exp}`, sig) ? role : null;
}
export const isAuthed = async req => !!(await getRole(req));

// Has the admin re-entered the password in the last 10 minutes?
export async function verifiedUntil(req) {
  if (req.role !== 'admin') return 0;
  const c = cookies(req)[VERIFY]; if (!c) return 0;
  const [ver, exp, sig] = c.split('.');
  if (!ver || !exp || !sig || Number(exp) < Date.now() || Number(ver) !== await version()) return 0;
  return await goodSig(`verify.${ver}.${exp}`, sig) ? Number(exp) : 0;
}
export async function needVerified(req) {
  needAdmin(req);
  if (!(await verifiedUntil(req))) throw new HttpError(403, 'VERIFY');
}

export function needAdmin(req) {
  if (req.role !== 'admin') throw new HttpError(403, 'Only the admin can do this');
}

function cookieAttrs(req) {
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https') || process.env.VERCEL ? '; Secure' : '';
  return `; Path=/; HttpOnly; SameSite=Strict${secure}`;
}
function addCookie(res, c) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [prev] : []), c]);
}
export async function setSession(req, res, role) {
  const ver = await version(), exp = String(Date.now() + DAYS * 864e5);
  addCookie(res, `${COOKIE}=${role}.${ver}.${exp}.${await sign(`${role}.${ver}.${exp}`)}; Max-Age=${DAYS * 86400}${cookieAttrs(req)}`);
}
export async function setVerified(req, res) {
  const ver = await version(), exp = String(Date.now() + VERIFY_MIN * 60000);
  addCookie(res, `${VERIFY}=${ver}.${exp}.${await sign(`verify.${ver}.${exp}`)}; Max-Age=${VERIFY_MIN * 60}${cookieAttrs(req)}`);
  return Number(exp);
}
export function clearVerified(req, res) { addCookie(res, `${VERIFY}=; Max-Age=0${cookieAttrs(req)}`); }
export function clearSession(req, res) {
  addCookie(res, `${COOKIE}=; Max-Age=0${cookieAttrs(req)}`);
  addCookie(res, `${VERIFY}=; Max-Age=0${cookieAttrs(req)}`);
}

// ---------- validation ----------
export function posNum(v, label) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(400, `${label} must be more than 0`);
  return Math.round(n * 1000) / 1000;
}
export function nonNeg(v, label) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${label} can't be negative`);
  return Math.round(n * 100) / 100;
}
export function getQuery(req) {
  if (req.query) return req.query;
  return Object.fromEntries(new URL(req.url, 'http://x').searchParams);
}

export function intId(v, label = 'id') {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Bad ${label}`);
  return n;
}


// ---------- password rules (shared) ----------
export function checkNewPassword(pw) {
  const p = String(pw || '');
  if (p.length < 8) throw new HttpError(400, 'Use at least 8 characters');
  if (p.length > 200) throw new HttpError(400, 'Password is too long');
  if (!/[a-zA-Z]/.test(p) || !/\d/.test(p)) throw new HttpError(400, 'Use both letters and numbers');
  return p;
}

// ---------- admin password reset by email ----------
// The admin's recovery email is kept in settings. Emails go out through Resend
// (resend.com); its API key lives only in Vercel as RESEND_API_KEY.
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const maskEmail = e => { const [u, d] = String(e).split('@'); return u.slice(0, 2) + '•••@' + d; };
export const emailReady = () => !!process.env.RESEND_API_KEY;
export function codeHash(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}
export async function sendEmail(to, subject, text) {
  if (!process.env.RESEND_API_KEY) throw new HttpError(503, 'Email sending is not set up yet (RESEND_API_KEY is missing in Vercel).');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.RESET_FROM || 'Mian Ledger <onboarding@resend.dev>', to: [to], subject, text }),
  });
  if (!r.ok) {
    let why = ''; try { why = (await r.json()).message || ''; } catch {}
    throw new HttpError(502, 'The email could not be sent' + (why ? ': ' + why : '') + '. Check the Resend setup.');
  }
}
