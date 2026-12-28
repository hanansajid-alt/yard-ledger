// ADMIN: fix stock after counting the shop.
// POST { productId, counted, date: 'YYYY-MM-DD', reason }
//   counted < app stock → a "stock fix" row (kind 'adjust') takes the missing units out
//   of the batches, oldest first, with no money received: their cost shows as a loss.
//   counted > app stock → a batch marked is_adjust adds the extra units at the
//   product's latest purchase price.
// DELETE ?id=…&type=short|extra → undo a fix (any time), e.g. when the missing bags
//   turn out to be a credit sale that is then entered on its real date.
// Every fix and undo is written to the settings log.
import { route, query, tx, settleShort, HttpError, intId, nonNeg, getQuery, needAdmin } from './_lib.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const r3 = n => Math.round(n * 1000) / 1000;
const log = (c, what) => c.query(`INSERT INTO settings_log(what) VALUES ($1)`, [what]);

export default route({
  POST: async (req, res, body) => {
    const productId = intId(body.productId, 'product');
    const counted = nonNeg(body.counted, 'Counted quantity');
    const date = DATE_RE.test(body.date || '') ? body.date : new Date().toISOString().slice(0, 10);
    const reason = String(body.reason || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    const pending = body.pending === true;
    return tx(async c => {
      const p = await c.query(`SELECT name FROM products WHERE id = $1 FOR UPDATE`, [productId]);
      if (!p.rowCount) throw new HttpError(404, 'Product not found');
      const name = p.rows[0].name;
      const st = await c.query(`SELECT COALESCE((SELECT SUM(qty) FROM batches WHERE product_id = $1), 0)
                                     - COALESCE((SELECT SUM(qty) FROM sales WHERE product_id = $1), 0) AS stock`, [productId]);
      const before = r3(Number(st.rows[0].stock));
      const diff = r3(counted - before);
      if (Math.abs(diff) < 0.0005) throw new HttpError(400, `${name}: the app already shows ${before}. Nothing to fix.`);
      // noon in Pakistan on that date, so it sorts after the day's deliveries
      const at = new Date(date + 'T07:00:00.000Z');
      const note = `Stock count ${counted} (app showed ${before})${reason ? ' · ' + reason : ''}`;
      if (diff < 0) {
        const s = await c.query(`INSERT INTO sales(product_id, qty, amount, sold_at, kind, note, pending, edit_until) VALUES ($1,$2,0,$3,'adjust',$4,$5, now()) RETURNING id`,
          [productId, -diff, at, note, pending]);
        await settleShort(c, productId);
        await log(c, `Stock fix: ${name} ${diff} on ${date} (counted ${counted}, app showed ${before})${pending ? ' · under check, not in profit' : ''}${reason ? ' · ' + reason : ''}`);
        return { id: s.rows[0].id, type: 'short', diff, before };
      }
      const last = await c.query(`SELECT total_cost / qty AS unit FROM batches WHERE product_id = $1 AND NOT is_adjust AND qty > 0 ORDER BY delivered_on DESC, id DESC LIMIT 1`, [productId]);
      const unit = last.rowCount ? Number(last.rows[0].unit) : 0;
      const b = await c.query(`INSERT INTO batches(product_id, total_cost, qty, delivered_on, note, is_adjust, edit_until) VALUES ($1,$2,$3,$4,$5,true, now()) RETURNING id`,
        [productId, Math.round(unit * diff * 100) / 100, diff, date, note]);
      await settleShort(c, productId);
      await log(c, `Stock fix: ${name} +${diff} on ${date} (counted ${counted}, app showed ${before})${reason ? ' · ' + reason : ''}`);
      return { id: b.rows[0].id, type: 'extra', diff, before };
    });
  },

  // Switch a shortage between "under check" (not taken off profit) and "count as loss".
  PATCH: async (req, res, body) => {
    const id = intId(body.id, 'stock fix');
    const pending = body.pending === true;
    return tx(async c => {
      const r = await c.query(`UPDATE sales SET pending = $2 WHERE id = $1 AND kind = 'adjust' RETURNING qty, (SELECT name FROM products WHERE id = product_id) AS name`, [id, pending]);
      if (!r.rowCount) throw new HttpError(404, 'Stock fix not found');
      await log(c, `Stock fix ${r.rows[0].name} −${Number(r.rows[0].qty)}: ${pending ? 'under check (not in profit)' : 'counted as loss'}`);
      return { ok: true };
    });
  },

  DELETE: async (req) => {
    const q = getQuery(req);
    const id = intId(q.id, 'stock fix');
    return tx(async c => {
      if (q.type === 'extra') {
        const b = await c.query(`SELECT b.product_id, b.qty, p.name FROM batches b JOIN products p ON p.id = b.product_id WHERE b.id = $1 AND b.is_adjust FOR UPDATE`, [id]);
        if (!b.rowCount) throw new HttpError(404, 'Stock fix not found');
        const used = await c.query(`SELECT EXISTS(SELECT 1 FROM sale_parts WHERE batch_id = $1) AS u`, [id]);
        if (used.rows[0].u) throw new HttpError(409, 'Some of these units were sold already, so this fix can\'t be undone. Count again and add a new fix instead.');
        await c.query(`DELETE FROM batches WHERE id = $1`, [id]);
        await log(c, `Stock fix undone: ${b.rows[0].name} +${Number(b.rows[0].qty)}`);
        return { ok: true };
      }
      const s = await c.query(`SELECT s.product_id, s.qty, p.name FROM sales s JOIN products p ON p.id = s.product_id WHERE s.id = $1 AND s.kind = 'adjust' FOR UPDATE`, [id]);
      if (!s.rowCount) throw new HttpError(404, 'Stock fix not found');
      await c.query(`DELETE FROM sales WHERE id = $1`, [id]);
      await settleShort(c, s.rows[0].product_id);
      await log(c, `Stock fix undone: ${s.rows[0].name} −${Number(s.rows[0].qty)}`);
      return { ok: true };
    });
  },
}, { admin: true });
