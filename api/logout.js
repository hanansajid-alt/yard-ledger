import { route, clearSession } from './_lib.js';

export default route({
  POST: async (req, res) => { clearSession(req, res); return { ok: true }; },
}, { auth: false });
