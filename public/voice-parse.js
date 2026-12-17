// Turns a spoken sentence into sale rows, using the shop's own product list.
// Example: "Cement Pakistan 20 bags 31 thousand, bricks number 2 1000 for 9000"
//   -> [{productId, name, qty: 20, amount: 31000}, {productId, name, qty: 1000, amount: 9000}]
// Nothing is saved: the page only fills the Record Sale rows for the user to check.
(function (root) {
  const ONES = {zero: 0, oh: 0, one: 1, won: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19};
  const TENS = {twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90};
  const SCALE = {hundred: 100, thousand: 1e3, k: 1e3, lakh: 1e5, lac: 1e5, lakhs: 1e5, lacs: 1e5, million: 1e6, crore: 1e7};
  const MONEY = new Set(['rs', 'rupees', 'rupee', 'rupaye', 'pkr', 'for', 'at', 'amount', 'total', 'price', 'paid', 'received', 'worth']);
  const FILLER = new Set(['then', 'next', 'also', 'plus', 'bags', 'bag', 'bori', 'boriyan', 'pieces', 'piece', 'pcs', 'units', 'unit', 'nos', 'feet', 'foot', 'ft', 'kg', 'kilo', 'ton', 'tons',
    'sold', 'sale', 'sell', 'of', 'the', 'a', 'an', 'qty', 'quantity', 'only', 'cash', 'please', 'record', 'add', 'customer']);

  // "#", "no", "no." and "number" all mean the same thing in a product name.
  function words(s) {
    return String(s || '').toLowerCase()
      .replace(/₹/g, ' rs ')
      .replace(/(\d),(?=\d{2,3}\b)/g, '$1')          // 31,000 -> 31000 (also 1,20,000)
      .replace(/(\d)\s*k\b/g, '$1 k')                // 31k -> 31 k
      .replace(/\bno\.?\s*#\s*/g, ' number ')        // "NO#2" -> "number 2"
      .replace(/#/g, ' number ')
      .replace(/\bno\.?\s*(?=\d)/g, 'number ')
      .replace(/\bnumber\b/g, ' number ')
      .replace(/[^a-z0-9.\s]/g, ' ')
      .replace(/(?<![\d])\.|\.(?![\d])/g, ' ')       // keep decimals, drop other dots
      .split(/\s+/).filter(Boolean);
  }

  // Replace runs of number words ("thirty one thousand five hundred") with digits.
  // Words that are also ordinary words ("to", "for", "won", "oh") only count next to other number words.
  function numberise(tokens) {
    const out = [];
    let i = 0;
    const isNumWord = t => t in ONES || t in TENS || t in SCALE || /^\d+(\.\d+)?$/.test(t);
    const weak = new Set(['to', 'too', 'for', 'won', 'oh', 'k']);
    while (i < tokens.length) {
      const t = tokens[i];
      const startsRun = /^\d+(\.\d+)?$/.test(t) || ((t in ONES || t in TENS) && !weak.has(t));
      if (!startsRun) { out.push(t); i++; continue; }
      let total = 0, cur = 0, j = i, used = 0, lastWasDigit = false, lastScale = false;
      while (j < tokens.length) {
        const w = tokens[j];
        if (/^\d+(\.\d+)?$/.test(w)) {
          // a digit starts a number, or continues one only after a big unit: "1 lakh 20 thousand".
          // "two 1000" and "20 1000" are two separate numbers.
          if (used && !(lastScale && parseFloat(w) < 1000)) break;
          cur += parseFloat(w); lastWasDigit = true; lastScale = false; used++; j++; continue;
        } else if (w in TENS) {
          if (used && cur % 100 !== 0 && cur >= 10) break;
          cur += TENS[w]; lastWasDigit = false;
        } else if (w in ONES && !(weak.has(w) && !used)) {
          if (weak.has(w) && !(tokens[j - 1] in TENS)) break; // "twenty for" is 24 only after a tens word
          if (used && cur % 10 !== 0) break;
          cur += ONES[w]; lastWasDigit = false;
        } else if (w in SCALE && used) {
          const sc = SCALE[w];
          if (sc === 100) cur = (cur || 1) * 100;
          else { total += (cur || 1) * sc; cur = 0; }
          lastWasDigit = false; lastScale = sc >= 1000;
          used++; j++; continue;
        } else if (w === 'and' && used && j + 1 < tokens.length && isNumWord(tokens[j + 1]) && !/^\d/.test(tokens[j + 1])) {
          // "one hundred and twenty"
        } else break;
        lastScale = false; used++; j++;
      }
      out.push(String(Math.round((total + cur) * 1000) / 1000));
      i = j;
    }
    return out;
  }

  function lev(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length; if (!m || !n) return m || n;
    let prev = Array.from({length: n + 1}, (_, k) => k);
    for (let x = 1; x <= m; x++) {
      const row = [x];
      for (let y = 1; y <= n; y++) row[y] = Math.min(prev[y] + 1, row[y - 1] + 1, prev[y - 1] + (a[x - 1] === b[y - 1] ? 0 : 1));
      prev = row;
    }
    return prev[n];
  }
  // how alike two words are, 0..1; numbers must match exactly
  function wordSim(a, b) {
    const an = /^\d/.test(a), bn = /^\d/.test(b);
    if (an || bn) return an && bn && parseFloat(a) === parseFloat(b) ? 1 : 0;
    if (a === b) return 1;
    if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return 0.85;
    const d = lev(a, b), L = Math.max(a.length, b.length);
    return L <= 3 ? (d === 0 ? 1 : 0) : Math.max(0, 1 - d / L);
  }

  function prepProducts(products) {
    const prods = products.map(p => {
      const toks = numberise(words(p.name)).filter(t => t !== 'number');
      return {id: p.id, name: p.name, toks, hasNum: toks.some(t => /^\d/.test(t))};
    }).filter(p => p.toks.length);
    // a word is "distinctive" if only one product uses it (maple, askari, multan, window…)
    const freq = new Map();
    for (const p of prods) for (const t of new Set(p.toks)) freq.set(t, (freq.get(t) || 0) + 1);
    for (const p of prods) p.unique = new Set(p.toks.filter(t => freq.get(t) === 1 && !/^\d/.test(t) && t.length >= 3));
    return prods;
  }

  // Try to read a product name starting at token i. Returns {p, len, matched, sim, full} or null.
  function tryProduct(tokens, i, p) {
    const used = new Array(p.toks.length).fill(false);
    let j = i, matched = 0, simSum = 0, end = i, skips = 0, distinctive = false;
    while (j < tokens.length && j < i + p.toks.length + 2) {
      const t = tokens[j];
      if (t === 'number') { j++; continue; }
      if (/^\d/.test(t) && !p.hasNum) break;           // a quantity starts here
      let best = -1, bs = 0;
      p.toks.forEach((pt, k) => { if (!used[k]) { const sc = wordSim(pt, t); if (sc > bs) { bs = sc; best = k; } } });
      const need = t.length <= 3 || p.toks[best]?.length <= 3 ? 1 : 0.7;
      if (best >= 0 && bs >= need) {
        used[best] = true; matched++; simSum += bs; end = j + 1;
        if (p.unique.has(p.toks[best])) distinctive = true;
        if (matched === p.toks.length) break;
      } else {
        if (j === i || /^\d/.test(t) || ++skips > 1) break; // must start on a name word; allow one stray word ("feet")
      }
      j++;
    }
    if (!matched) return null;
    // every number in the name must be said (Sariya 4 vs Sariya 3)
    if (p.toks.some((pt, k) => /^\d/.test(pt) && !used[k])) return null;
    const full = matched === p.toks.length;
    if (!full && !distinctive) return null;              // "bricks" or "bajri" alone is ambiguous
    return {p, len: end - i, matched, sim: simSum / matched, full};
  }

  function matchAt(tokens, i, prods) {
    let best = null;
    for (const p of prods) {
      const m = tryProduct(tokens, i, p);
      if (!m) continue;
      const better = !best
        || m.full !== best.full ? m.full && !best?.full || !best
        : m.matched !== best.matched ? m.matched > best.matched
        : m.sim !== best.sim ? m.sim > best.sim
        : m.p.toks.length < best.p.toks.length;
      if (!best || better) best = m;
    }
    return best;
  }

  function parse(text, products) {
    const prods = prepProducts(products || []);
    const tokens = numberise(words(text));
    const items = [], unknown = [];
    let cur = null, loose = [];
    const flush = () => {
      if (!cur) { if (loose.some(t => !FILLER.has(t) && !MONEY.has(t) && !/^\d/.test(t) && t !== 'and')) unknown.push(loose.join(' ')); loose = []; return; }
      // numbers: one after a money word (rs, for, rupees…) or followed by rupees is the amount
      const nums = [];
      cur.rest.forEach((t, k) => {
        if (!/^\d/.test(t)) return;
        const before = cur.rest[k - 1], after = cur.rest[k + 1];
        nums.push({v: parseFloat(t), money: MONEY.has(before) || after === 'rs' || after === 'rupees' || after === 'rupee'});
      });
      let qty = null, amount = null;
      const m = nums.find(n => n.money);
      if (m) { amount = m.v; const q = nums.find(n => n !== m); if (q) qty = q.v; }
      else { if (nums[0]) qty = nums[0].v; if (nums[1]) amount = nums[1].v; }
      items.push({productId: cur.p.id, name: cur.p.name, qty, amount, heard: cur.heard});
      cur = null;
    };
    for (let i = 0; i < tokens.length;) {
      const m = /^\d/.test(tokens[i]) ? null : matchAt(tokens, i, prods);
      if (m) {
        flush();
        cur = {p: m.p, rest: [], heard: tokens.slice(i, i + m.len).join(' ')};
        i += m.len;
      } else {
        const t = tokens[i];
        const isWord = !/^\d/.test(t) && !FILLER.has(t) && !MONEY.has(t) && t !== 'and' && t !== 'number' && t !== 'then';
        // a new unknown word after this item's numbers starts a new (unrecognised) item
        if (cur && isWord && cur.rest.some(x => /^\d/.test(x))) { flush(); loose = [t]; }
        else (cur ? cur.rest : loose).push(t);
        i++;
      }
    }
    flush();
    return {items, unknown, tokens};
  }

  root.YLVoice = {parse, words, numberise};
  if (typeof module !== 'undefined') module.exports = root.YLVoice;
})(typeof window !== 'undefined' ? window : globalThis);
