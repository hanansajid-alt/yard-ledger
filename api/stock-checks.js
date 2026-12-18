// Monthly physical stock checks. Admin and salesman can save a count; it is a record
// only and never changes stock. Admin can delete one within the edit time.
import { route, query, HttpError, intId, getQuery, needAdmin, lockHours, LOCK_SQL, lockedMsg } from './_lib.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v, label) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${label} must be 0 or more`);
  return Math.round(n * 1000) / 1000;
};

export default route({
  GET: async (req) => {
    const r = await query(`SELECT id, as_of, note, by_role, rows, created_at, edit_until FROM stock_checks ORDER BY as_of DESC, id DESC LIMIT 60`);
    // the salesman doesn't see money values
    const rows = req.role === 'admin' ? r.rows : r.rows.map(c => ({ ...c, rows: c.rows.map(({ value, ...x }) => x) }));
    return { checks: rows };
  },

  POST: async (req, res, body) => {
    const asOf = String(body.asOf || '');
    if (!DATE_RE.test(asOf)) throw new HttpError(400, 'Pick the date of the check');
    const items = Array.isArray(body.rows) ? body.rows : [];
    const rows = [];
    for (const it of items) {
      if (it.counted === '' || it.counted === null || it.counted === undefined) continue;   // not counted
      rows.push({
        productId: intId(it.productId, 'product'),
        name: String(it.name || '').slice(0, 80),
        system: Math.round(Number(it.system || 0) * 1000) / 1000,
        counted: num(it.counted, `${it.name || 'Count'}`),
        value: req.role === 'admin' ? Math.round(Number(it.value || 0) * 100) / 100 : null,
      });
    }
    if (!rows.length) throw new HttpError(400, 'Enter at least one counted quantity');
    if (rows.length > 500) throw new HttpError(400, 'Too many rows');
    const note = String(body.note || '').trim().slice(0, 200);
    const r = await query(
      `INSERT INTO stock_checks(as_of, note, by_role, rows, edit_until) VALUES ($1,$2,$3,$4::jsonb, now() + make_interval(hours => $5)) RETURNING id`,
      [asOf, note, req.role, JSON.stringify(rows), await lockHours()]);
    return { id: r.rows[0].id, counted: rows.length };
  },

  DELETE: async (req) => {
    needAdmin(req);
    const id = intId(getQuery(req).id, 'check');
    const r = await query(`DELETE FROM stock_checks WHERE id = $1 AND ${LOCK_SQL}`, [id]);
    if (!r.rowCount) {
      const e = await query(`SELECT 1 FROM stock_checks WHERE id = $1`, [id]);
      throw new HttpError(e.rowCount ? 409 : 404, e.rowCount ? lockedMsg('stock check') : 'Stock check not found');
    }
    return { ok: true };
  },
});
