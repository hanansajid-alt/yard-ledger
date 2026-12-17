import { route, query, HttpError, intId, nonNeg, getQuery, LOCK_SQL, lockedMsg, lockHours } from './_lib.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Money spent that is not a stock delivery: rent, wages, transport, bills...
// Each expense is recorded against an expense name (see expense-heads.js).
export default route({
  POST: async (req, res, body) => {
    const headId = intId(body.headId, 'expense name');
    const amount = nonNeg(body.amount, 'Amount');
    if (!(amount > 0)) throw new HttpError(400, 'Amount must be more than 0');
    const note = String(body.note || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    let date = body.date;
    if (date && !DATE_RE.test(date)) throw new HttpError(400, 'Bad date');
    if (!date) date = body.today && DATE_RE.test(body.today) ? body.today : new Date().toISOString().slice(0, 10);
    const h = await query(`SELECT 1 FROM expense_heads WHERE id = $1`, [headId]);
    if (!h.rowCount) throw new HttpError(404, 'Expense name not found');
    const r = await query(`INSERT INTO expenses(head_id, spent_on, amount, note, edit_until) VALUES ($1,$2,$3,$4, now() + make_interval(hours => $5)) RETURNING id`, [headId, date, amount, note, await lockHours()]);
    return { id: r.rows[0].id };
  },

  DELETE: async (req) => {
    const id = intId(getQuery(req).id, 'expense');
    const r = await query(`DELETE FROM expenses WHERE id = $1 AND ${LOCK_SQL}`, [id]);
    if (!r.rowCount) {
      const e = await query(`SELECT 1 FROM expenses WHERE id = $1`, [id]);
      throw new HttpError(e.rowCount ? 409 : 404, e.rowCount ? lockedMsg('expense') : 'Expense not found');
    }
    return { ok: true };
  },
}, { admin: true });
