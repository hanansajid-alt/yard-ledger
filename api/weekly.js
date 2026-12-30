// Weekly stock report.
// GET  (admin, signed in)        → { text, rows } this week's report, to read or share by hand
// GET  (Vercel's Friday schedule) → sends it on WhatsApp to the saved numbers, once per week
// POST (admin) { action: 'test', phone? } → send this week's report now (to all, or one number)
import { route, needAdmin, setSetting, getSettings } from './_lib.js';
import { buildReport, weeklyRun, sendToAll } from './_weekly.js';

const fromSchedule = req => {
  const secret = process.env.CRON_SECRET;
  if (secret) return req.headers.authorization === `Bearer ${secret}`;
  return /vercel-cron/i.test(req.headers['user-agent'] || '');
};

export default route({
  GET: async (req) => {
    if (req.role === 'admin') {
      const rep = await buildReport();
      const s = await getSettings(true);
      return { text: rep.text, rows: rep.rows, last: s.weekly_last || null };
    }
    if (fromSchedule(req)) return weeklyRun();
    needAdmin(req);
  },
  POST: async (req, res, body) => {
    needAdmin(req);
    const rep = await buildReport();
    const results = await sendToAll(rep.text, body.phone || null);
    const sent = results.filter(x => x.ok).length;
    await setSetting('weekly_test', { at: new Date().toISOString(), results }, `Weekly WhatsApp report: test sent to ${sent} of ${results.length}`);
    return { results };
  },
}, { auth: false });
