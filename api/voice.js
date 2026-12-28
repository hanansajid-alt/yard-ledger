// Voice entry for Record Sale. POST { audio: base64, mime, today: 'YYYY-MM-DD' }
// Returns rows for the form; nothing is saved until someone presses Record sale(s).
import { route, needAdmin, getQuery } from './_lib.js';
import { readSales, diagnose, speak, transcribeWith } from './_gemini.js';

export default route({
  // Admin check that the Gemini key works: which models it can use and how fast a tiny call is.
  GET: async (req) => { needAdmin(req); return diagnose(String(getQuery(req).models || '').split(',').map(x => x.trim()).filter(x => /^[\w.-]+$/.test(x))); },
  POST: async (req, res, body) => {
    if (body.transcribeWith) { needAdmin(req); return transcribeWith(String(body.transcribeWith), body.audio, body.mime); }
    if (body.speak) { needAdmin(req); return speak(String(body.speak).slice(0, 3000)); }
    // admin testing: force one model with body.model
    const only = req.role === 'admin' && /^[\w.-]+$/.test(body.model || '') ? body.model : null;
    return readSales(body, { only });
  },
});
