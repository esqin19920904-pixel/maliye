// JOLLY Qaimə Aktları v6 (Pro) — Cloudflare Pages (_worker.js) + D1 (binding: DB) + Workers AI (binding: AI)
// Pul məbləğləri qəpiklə (integer) saxlanılır: 6.50 AZN = 650

const J = (d, s = 200) =>
  new Response(JSON.stringify(d), {
    status: s,
    headers: { 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store' },
  });

// Bir qaimənin düzəliş fərqi (qəpiklə, SQL)
const DIFF = `(SELECT COALESCE(SUM(CASE l.type
  WHEN 'artiq' THEN ROUND(l.qty*l.price)
  WHEN 'eskik' THEN -ROUND(l.qty*l.price)
  WHEN 'baha'  THEN -ROUND(l.qty*(l.price-l.should))
  WHEN 'ucuz'  THEN ROUND(l.qty*(l.should-l.price))
  ELSE 0 END),0) FROM lines l WHERE l.invoice_id = i.id AND l.deleted_at IS NULL)`;

let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_id INTEGER NOT NULL, number TEXT DEFAULT '', date TEXT DEFAULT '', old_total INTEGER DEFAULT 0, status TEXT DEFAULT 'acik', note TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS lines (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, qty REAL DEFAULT 0, price INTEGER DEFAULT 0, should INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS invoice_photos (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, caption TEXT DEFAULT '', data_url TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS settlements (id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_id INTEGER NOT NULL, kind TEXT NOT NULL, date TEXT DEFAULT '', amount INTEGER DEFAULT 0, dir TEXT DEFAULT 'biz', note TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_set_sup ON settlements(supplier_id)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_inv_sup ON invoices(supplier_id)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_inv_date ON invoices(date)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_line_inv ON lines(invoice_id)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_photo_inv ON invoice_photos(invoice_id)`),
  ]);
  // Köhnə (v1-v3) bazada phone sütunu yoxdur — əlavə et
  const cols = await db.prepare('PRAGMA table_info(suppliers)').all();
  if (!cols.results.some((c) => c.name === 'phone')) {
    await db.prepare(`ALTER TABLE suppliers ADD COLUMN phone TEXT DEFAULT ''`).run();
  }
  // v5: heç nə silinmir — deleted_at (arxiv)
  for (const t of ['suppliers', 'invoices', 'lines', 'invoice_photos']) {
    const c = await db.prepare(`PRAGMA table_info(${t})`).all();
    if (!c.results.some((x) => x.name === 'deleted_at')) await db.prepare(`ALTER TABLE ${t} ADD COLUMN deleted_at TEXT`).run();
  }
  ready = true;
}

const clean = (s) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
const TYPES = ['artiq', 'eskik', 'baha', 'ucuz'];
const STATUS = ['acik', 'gonderildi', 'bagli'];
const IMG_MAX = 1500000; // data URL uzunluğu (simvol)
const MAX_PHOTOS = 12;

// Azərbaycan hərflərini sadələşdir (axtarış üçün)
const fold = (s) =>
  String(s || '').toLowerCase().replace(/̇/g, '')
    .replace(/ə/g, 'e').replace(/ı/g, 'i').replace(/ö/g, 'o').replace(/ü/g, 'u')
    .replace(/ç/g, 'c').replace(/ş/g, 's').replace(/ğ/g, 'g');
const amtC = (t, q, p, sh) => {
  q = Number(q) || 0;
  if (t === 'artiq') return Math.round(q * p);
  if (t === 'eskik') return -Math.round(q * p);
  if (t === 'baha') return -Math.round(q * (p - sh));
  return Math.round(q * (sh - p));
};
const az = (c) => Math.round(c) / 100; // qəpik -> AZN (rəqəm)
const f2 = (n) => Number(n).toFixed(2);
// Hesablaşma: sverka = razılaşdırılmış qalıq (dir: 'biz' = biz borcluyuq, 'onlar' = firma borcludur),
// odenis = ödəniş (dir: 'biz' = biz ödədik, 'onlar' = firma ödədi). balance > 0: biz firmaya borcluyuq.
const KINDS = ['sverka', 'odenis'];
const DIRS = ['biz', 'onlar'];
function calcBalance(rows) {
  const sorted = [...rows].sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id - b.id);
  let base = null;
  for (const r of sorted) if (r.kind === 'sverka') base = r;
  let bal = base ? (base.dir === 'biz' ? base.amount : -base.amount) : 0;
  for (const r of sorted) {
    if (r.kind !== 'odenis') continue;
    if (base && (String(r.date).localeCompare(String(base.date)) < 0 || (r.date === base.date && r.id < base.id))) continue;
    bal += r.dir === 'biz' ? -r.amount : r.amount;
  }
  return { balance: bal, base: base ? { id: base.id, date: base.date, amount: base.amount, dir: base.dir } : null };
}
async function loadBalances(db, sid) {
  const q = `SELECT st.* FROM settlements st JOIN suppliers s ON s.id = st.supplier_id WHERE st.deleted_at IS NULL AND s.deleted_at IS NULL${sid ? ' AND st.supplier_id = ?' : ''} ORDER BY st.date, st.id`;
  const rows = (await (sid ? db.prepare(q).bind(sid) : db.prepare(q)).all()).results;
  const by = new Map();
  for (const r of rows) { if (!by.has(r.supplier_id)) by.set(r.supplier_id, []); by.get(r.supplier_id).push(r); }
  const out = new Map();
  for (const [k, arr] of by) out.set(k, { ...calcBalance(arr), rows: arr });
  return out;
}
const bakuToday = () => new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);

// ======================= AI (Workers AI) =======================
// Model adları Cloudflare kataloqundan (2026-11). Model çıxarılarsa xəta mətni ekranda görünür.
const VISION_MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/moonshotai/kimi-k2.6',
  '@cf/moondream/moondream3.1-9B-A2B',
];
const TEXT_MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/moonshotai/kimi-k2.6',
];
const AI_SYS = `You read correction notes for supplier invoices (Azerbaijan, currency AZN, "manat"). The notes are handwritten or typed in Azerbaijani. Each correction describes ONE mismatch:
- "artiq" (artıq) = extra goods arrived (+)
- "eskik" (əskik) = goods missing (-)
- "baha" = invoice price is too HIGH (-)
- "ucuz" = invoice price is too LOW (+)
Return ONLY valid JSON, no commentary: {"invoice_total":number|null,"invoice_number":string|null,"rows":[{"name":string,"type":"artiq"|"eskik"|"baha"|"ucuz","qty":number,"price":number|null,"should":number|null,"diff":number|null,"total":number|null}]}
Rules:
- invoice_total = the grand total of the whole invoice if the text states it (for example "Qaimə məbləği 1000 manatdır" -> 1000), otherwise null. It is NOT a row. invoice_number only if an invoice number is stated.
- For artiq/eskik: price = unit price. Example "A4 kağız 10 dənə 5 manat əskik" -> name "A4 kağız", type "eskik", qty 10, price 5.
- For baha/ucuz: if both the invoice price and the correct price are written, price = invoice price and should = correct price. If only ONE amount is written, it is the per-unit difference: diff = that amount, price and should = null. Example "A3 zərf 20 dənə 2 manat baha" -> qty 20, diff 2.
- If the per-unit difference and the line total are both written (for example "Maqnit 48x0.30=14.40 baha") then qty=48, diff=0.30, total=14.40.
- Paper format: lines often look like "Daraq 6x1.50=9M (əksik)" = name, qty 6, unit price 1.50, line total 9 ("M" means manat), type in brackets. For artiq/eskik price is the unit price (1.50) and total is 9. If the paper ends with a vertical running sum (a first number, then signed numbers, then a result), the FIRST number is invoice_total and the last result must be ignored.
- Use dot decimals. NEVER invent rows, names or numbers; skip anything unreadable. Ignore running sums and grand totals of the paper (for example 2570.40, 15147.40) unless they are the stated invoice total.`;
const SUM_SYS = `Sən JOLLY mağazasının qaimə analitikisən. İstifadəçinin sualına Azərbaycan dilində, ən çoxu 3 qısa cümlə ilə cavab ver.
Qaydalar:
1) YALNIZ aşağıdakı JSON faktlarındakı rəqəmlərdən istifadə et. Başqa rəqəm uydurma, hesablama etmə.
2) Firma və mal adlarını JSON-dakı kimi yaz, yeni ad uydurma.
3) Özünü təqdim etmə, salamlama. Birbaşa nəticəni de.
4) Qiymət müqayisəsi varsa ən ucuz və ən baha təchizatçını və fərqi (JSON-da "ferq") göstər.
5) Faktlar sualı cavablandırmağa çatmırsa, "Bu məlumat bazada yoxdur" de.
Qiymətlər AZN-dir.`;
const TMAP = { artiq: 'artiq', 'artıq': 'artiq', eskik: 'eskik', 'əskik': 'eskik', eksik: 'eskik', 'əksik': 'eskik', baha: 'baha', ucuz: 'ucuz' };

function pickText(r) {
  if (typeof r === 'string') return r;
  if (!r) return '';
  if (typeof r.response === 'string') return r.response;
  if (r.response && typeof r.response === 'object') return JSON.stringify(r.response);
  const c = r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => x.text || '').join('');
  if (r.result && typeof r.result.response === 'string') return r.result.response;
  return typeof r.text === 'string' ? r.text : '';
}
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  return isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};
function extractParsed(txt) {
  const t = String(txt || '').replace(/```json|```/gi, '').trim();
  let data = null;
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { data = JSON.parse(t.slice(a, b + 1)); } catch (e) {} }
  if (!data) {
    const c = t.indexOf('['), d = t.lastIndexOf(']');
    if (c >= 0 && d > c) { try { data = JSON.parse(t.slice(c, d + 1)); } catch (e) {} }
  }
  const arr = Array.isArray(data) ? data : data && Array.isArray(data.rows) ? data.rows : null;
  if (!arr) return null;
  const rows = [];
  for (const x of arr.slice(0, 60)) {
    if (!x || typeof x !== 'object') continue;
    const type = TMAP[String(x.type || '').toLowerCase().trim()];
    const name = clean(x.name).slice(0, 120);
    const qty = num(x.qty);
    if (!type || !name || !qty) continue;
    rows.push({ name, type, qty, price: num(x.price), should: num(x.should), diff: num(x.diff), total: num(x.total) });
  }
  const meta = data && !Array.isArray(data) ? data : {};
  const inv = num(meta.invoice_total);
  const no = clean(meta.invoice_number).slice(0, 40);
  return { rows, invoice_total: inv && inv > 0 ? inv : null, invoice_number: no || null };
}
async function callModel(env, m, sys, user, img, maxTokens) {
  let input;
  if (m.includes('moondream')) {
    const bin = atob(img);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    input = { image: [...bytes], prompt: sys + '\n' + user, max_tokens: maxTokens };
  } else {
    const content = img
      ? [{ type: 'text', text: user }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + img } }]
      : user;
    input = { messages: [{ role: 'system', content: sys }, { role: 'user', content }], max_tokens: maxTokens, temperature: 0.1 };
  }
  return pickText(await env.AI.run(m, input));
}
async function askAI(env, models, sys, user, img, parse, maxTokens = 1500) {
  const tries = [];
  for (const m of models) {
    const nm = m.split('/').pop();
    try {
      if (m.includes('moondream') && !img) { tries.push(nm + ': mətn üçün deyil'); continue; }
      const txt = await callModel(env, m, sys, user, img, maxTokens);
      const out = parse(txt);
      if (out) return { out, model: m, tries };
      tries.push(nm + ': cavab uyğun deyil');
    } catch (e) {
      tries.push(nm + ': ' + String((e && e.message) || e).slice(0, 140));
    }
  }
  return { out: null, tries };
}

// ======================= AI Axtarış və qiymət müqayisəsi =======================
const STOP = new Set(('en ucuz baha kimde kimdedir kimdan nece ne qeder son ay bu hefte il mal mallar gelib gelen olub var hansi hansinda ve ile de da ucun ' +
  'qiymet qiymeti qiymetleri nedir yazilib artiq eskik firma tedarukcu mene goster tap axtar hamisi butun neche nechedir hansidir olan').split(' '));
const stem = (k) => (k.length >= 7 ? k.slice(0, -3) : k.length >= 5 ? k.slice(0, -1) : k);

function numbersOK(text, facts) {
  const allowed = new Set((JSON.stringify(facts).match(/\d+(?:\.\d+)?/g) || []).map((x) => Math.round(parseFloat(x) * 100) / 100));
  const found = String(text).match(/\d+(?:[.,]\d+)?/g) || [];
  return found.every((x) => {
    const v = Math.round(parseFloat(x.replace(',', '.')) * 100) / 100;
    return allowed.has(v) || (Number.isInteger(v) && v >= 0 && v <= 10);
  });
}
function localAnswer(f) {
  if (!f.tapilan_setir) return 'Bazada uyğun qeyd tapılmadı.';
  const parts = [];
  if (f.mallar && f.mallar.length) {
    for (const p of f.mallar.slice(0, 3)) {
      if (p.tedarukculer.length > 1) {
        parts.push(`${p.ad}: ən ucuz ${p.en_ucuz_tedarukcu} (${f2(p.en_ucuz_qiymet)} AZN), ən baha ${p.en_baha_tedarukcu} (${f2(p.en_baha_qiymet)} AZN), fərq ${f2(p.ferq)} AZN.`);
      } else {
        parts.push(`${p.ad}: ${p.tedarukculer[0].tedarukcu} — ${f2(p.tedarukculer[0].qiymet)} AZN.`);
      }
    }
    return parts.join(' ');
  }
  const c = f.cemler;
  const who = f.tedarukcu_filtri ? f.tedarukcu_filtri + ' üzrə ' : '';
  const per = f.dovr_baslangic ? ` (${f.dovr_baslangic} tarixindən)` : '';
  return `${who}${f.tapilan_setir} sətir tapıldı${per}: artıq +${f2(c.artiq)}, əskik −${f2(c.eskik)}, baha −${f2(c.baha)}, ucuz +${f2(c.ucuz)} AZN. Xalis fərq: ${c.xalis >= 0 ? '+' : '−'}${f2(Math.abs(c.xalis))} AZN.`;
}
async function aiSearch(env, db, q) {
  const qf = fold(q);
  const toks = qf.split(/[^a-z0-9]+/).filter(Boolean);
  const sups = (await db.prepare('SELECT id, name FROM suppliers WHERE deleted_at IS NULL').all()).results;

  // Təchizatçı sorğuda varmı? ("Fəzaildən" -> "Sədərək Fəzail")
  const supIds = new Set();
  const supToks = [];
  for (const s of sups) {
    const nt = fold(s.name).split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
    if (nt.some((t) => qf.includes(t))) { supIds.add(s.id); supToks.push(...nt); }
  }
  const supNames = sups.filter((s) => supIds.has(s.id)).map((s) => s.name);

  // Dövr
  let since = null;
  const today = bakuToday();
  const daysAgo = (n) => new Date(new Date(today).getTime() - n * 86400e3).toISOString().slice(0, 10);
  if (/\bbu ay\b/.test(qf)) since = today.slice(0, 7) + '-01';
  else if (/\bson ay\b/.test(qf)) since = daysAgo(31);
  else if (/\b(son|bu) hefte\b/.test(qf)) since = daysAgo(7);
  else if (/\b(son|bu) il\b/.test(qf)) since = daysAgo(365);

  // Mal açar sözləri
  const kws = toks.filter((t) =>
    (t.length >= 3 || (/\d/.test(t) && t.length >= 2)) && !/^\d+$/.test(t) && !STOP.has(t) &&
    !supToks.some((st) => t.startsWith(st) || st.startsWith(t)));

  if (!kws.length && !supIds.size && !since) {
    return { answer: 'Sorğunu dəqiqləşdir: mal adı (məs. "dırnaq kleyi"), firma adı və ya dövr ("son ay") yaz.', source: 'local', products: [], rows: [], total_rows: 0 };
  }

  const all = (await db.prepare(`SELECT l.name, l.type, l.qty, l.price, l.should, i.id AS inv_id, i.number, i.date, s.id AS sid, s.name AS supplier
    FROM lines l JOIN invoices i ON i.id = l.invoice_id JOIN suppliers s ON s.id = i.supplier_id
    WHERE l.deleted_at IS NULL AND i.deleted_at IS NULL AND s.deleted_at IS NULL
    ORDER BY i.date DESC, l.id DESC LIMIT 5000`).all()).results;

  let base = all;
  if (supIds.size) base = base.filter((r) => supIds.has(r.sid));
  if (since) base = base.filter((r) => r.date && r.date >= since);
  let hits = base;
  if (kws.length) {
    const st = kws.map(stem);
    hits = base.filter((r) => { const n = fold(r.name); return st.every((k) => n.includes(k)); });
    if (!hits.length && kws.length > 1) hits = base.filter((r) => { const n = fold(r.name); return st.some((k) => n.includes(k)); });
  }

  // Mal üzrə təchizatçı müqayisəsi (hər təchizatçının ən son qiyməti)
  const prods = new Map();
  if (kws.length) {
    for (const r of hits) {
      const unit = r.type === 'baha' || r.type === 'ucuz' ? r.should : r.price;
      if (!unit) continue;
      const key = fold(r.name);
      let pr = prods.get(key);
      if (!pr) { pr = { name: r.name, sups: new Map() }; prods.set(key, pr); }
      if (!pr.sups.has(r.sid)) pr.sups.set(r.sid, { tedarukcu: r.supplier, unit, date: r.date });
    }
  }
  const products = [];
  const minByKey = new Map();
  for (const [key, pr] of [...prods.entries()].slice(0, 8)) {
    const list = [...pr.sups.values()].sort((a, b) => a.unit - b.unit);
    const mn = list[0], mx = list[list.length - 1];
    minByKey.set(key, { unit: mn.unit, multi: list.length > 1 });
    products.push({
      ad: pr.name,
      en_ucuz_tedarukcu: mn.tedarukcu, en_ucuz_qiymet: az(mn.unit),
      en_baha_tedarukcu: mx.tedarukcu, en_baha_qiymet: az(mx.unit),
      ferq: az(mx.unit - mn.unit),
      tedarukculer: list.slice(0, 8).map((x) => ({ tedarukcu: x.tedarukcu, qiymet: az(x.unit), tarix: x.date })),
    });
  }

  // Cəmlər
  const sums = { artiq: 0, eskik: 0, baha: 0, ucuz: 0 };
  for (const r of hits) {
    const a = amtC(r.type, r.qty, r.price, r.should);
    sums[r.type] += Math.abs(a);
  }
  const cemler = {
    artiq: az(sums.artiq), eskik: az(sums.eskik), baha: az(sums.baha), ucuz: az(sums.ucuz),
    xalis: az(sums.artiq - sums.eskik - sums.baha + sums.ucuz),
  };
  const facts = {
    sual: q,
    tedarukcu_filtri: supNames.length ? supNames.join(', ') : null,
    dovr_baslangic: since,
    tapilan_setir: hits.length,
    mallar: products,
    cemler,
  };

  const rows = hits.slice(0, 100).map((r) => {
    const unit = r.type === 'baha' || r.type === 'ucuz' ? r.should : r.price;
    const mn = minByKey.get(fold(r.name));
    return {
      name: r.name, type: r.type, qty: r.qty, price: r.price, should: r.should, unit,
      supplier: r.supplier, date: r.date, number: r.number, inv_id: r.inv_id,
      cheapest: !!(mn && mn.multi && unit && unit === mn.unit),
    };
  });

  let answer = localAnswer(facts), source = 'local', model = null, note = null;
  if (hits.length) {
    if (env.AI) {
      const out = await askAI(env, TEXT_MODELS, SUM_SYS, 'Sual: ' + q + '\nFaktlar (JSON):\n' + JSON.stringify(facts), null,
        (t) => { const s = String(t || '').trim(); return s.length > 3 ? s : null; }, 400);
      if (out.out) {
        if (numbersOK(out.out, facts)) { answer = out.out; source = 'ai'; model = out.model.split('/').pop(); }
        else note = 'AI cavabında bazada olmayan rəqəm var idi, ona görə hesablanmış nəticə göstərilir';
      } else note = 'AI cavab vermədi (' + out.tries.join(' | ') + '), hesablanmış nəticə göstərilir';
    } else note = 'Workers AI bağlanmayıb, hesablanmış nəticə göstərilir';
  }
  return { answer, source, model, note, products, rows, total_rows: hits.length, totals: cemler };
}

// ======================= API =======================
async function api(req, db, url, env) {
  const p = url.pathname.split('/').filter(Boolean); // ['api','invoices','3','photos']
  const m = req.method;
  const id = p[2] ? parseInt(p[2], 10) : null;
  const b = m === 'POST' || m === 'PUT' ? await req.json().catch(() => ({})) : {};
  const last = (r) => r.meta.last_row_id;

  // ---- AI: şəkildən / mətndən düzəliş sətirlərini oxu
  if (p[1] === 'ai' && m === 'POST' && (p[2] === 'scan' || p[2] === 'parse' || p[2] === 'search')) {
    if (p[2] === 'search') {
      const q = clean(b.q).slice(0, 300);
      if (!q) return J({ error: 'Sorğu boşdur' }, 400);
      return J(await aiSearch(env || {}, db, q));
    }
    if (!env || !env.AI) return J({ error: 'Workers AI bağlanmayıb', detail: 'Pages → Settings → Bindings → Add → Workers AI (ad: AI), sonra yenidən deploy' }, 503);
    const scan = p[2] === 'scan';
    const img = scan ? String(b.image || '') : '';
    const txt = scan ? '' : String(b.text || '').slice(0, 4000);
    if (scan && (img.length < 100 || img.length > 4500000)) return J({ error: 'Şəkil yoxdur və ya çox böyükdür' }, 400);
    if (!scan && !txt.trim()) return J({ error: 'Mətn boşdur' }, 400);
    const user = scan ? 'Read every correction line on this note or invoice photo and return the JSON.' : 'Parse this text and return the JSON:\n' + txt;
    const out = await askAI(env, scan ? VISION_MODELS : TEXT_MODELS, AI_SYS, user, img, extractParsed);
    if (!out.out) return J({ error: 'AI oxuya bilmədi', detail: out.tries.join(' | ') }, 502);
    return J({ rows: out.out.rows, invoice_total: out.out.invoice_total, invoice_number: out.out.invoice_number, model: out.model.split('/').pop() });
  }

  // ---- təchizatçılar
  if (p[1] === 'suppliers') {
    if (m === 'GET') {
      const r = await db.prepare(`SELECT s.*,
        (SELECT COUNT(*) FROM invoices i WHERE i.supplier_id=s.id AND i.deleted_at IS NULL) AS cnt,
        (SELECT COUNT(*) FROM invoices i WHERE i.supplier_id=s.id AND i.status!='bagli' AND i.deleted_at IS NULL) AS open_cnt,
        (SELECT COALESCE(SUM(${DIFF}),0) FROM invoices i WHERE i.supplier_id=s.id AND i.deleted_at IS NULL) AS total_diff
        FROM suppliers s WHERE s.deleted_at IS NULL ORDER BY open_cnt DESC, s.name COLLATE NOCASE`).all();
      const bm = await loadBalances(db);
      return J(r.results.map((s) => { const b = bm.get(s.id); return { ...s, balance: b ? b.balance : 0, has_settle: b ? 1 : 0 }; }));
    }
    if (m === 'POST') {
      const name = clean(b.name);
      if (!name) return J({ error: 'Ad boşdur' }, 400);
      const r = await db.prepare('INSERT INTO suppliers(name,phone,note) VALUES(?,?,?)').bind(name, clean(b.phone).slice(0, 30), clean(b.note)).run();
      return J({ id: last(r) });
    }
    if (m === 'PUT' && id) {
      const name = clean(b.name);
      if (!name) return J({ error: 'Ad boşdur' }, 400);
      await db.prepare('UPDATE suppliers SET name=?, phone=?, note=? WHERE id=?').bind(name, clean(b.phone).slice(0, 30), clean(b.note), id).run();
      return J({ ok: 1 });
    }
    if (m === 'DELETE' && id) {
      // heç nə silinmir: arxivə köçürülür (qaimələr firma ilə birgə gizlənir, bərpada qayıdır)
      await db.prepare(`UPDATE suppliers SET deleted_at=datetime('now') WHERE id=? AND deleted_at IS NULL`).bind(id).run();
      return J({ ok: 1, archived: 1 });
    }
  }

  // ---- qaimə şəkilləri (qaimə marşrutlarından ƏVVƏL olmalıdır)
  if (p[1] === 'invoices' && id && p[3] === 'photos' && m === 'POST') {
    const du = String(b.data_url || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(du)) return J({ error: 'Yanlış şəkil formatı' }, 400);
    if (du.length > IMG_MAX) return J({ error: 'Şəkil çox böyükdür' }, 400);
    const c = await db.prepare('SELECT COUNT(*) AS n FROM invoice_photos WHERE invoice_id=? AND deleted_at IS NULL').bind(id).first();
    if (c && c.n >= MAX_PHOTOS) return J({ error: `Bir qaiməyə ən çox ${MAX_PHOTOS} şəkil əlavə etmək olar` }, 400);
    const r = await db.prepare('INSERT INTO invoice_photos(invoice_id,caption,data_url) VALUES(?,?,?)').bind(id, clean(b.caption).slice(0, 120), du).run();
    return J({ id: last(r) });
  }
  if (p[1] === 'photos' && m === 'DELETE' && id) {
    await db.prepare(`UPDATE invoice_photos SET deleted_at=datetime('now') WHERE id=? AND deleted_at IS NULL`).bind(id).run();
    return J({ ok: 1, archived: 1 });
  }

  // ---- qaimələr
  if (p[1] === 'invoices') {
    if (m === 'GET' && id) {
      const inv = await db.prepare(`SELECT i.*, s.name AS supplier_name, s.phone AS supplier_phone FROM invoices i JOIN suppliers s ON s.id=i.supplier_id WHERE i.id=? AND i.deleted_at IS NULL AND s.deleted_at IS NULL`).bind(id).first();
      if (!inv) return J({ error: 'Tapılmadı' }, 404);
      const ls = await db.prepare('SELECT * FROM lines WHERE invoice_id=? AND deleted_at IS NULL ORDER BY id').bind(id).all();
      const ph = await db.prepare('SELECT id, caption, data_url, created_at FROM invoice_photos WHERE invoice_id=? AND deleted_at IS NULL ORDER BY id').bind(id).all();
      inv.lines = ls.results;
      inv.photos = ph.results;
      return J(inv);
    }
    if (m === 'GET') {
      const sid = parseInt(url.searchParams.get('supplier_id') || '0', 10);
      const cols = `i.*, s.name AS supplier_name, s.phone AS supplier_phone, ${DIFF} AS diff,
        (SELECT COUNT(*) FROM lines l WHERE l.invoice_id=i.id AND l.deleted_at IS NULL) AS line_cnt,
        (SELECT COUNT(*) FROM invoice_photos ph WHERE ph.invoice_id=i.id AND ph.deleted_at IS NULL) AS photo_cnt,
        (SELECT GROUP_CONCAT(l.name, ' | ') FROM lines l WHERE l.invoice_id=i.id AND l.deleted_at IS NULL) AS line_names`;
      if (sid > 0) {
        const r = await db.prepare(`SELECT ${cols} FROM invoices i JOIN suppliers s ON s.id=i.supplier_id WHERE i.supplier_id=? AND i.deleted_at IS NULL AND s.deleted_at IS NULL ORDER BY i.date DESC, i.id DESC`).bind(sid).all();
        return J(r.results);
      }
      const r = await db.prepare(`SELECT ${cols} FROM invoices i JOIN suppliers s ON s.id=i.supplier_id WHERE i.deleted_at IS NULL AND s.deleted_at IS NULL ORDER BY i.date DESC, i.id DESC LIMIT 500`).all();
      return J(r.results);
    }
    if (m === 'POST') {
      const st = STATUS.includes(b.status) ? b.status : 'acik';
      const r = await db.prepare('INSERT INTO invoices(supplier_id,number,date,old_total,status,note) VALUES(?,?,?,?,?,?)')
        .bind(b.supplier_id, clean(b.number), clean(b.date), Math.round(b.old_total || 0), st, clean(b.note)).run();
      return J({ id: last(r) });
    }
    if (m === 'PUT' && id) {
      const st = STATUS.includes(b.status) ? b.status : 'acik';
      await db.prepare('UPDATE invoices SET number=?, date=?, old_total=?, status=?, note=? WHERE id=?')
        .bind(clean(b.number), clean(b.date), Math.round(b.old_total || 0), st, clean(b.note), id).run();
      return J({ ok: 1 });
    }
    if (m === 'DELETE' && id) {
      await db.prepare(`UPDATE invoices SET deleted_at=datetime('now') WHERE id=? AND deleted_at IS NULL`).bind(id).run();
      return J({ ok: 1, archived: 1 });
    }
  }

  // ---- sətirlər
  if (p[1] === 'lines') {
    if (m === 'POST' || (m === 'PUT' && id)) {
      const name = clean(b.name);
      if (!name || !TYPES.includes(b.type)) return J({ error: 'Ad və ya növ yanlışdır' }, 400);
      const vals = [name, b.type, Number(b.qty) || 0, Math.round(b.price || 0), Math.round(b.should || 0)];
      if (m === 'POST') {
        const r = await db.prepare('INSERT INTO lines(invoice_id,name,type,qty,price,should) VALUES(?,?,?,?,?,?)').bind(b.invoice_id, ...vals).run();
        return J({ id: last(r) });
      }
      await db.prepare('UPDATE lines SET name=?, type=?, qty=?, price=?, should=? WHERE id=?').bind(...vals, id).run();
      return J({ ok: 1 });
    }
    if (m === 'DELETE' && id) {
      await db.prepare(`UPDATE lines SET deleted_at=datetime('now') WHERE id=? AND deleted_at IS NULL`).bind(id).run();
      return J({ ok: 1, archived: 1 });
    }
  }

  // ---- avtotamlama və son qiymət yaddaşı üçün mal adları
  if (p[1] === 'names' && m === 'GET') {
    const r = await db.prepare(`SELECT l.name, l.price, l.should, l.type
      FROM lines l
      INNER JOIN (SELECT l2.name, MAX(l2.id) AS max_id FROM lines l2
        JOIN invoices i2 ON i2.id=l2.invoice_id JOIN suppliers s2 ON s2.id=i2.supplier_id
        WHERE l2.deleted_at IS NULL AND i2.deleted_at IS NULL AND s2.deleted_at IS NULL GROUP BY l2.name) m ON l.id = m.max_id
      ORDER BY l.id DESC LIMIT 500`).all();
    return J(r.results);
  }

  // ---- aylıq xülasə: /api/summary?month=YYYY-MM&supplier_id=X
  if (p[1] === 'summary' && m === 'GET') {
    const month = url.searchParams.get('month') || '';
    const sid = parseInt(url.searchParams.get('supplier_id') || '0', 10);
    if (!/^\d{4}-\d\d$/.test(month)) return J({ error: 'Ay formatı YYYY-MM olmalıdır' }, 400);
    const args = [month];
    let sup = '';
    if (sid > 0) { sup = ' AND i.supplier_id=?'; args.push(sid); }
    const r = await db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN l.type='artiq' THEN ROUND(l.qty*l.price) END),0) AS artiq_sum,
      COALESCE(SUM(CASE WHEN l.type='eskik' THEN ROUND(l.qty*l.price) END),0) AS eskik_sum,
      COALESCE(SUM(CASE WHEN l.type='baha' THEN ROUND(l.qty*(l.price-l.should)) END),0) AS baha_sum,
      COALESCE(SUM(CASE WHEN l.type='ucuz' THEN ROUND(l.qty*(l.should-l.price)) END),0) AS ucuz_sum
      FROM invoices i LEFT JOIN lines l ON l.invoice_id=i.id AND l.deleted_at IS NULL
      WHERE i.deleted_at IS NULL AND i.supplier_id IN (SELECT id FROM suppliers WHERE deleted_at IS NULL) AND substr(i.date,1,7)=?${sup}`).bind(...args).first();
    const c = await db.prepare(`SELECT COUNT(*) AS n FROM invoices i WHERE i.deleted_at IS NULL AND i.supplier_id IN (SELECT id FROM suppliers WHERE deleted_at IS NULL) AND substr(i.date,1,7)=?${sup}`).bind(...args).first();
    const a = r || {};
    const out = {
      month, supplier_id: sid || null, cnt: (c && c.n) || 0,
      artiq_sum: a.artiq_sum || 0, eskik_sum: a.eskik_sum || 0, baha_sum: a.baha_sum || 0, ucuz_sum: a.ucuz_sum || 0,
    };
    out.net_diff = out.artiq_sum - out.eskik_sum - out.baha_sum + out.ucuz_sum;
    return J(out);
  }


  // ---- hesablaşma: razılaşdırılmış qalıq + ödənişlər (qaimələrdən asılı deyil)
  if (p[1] === 'settlements') {
    const parse = () => {
      const kind = String(b.kind || ''), dir = String(b.dir || '');
      const amount = Math.round(Number(b.amount));
      const date = clean(b.date).slice(0, 10);
      if (!KINDS.includes(kind) || !DIRS.includes(dir)) return { err: 'Növ və ya istiqamət yanlışdır' };
      if (!Number.isFinite(amount) || amount < 0 || amount > 1e11) return { err: 'Məbləğ yanlışdır' };
      if (kind === 'odenis' && amount === 0) return { err: 'Ödəniş məbləği 0 ola bilməz' };
      if (!/^\d{4}-\d\d-\d\d$/.test(date)) return { err: 'Tarix yanlışdır' };
      return { kind, dir, amount, date, note: clean(b.note).slice(0, 200) };
    };
    if (m === 'GET') {
      const sid = parseInt(url.searchParams.get('supplier_id') || '0', 10);
      if (!sid) return J({ error: 'Təchizatçı yoxdur' }, 400);
      const bm = await loadBalances(db, sid);
      const x = bm.get(sid) || { balance: 0, base: null, rows: [] };
      return J({ balance: x.balance, base: x.base, rows: [...x.rows].reverse() });
    }
    if (m === 'POST') {
      const v = parse(); if (v.err) return J({ error: v.err }, 400);
      const s = await db.prepare('SELECT id FROM suppliers WHERE id=? AND deleted_at IS NULL').bind(b.supplier_id).first();
      if (!s) return J({ error: 'Təchizatçı tapılmadı' }, 404);
      const r = await db.prepare('INSERT INTO settlements(supplier_id,kind,date,amount,dir,note) VALUES(?,?,?,?,?,?)').bind(s.id, v.kind, v.date, v.amount, v.dir, v.note).run();
      return J({ id: last(r) });
    }
    if (m === 'PUT' && id) {
      const v = parse(); if (v.err) return J({ error: v.err }, 400);
      await db.prepare('UPDATE settlements SET kind=?, date=?, amount=?, dir=?, note=? WHERE id=? AND deleted_at IS NULL').bind(v.kind, v.date, v.amount, v.dir, v.note, id).run();
      return J({ ok: 1 });
    }
    if (m === 'DELETE' && id) {
      await db.prepare(`UPDATE settlements SET deleted_at=datetime('now') WHERE id=? AND deleted_at IS NULL`).bind(id).run();
      return J({ ok: 1, archived: 1 });
    }
  }

  // ---- ARXİV: silinənlər burada qalır, bərpa olunur (heç nə həqiqətən silinmir)
  if (p[1] === 'archive' && m === 'GET') {
    const sups = (await db.prepare(`SELECT s.id, s.name, s.phone, s.deleted_at,
      (SELECT COUNT(*) FROM invoices i WHERE i.supplier_id=s.id) AS inv_cnt FROM suppliers s WHERE s.deleted_at IS NOT NULL ORDER BY s.deleted_at DESC`).all()).results;
    const invs = (await db.prepare(`SELECT i.id, i.number, i.date, i.old_total, i.deleted_at, s.name AS supplier_name, ${DIFF} AS diff,
      (SELECT COUNT(*) FROM lines l WHERE l.invoice_id=i.id AND l.deleted_at IS NULL) AS line_cnt
      FROM invoices i JOIN suppliers s ON s.id=i.supplier_id WHERE i.deleted_at IS NOT NULL ORDER BY i.deleted_at DESC LIMIT 300`).all()).results;
    const lns = (await db.prepare(`SELECT l.id, l.name, l.type, l.qty, l.price, l.should, l.deleted_at, i.number, i.date, s.name AS supplier_name
      FROM lines l JOIN invoices i ON i.id=l.invoice_id JOIN suppliers s ON s.id=i.supplier_id
      WHERE l.deleted_at IS NOT NULL ORDER BY l.deleted_at DESC LIMIT 300`).all()).results;
    const phs = (await db.prepare(`SELECT ph.id, ph.caption, ph.deleted_at, i.number, s.name AS supplier_name
      FROM invoice_photos ph JOIN invoices i ON i.id=ph.invoice_id JOIN suppliers s ON s.id=i.supplier_id
      WHERE ph.deleted_at IS NOT NULL ORDER BY ph.deleted_at DESC LIMIT 100`).all()).results;
    const sts = (await db.prepare(`SELECT st.id, st.kind, st.date, st.amount, st.dir, st.note, st.deleted_at, s.name AS supplier_name
      FROM settlements st JOIN suppliers s ON s.id=st.supplier_id WHERE st.deleted_at IS NOT NULL ORDER BY st.deleted_at DESC LIMIT 200`).all()).results;
    return J({ suppliers: sups, invoices: invs, lines: lns, photos: phs, settlements: sts });
  }
  if (p[1] === 'restore' && m === 'POST') {
    const rid = parseInt(b.id, 10);
    if (!rid) return J({ error: 'ID yoxdur' }, 400);
    const revive = async (invId) => {
      await db.prepare('UPDATE invoices SET deleted_at=NULL WHERE id=?').bind(invId).run();
      await db.prepare('UPDATE suppliers SET deleted_at=NULL WHERE id=(SELECT supplier_id FROM invoices WHERE id=?)').bind(invId).run();
    };
    if (b.kind === 'supplier') await db.prepare('UPDATE suppliers SET deleted_at=NULL WHERE id=?').bind(rid).run();
    else if (b.kind === 'invoice') await revive(rid);
    else if (b.kind === 'line') {
      await db.prepare('UPDATE lines SET deleted_at=NULL WHERE id=?').bind(rid).run();
      const l = await db.prepare('SELECT invoice_id FROM lines WHERE id=?').bind(rid).first();
      if (l) await revive(l.invoice_id);
    } else if (b.kind === 'photo') {
      await db.prepare('UPDATE invoice_photos SET deleted_at=NULL WHERE id=?').bind(rid).run();
      const ph = await db.prepare('SELECT invoice_id FROM invoice_photos WHERE id=?').bind(rid).first();
      if (ph) await revive(ph.invoice_id);
    } else if (b.kind === 'settlement') {
      await db.prepare('UPDATE settlements SET deleted_at=NULL WHERE id=?').bind(rid).run();
      await db.prepare('UPDATE suppliers SET deleted_at=NULL WHERE id=(SELECT supplier_id FROM settlements WHERE id=?)').bind(rid).run();
    } else return J({ error: 'Növ yanlışdır' }, 400);
    return J({ ok: 1 });
  }

  // ---- tam ehtiyat nüsxə (silinmişlər də daxildir); ?photos=1 şəkillərlə
  if (p[1] === 'backup' && m === 'GET') {
    const withPh = url.searchParams.get('photos') === '1';
    const q = (t) => db.prepare(`SELECT * FROM ${t}`).all().then((r) => r.results);
    const phs = withPh ? await q('invoice_photos')
      : (await db.prepare('SELECT id, invoice_id, caption, created_at, deleted_at FROM invoice_photos').all()).results;
    return J({ app: 'jolly-qaime', version: 6, exported_at: new Date().toISOString(), suppliers: await q('suppliers'), invoices: await q('invoices'), lines: await q('lines'), settlements: await q('settlements'), photos: phs, photos_included: withPh });
  }

  // ---- aylıq hesabat (firma üzrə): /api/report?month=YYYY-MM
  if (p[1] === 'report' && m === 'GET') {
    const month = url.searchParams.get('month') || '';
    if (!/^\d{4}-\d\d$/.test(month)) return J({ error: 'Ay formatı YYYY-MM olmalıdır' }, 400);
    const invs = (await db.prepare(`SELECT i.id, i.supplier_id, i.number, i.date, i.status, i.old_total, s.name AS supplier_name, s.phone AS supplier_phone, ${DIFF} AS diff
      FROM invoices i JOIN suppliers s ON s.id=i.supplier_id
      WHERE i.deleted_at IS NULL AND s.deleted_at IS NULL AND substr(i.date,1,7)=? ORDER BY i.date, i.id`).bind(month).all()).results;
    const ls = (await db.prepare(`SELECT l.id, l.invoice_id, l.name, l.type, l.qty, l.price, l.should
      FROM lines l JOIN invoices i ON i.id=l.invoice_id JOIN suppliers s ON s.id=i.supplier_id
      WHERE l.deleted_at IS NULL AND i.deleted_at IS NULL AND s.deleted_at IS NULL AND substr(i.date,1,7)=? ORDER BY l.id`).bind(month).all()).results;
    const byInv = new Map(invs.map((i) => [i.id, i]));
    const sups = new Map();
    const blank = () => ({ artiq: 0, eskik: 0, baha: 0, ucuz: 0, net: 0, cnt: 0, open_cnt: 0, old_total: 0 });
    const tot = blank();
    for (const i of invs) {
      let s = sups.get(i.supplier_id);
      if (!s) { s = { id: i.supplier_id, name: i.supplier_name, phone: i.supplier_phone, ...blank(), invoices: [], lines: [] }; sups.set(i.supplier_id, s); }
      s.cnt++; tot.cnt++; s.old_total += i.old_total || 0; tot.old_total += i.old_total || 0;
      if (i.status !== 'bagli') { s.open_cnt++; tot.open_cnt++; }
      s.invoices.push({ id: i.id, number: i.number, date: i.date, status: i.status, old_total: i.old_total, diff: Math.round(i.diff || 0) });
    }
    for (const l of ls) {
      const i = byInv.get(l.invoice_id); if (!i) continue;
      const s = sups.get(i.supplier_id), a = amtC(l.type, l.qty, l.price, l.should);
      s[l.type] += Math.abs(a); tot[l.type] += Math.abs(a);
      s.lines.push({ number: i.number, date: i.date, name: l.name, type: l.type, qty: l.qty, price: l.price, should: l.should, amt: a });
    }
    const list = [...sups.values()].map((s) => {
      s.net = s.artiq - s.eskik - s.baha + s.ucuz;
      s.err = s.artiq + s.eskik + s.baha + s.ucuz; // cəmi səhv məbləği (mütləq)
      s.err_pct = s.old_total > 0 ? Math.round((s.err / s.old_total) * 1000) / 10 : 0;
      return s;
    }).sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
    const rbm = await loadBalances(db);
    for (const s of list) s.balance = rbm.has(s.id) ? rbm.get(s.id).balance : null;
    tot.net = tot.artiq - tot.eskik - tot.baha + tot.ucuz;
    tot.err = tot.artiq + tot.eskik + tot.baha + tot.ucuz;
    tot.err_pct = tot.old_total > 0 ? Math.round((tot.err / tot.old_total) * 1000) / 10 : 0;
    return J({ month, suppliers: list, total: tot });
  }

  // ---- mal qiymət tarixçəsi: /api/prices?q=... (siyahı) və /api/prices?name=... (bir malın tarixçəsi)
  if (p[1] === 'prices' && m === 'GET') {
    const rows = (await db.prepare(`SELECT l.id, l.name, l.type, l.qty, l.price, l.should, i.id AS inv_id, i.number, i.date, s.id AS sid, s.name AS supplier
      FROM lines l JOIN invoices i ON i.id=l.invoice_id JOIN suppliers s ON s.id=i.supplier_id
      WHERE l.deleted_at IS NULL AND i.deleted_at IS NULL AND s.deleted_at IS NULL
      ORDER BY i.date DESC, l.id DESC LIMIT 6000`).all()).results;
    // həqiqi vahid qiymət: baha/ucuz-da "should" doğru qiymətdir; fərq rejimində (should=0) qiymət bilinmir
    const unit = (r) => (r.type === 'baha' || r.type === 'ucuz' ? (r.should > 0 ? r.should : 0) : r.price);
    const wanted = clean(url.searchParams.get('name') || '');
    const q = fold(clean(url.searchParams.get('q') || ''));
    const stat = (arr) => {
      const bySup = new Map();
      for (const r of arr) {
        const u = unit(r); if (!u) continue;
        let s = bySup.get(r.sid);
        if (!s) { s = { id: r.sid, name: r.supplier, last_price: u, last_date: r.date, min: u, max: u, n: 0, bad_n: 0 }; bySup.set(r.sid, s); }
        s.n++; if (u < s.min) s.min = u; if (u > s.max) s.max = u;
        if (r.type === 'baha' || r.type === 'eskik') s.bad_n++;
      }
      const sups = [...bySup.values()].sort((a, b) => a.last_price - b.last_price);
      return sups;
    };
    if (wanted) {
      const key = fold(wanted);
      const arr = rows.filter((r) => fold(r.name) === key);
      const history = arr.map((r) => ({ date: r.date, supplier: r.supplier, sid: r.sid, number: r.number, inv_id: r.inv_id, type: r.type, qty: r.qty, invoiced: r.price, price: unit(r) }));
      const sups = stat(arr);
      const bad = arr.filter((r) => r.type === 'baha' || r.type === 'eskik');
      return J({ name: arr[0] ? arr[0].name : wanted, n: arr.length, suppliers: sups, history: history.slice(0, 80), bad_n: bad.length });
    }
    const groups = new Map();
    for (const r of rows) {
      const k = fold(r.name); if (!k || (q && !k.includes(q))) continue;
      let g = groups.get(k); if (!g) { g = { name: r.name, arr: [] }; groups.set(k, g); }
      g.arr.push(r);
    }
    const goods = [...groups.values()].slice(0, 60).map((g) => {
      const sups = stat(g.arr), bad = g.arr.filter((r) => r.type === 'baha' || r.type === 'eskik').length;
      const cheap = sups[0] || null, dear = sups[sups.length - 1] || null;
      return { name: g.name, n: g.arr.length, bad_n: bad, last_date: g.arr[0].date, sup_cnt: sups.length,
        cheapest: cheap && { name: cheap.name, price: cheap.last_price }, dearest: dear && sups.length > 1 ? { name: dear.name, price: dear.last_price } : null,
        last: sups.length ? { price: g.arr.map(unit).find((x) => x) || 0 } : null };
    });
    return J({ goods });
  }

  // ---- panel (dashboard)
  if (p[1] === 'dashboard' && m === 'GET') {
    const cur = bakuToday().slice(0, 7);
    const [cy, cm] = cur.split('-').map(Number);
    const months = [];
    for (let k = 5; k >= 0; k--) {
      const d = new Date(Date.UTC(cy, cm - 1 - k, 1));
      months.push(d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'));
    }
    const since = months[0] + '-01';
    const inv = (await db.prepare(`SELECT i.id, i.supplier_id, i.number, i.date, i.status, i.old_total, s.name AS supplier_name, ${DIFF} AS diff
      FROM invoices i JOIN suppliers s ON s.id = i.supplier_id WHERE i.deleted_at IS NULL AND s.deleted_at IS NULL`).all()).results;
    const ls = (await db.prepare(`SELECT l.name, l.type, l.qty, l.price, l.should, i.date, i.supplier_id
      FROM lines l JOIN invoices i ON i.id = l.invoice_id JOIN suppliers s ON s.id = i.supplier_id WHERE l.deleted_at IS NULL AND i.deleted_at IS NULL AND s.deleted_at IS NULL AND i.date >= ? ORDER BY l.id DESC LIMIT 8000`).bind(since).all()).results;

    const mm = {};
    for (const k of months) mm[k] = { month: k, artiq: 0, eskik: 0, baha: 0, ucuz: 0, net: 0, cnt: 0 };
    for (const i of inv) { const k = (i.date || '').slice(0, 7); if (mm[k]) mm[k].cnt++; }
    const sup = new Map();
    for (const i of inv) {
      let s = sup.get(i.supplier_id);
      if (!s) { s = { id: i.supplier_id, name: i.supplier_name, cnt: 0, open_cnt: 0, open_diff: 0, eskik: 0, baha: 0 }; sup.set(i.supplier_id, s); }
      s.cnt++;
      if (i.status !== 'bagli') { s.open_cnt++; s.open_diff += Math.round(i.diff || 0); }
    }
    const goods = new Map();
    for (const l of ls) {
      const a = Math.abs(amtC(l.type, l.qty, l.price, l.should));
      const k = (l.date || '').slice(0, 7);
      if (mm[k]) mm[k][l.type] += a;
      const s = sup.get(l.supplier_id);
      if (s && (l.type === 'eskik' || l.type === 'baha')) s[l.type] += a;
      if (l.type === 'eskik' || l.type === 'baha') {
        const key = fold(l.name);
        let g = goods.get(key);
        if (!g) { g = { name: l.name, n: 0, loss: 0, eskik_n: 0, baha_n: 0 }; goods.set(key, g); }
        g.n++; g.loss += a; g[l.type + '_n']++;
      }
    }
    for (const k of months) { const x = mm[k]; x.net = x.artiq - x.eskik - x.baha + x.ucuz; }

    const suppliers = [...sup.values()].sort((a, b) => Math.abs(b.open_diff) - Math.abs(a.open_diff) || (b.eskik + b.baha) - (a.eskik + a.baha));
    let receivable = 0, payable = 0, open_cnt = 0;
    for (const s of suppliers) { open_cnt += s.open_cnt; if (s.open_diff < 0) receivable += -s.open_diff; else payable += s.open_diff; }
    const nowMs = new Date(bakuToday()).getTime();
    const open = inv.filter((i) => i.status !== 'bagli')
      .sort((a, b) => String(a.date || '9999').localeCompare(String(b.date || '9999')) || a.id - b.id)
      .slice(0, 10)
      .map((i) => ({
        id: i.id, number: i.number, date: i.date, status: i.status, supplier_name: i.supplier_name, diff: i.diff || 0,
        days: /^\d{4}-\d\d-\d\d$/.test(i.date || '') ? Math.max(0, Math.floor((nowMs - new Date(i.date).getTime()) / 86400e3)) : null,
      }));
    const topGoods = [...goods.values()].sort((a, b) => b.loss - a.loss).slice(0, 8);
    const dbm = await loadBalances(db);
    const names = new Map(inv.map((i) => [i.supplier_id, i.supplier_name]));
    const sn = (await db.prepare('SELECT id, name FROM suppliers WHERE deleted_at IS NULL').all()).results;
    const debts = { pay: 0, recv: 0, items: [] };
    for (const s of sn) { const x = dbm.get(s.id); if (!x || !x.balance) continue; debts.items.push({ id: s.id, name: s.name, balance: x.balance }); if (x.balance > 0) debts.pay += x.balance; else debts.recv += -x.balance; }
    debts.items.sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
    return J({ months: months.map((k) => mm[k]), suppliers, goods: topGoods, open, receivable, payable, open_cnt, debts });
  }

  return J({ error: 'Tapılmadı' }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) {
      // köhnə görünüşün keşdə qalmaması üçün
      const r = await env.ASSETS.fetch(req);
      const h = new Headers(r.headers);
      h.set('cache-control', 'no-cache, must-revalidate');
      return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
    }
    if (!env.DB) return J({ error: 'D1 bazası (DB) bağlanmayıb' }, 500);
    if (env.PIN && req.headers.get('x-pin') !== env.PIN) return J({ error: 'pin' }, 401);
    try {
      await init(env.DB);
      return await api(req, env.DB, url, env);
    } catch (e) {
      return J({ error: 'Server xətası: ' + String((e && e.message) || e) }, 500);
    }
  },
};
