// Voice entry for Record Sale. POST { audio: base64, mime, today: 'YYYY-MM-DD' }
// Returns rows for the form; nothing is saved until someone presses Record sale(s).
// GET (admin): step-by-step check of the Gemini key and models; ?models=a,b picks which to try.
import { route, needAdmin, getQuery } from './_lib.js';
import { readSales, diagnose } from './_gemini.js';

export default route({
  GET: async (req) => { needAdmin(req); return diagnose(String(getQuery(req).models || '').split(',').map(x => x.trim()).filter(x => /^[\w.-]+$/.test(x))); },
  // admin testing: body.text reads typed text instead of a recording
  POST: async (req, res, body) => readSales(body, { textOnly: req.role === 'admin' && body.text ? body.text : null }),
});
