// Daily exchange rates for the Quotation Builder.
// Reads the "T.T. Selling (O/w Rem)" column of the HDFC Bank treasury forex PDF,
// keeps the last good copy in Turso so a bad download never breaks the app.
//
//   GET /api/fx            -> rates (refreshes from HDFC when the saved copy is older than FX_MAX_AGE_MIN)
//   GET /api/fx?force=1    -> refresh now (the "Refresh" button)
//   GET /api/fx?debug=1    -> shows what the reader found in the PDF (for checking only)
//
// Env (optional): TURSO_URL, TURSO_TOKEN (same as the archive), FX_MAX_AGE_MIN (default 240),
// FX_MARGIN_PCT (default 0), FX_PDF_URL.

const PDF_URL = process.env.FX_PDF_URL ||
  'https://www.hdfc.bank.in/content/dam/hdfcbankpws/in/en/personal-banking/discover-products/interest-rates/hdfc-bank-treasury-forex-card-rates.pdf';
const MAX_AGE_MS = (parseInt(process.env.FX_MAX_AGE_MIN, 10) || 240) * 60 * 1000;
const MARGIN = parseFloat(process.env.FX_MARGIN_PCT) || 0;
const MAX_JUMP = 0.05;            // a move of more than 5% from the saved rate is held back
const BASE = (process.env.TURSO_URL || '').replace('libsql://', 'https://');
const TOKEN = process.env.TURSO_TOKEN || '';

const CODES = ['AED','AUD','CAD','CHF','CNY','CNH','DKK','EUR','GBP','HKD','JPY','KRW','MYR','NOK','NZD','OMR',
  'SAR','SEK','SGD','THB','USD','ZAR','LKR','TRY','BHD','KWD','QAR','RUB'];

/* ---------- small Turso helper (same style as archive.js) ---------- */
async function run(stmts){
  const r = await fetch(BASE + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: stmts.map(s => ({ type: 'execute', stmt: s })).concat([{ type: 'close' }]) })
  });
  if(!r.ok) throw new Error('db ' + r.status);
  return (await r.json()).results;
}
const txt = v => ({ type: 'text', value: String(v) });
const hasDb = () => !!(BASE && TOKEN);

async function readSaved(){
  if(!hasDb()) return null;
  try{
    await run([{ sql: 'CREATE TABLE IF NOT EXISTS fx_rates (id INTEGER PRIMARY KEY, body TEXT, fetched_at INTEGER)' }]);
    const res = await run([{ sql: 'SELECT body, fetched_at FROM fx_rates WHERE id = 1' }]);
    const rows = res[0].response.result.rows;
    if(!rows.length) return null;
    const out = JSON.parse(rows[0][0].value);
    out.fetchedAt = parseInt(rows[0][1].value, 10);
    return out;
  }catch(e){ return null; }
}
async function writeSaved(obj){
  if(!hasDb()) return;
  try{
    await run([{
      sql: 'INSERT INTO fx_rates (id, body, fetched_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, fetched_at = excluded.fetched_at',
      args: [txt(JSON.stringify({ rates: obj.rates, stamp: obj.stamp })), { type: 'integer', value: String(obj.fetchedAt) }]
    }]);
  }catch(e){ /* saving is best effort */ }
}

/* ---------- reading the PDF ---------- */
async function loadItems(buf){
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, disableFontFace: true, verbosity: 0 }).promise;
  const items = [];
  for(let p = 1; p <= doc.numPages; p++){
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    for(const it of content.items){
      const s = (it.str || '').trim();
      if(!s) continue;
      items.push({ s, x: it.transform[4], y: it.transform[5], w: it.width || 0, page: p });
    }
  }
  return items;
}

function parseStamp(items){
  const all = items.map(i => i.s).join(' ');
  const m = all.match(/(\d{2})-(\d{2})-(\d{4})[ ,]+(\d{1,2}):(\d{2}):(\d{2})\s*([AP]M)?/i);
  return m ? m[0].trim() : '';
}

// finds the horizontal centre of the "T.T. Selling (O/w Rem)" column from the heading text
function findColumn(items){
  const sellers = items.filter(i => /selling/i.test(i.s));
  const near = (a, b) => Math.abs((a.x + a.w / 2) - (b.x + b.w / 2)) < 55;
  const scored = [];
  for(const s of sellers){
    const ctx = items.filter(i => near(i, s) && i.y >= s.y - 4 && i.y <= s.y + 60 && i.page === s.page);
    const text = ctx.map(i => i.s).join(' ');
    let score = 0;
    if(/T\s*\.?\s*T/i.test(text) || /telegraph/i.test(text)) score += 2;
    if(/O\s*\/\s*w|rem/i.test(text)) score += 3;
    if(/bill|cash|card|TC|DD/i.test(text) && score < 3) score -= 1;
    scored.push({ s, score, text });
  }
  scored.sort((a, b) => b.score - a.score);
  if(!scored.length || scored[0].score < 2) return null;
  return { x: scored[0].s.x + scored[0].s.w / 2, y: scored[0].s.y, text: scored[0].text, page: scored[0].s.page };
}

function readRates(items){
  const col = findColumn(items);
  if(!col) return { error: 'Could not find the T.T. Selling (O/w Rem) column in the PDF.' };
  const rates = {};
  const rowAnchors = items.filter(i => CODES.includes(i.s.toUpperCase()) && i.page === col.page);
  for(const a of rowAnchors){
    const code = a.s.toUpperCase();
    const nums = items.filter(i => i.page === a.page && Math.abs(i.y - a.y) < 3 && /^\d{1,4}(\.\d+)?$/.test(i.s) && i.x > a.x);
    let best = null, bestD = 1e9;
    for(const n of nums){
      const d = Math.abs((n.x + n.w / 2) - col.x);
      if(d < bestD){ bestD = d; best = n; }
    }
    if(best && bestD < 32){
      const v = parseFloat(best.s);
      if(v > 0 && !rates[code]) rates[code] = v;
    }
  }
  return { rates, column: col };
}

function plausible(rates){
  const usd = rates.USD;
  if(!usd || usd < 40 || usd > 250) return false;
  const eur = rates.EUR;
  if(eur && (eur < usd * 0.6 || eur > usd * 2)) return false;
  return true;
}

function applyMargin(rates){
  if(!MARGIN) return rates;
  const out = {};
  for(const k in rates) out[k] = +(rates[k] * (1 + MARGIN / 100)).toFixed(4);
  return out;
}

async function fetchFresh(debug){
  const r = await fetch(PDF_URL, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/pdf' } });
  if(!r.ok) throw new Error('HDFC answered ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const items = await loadItems(buf);
  const parsed = readRates(items);
  if(debug) return { debug: true, stamp: parseStamp(items), column: parsed.column || null, rates: parsed.rates || null, error: parsed.error || null, sample: items.slice(0, 60) };
  if(parsed.error) throw new Error(parsed.error);
  return { rates: parsed.rates, stamp: parseStamp(items) };
}

function shape(obj, source, extra){
  return Object.assign({
    status: 'success', source,
    rates: applyMargin(obj.rates), stamp: obj.stamp || '',
    fetchedAt: obj.fetchedAt, margin: MARGIN
  }, extra || {});
}

module.exports = async function handler(req, res){
  res.setHeader('Cache-Control', 'no-store');
  const q = req.query || {};
  try{
    if(q.debug) return res.status(200).json(await fetchFresh(true));

    const saved = await readSaved();
    const now = Date.now();
    const fresh = saved && (now - saved.fetchedAt) < MAX_AGE_MS;
    if(fresh && !q.force) return res.status(200).json(shape(saved, 'saved'));

    try{
      const got = await fetchFresh(false);
      if(!plausible(got.rates)) throw new Error('The rates read from the PDF look wrong.');
      if(saved && saved.rates && saved.rates.USD){
        const jump = Math.abs(got.rates.USD - saved.rates.USD) / saved.rates.USD;
        if(jump > MAX_JUMP && !q.force) throw new Error('USD moved more than ' + (MAX_JUMP * 100) + '% since the last reading.');
      }
      const obj = { rates: got.rates, stamp: got.stamp, fetchedAt: now };
      await writeSaved(obj);
      return res.status(200).json(shape(obj, 'hdfc'));
    }catch(e){
      if(saved) return res.status(200).json(shape(saved, 'saved', { stale: true, warning: e.message }));
      return res.status(200).json({ status: 'error', message: e.message });
    }
  }catch(e){
    return res.status(200).json({ status: 'error', message: e.message });
  }
};