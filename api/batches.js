import { route, query, tx, settleShort, HttpError, intId, posNum, nonNeg, getQuery, needAdmin, LOCK_SQL, lockedMsg, lockHours } from './_lib.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export default route({
  // Log a delivery: one new batch.
  POST: async (req, res, body) => {
    const productId = intId(body.productId, 'product');
    const cost = nonNeg(body.cost, 'Total batch cost');
    const qty = posNum(body.qty, 'Quantity');
    const note = String(body.note || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    let date = body.date;
    if (date && !DATE_RE.test(date)) throw new HttpError(400, 'Bad delivery date');
    if (!date) date = body.today && DATE_RE.test(body.today) ? body.today : new Date().toISOString().slice(0, 10);
    const p = await query(`SELECT 1 FROM products WHERE id = $1`, [productId]);
    if (!p.rowCount) throw new HttpError(404, 'Product not found');
    const hours = await lockHours();
    return tx(async c => {
      await c.query(`SELECT id FROM products WHERE id = $1 FOR UPDATE`, [productId]);
      const r = await c.query(
        `INSERT INTO batches(product_id, total_cost, qty, delivered_on, note, edit_until) VALUES ($1,$2,$3,$4,$5, now() + make_interval(hours => $6)) RETURNING id`,
        [productId, cost, qty, date, note, hours]);
      // Sales saved earlier without stock now take their units from this delivery.
      const settled = await settleShort(c, productId);
      return { id: r.rows[0].id, settled };
    });
  },

  // ADMIN: fix a delivery's total cost or note while it is still within its edit
  // time. Units stay the same, so stock is not affected; margins use the new cost.
  PATCH: async (req, res, body) => {
    needAdmin(req);
    const id = intId(body.id, 'batch');
    const sets = [], vals = [id];
    if (body.cost !== undefined) { vals.push(nonNeg(body.cost, 'Total batch cost')); sets.push(`total_cost = $${vals.length}`); }
    if (body.note !== undefined) { vals.push(String(body.note || '').trim().replace(/\s+/g, ' ').slice(0, 120)); sets.push(`note = $${vals.length}`); }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    const r = await query(`UPDATE batches SET ${sets.join(', ')} WHERE id = $1 AND ${LOCK_SQL} RETURNING id`, vals);
    if (!r.rowCount) {
      const e = await query(`SELECT 1 FROM batches WHERE id = $1`, [id]);
      throw new HttpError(e.rowCount ? 409 : 404, e.rowCount ? lockedMsg('delivery') : 'Batch not found');
    }
    return { ok: true };
  },

  // Delete a batch only if nothing has been sold from it yet.
  DELETE: async (req) => {
    needAdmin(req);
    const id = intId(getQuery(req).id, 'batch');
    const sold = await query(`SELECT EXISTS(SELECT 1 FROM sale_parts WHERE batch_id = $1) AS s`, [id]);
    if (sold.rows[0].s) throw new HttpError(409, 'Sales were recorded from this batch, so it can\'t be deleted');
    const r = await query(`DELETE FROM batches WHERE id = $1 AND ${LOCK_SQL}`, [id]);
    if (!r.rowCount) {
      const e = await query(`SELECT 1 FROM batches WHERE id = $1`, [id]);
      throw new HttpError(e.rowCount ? 409 : 404, e.rowCount ? lockedMsg('delivery') : 'Batch not found');
    }
    return { ok: true };
  },
});
