// ONE-TIME IMPORT from the old Yard Ledger site (construction-ledger-v4).
// Admin only. POST { dryRun: true } checks everything and changes nothing.
// POST { dryRun: false } imports — only allowed while the new database has
// no batches and no sales, so it can never run twice or mix data.
import { route, query, tx, HttpError } from './_lib.js';

const OLD = process.env.OLD_SITE_URL || 'https://construction-ledger-v4.vercel.app';
const r3 = n => Math.round(n * 1000) / 1000;
const r2 = n => Math.round(n * 100) / 100;
const num = v => (v === null || v === undefined || v === '' ? 0 : Number(v));
const cleanName = s => String(s || '').trim().replace(/\s+/g, ' ');
// Old site stores a delivery date as midnight Pakistan time → take the date in Asia/Karachi.
const pkDate = iso => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date(iso));

async function getJson(path) {
  const r = await fetch(OLD + path, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new HttpError(502, `Old site answered ${r.status} for ${path}`);
  return r.json();
}

// Read every page of one sales-log query (filter = extra query string).
async function allPages(filter) {
  const first = await getJson(`/api/sales-log?page=1&limit=200${filter}`);
  const limit = first.limit || 200, total = first.total || 0;
  const pages = Math.ceil(total / limit);
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => getJson(`/api/sales-log?page=${i + 2}&limit=${limit}${filter}`)));
  return { total, rows: [first, ...rest].flatMap(x => x.rows || []) };
}

// Run fns a few at a time so the old site isn't flooded.
async function inGroups(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
}

async function fetchOld() {
  const [p, s] = await Promise.all([getJson('/api/products'), getJson('/api/stock')]);
  const products = p.products || [], batches = s.batches || [];
  const byId = new Map();
  const add = rows => { for (const r of rows) if (r && r.id && !byId.has(r.id)) byId.set(r.id, r); };

  // The old site pages with an unstable order (many sales share one timestamp),
  // so one pass can skip rows. Combine several views until every sale is found.
  const all = await allPages('');
  add(all.rows);
  const total = all.total;
  const passes = ['full list'];
  if (byId.size < total) {
    const productIds = [...new Set([...products.map(x => x.id), ...batches.map(b => b.product_id)])];
    const per = await inGroups(productIds, 6, id => allPages(`&product_id=${encodeURIComponent(id)}`));
    // only trust the filter if it really filtered
    for (const r of per) if (r.total < total) add(r.rows);
    passes.push('per product');
  }
  if (byId.size < total) {
    const per = await inGroups(batches, 8, b => allPages(`&batch_id=${encodeURIComponent(b.id)}`));
    for (const r of per) if (r.total < total) add(r.rows);
    passes.push('per batch');
  }
  const productIds = [...new Set([...products.map(x => x.id), ...batches.map(b => b.product_id)])];
  for (let i = 0; byId.size < total && i < 6; i++) {
    if (i % 2) {
      const per = await inGroups(productIds, 6, id => allPages(`&product_id=${encodeURIComponent(id)}`));
      for (const r of per) if (r.total < total) add(r.rows);
      passes.push('per product again');
    } else { add((await allPages('')).rows); passes.push('full list again'); }
  }
  return { products, batches, sales: [...byId.values()], salesTotal: total, passes };
}

// Turn the old data into rows for the new tables and check it adds up.
function build(old) {
  const problems = [];

  // products: map old uuid -> new id (by first appearance), merge names that differ only by spaces/case
  const products = [], pid = new Map(), byName = new Map();
  const addProduct = (oldId, name, created) => {
    if (pid.has(oldId)) return pid.get(oldId);
    const n = cleanName(name) || 'Unnamed product', key = n.toLowerCase();
    let id = byName.get(key);
    if (!id) { id = products.length + 1; products.push({ id, name: n, created_at: created || null }); byName.set(key, id); }
    pid.set(oldId, id);
    return id;
  };
  for (const p of old.products) addProduct(p.id, p.name, p.created_at);

  // batches: keep the old batch numbers
  const batches = old.batches.map(b => ({
    id: Number(b.batch_no),
    product_id: addProduct(b.product_id, b.product_name),
    total_cost: r2(num(b.total_cost)),
    qty: r3(num(b.quantity_bought)),
    delivered_on: pkDate(b.created_at),
    created_at: b.created_at,
    old_remaining: r3(num(b.quantity_remaining)),
  }));
  const bmap = new Map(batches.map(b => [b.id, { ...b, left: b.qty, avg: b.qty ? b.total_cost / b.qty : 0 }]));
  if (bmap.size !== batches.length) problems.push('Some batch numbers appear twice in the old data');

  // sales: oldest first, rebuild which batch each unit came from
  const sorted = [...old.sales].sort((a, b) => a.created_at.localeCompare(b.created_at) || String(a.id).localeCompare(String(b.id)));
  const sales = [], parts = [];
  let solved = 0, fifo = 0, cogsOff = 0;
  sorted.forEach((s, i) => {
    const id = i + 1;
    const qty = r3(num(s.quantity_sold)), cogs = num(s.cost_of_goods_sold);
    const nums = [...String(s.batches_used || '').matchAll(/#(\d+)/g)].map(m => Number(m[1]));
    const bs = nums.map(n => bmap.get(n)).filter(Boolean)
      .sort((a, b) => a.delivered_on.localeCompare(b.delivered_on) || a.id - b.id);
    if (!bs.length) { problems.push(`Sale on ${s.created_at} (${s.product_name}) has no known batch: "${s.batches_used}"`); return; }
    if (bs.length !== nums.length) problems.push(`Sale on ${s.created_at} lists an unknown batch: "${s.batches_used}"`);

    let alloc = null;
    if (bs.length === 1) alloc = [[bs[0], qty]];
    else {
      // FIFO fill across the listed batches
      let left = qty; const f = [];
      bs.forEach((b, k) => {
        const take = k === bs.length - 1 ? left : r3(Math.min(left, Math.max(0, b.left)));
        if (take > 0) { f.push([b, take]); left = r3(left - take); }
      });
      const fCogs = f.reduce((a, [b, q]) => a + q * b.avg, 0);
      if (Math.abs(fCogs - cogs) <= Math.max(1, cogs * 0.0005)) { alloc = f; fifo++; }
      else if (bs.length === 2 && Math.abs(bs[0].avg - bs[1].avg) > 1e-9) {
        // two batches: solve q1*avg1 + q2*avg2 = cogs, q1 + q2 = qty
        let q1 = (cogs - qty * bs[1].avg) / (bs[0].avg - bs[1].avg);
        if (Math.abs(q1 - Math.round(q1)) < 0.05) q1 = Math.round(q1);
        q1 = r3(q1);
        if (q1 > 0 && q1 < qty) { alloc = [[bs[0], q1], [bs[1], r3(qty - q1)]]; solved++; }
      }
      if (!alloc) { alloc = f; cogsOff++; }
    }
    sales.push({ id, product_id: addProduct(s.product_id, s.product_name), qty, amount: r2(num(s.total_amount_received)), sold_at: s.created_at });
    for (const [b, q] of alloc) {
      if (q <= 0) continue;
      b.left = r3(b.left - q);
      const prev = parts.find(p => p.sale_id === id && p.batch_id === b.id);
      if (prev) prev.qty = r3(prev.qty + q); else parts.push({ sale_id: id, batch_id: b.id, qty: q });
    }
  });

  // final check: remaining stock per batch must match the old site
  const mismatches = [];
  for (const b of bmap.values()) {
    if (Math.abs(b.left - b.old_remaining) > 0.0005) mismatches.push({ batch: b.id, old_remaining: b.old_remaining, new_remaining: b.left });
    if (b.left < -0.0005) problems.push(`Batch #${b.id} would go below zero`);
  }

  const sum = (a, k) => r2(a.reduce((s, x) => s + x[k], 0));
  return {
    products, batches, sales, parts,
    report: {
      products: products.length, batches: batches.length,
      sales: sales.length, salesOnOldSite: old.salesTotal,
      firstSale: sorted[0]?.created_at || null, lastSale: sorted[sorted.length - 1]?.created_at || null,
      totalSalesAmount: sum(sales, 'amount'), totalStockCost: sum(batches, 'total_cost'),
      multiBatchSales: { matchedFifo: fifo, solvedFromCost: solved, approximate: cogsOff },
      stockMismatches: mismatches, problems,
      fetchedWith: old.passes,
      ok: !problems.length && !mismatches.length && sales.length === old.salesTotal,
    },
  };
}

export default route({
  POST: async (req, res, body) => {
    const old = await fetchOld();
    const data = build(old);

    const existing = await query(`SELECT (SELECT COUNT(*) FROM batches) AS b, (SELECT COUNT(*) FROM sales) AS s, (SELECT COUNT(*) FROM products) AS p`);
    const ex = existing.rows[0];
    const empty = Number(ex.b) === 0 && Number(ex.s) === 0;
    data.report.newDatabase = { batches: Number(ex.b), sales: Number(ex.s), products: Number(ex.p), empty };

    if (body.dryRun !== false) return { dryRun: true, report: data.report };
    if (!empty) throw new HttpError(409, 'The new database already has batches or sales, so the import was not run (it only runs once, into an empty ledger).');
    if (!data.report.ok) throw new HttpError(409, 'The check did not fully match the old site, so the import was not run.');

    await tx(async c => {
      // products: reuse any product already added in the new app with the same name
      const have = await c.query(`SELECT id, lower(name) AS k FROM products`);
      const byKey = new Map(have.rows.map(r => [r.k, r.id]));
      const pmap = new Map();
      for (const p of data.products) {
        let id = byKey.get(p.name.toLowerCase());
        if (!id) {
          const r = await c.query(`INSERT INTO products(name, created_at) VALUES ($1, COALESCE($2::timestamptz, now())) RETURNING id`, [p.name, p.created_at]);
          id = r.rows[0].id;
        }
        pmap.set(p.id, id);
      }
      const B = data.batches;
      await c.query(`INSERT INTO batches(id, product_id, total_cost, qty, delivered_on, created_at)
        SELECT * FROM unnest($1::int[], $2::int[], $3::numeric[], $4::numeric[], $5::date[], $6::timestamptz[])`,
        [B.map(b => b.id), B.map(b => pmap.get(b.product_id)), B.map(b => b.total_cost), B.map(b => b.qty), B.map(b => b.delivered_on), B.map(b => b.created_at)]);
      const S = data.sales;
      await c.query(`INSERT INTO sales(id, product_id, qty, amount, sold_at, created_at)
        SELECT a, b, c, d, e, e FROM unnest($1::int[], $2::int[], $3::numeric[], $4::numeric[], $5::timestamptz[]) AS t(a, b, c, d, e)`,
        [S.map(s => s.id), S.map(s => pmap.get(s.product_id)), S.map(s => s.qty), S.map(s => s.amount), S.map(s => s.sold_at)]);
      const P = data.parts;
      await c.query(`INSERT INTO sale_parts(sale_id, batch_id, qty) SELECT * FROM unnest($1::int[], $2::int[], $3::numeric[])`,
        [P.map(p => p.sale_id), P.map(p => p.batch_id), P.map(p => p.qty)]);
      // new batches and sales continue numbering after the imported ones
      await c.query(`SELECT setval(pg_get_serial_sequence('batches','id'), GREATEST((SELECT MAX(id) FROM batches), 1))`);
      await c.query(`SELECT setval(pg_get_serial_sequence('sales','id'), GREATEST((SELECT MAX(id) FROM sales), 1))`);
      await c.query(`SELECT setval(pg_get_serial_sequence('products','id'), GREATEST((SELECT MAX(id) FROM products), 1))`);
    });
    return { imported: true, report: data.report };
  },
}, { admin: true });
