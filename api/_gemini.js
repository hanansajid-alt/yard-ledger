// Voice entry: send a recording of the register to Google Gemini and get back
// sale rows (product, quantity, total amount). Nothing is saved here: the rows
// go back to the Record Sale form, where a person checks them and presses Save.
import { query, HttpError, getSettings } from './_lib.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const geminiReady = () => !!process.env.GEMINI_API_KEY;

// Words people say for a product, one per line: "spoken words = product name".
// The admin can change this list in Settings → Voice entry.
export const DEFAULT_WORDS = `bajri kaali, kaali bajri, sargodha wali bajri = Bajri Sargodha
sakhi sarwar wali bajri = Bajri Sakhi Sarwar
eent awwal, awwal eent, number 1 eent, brick 1 = BRICKS NO#1
eent dom, dom eent, number 2 eent, brick 2 = BRICKS NO#2
DG, GG, TG, maple, askari = Cement Maple/DG/ASKARI
pakistan cement = Cement Pakistan
tea iron, TRN, T iron = T-IRON
garder, gaatar, girder = Gader
sirgi, sirki = Sirkii
chopper, shopping bag = Shopper
chips powder = Powder
baans, bans = Banns
khidki, window = Window/khidki
darwaza, gate, door = Gate/Door`;

// ---------- which model ----------
// Google renames models often, so ask Google which ones this key can use and
// take the newest plain "Flash" model. GEMINI_MODEL in Vercel overrides this.
let models = null, modelsAt = 0;
async function gfetch(path, opts = {}, ms = 20000) {
  try {
    return await fetch(BASE + path, { ...opts, signal: AbortSignal.timeout(ms), headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') throw Object.assign(new HttpError(504, 'Google took too long to answer.'), { retryNext: true, timeout: true });
    throw Object.assign(new HttpError(502, 'Could not reach Google Gemini.'), { retryNext: true });
  }
}
function rank(name) {
  // gemini-3.8-flash → [3.8, 3]; preview / lite rank lower
  const m = name.match(/^gemini-(\d+(?:\.\d+)?)-flash(-lite)?(-preview)?(?:-\d\d-\d{4})?$/);
  if (!m) return null;
  return parseFloat(m[1]) + (m[2] ? 0 : 1000) + (m[3] ? 0 : 500);
}
// Tried first, in this order, when Google offers them. On 28 Dec 2026 the newest
// models (3.5–3.8 Flash) kept timing out or saying "high demand" on the free tier,
// while these two answered in under a second.
const PREFERRED = ['gemini-3-flash-preview', 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite'];
const cooldown = new Map(); // model → time until which it is skipped after failing
let lastGood = null;
export async function modelList() {
  if (process.env.GEMINI_MODEL) return [process.env.GEMINI_MODEL];
  if (!models || Date.now() - modelsAt > 6 * 3600e3) {
    const r = await gfetch('/models?pageSize=1000', {}, 15000);
    if (!r.ok) throw await gError(r);
    const j = await r.json();
    const names = (j.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''));
    const flash = names.filter(n => rank(n) !== null).sort((a, b) => rank(b) - rank(a));
    models = [...PREFERRED.filter(n => names.includes(n)), ...flash.filter(n => !PREFERRED.includes(n))];
    if (!models.length) throw new HttpError(502, 'Google did not offer a Gemini Flash model for this key.');
    modelsAt = Date.now();
  }
  const ok = models.filter(m => !(cooldown.get(m) > Date.now()));
  const list = ok.length ? ok : models;
  return lastGood && list.includes(lastGood) ? [lastGood, ...list.filter(m => m !== lastGood)] : list;
}

async function gError(r) {
  let msg = ''; try { const j = await r.json(); msg = j.error?.message || ''; } catch {}
  if (r.status === 400 && /API key/i.test(msg)) return new HttpError(502, 'Google says the Gemini key is not valid. Check GEMINI_API_KEY in Vercel.');
  if (r.status === 403) return new HttpError(502, 'Google refused the Gemini key (403). Check GEMINI_API_KEY in Vercel.');
  if (r.status === 429) return Object.assign(new HttpError(429, 'Google\'s free limit for voice entry is used up for now. Try again in a minute, or type the rows.'), { retryNext: true });
  if (r.status === 404) return Object.assign(new HttpError(502, 'That Gemini model is not available.'), { retryNext: true });
  if (r.status >= 500) return Object.assign(new HttpError(502, 'Google\'s Gemini service had a problem.'), { retryNext: true });
  return new HttpError(502, 'Gemini error: ' + (msg || r.status));
}

// Call generateContent, moving to the next model if one is busy, missing, slow or over its limit.
// Vercel stops the function after 120 s, so the whole thing stays under about 105 s.
// Thinking is kept low: reading a register needs care, not long reasoning, and it is much faster.
function thinking(model) {
  if (/^gemini-2\.5/.test(model)) return { thinkingBudget: 1024 };
  if (/^gemini-[3-9]/.test(model)) return { thinkingLevel: 'low' };
  return null;
}
async function generate(body, { budget = 105000 } = {}) {
  const t0 = Date.now(), list = await modelList();
  let last;
  for (const [i, m] of list.slice(0, 4).entries()) {
    const left = budget - (Date.now() - t0);
    if (left < 15000) break;
    const wait = i === 0 ? Math.min(left - 3000, 55000) : left - 3000;
    const th = thinking(m);
    let b = th ? { ...body, generationConfig: { ...(body.generationConfig || {}), thinkingConfig: th } } : body;
    let r = await gfetch(`/models/${m}:generateContent`, { method: 'POST', body: JSON.stringify(b) }, wait).catch(e => e);
    if (!(r instanceof Error) && r.status === 400 && th) {
      // this model does not take that thinking setting: ask again without it
      const peek = await r.clone().json().catch(() => ({}));
      if (/think/i.test(peek.error?.message || '')) r = await gfetch(`/models/${m}:generateContent`, { method: 'POST', body: JSON.stringify(body) }, budget - (Date.now() - t0) - 3000).catch(e => e);
    }
    console.log(`gemini ${m}: ${r instanceof Error ? r.message : r.status} in ${Date.now() - t0} ms`);
    if (r instanceof Error) { last = r; if (r.retryNext) { cooldown.set(m, Date.now() + 15 * 60000); continue; } throw r; }
    if (r.ok) { lastGood = m; cooldown.delete(m); return { model: m, json: await r.json(), ms: Date.now() - t0 }; }
    last = await gError(r);
    if (!last.retryNext) throw last;
    cooldown.set(m, Date.now() + 15 * 60000);
  }
  throw last || new HttpError(504, 'Google took too long to answer.');
}

// Step-by-step check for the admin: how long listing the models takes and what each model answers.
export async function diagnose(pick) {
  const out = { keySet: geminiReady(), tries: [] };
  if (!out.keySet) return out;
  let t = Date.now();
  try {
    const r = await gfetch('/models?pageSize=1000', {}, 12000);
    out.list = { status: r.status, ms: Date.now() - t };
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { out.list.error = j.error?.message?.slice(0, 200); return out; }
    const all = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent')).map(m => m.name.replace(/^models\//, ''));
    out.flash = all.filter(n => rank(n) !== null).sort((a, b) => rank(b) - rank(a));
    out.others = all.filter(n => rank(n) === null).slice(0, 40);
  } catch (e) { out.list = { error: e.message, ms: Date.now() - t }; return out; }
  for (const m of (pick && pick.length ? pick : (out.flash || [])).slice(0, 5)) {
    t = Date.now();
    const th = thinking(m);
    const body = { contents: [{ role: 'user', parts: [{ text: 'Reply with the single word: ready' }] }], generationConfig: { maxOutputTokens: 50, ...(th ? { thinkingConfig: th } : {}) } };
    try {
      const r = await gfetch(`/models/${m}:generateContent`, { method: 'POST', body: JSON.stringify(body) }, 20000);
      const j = await r.json().catch(() => ({}));
      out.tries.push({ model: m, status: r.status, ms: Date.now() - t, reply: j.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').slice(0, 40), error: j.error?.message?.slice(0, 200) });
    } catch (e) { out.tries.push({ model: m, error: e.message, ms: Date.now() - t }); }
  }
  return out;
}

export async function testGemini() {
  if (!geminiReady()) throw new HttpError(400, 'GEMINI_API_KEY is not set in Vercel yet.');
  const { model, json, ms } = await generate({ contents: [{ role: 'user', parts: [{ text: 'Reply with the single word: ready' }] }] }, { budget: 45000 });
  const text = json.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
  return { model, reply: text || '', ms, models: await modelList() };
}

// ---------- what Gemini is told ----------
const SYSTEM = `You turn a shopkeeper's sales register, read aloud and written down word for word, into sale rows.
The shop is "Mian", a construction-materials store in Bahawalpur, Pakistan. The speaker reads the day's register line by line, in Urdu / Punjabi / Hindi mixed with English: product, quantity, and the TOTAL amount in rupees for that line. The written-down text may be in Urdu script, Roman Urdu or a mix, with numbers as digits or words, and may have small mistakes in product names.

Rules:
0. Use only what the text says. Never make up a row, and never fill a missing quantity or amount from the examples: leave it null and say so in doubt. Use the product list only to recognise names in the text.
1. One row per sale read, in the order read. Never merge or skip rows. The same product read twice gives two rows.
2. product_id must come from the product list. Use the "also called" words and sound-alike spellings (shatar/gaatar/garder → Gader). If unsure between two products, choose the likelier one and explain in doubt. If it matches nothing, product_id = null and doubt says what was read.
3. qty is in the product's own unit (bags, kg, feet, pieces…) — the recent examples show what is normal. amount is the TOTAL rupees for the row, not the price per unit. If a rate is given instead of a total ("… ke hisaab se", "rate …", "fi bori …"), set amount = qty × rate and say so in doubt.
4. Spoken numbers: sau = 100, hazaar = 1,000, lakh = 100,000, aadha = 0.5, sawa = +¼ (sawa do = 2.25, sawa sau = 125), derh = 1.5, dhai = 2.5, paune = −¼ (paune teen = 2.75). "chhiyasi sau assi" = 8,680, "ikkis sau" = 2,100, "10 ہزار آٹھ سو" = 10,800.
5. If the speaker corrects something ("nahi", "sorry", "galat", "cancel", "ye hata do"), use only the corrected value; drop a row that is cancelled.
6. Only add a rate doubt when amount ÷ qty is more than 25% away from the product's usual rate (the app also checks rates), or when qty and amount look swapped.
7. doubt is null when you are confident. Otherwise one short English sentence.
8. heard: that row's words from the text, written in Roman Urdu (Latin letters), e.g. "cement pakistan, 5 bori, 7,450".
9. date: if the speaker says which date the sales are for, give it as YYYY-MM-DD, else null. The register is always for today or a past day. If only the day is said ("27 ki sale", "sattais tareekh", "27 تاریخ"), use the latest such day that is not after today (this month, or last month if that day has not come yet this month). "aaj ki sale" = today, "kal ki sale" = yesterday, "parson" = 2 days ago. Use today's year unless another is said (December dates said in January are last year).
10. said_total: if the speaker says the day's total, that number, else null.
11. transcript: the whole text written in Roman Urdu (Latin letters), keeping numbers as digits.`;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    transcript: { type: 'STRING' },
    date: { type: 'STRING', nullable: true },
    said_total: { type: 'NUMBER', nullable: true },
    lines: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          heard: { type: 'STRING' },
          product_id: { type: 'INTEGER', nullable: true },
          qty: { type: 'NUMBER', nullable: true },
          amount: { type: 'NUMBER', nullable: true },
          doubt: { type: 'STRING', nullable: true },
        },
        required: ['heard', 'product_id', 'qty', 'amount', 'doubt'],
        propertyOrdering: ['heard', 'product_id', 'qty', 'amount', 'doubt'],
      },
    },
  },
  required: ['transcript', 'date', 'said_total', 'lines'],
  propertyOrdering: ['transcript', 'date', 'said_total', 'lines'],
};

const num = v => Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });

// Product list with each one's usual rate (middle of its last 20 sales, the same
// rule as the rate warning) and its last 3 sales, so the model knows what is normal.
export async function productContext() {
  const [p, st, s] = await Promise.all([
    query(`SELECT id, name FROM products ORDER BY name`),
    query(`WITH r AS (
             SELECT product_id, qty, amount, row_number() OVER (PARTITION BY product_id ORDER BY sold_at DESC, id DESC) AS rn
             FROM sales WHERE qty > 0 AND amount > 0)
           SELECT product_id,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY (amount / qty)::float8) AS usual,
                  count(*) AS n,
                  json_agg(json_build_object('q', qty, 'a', amount) ORDER BY rn) FILTER (WHERE rn <= 3) AS ex
           FROM r WHERE rn <= 20 GROUP BY product_id`),
    getSettings(),
  ]);
  const stats = new Map(st.rows.map(r => [r.product_id, r]));
  const words = (s.voice_words ?? DEFAULT_WORDS).split('\n').map(l => l.split('=')).filter(x => x.length === 2)
    .map(([w, n]) => [w.trim(), n.trim().toLowerCase()]);
  const lines = p.rows.map(pr => {
    const also = words.filter(([, n]) => n === pr.name.toLowerCase()).map(([w]) => w).join(', ');
    const t = stats.get(pr.id);
    const usual = t && +t.n >= 3 ? ` | usual Rs ${num(t.usual)} per unit` : '';
    const ex = t?.ex?.length ? ` | recent: ${t.ex.map(e => `${num(e.q)} → Rs ${num(e.a)}`).join('; ')}` : '';
    return `${pr.id} | ${pr.name}${also ? ` | also called: ${also}` : ''}${usual}${ex}`;
  });
  return { ids: new Set(p.rows.map(r => r.id)), text: lines.join('\n') };
}

const MIME = { 'audio/webm': 'audio/webm', 'audio/ogg': 'audio/ogg', 'audio/mp4': 'audio/m4a', 'audio/x-m4a': 'audio/m4a', 'audio/m4a': 'audio/m4a', 'audio/aac': 'audio/aac', 'audio/mpeg': 'audio/mpeg', 'audio/wav': 'audio/wav' };

// If Gemini gives no date, look for one in the text: "27 دسمبر", "27 december", "27 tareekh", "27 ki sale", "kal ki sale".
const MONTHS = { jan: 1, january: 1, 'جنوری': 1, feb: 2, february: 2, 'فروری': 2, mar: 3, march: 3, 'مارچ': 3, apr: 4, april: 4, 'اپریل': 4, may: 5, 'مئی': 5,
  jun: 6, june: 6, 'جون': 6, jul: 7, july: 7, 'جولائی': 7, aug: 8, august: 8, 'اگست': 8, sep: 9, september: 9, 'ستمبر': 9, oct: 10, october: 10, 'اکتوبر': 10,
  nov: 11, november: 11, 'نومبر': 11, dec: 12, december: 12, 'دسمبر': 12 };
const toDigits = t => t.replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
export function dateFromText(text, today) {
  const t = toDigits(String(text || '')).toLowerCase().slice(0, 400);
  const [Y, M, D] = today.split('-').map(Number);
  const iso = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  const base = Date.UTC(Y, M - 1, D);
  if (/\b(kal|kul)\s+(ki|ke)\s+sale|کل\s+کی\s+سیل/.test(t)) return iso(new Date(base - 864e5));
  if (/\bparson\b|پرسوں/.test(t)) return iso(new Date(base - 2 * 864e5));
  let m = t.match(/(\d{1,2})\s*(?:th|st|nd|rd)?\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|جنوری|فروری|مارچ|اپریل|مئی|جون|جولائی|اگست|ستمبر|اکتوبر|نومبر|دسمبر)/);
  let day, mon;
  if (m) { day = +m[1]; mon = MONTHS[m[2]] || MONTHS[m[2].slice(0, 3)]; }
  else if ((m = t.match(/(\d{1,2})\s*(?:tareekh|tarikh|tareek|tarik|تاریخ|ki sale|ke sale|کی سیل)/))) { day = +m[1]; mon = day <= D ? M : M - 1; }
  let y = Y; if (mon === 0) { mon = 12; y--; }
  if (!day || !mon || day > 31) return null;
  if (Date.UTC(y, mon - 1, day) > base) y--;          // never a future date
  const d = new Date(Date.UTC(y, mon - 1, day));
  return d.getUTCDate() === day ? iso(d) : null;
}

// Step 1: write down what was said with Google's speech-to-text model. It writes
// nothing for silence or noise, so no rows can be invented from a bad recording.
const TRANSCRIBE = ['gemini-3.5-transcribe', 'gemini-transcribe-1'];
async function transcribe(audio, type) {
  let last;
  for (const m of TRANSCRIBE) {
    const t0 = Date.now();
    const r = await gfetch(`/models/${m}:generateContent`, { method: 'POST', body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: type, data: audio } }, { text: 'Transcribe exactly what is said. If nobody speaks, reply with nothing.' }] }],
    }) }, 40000).catch(e => e);
    console.log(`transcribe ${m}: ${r instanceof Error ? r.message : r.status} in ${Date.now() - t0} ms`);
    if (r instanceof Error) { last = r; continue; }
    if (!r.ok) { last = await gError(r); if (last.retryNext || r.status === 400) continue; throw last; }
    const j = await r.json();
    return { model: m, text: (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim() };
  }
  throw last || new HttpError(502, 'Google could not write down the recording.');
}

export async function readSales({ audio, mime, today }, { textOnly = null } = {}) {
  if (!geminiReady()) throw new HttpError(503, 'Voice entry is not set up yet: GEMINI_API_KEY is missing in Vercel.');
  if (!textOnly && (typeof audio !== 'string' || audio.length < 200)) throw new HttpError(400, 'The recording is empty. Hold the phone closer and try again.');
  if (!textOnly && audio.length > 4_000_000) throw new HttpError(413, 'The recording is too long. Record up to about 8 minutes at a time.');
  const type = textOnly ? 'text' : MIME[String(mime || '').split(';')[0].trim().toLowerCase()];
  if (!type) throw new HttpError(400, 'This browser recorded audio in a format Gemini can\'t read.');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(today || '') ? today : new Date().toISOString().slice(0, 10);

  const [heard, ctx] = await Promise.all([textOnly ? { model: 'text', text: String(textOnly).slice(0, 20000) } : transcribe(audio, type), productContext()]);
  if (!heard.text || heard.text.replace(/[\s.,،۔!?-]/g, '').length < 3) {
    return { model: heard.model, lines: [], date: null, saidTotal: null, transcript: '', noSpeech: true };
  }
  const { model, json } = await generate({
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: [{ role: 'user', parts: [
      { text: `Today is ${day}.\n\nProducts (id | name | also called | usual rate | recent sales as qty → total):\n${ctx.text}\n\nThe register as read aloud and written down:\n"""\n${heard.text.slice(0, 20000)}\n"""\n\nMake the sale rows.` },
    ] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMA, maxOutputTokens: 16384 },
  }, { budget: 70000 });

  const cand = json.candidates?.[0];
  const text = cand?.content?.parts?.map(p => p.text || '').join('') || '';
  if (!text) throw new HttpError(502, cand?.finishReason === 'SAFETY' ? 'Gemini would not read this recording.' : 'Gemini sent back nothing.');
  let out; try { out = JSON.parse(text); } catch { throw new HttpError(502, 'Gemini\'s answer was cut off — if the recording was long, record in two parts.'); }

  const pos = v => (typeof v === 'number' && isFinite(v) && v > 0 ? Math.round(v * 1000) / 1000 : null);
  const lines = (Array.isArray(out.lines) ? out.lines : []).slice(0, 50).map(l => {
    const known = Number.isInteger(l.product_id) && ctx.ids.has(l.product_id);
    const doubts = [l.doubt, !known && l.product_id != null ? 'Product not in the list' : null].filter(Boolean);
    return {
      heard: String(l.heard || '').slice(0, 300),
      productId: known ? l.product_id : null,
      qty: pos(l.qty),
      amount: typeof l.amount === 'number' && isFinite(l.amount) && l.amount >= 0 ? Math.round(l.amount * 100) / 100 : null,
      doubt: doubts.join(' · ').slice(0, 300) || null,
    };
  });
  return {
    model: `${heard.model} + ${model}`,
    lines,
    date: (/^\d{4}-\d{2}-\d{2}$/.test(out.date || '') && out.date <= day ? out.date : null) || dateFromText(heard.text, day) || dateFromText(out.transcript, day),
    saidTotal: pos(out.said_total),
    transcript: String(out.transcript || heard.text).slice(0, 8000),
    original: heard.text.slice(0, 8000),
  };
}
