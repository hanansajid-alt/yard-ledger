// Voice entry for Record Sale. POST { audio: base64, mime, today: 'YYYY-MM-DD' }
// Returns rows for the form; nothing is saved until someone presses Record sale(s).
import { route, needAdmin, getQuery } from './_lib.js';
import { readSales, diagnose } from './_gemini.js';

export default route({
  // Admin check that the Gemini key works: which models it can use and how fast a tiny call is.
  GET: async (req) => { needAdmin(req); return diagnose(String(getQuery(req).models || '').split(',').map(x => x.trim()).filter(x => /^[\w.-]+$/.test(x))); },
  POST: async (req, res, body) => readSales(body),
});
