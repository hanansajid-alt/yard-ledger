// Voice entry for Record Sale. POST { audio: base64, mime, today: 'YYYY-MM-DD' }
// Returns rows for the form; nothing is saved until someone presses Record sale(s).
import { route } from './_lib.js';
import { readSales } from './_gemini.js';

export default route({
  POST: async (req, res, body) => readSales(body),
});
