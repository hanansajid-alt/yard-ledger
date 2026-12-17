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
export function route(handlers, { auth = true } = {}) {
  return async (req, res) => {
    try {
      if (auth && !isAuthed(req)) return send(res, 401, { error: 'Not signed in' });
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

// ---------- auth (signed cookie, no database needed) ----------
const COOKIE = 'yl_session';
const DAYS = 30;

function secret() {
  const s = process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD;
  if (!s) throw new HttpError(500, 'ADMIN_PASSWORD is not set');
  return crypto.createHash('sha256').update('yard-ledger:' + s).digest();
}
function sign(v) { return crypto.createHmac('sha256', secret()).update(v).digest('base64url'); }

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function isAuthed(req) {
  const c = cookies(req)[COOKIE];
  if (!c) return false;
  const [exp, sig] = c.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  try {
    const a = Buffer.from(sig), b = Buffer.from(sign(exp));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

function cookieAttrs(req) {
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https') || process.env.VERCEL ? '; Secure' : '';
  return `; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

export function setSession(req, res) {
  const exp = String(Date.now() + DAYS * 864e5);
  res.setHeader('Set-Cookie', `${COOKIE}=${exp}.${sign(exp)}; Max-Age=${DAYS * 86400}${cookieAttrs(req)}`);
}
export function clearSession(req, res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0${cookieAttrs(req)}`);
}

export function checkPassword(given) {
  const real = process.env.ADMIN_PASSWORD;
  if (!real) throw new HttpError(500, 'ADMIN_PASSWORD is not set');
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(real).digest();
  return crypto.timingSafeEqual(a, b);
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
