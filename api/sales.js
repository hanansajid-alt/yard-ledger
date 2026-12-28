import { route, query, tx, HttpError, intId, posNum, nonNeg, getQuery, needAdmin, LOCK_SQL, lockedMsg, lockHours, settleShort } from './_lib.js';

// Record one or more sales in a single transaction.
// body: { soldAt?: ISO string, items: [{ productId, qty, amount, batchId? }] }
// Without batchId a row draws from the oldest active batch first (FIFO),
// spilling into the next one. With batchId it draws only from that batch.
// allowShort (admin only): save even if stock is short. The missing units stay
// unplaced and stock shows minus until a delivery for that product is logged.
export default route({
  POST: async (req, res, body) => {
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) throw new HttpError(400, 'Add at least one product');
    if (items.length > 50) throw new HttpError(400, 'Too many rows at once (50 max)');

    let soldAt = new Date();
    if (body.soldAt) {
      soldAt = new Date(body.soldAt);
      if (isNaN(soldAt)) throw new HttpError(400, 'Bad sale date');
    }

    const rows = items.map((it, i) => ({
      n: i + 1,
      productId: intId(it.productId, 'product'),
      qty: posNum(it.qty, `Row ${i + 1}: quantity`),
      amount: nonNeg(it.amount, `Row ${i + 1}: total amount`),
      batchId: it.batchId ? intId(it.batchId, 'batch') : null,
    }));

    const allowShort = body.allowShort === true && req.role === 'admin';
    const hours = await lockHours();
    const ids = await tx(async (c) => {
      // Lock every product in this sale (in id order, so two sales never wait on
      // each other in a circle). A second sale of the same product waits here until
      // this one is saved, then its stock query sees these units as gone.
      const pids = [...new Set(rows.map(r => r.productId))].sort((a, b) => a - b);
      await c.query(`SELECT id FROM products WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [pids]);
      const out = [];
      for (const row of rows) {
        const b = await c.query(`
          SELECT b.id, b.qty - COALESCE((SELECT SUM(qty) FROM sale_parts WHERE batch_id = b.id), 0) AS rem,
                 p.name
            FROM batches b JOIN products p ON p.id = b.product_id
           WHERE b.product_id = $1 ${row.batchId ? 'AND b.id = $2' : ''}
           ORDER BY b.delivered_on ASC, b.id ASC`,
          row.batchId ? [row.productId, row.batchId] : [row.productId]);

        const avail = b.rows.filter(x => x.rem > 0.0005);
        const total = avail.reduce((s, x) => s + x.rem, 0);
        if (row.batchId && !b.rowCount) throw new HttpError(404, `Row ${row.n}: batch not found for that product`);
        if (total + 0.0005 < row.qty && !(allowShort && !row.batchId)) {
          const name = b.rows[0]?.name || 'this product';
          throw new HttpError(409, `Row ${row.n}: only ${+total.toFixed(3)} of ${name} in stock${row.batchId ? ' in that batch' : ''}`);
        }

        const s = await c.query(
          `INSERT INTO sales(product_id, qty, amount, sold_at, edit_until) VALUES ($1,$2,$3,$4, now() + make_interval(hours => $5)) RETURNING id`,
          [row.productId, row.qty, row.amount, soldAt, hours]);
        const saleId = s.rows[0].id;

        let left = row.qty;
        for (const x of avail) {
          if (left <= 0.0005) break;
          const take = Math.round(Math.min(left, x.rem) * 1000) / 1000;
          if (take <= 0) continue;
          await c.query(`INSERT INTO sale_parts(sale_id, batch_id, qty) VALUES ($1,$2,$3)`, [saleId, x.id, take]);
          left = Math.round((left - take) * 1000) / 1000;
        }
        out.push(saleId);
      }
      return out;
    });
    return { ids };
  },

  // ADMIN: fix a sale's total amount and/or date-time.
  // Quantity and batches stay the same, so stock is not affected;
  // margins and monthly totals simply use the corrected amount.
  PATCH: async (req, res, body) => {
    needAdmin(req);
    const id = intId(body.id, 'sale');
    const sets = [], vals = [id];
    if (body.amount !== undefined) { vals.push(nonNeg(body.amount, 'Amount')); sets.push(`amount = $${vals.length}`); }
    if (body.soldAt) {
      const d = new Date(body.soldAt);
      if (isNaN(d)) throw new HttpError(400, 'Bad sale date');
      vals.push(d); sets.push(`sold_at = $${vals.length}`);
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    const r = await query(`UPDATE sales SET ${sets.join(', ')} WHERE id = $1 AND kind = 'sale' AND ${LOCK_SQL} RETURNING id`, vals);
    if (!r.rowCount) {
      const e = await query(`SELECT 1 FROM sales WHERE id = $1`, [id]);
      throw new HttpError(e.rowCount ? 409 : 404, e.rowCount ? lockedMsg('sale') : 'Sale not found');
    }
    return { ok: true };
  },

  // ADMIN: delete one sale (?id=5) or several (?ids=5,6,7, e.g. a whole day).
  // Their units go back into the batches they came from, so stock,
  // margins, khaata and monthly totals all stay correct.
  DELETE: async (req) => {
    needAdmin(req);
    const q = getQuery(req);
    const ids = String(q.ids || q.id || '').split(',').filter(Boolean).map(v => intId(v, 'sale'));
    if (!ids.length) throw new HttpError(400, 'No sale given');
    if (ids.length > 500) throw new HttpError(400, 'Too many sales at once (500 max)');
    return tx(async c => {
      const found = await c.query(`SELECT id, ${LOCK_SQL} AS open FROM sales WHERE id = ANY($1::int[]) AND kind = 'sale' FOR UPDATE`, [ids]);
      if (!found.rowCount) throw new HttpError(404, 'Sale not found');
      const locked = found.rows.filter(r => !r.open).length;
      if (locked) throw new HttpError(409, locked === 1 && ids.length === 1 ? lockedMsg('sale')
        : `${locked} of these sales ${locked === 1 ? 'is' : 'are'} past the edit time and locked. Nothing was deleted.`);
      const pids = await c.query(`SELECT DISTINCT product_id FROM sales WHERE id = ANY($1::int[])`, [ids]);
      const r = await c.query(`DELETE FROM sales WHERE id = ANY($1::int[]) AND kind = 'sale'`, [ids]);
      // Units that came back may cover sales saved without stock.
      for (const p of pids.rows) await settleShort(c, p.product_id);
      return { ok: true, deleted: r.rowCount };
    });
  },
});
