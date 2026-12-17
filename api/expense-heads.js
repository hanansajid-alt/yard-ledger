import { route, query, HttpError, intId, getQuery } from './_lib.js';

// Expense names, like the product catalog: Rent, Wages, Transport, Electricity...
function cleanName(v) {
  const name = String(v || '').trim().replace(/\s+/g, ' ');
  if (!name) throw new HttpError(400, 'Enter an expense name');
  if (name.length > 60) throw new HttpError(400, 'Name is too long (60 characters max)');
  return name;
}

export default route({
  POST: async (req, res, body) => {
    const r = await query(`INSERT INTO expense_heads(name) VALUES ($1) RETURNING id, name`, [cleanName(body.name)]);
    return r.rows[0];
  },

  PATCH: async (req, res, body) => {
    const id = intId(body.id, 'expense name');
    const r = await query(`UPDATE expense_heads SET name = $2 WHERE id = $1 RETURNING id, name`, [id, cleanName(body.name)]);
    if (!r.rowCount) throw new HttpError(404, 'Expense name not found');
    return r.rows[0];
  },

  // Only a name with no expenses recorded under it can be deleted.
  DELETE: async (req) => {
    const id = intId(getQuery(req).id, 'expense name');
    const used = await query(`SELECT EXISTS(SELECT 1 FROM expenses WHERE head_id = $1) AS u`, [id]);
    if (used.rows[0].u) throw new HttpError(409, 'Expenses are recorded under this name, so it can only be renamed');
    await query(`DELETE FROM expense_heads WHERE id = $1`, [id]);
    return { ok: true };
  },
}, { admin: true });
