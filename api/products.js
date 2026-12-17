import { route, query, HttpError, intId, getQuery, needAdmin } from './_lib.js';

function cleanName(v) {
  const name = String(v || '').trim().replace(/\s+/g, ' ');
  if (!name) throw new HttpError(400, 'Enter a product name');
  if (name.length > 80) throw new HttpError(400, 'Name is too long (80 characters max)');
  return name;
}

export default route({
  // Add a product to the catalog.
  POST: async (req, res, body) => {
    needAdmin(req);
    const r = await query(`INSERT INTO products(name) VALUES ($1) RETURNING id, name, created_at`, [cleanName(body.name)]);
    return r.rows[0];
  },

  // Rename a product. History stays attached because it is linked by id.
  PATCH: async (req, res, body) => {
    needAdmin(req);
    const id = intId(body.id, 'product');
    const r = await query(`UPDATE products SET name = $2 WHERE id = $1 RETURNING id, name`, [id, cleanName(body.name)]);
    if (!r.rowCount) throw new HttpError(404, 'Product not found');
    return r.rows[0];
  },

  // Delete only a product that has never been stocked or sold.
  DELETE: async (req) => {
    needAdmin(req);
    const id = intId(getQuery(req).id, 'product');
    const used = await query(`SELECT EXISTS(SELECT 1 FROM batches WHERE product_id = $1) AS b`, [id]);
    if (used.rows[0].b) throw new HttpError(409, 'This product has stock history, so it can only be renamed');
    await query(`DELETE FROM products WHERE id = $1`, [id]);
    return { ok: true };
  },
});
