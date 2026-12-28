import { route, query, lockHours, getSettings, totpRec } from './_lib.js';

// Everything the app needs in one call. The browser works out remaining stock,
// margins and the khaata from these rows.
export default route({
  GET: async (req) => {
    const admin = req.role === 'admin';
    const [products, batches, sales, heads, expenses] = await Promise.all([
      query(`SELECT id, name, created_at FROM products ORDER BY lower(name)`),
      query(`
        SELECT b.id, b.product_id, b.total_cost, b.qty, b.delivered_on, b.note, b.is_adjust, b.created_at, b.edit_until,
               COALESCE(u.used, 0) AS used, u.last_sale
          FROM batches b
          LEFT JOIN (
            SELECT sp.batch_id, SUM(sp.qty) AS used, MAX(s.sold_at) AS last_sale
              FROM sale_parts sp JOIN sales s ON s.id = sp.sale_id
             GROUP BY sp.batch_id
          ) u ON u.batch_id = b.id
         ORDER BY b.delivered_on DESC, b.id DESC`),
      query(`
        SELECT s.id, s.product_id, s.qty, s.amount, s.sold_at, s.kind, s.note, s.pending, s.created_at, s.edit_until,
               COALESCE(json_agg(json_build_object('b', sp.batch_id, 'q', sp.qty) ORDER BY sp.batch_id)
                        FILTER (WHERE sp.batch_id IS NOT NULL), '[]') AS parts
          FROM sales s LEFT JOIN sale_parts sp ON sp.sale_id = s.id
         GROUP BY s.id
         ORDER BY s.sold_at DESC, s.id DESC`),
      admin ? query(`SELECT id, name, created_at FROM expense_heads ORDER BY lower(name)`) : { rows: [] },
      admin ? query(`SELECT id, head_id, spent_on, amount, note, created_at, edit_until FROM expenses ORDER BY spent_on DESC, id DESC`) : { rows: [] },
    ]);
    return { now: new Date().toISOString(), lockHours: await lockHours(), twoStep: admin ? !!totpRec(await getSettings()) : undefined, role: req.role, products: products.rows, batches: batches.rows, sales: sales.rows, expenseHeads: heads.rows, expenses: expenses.rows };
  },
});
