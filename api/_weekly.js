// Weekly stock report, Friday to Friday, in Pakistan time.
// For each product: stock at the end of last Friday, what came in this week,
// what was sold this week, stock fixes, and what is left now.
// It can be sent on WhatsApp through CallMeBot (free; every number registers
// with the bot once and gets its own key) or shared by hand from the app.
import { query, getSettings, setSetting, HttpError } from './_lib.js';

const PKT = 5 * 3600e3; // Pakistan is UTC+5 all year
const ymd = d => d.toISOString().slice(0, 10);
const nf = n => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const fmt = s => { const d = new Date(s + 'T00:00:00Z'); return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }); };

// The week this report covers: Saturday after last Friday, through today.
// On a Friday, "last Friday" is the one a week ago.
export function weekRange(now = new Date()) {
  const local = new Date(now.getTime() + PKT);           // clock time in Pakistan, read with UTC getters
  const today = ymd(local);
  const dow = local.getUTCDay();                          // 5 = Friday
  const back = ((dow - 5 + 7) % 7) || 7;                  // days back to the previous Friday
  const lastFri = ymd(new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - back)));
  // end of last Friday in Pakistan = Saturday 00:00 PKT = Friday 19:00 UTC
  const cut = new Date(Date.UTC(...lastFri.split('-').map((v, i) => i === 1 ? v - 1 : +v)) + 24 * 3600e3 - PKT);
  return { today, lastFri, cut, isFriday: dow === 5 };
}

export async function buildReport(now = new Date()) {
  const { today, lastFri, cut } = weekRange(now);
  const r = await query(`
    SELECT p.id, p.name,
      COALESCE((SELECT SUM(qty) FROM batches b WHERE b.product_id = p.id AND b.delivered_on <= $1::date), 0)
        - COALESCE((SELECT SUM(qty) FROM sales s WHERE s.product_id = p.id AND s.sold_at < $2), 0) AS opening,
      COALESCE((SELECT SUM(qty) FROM batches b WHERE b.product_id = p.id AND b.delivered_on > $1::date AND NOT b.is_adjust), 0) AS came,
      COALESCE((SELECT SUM(qty) FROM batches b WHERE b.product_id = p.id AND b.delivered_on > $1::date AND b.is_adjust), 0) AS found,
      COALESCE((SELECT SUM(qty) FROM sales s WHERE s.product_id = p.id AND s.sold_at >= $2 AND s.kind = 'sale'), 0) AS sold,
      COALESCE((SELECT SUM(amount) FROM sales s WHERE s.product_id = p.id AND s.sold_at >= $2 AND s.kind = 'sale'), 0) AS amount,
      COALESCE((SELECT SUM(qty) FROM sales s WHERE s.product_id = p.id AND s.sold_at >= $2 AND s.kind = 'adjust'), 0) AS missing,
      COALESCE((SELECT SUM(qty) FROM batches b WHERE b.product_id = p.id), 0)
        - COALESCE((SELECT SUM(qty) FROM sales s WHERE s.product_id = p.id), 0) AS now
    FROM products p ORDER BY p.name`, [lastFri, cut]);
  const rows = r.rows.map(x => ({ id: x.id, name: x.name, opening: +x.opening, came: +x.came, found: +x.found, sold: +x.sold, amount: +x.amount, missing: +x.missing, now: +x.now }))
    .filter(x => x.opening || x.came || x.found || x.sold || x.missing || x.now);

  const lines = [];
  lines.push(`*MIAN — Haftawar stock report*`);
  lines.push(`${fmt(lastFri)} (Jumma) se ${fmt(today)} tak`);
  const minus = rows.filter(x => x.now < 0);
  const low = rows.filter(x => x.now >= 0 && x.sold > 0 && x.now < x.sold);
  if (minus.length || low.length) {
    lines.push('');
    for (const x of minus) lines.push(`⚠️ ${x.name}: stock minus (${nf(x.now)}) — delivery app mein daalni hai`);
    for (const x of low) lines.push(`🔻 ${x.name}: sirf ${nf(x.now)} bacha, is hafte ${nf(x.sold)} bika`);
  }
  lines.push('');
  for (const x of rows) {
    const parts = [`Pichhla Jumma ${nf(x.opening)}`];
    if (x.came) parts.push(`Aaya ${nf(x.came)}`);
    parts.push(`Bika ${nf(x.sold)}`);
    if (x.missing) parts.push(`Kam nikla ${nf(x.missing)}`);
    if (x.found) parts.push(`Zyada nikla ${nf(x.found)}`);
    parts.push(`*Ab ${nf(x.now)}*`);
    lines.push(`▪️ *${x.name}*`);
    lines.push(parts.join(' | '));
  }
  const total = rows.reduce((a, x) => a + x.amount, 0);
  lines.push('');
  lines.push(`Is hafte ki kul sale: Rs ${nf(Math.round(total))}`);
  lines.push(`(Jo sales ${fmt(today)} tak app mein daali gayin)`);
  return { text: lines.join('\n'), rows, lastFri, today };
}

// ---------- WhatsApp through CallMeBot ----------
export const cleanPhone = p => String(p || '').replace(/[^\d+]/g, '').replace(/^00/, '+').replace(/^0(3\d{9})$/, '+92$1');

export async function sendCallMeBot(phone, apikey, text) {
  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apikey)}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(25000) });
    const body = (await r.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const ok = r.ok && !/invalid|error|not allowed|incorrect|wrong/i.test(body);
    return { ok, info: body.slice(0, 160) };
  } catch (e) {
    return { ok: false, info: e.name === 'TimeoutError' ? 'CallMeBot did not answer in time' : 'Could not reach CallMeBot' };
  }
}

export async function sendToAll(text, onlyPhone = null) {
  const s = await getSettings(true);
  const list = (s.weekly_recipients || []).filter(x => !onlyPhone || x.phone === onlyPhone);
  if (!list.length) throw new HttpError(400, 'No WhatsApp numbers added yet (Settings → Weekly WhatsApp report).');
  const results = [];
  for (const [i, x] of list.entries()) {
    if (i) await new Promise(r => setTimeout(r, 3000)); // CallMeBot asks for a gap between messages
    results.push({ name: x.name, phone: x.phone, ...(await sendCallMeBot(x.phone, x.key, text)) });
  }
  return results;
}

// Called by the Friday schedule. Sends once per week only, however often it is called.
export async function weeklyRun(now = new Date()) {
  const { isFriday, today } = weekRange(now);
  if (!isFriday) return { skipped: 'not Friday' };
  const s = await getSettings(true);
  if (s.weekly_last?.week === today) return { skipped: 'already sent this week' };
  if (!(s.weekly_recipients || []).length) return { skipped: 'no numbers' };
  const rep = await buildReport(now);
  const results = await sendToAll(rep.text);
  const sent = results.filter(x => x.ok).length;
  await setSetting('weekly_last', { week: today, at: new Date().toISOString(), sent, results: results.map(x => ({ name: x.name, ok: x.ok, info: x.info })) },
    `Weekly WhatsApp report: sent to ${sent} of ${results.length}`);
  return { sent, of: results.length };
}
