// reader.js - reads text out of photos (OCR, English + Arabic) and PDFs.
// Handles: turned / upside-down photos, screen photos, low-resolution pictures, highlighted text,
// sheet screenshots (UID / LC columns, names that wrap onto 2-3 lines), text PDFs and scanned PDFs.

const { createWorker } = require('tesseract.js');
const pdfParse = require('pdf-parse');
const { extractFields, CHECK, normPassport, dateCandidates, arabicNationality, passportFits, plausibleName } = require('./extract');
const { otsu, estimateTextHeight, invertHighlights, analyzeTable, whiten, scoreText } = require('./imageops');
const { alnumBoxes, dropAlnum, numericItems, headOf, sheetFromStrips, sheetScore, voteStrings, rowBands } = require('./sheet');
const { formFields, contractFields, pickContract, closestCountry } = require('./form');

let sharp = null;
try { sharp = require('sharp'); } catch (e) { console.log('!! "sharp" is not installed: turned photos, sheets and highlighted text will NOT be handled. Run: npm install sharp'); }

let cfg = {};
try { cfg = require('./config'); } catch (e) { /* no config */ }
const PDF_MAX_PAGES = cfg.PDF_MAX_PAGES > 0 ? cfg.PDF_MAX_PAGES : 60;      // pages of one PDF that are looked at
const PDF_MIN_CHARS = cfg.PDF_OCR_MIN_CHARS >= 0 ? cfg.PDF_OCR_MIN_CHARS : 150; // a page with less text than this (and no number) is read as a picture
let useArabic = cfg.USE_ARABIC !== false; // Arabic reading is ON unless config.js says USE_ARABIC: false

// tesseract.js 6 only returns word positions when asked for "blocks"; older versions always return them
let TESS_MAJOR = 5;
try { TESS_MAJOR = parseInt(require('tesseract.js/package.json').version, 10) || 5; } catch (e) { /* keep default */ }

const DIGITS = '0123456789';
const PAD = 15; // white border added around a column strip before reading it

// ---- OCR workers --------------------------------------------------------------------------------------------
// ONE tesseract worker reads ONE picture at a time. A small POOL of workers reads several pictures (the pages of a PDF, the passes over
// one photo) at the same time, so a PC with several cores finishes a multi-page file several times faster. The result is the same.
// config.js: OCR_WORKERS (default: cores - 1, at most 4), PDF_RENDER_SCALE, ARABIC_ONLY_IF_NEEDED, OCR_LANG_PATH.
const OS_CORES = (require('os').cpus() || []).length || 1;
const OCR_WORKERS = cfg.OCR_WORKERS > 0 ? Math.floor(cfg.OCR_WORKERS) : Math.max(1, Math.min(4, OS_CORES - 1));
const PDF_PAGE_TIMEOUT = (cfg.PDF_PAGE_TIMEOUT_SECONDS > 0 ? cfg.PDF_PAGE_TIMEOUT_SECONDS : 120) * 1000;   // one page that takes longer is given up (the other pages go on)
const PDF_BUDGET = (cfg.PDF_TIME_BUDGET_SECONDS > 0 ? cfg.PDF_TIME_BUDGET_SECONDS : 840) * 1000;           // a whole PDF: after this the rest is left unread (and reported), what was read is kept
const PDF_SCALE = cfg.PDF_RENDER_SCALE > 0 ? cfg.PDF_RENDER_SCALE : 3;               // size of the page pictures (3 = as before)
const ARABIC_ONLY_IF_NEEDED = cfg.ARABIC_ONLY_IF_NEEDED !== false;                    // skip the (slow) Arabic reading when English already gave the answer
const LANG_PATH = cfg.OCR_LANG_PATH || '';                                            // optional: folder with the language data (offline use)

function makePool(lang, max) {
  const idle = [], waiters = [];
  let made = 0;
  const spawn = async () => {
    made++;
    try { return LANG_PATH ? await createWorker(lang, 1, { langPath: LANG_PATH }) : await createWorker(lang); }
    catch (e) { made--; throw e; }
  };
  const pool = {
    max,
    count: () => made,
    async acquire() {
      if (idle.length) return idle.pop();
      if (made < max) return spawn();
      return new Promise((res) => waiters.push(res));
    },
    release(w) { const n = waiters.shift(); if (n) n(w); else idle.push(w); },
    async warm(k) {
      const got = await Promise.all(Array.from({ length: Math.min(max, Math.max(1, k || 1)) }, () => pool.acquire()));
      got.forEach((w) => pool.release(w));
    },
  };
  return pool;
}
const engPool = makePool('eng', OCR_WORKERS);
const araPool = makePool('ara', Math.min(OCR_WORKERS, 2));
let engAnnounced = false, araAnnounced = false;

async function getEng() {
  if (!engAnnounced) { engAnnounced = true; console.log('   (starting the English reader, first time downloads language data...)'); }
  await engPool.warm(1);
  return engPool;
}

async function getAra() {
  if (!useArabic) return null;
  try {
    if (!araAnnounced) { araAnnounced = true; console.log('   (starting the Arabic reader, first time downloads language data...)'); }
    await araPool.warm(1);
  } catch (e) {
    console.log('   Arabic reader could not start (' + e.message + '). Continuing with English only.');
    useArabic = false;
    return null;
  }
  return araPool;
}

// words with positions, whatever the tesseract.js version returns
function wordsOf(data) {
  let ws = data.words;
  if (!ws && data.blocks) {
    ws = [];
    for (const b of data.blocks) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const wd of l.words || []) ws.push(wd);
  }
  return (ws || [])
    .filter((w) => w && w.text && w.bbox)
    .map((w) => ({ text: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 }));
}

// one OCR pass: returns { text, confidence, words }.  whitelist = only these characters may be read (e.g. digits)
async function ocr(worker, img, psm, whitelist) {
  const lease = worker && worker.acquire ? await worker.acquire() : worker; // a free worker of the pool, for this one reading only
  try {
    await lease.setParameters({
      tessedit_pageseg_mode: String(psm),
      preserve_interword_spaces: '1',
      tessedit_char_whitelist: whitelist || '',
    });
    const { data } = TESS_MAJOR >= 6 ? await lease.recognize(img, {}, { text: true, blocks: true }) : await lease.recognize(img);
    return { text: data.text || '', confidence: data.confidence || 0, words: wordsOf(data) };
  } finally {
    if (lease !== worker) worker.release(lease);
  }
}

async function grayRaw(s) {
  const { data, info } = await s.grayscale().raw().toBuffer({ resolveWithObject: true });
  if (info.channels === 1) return { data, W: info.width, H: info.height };
  const out = Buffer.alloc(info.width * info.height);
  for (let i = 0; i < out.length; i++) out[i] = data[i * info.channels];
  return { data: out, W: info.width, H: info.height };
}

const rawToPng = (data, W, H) => sharp(data, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();

// Enlarge so that text is about 34 pixels tall (what the reader is best at), grey-scale, stretch contrast, sharpen.
// Small / low-resolution pictures are enlarged more, huge ones are left alone. Dark-mode screenshots are flipped.
async function prep(buf) {
  if (!sharp) return buf;
  try {
    const meta = await sharp(buf).metadata();
    const w = meta.width || 800;
    const legacy = w < 2000 ? Math.min(3, 2400 / w) : 1;
    let scale = legacy;
    try {
      const probeW = Math.min(w, 1000);
      const p = await grayRaw(sharp(buf).resize({ width: probeW }).flatten({ background: '#ffffff' }).grayscale().normalize());
      const h = estimateTextHeight(p.data, p.W, p.H) / (probeW / w);
      if (h > 0) scale = Math.max(legacy * 0.5, Math.min(legacy * 2, 34 / h));
    } catch (e) { /* keep the standard enlargement */ }
    let target = Math.min(Math.round(w * scale), 3600);
    if (meta.height && target * (target * meta.height / w) > 14e6) target = Math.floor(Math.sqrt(14e6 * w / meta.height)); // size limit
    let s = sharp(buf).resize({ width: target }).flatten({ background: '#ffffff' }).grayscale();
    const st = await sharp(buf).flatten({ background: '#ffffff' }).grayscale().stats();
    if (st.channels[0].mean < 90) s = s.negate({ alpha: false }); // light text on dark background
    return await s.normalize().sharpen().png().toBuffer();
  } catch (e) {
    return buf;
  }
}

// Is the photo turned sideways or upside down? Try the 4 directions and keep the one that reads best.
async function bestTurn(base) {
  const w = await getEng();
  const test = async (deg) => {
    let s = sharp(base);
    if (deg) s = s.rotate(deg);
    const small = await s.resize({ width: 1100 }).grayscale().normalize().png().toBuffer();
    const r = await ocr(w, small, 6);
    return scoreText(r.text, r.confidence);
  };
  const s0 = await test(0);
  if (s0.hits >= 2 || (s0.digitRuns >= 3 && s0.score >= 90)) return 0; // upright already
  let best = { deg: 0, score: s0.score };
  const turned = await Promise.all([90, 180, 270].map(async (deg) => [deg, await test(deg)])); // the other 3 directions at the same time
  // A turn needs REAL evidence. In a low-quality / curved photo nothing reads well in ANY direction, and a single garbage word that happens to match a keyword
  // ("name", "number") used to be enough to turn an upright photo by 180 degrees (then nothing was read at all). Unless the turned reading looks like a document
  // (2+ known words, or many long numbers) it must beat the upright reading by a wide margin.
  const looksLikeDoc = (x) => x.hits >= 2 || (x.digitRuns >= 3 && x.score >= 90);
  for (const [deg, s] of turned) if (s.score > best.score + (looksLikeDoc(s) ? 10 : 40)) best = { deg, score: s.score };
  return best.deg;
}

// Second look for photos of a screen (moire pattern) and for highlighted / selected text
async function highlightVariant(oriented) {
  const blurred = await sharp(oriented).blur(1.6).toBuffer(); // removes the screen pattern
  const meta = await sharp(blurred).metadata();
  const target = Math.min((meta.width || 600) * 2, 2000);
  const { data, W, H } = await grayRaw(sharp(blurred).resize({ width: target }).grayscale().normalize());
  const out = invertHighlights(data, W, H);
  return rawToPng(out.data, W, H);
}

// Third look: black-and-white version (clean edges for small text), optionally enlarged a bit more
async function binVariant(img, mul) {
  const meta = await sharp(img).metadata();
  const w = Math.min(Math.round((meta.width || 800) * (mul || 1)), 4000);
  const { data, W, H } = await grayRaw(sharp(img).resize({ width: w }).grayscale());
  const t = otsu(data);
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] > t ? 255 : 0;
  return rawToPng(out, W, H);
}

// OTP look: read the picture again with only digits allowed and keep the 6-digit number that keeps coming back
async function otpDigitsLook(w, img) {
  const counts = new Map();
  const reads = [[img, 6], [img, 11]];
  try { reads.push([await binVariant(img, 1), 6]); } catch (e) { /* ignore */ }
  for (const [im, psm] of reads) {
    const t = (await ocr(w, im, psm, DIGITS)).text;
    for (const m of t.matchAll(/(?<!\d)\d{6}(?!\d)/g)) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return '';
  if (ranked.length === 1) return ranked[0][0];                       // the only 6-digit number in the picture
  return ranked[0][1] >= 2 && ranked[0][1] > ranked[1][1] ? ranked[0][0] : ''; // a clear winner, otherwise do not guess
}

// ---------- OTP photos: many clean readings, ONE answer per OTP line ----------
// A phone screen photographed at an angle, with glare / reflections, or in dark mode makes the normal reading give wrong digits, miss lines or read nothing.
// Here the lighting is flattened first (a LOCAL threshold turns every line into clean black text on white), in both polarities (dark text on light /
// light text on dark), at two sizes and in two reading modes. Every standalone 6-digit number is collected WITH its line position and the readings
// VOTE line by line, so one misread digit in one reading never becomes an OTP of its own.
const OTP_WIDTHS = [700, 950];
const OTP_WIDTH_EXTRA = [1200]; // one more size, only used in the second round
const OTP_STAGE_A = [[30, 30]]; // [blur size, contrast] of the local threshold
const OTP_STAGE_B = [[15, 18]]; // only used when the first stage is not clear

async function localBin(gray, sigma, c) {
  const A = await grayRaw(sharp(gray));
  const B = await grayRaw(sharp(gray).blur(sigma));
  const out = Buffer.alloc(A.data.length);
  for (let i = 0; i < out.length; i++) out[i] = A.data[i] < B.data[i] - c ? 0 : 255;
  return { png: await rawToPng(out, A.W, A.H), H: A.H };
}

// the standalone 6-digit numbers of ONE reading, each with its line position (fraction of the picture height)
function sixDigitTokens(words, H) {
  const ws = words.map((x) => ({ t: x.text.trim().replace(/^[^\d]+|[^\d]+$/g, ''), yc: (x.y0 + x.y1) / 2, x0: x.x0, x1: x.x1, h: x.y1 - x.y0 })).filter((x) => x.t);
  const toks = [], used = new Set();
  ws.forEach((x, i) => { if (/^\d{6}$/.test(x.t)) { toks.push({ c: x.t, y: x.yc / H }); used.add(i); } });
  ws.forEach((x, i) => { // one code split in two by the reader: "784 107"
    if (used.has(i) || !/^\d{3}$/.test(x.t)) return;
    const j = ws.findIndex((y, k) => k !== i && !used.has(k) && /^\d{3}$/.test(y.t) && Math.abs(x.yc - y.yc) <= 0.5 * Math.max(x.h, y.h) && y.x0 >= x.x1 && y.x0 - x.x1 <= 1.2 * Math.max(x.h, y.h));
    if (j >= 0) { toks.push({ c: x.t + ws[j].t, y: (x.yc + ws[j].yc) / 2 / H }); used.add(i); used.add(j); }
  });
  return toks;
}

// readings -> one code per line of the picture. passes: [{ conf, toks: [{ c, y }] }]
function voteOtps(passes) {
  const toks = [];
  passes.forEach((p, i) => p.toks.forEach((t) => toks.push({ c: t.c, y: t.y, w: Math.max(0.05, p.conf / 100) ** 2, i })));
  toks.sort((a, b) => a.y - b.y);
  const lines = [];
  for (const t of toks) { // same line = about the same height in the picture
    const L = lines[lines.length - 1];
    if (L && t.y - L.y <= 0.018) { L.t.push(t); L.y = L.t.reduce((s, x) => s + x.y, 0) / L.t.length; } else lines.push({ y: t.y, t: [t] });
  }
  const out = [];
  out.weak = []; // lines that ONE reading saw: not trusted by themselves, but they show that the picture has more lines than were confirmed
  for (const L of lines) {
    const m = new Map();
    for (const t of L.t) { const e = m.get(t.c) || { c: t.c, w: 0, ps: new Set() }; e.w += t.w; e.ps.add(t.i); m.set(t.c, e); }
    const r = [...m.values()].sort((a, b) => b.w - a.w);
    if (r[0].ps.size < 2) { out.weak.push({ c: r[0].c, y: L.y, votes: 1, sure: false, weak: true }); continue; }
    const runner = r[1] ? r[1].ps.size : 0;
    out.push({ c: r[0].c, y: L.y, votes: r[0].ps.size, sure: r[0].ps.size >= 3 && runner * 2 <= r[0].ps.size });
  }
  return out;
}

async function otpScan(oriented) {
  const w = await getEng();
  const bases = new Map();
  const baseOf = (width, neg) => {
    const k = width + (neg ? 'n' : 'p');
    if (!bases.has(k)) {
      bases.set(k, (async () => {
        let s = sharp(oriented).flatten({ background: '#ffffff' }).resize({ width }).grayscale();
        if (neg) s = s.negate();
        return s.normalize().png().toBuffer();
      })());
    }
    return bases.get(k);
  };
  const passes = [];
  const run = async (stage, widths) => {
    const jobs = [];
    for (const [sigma, c] of stage) for (const width of widths || OTP_WIDTHS) for (const neg of [false, true]) jobs.push([sigma, c, width, neg]);
    const out = await Promise.all(jobs.map(async ([sigma, c, width, neg]) => { // all readings at the same time, results kept in the same order as before
      const { png, H } = await localBin(await baseOf(width, neg), sigma, c);
      return Promise.all([6, 11].map(async (psm) => { const r = await ocr(w, png, psm); return { conf: r.confidence, toks: sixDigitTokens(r.words, H) }; }));
    }));
    for (const o of out) passes.push(...o);
  };
  await run(OTP_STAGE_A);
  let codes = voteOtps(passes);
  // a second, more sensitive round whenever the first one is not completely clear: nothing confirmed, a code that is not sure, OR a line that only one reading saw
  // (before, a line seen by one reading was dropped silently and the scan stopped with the few lines that were clear: "only 2 of 5 OTPs")
  if (!codes.length || codes.some((o) => !o.sure) || codes.weak.length) { await run(OTP_STAGE_B, OTP_WIDTHS.concat(OTP_WIDTH_EXTRA)); codes = voteOtps(passes); }
  // the picture is an OTP screen (at least one line is confirmed): a clean 6-digit number on another line that only one reading saw is kept, marked "?" (needs review)
  const weak = codes.length ? codes.weak : [];
  const all = codes.concat(weak).sort((a, b) => a.y - b.y);
  return { codes: all, passes: passes.length, weak: weak.length };
}

// ---------- Establishment paper (Employee: Person Name / Card Number) ----------
const formScore = (f) => (f.lc ? 10 : 0) + Math.min(f.name.split(' ').filter(Boolean).length, 8);

// Reads LC (Card Number) and Name by POSITION, then re-reads the LC cell with digits only to confirm the digits.
// Returns the lines "FORM LC: ..." / "FORM NAME: ..." that extract.js understands.
async function readEstablishment(w, img, reads) {
  const tries = reads.map((r) => formFields(r.words));
  let best = tries.slice().sort((a, b) => formScore(b) - formScore(a))[0] || formFields([]);
  if (!best.lc) { // a sparse-text reading often separates the cells better
    const sp = await ocr(w, img, 11);
    tries.push(formFields(sp.words));
    best = tries.slice().sort((a, b) => formScore(b) - formScore(a))[0];
  }
  let lc = best.lc;
  let name = best.name || (tries.find((f) => f.name) || {}).name || '';
  let check = false;

  if (lc && best.lcBox && sharp) {
    try {
      const meta = await sharp(img).metadata();
      const b = best.lcBox;
      const pad = Math.round(0.35 * (b.y1 - b.y0));
      const left = Math.max(0, Math.round(b.x0 - pad));
      const top = Math.max(0, Math.round(b.y0 - pad));
      const width = Math.min(meta.width - left, Math.round(b.x1 - b.x0 + 2 * pad));
      const height = Math.min(meta.height - top, Math.round(b.y1 - b.y0 + 2 * pad));
      const white = { r: 255, g: 255, b: 255, alpha: 1 };
      const crop = await sharp(img).extract({ left, top, width, height }).extend({ top: PAD, bottom: PAD, left: PAD, right: PAD, background: white }).png().toBuffer();
      const g = await grayRaw(sharp(crop).grayscale());
      const t = otsu(g.data);
      const bw = Buffer.alloc(g.data.length);
      for (let i = 0; i < bw.length; i++) bw[i] = g.data[i] > t ? 255 : 0;
      const digits = async (im) => (await ocr(w, im, 7, DIGITS)).text.replace(/\D/g, '');
      const d1 = await digits(crop);
      const d2 = await digits(await rawToPng(bw, g.W, g.H));
      const v = voteStrings([d1, lc, d2].filter((d) => d.length >= 7 && d.length <= 10));
      if (v.value && v.value !== lc) console.log('   LC corrected by digits-only reading: ' + lc + ' -> ' + v.value);
      if (v.value) lc = v.value;
      check = !v.sure;
    } catch (e) {
      console.log('   LC digit check failed: ' + e.message);
    }
  }
  const out = [];
  if (lc) out.push('FORM LC: ' + lc);
  if (name) out.push('FORM NAME: ' + name);
  if (check) out.push('FORM CHECK: LC digits not confirmed by the second reading');
  return out.join('\n');
}

// ---------- Employment contract (the WORKER's Nationality / Date of Birth / Passport Number) ----------
// The page is a bilingual grid (English half left, photo in the middle, the same values again in the Arabic half on the right) and the label
// "Date of Birth" is stacked over 3 lines, so a line-by-line reading mixes the cells up and slips on single digits; in a LOW-RESOLUTION picture the
// letters are so small that whole labels and the nationality word are lost. Here:
//   1) every reading gives words WITH positions; form.js contractFields finds the block of part 2 (several anchors, see form.js) and collects every
//      nationality / birth date / passport it shows, in the English half AND in the Arabic half (the employer's block above is never looked at)
//   2) the block is cut out, ENLARGED until the letters are ~44 px tall and read again (two reading modes): small print becomes readable
//   3) the cell of each value is cut out and read again close up (passport: letters + digits; date: digits; the Arabic half's copy too).
//      The nationality cell of the Arabic half is read with the Arabic reader when the English word is still unsure.
//   4) all sightings vote (form.js pickContract; a nationality fixes the passport's look-alike characters by the country's passport shape).
//      A value seen only once, or one the readings disagree on, is flagged  "FORM CHECK"  (-> Medium, a person looks)
// Returns the lines "FORM PASSPORT: ..." / "FORM DOB: ..." / "FORM NAT: ..." / "FORM CHECK: ..." that extract.js understands. '' when the block was not found.
const PP_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
async function readContract(w, img, reads) {
  const tries = reads.map((r) => contractFields(r.words));
  let b = pickContract(tries);
  const settled = () => b.passport && b.dob && b.nat && b.name && b.sure.passport && b.sure.dob && b.sure.name && (b.sure.nat || b.exactNat);
  if (!settled()) { // a sparse-text reading often separates the cells better
    const sp = await ocr(w, img, 11);
    tries.push(contractFields(sp.words));
    b = pickContract(tries);
  }
  if (!tries.some((t) => t.sawBlock)) { console.log('   contract: the worker block was not found on this page (page 2 of a contract has none)'); return ''; }

  const extra = { passport: [], dob: [], nat: [], name: [] };
  if (sharp) {
    const meta = await sharp(img).metadata();
    const white = { r: 255, g: 255, b: 255, alpha: 1 };

    // 2) the whole block, enlarged, read again: its words join the vote (positions are mapped back to the picture's own coordinates)
    const rt = tries.find((t) => t.region);
    if (rt && !settled()) {
      try {
        const r = rt.region, hh = rt.textH || 10;
        const padY = Math.round(0.3 * hh);
        const left = Math.max(0, Math.floor(r.x0) - 4), top = Math.max(0, Math.floor(r.y0 - padY));
        const width = Math.min(meta.width - left, Math.ceil(r.x1 - r.x0) + 8), height = Math.min(meta.height - top, Math.ceil(r.y1 - r.y0) + 2 * padY);
        let k = Math.min(5, Math.max(1.5, 44 / hh));
        if (width * k > 4800) k = 4800 / width;
        const crop = await sharp(img).extract({ left, top, width, height }).resize({ width: Math.round(width * k), kernel: 'lanczos3' })
          .extend({ top: PAD, bottom: PAD, left: PAD, right: PAD, background: white }).grayscale().normalize().sharpen().png().toBuffer();
        for (const psm of [6, 11]) {
          const rd = await ocr(w, crop, psm);
          const words = rd.words.map((wd) => ({ text: wd.text, x0: (wd.x0 - PAD) / k + left, x1: (wd.x1 - PAD) / k + left, y0: (wd.y0 - PAD) / k + top, y1: (wd.y1 - PAD) / k + top }));
          tries.push(contractFields(words, { blockMode: true, mid: rt.mid }));
        }
        b = pickContract(tries);
      } catch (e) {
        console.log('   contract block re-reading failed: ' + e.message);
      }
    }

    // 3) one cell, cut out with a little air around it and ENLARGED (letters about 40 px tall), read as it is and black-and-white, at two sizes
    const closeUp = async (box, whitelist, worker, psm) => {
      const pad = Math.round(0.35 * (box.y1 - box.y0));
      const left = Math.max(0, Math.round(box.x0 - pad));
      const top = Math.max(0, Math.round(box.y0 - pad));
      const width = Math.min(meta.width - left, Math.round(box.x1 - box.x0 + 2 * pad));
      const height = Math.min(meta.height - top, Math.round(box.y1 - box.y0 + 2 * pad));
      if (width < 4 || height < 4) return [];
      const k0 = Math.min(8, Math.max(1, 40 / Math.max(6, box.y1 - box.y0)));
      const outs = [];
      for (const k of [k0, k0 * 1.5]) {
        const big = await sharp(img).extract({ left, top, width, height }).resize({ width: Math.max(8, Math.round(width * k)), kernel: 'lanczos3' }).extend({ top: PAD, bottom: PAD, left: PAD, right: PAD, background: white }).grayscale().normalize().png().toBuffer();
        const g = await grayRaw(sharp(big));
        const t = otsu(g.data);
        const bw = Buffer.alloc(g.data.length);
        for (let i = 0; i < bw.length; i++) bw[i] = g.data[i] > t ? 255 : 0;
        outs.push((await ocr(worker || w, big, psm || 7, whitelist)).text, (await ocr(worker || w, await rawToPng(bw, g.W, g.H), psm || 7, whitelist)).text);
      }
      return outs;
    };
    try {
      // the English cell and the same value in the Arabic half: two independent pictures of one number
      const ppDigitsOnly = /^\d{7,9}$/.test(b.passport || ''); // a passport of digits only (older Nepali passports): read with digits only, accepted as digits
      for (const box of [b.boxes.passport, b.boxesAr.passport]) {
        if (!box) continue;
        for (const raw of await closeUp(box, ppDigitsOnly ? DIGITS : PP_CHARS)) {
          const p = normPassport(raw.toUpperCase().replace(/[^A-Z0-9]/g, ''));
          if (/^[A-Z]{1,2}\d{6,8}[A-Z]?$/.test(p) || (ppDigitsOnly && /^\d{7,9}$/.test(p))) extra.passport.push(p);
        }
      }
      for (const box of [b.boxes.dob, b.boxesAr.dob]) {
        if (!box) continue;
        for (const raw of await closeUp(box, '0123456789/-. ')) {
          const d = dateCandidates(raw.replace(/\s+/g, ' ').trim())[0];
          if (d) extra.dob.push(d.v);
        }
      }
      // the nationality word is still unsure ("JANA" for GHANA in a poor photo): its English cell is cut out, enlarged and read again, letters only
      if (b.boxes.nat && !(b.nat && (b.sure.nat || b.exactNat))) {
        for (const raw of await closeUp(b.boxes.nat, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ ')) { const c = closestCountry(raw); if (c.v) extra.nat.push(c.v); }
      }
      // the name: its cell read again close up (two sizes, two looks) - the readings vote word by word
      if (b.boxes.name && !b.sure.name) {
        for (const raw of await closeUp(b.boxes.name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ .\'-')) { const n = plausibleName(raw); if (n) extra.name.push(n); }
      }
      // the nationality is still unsure: the Arabic half's cell (right of the birth date) is read with the Arabic reader
      const nb = tries.map((t) => t.natArBox).find(Boolean);
      if (nb && !(b.nat && (b.sure.nat || b.exactNat))) {
        const a = await getAra();
        if (a) for (const raw of await closeUp(nb, undefined, a, 7)) { const n = arabicNationality(raw); if (n) extra.nat.push(n); }
      }
    } catch (e) {
      console.log('   contract close-up reading failed: ' + e.message);
    }
    b = pickContract(tries, extra);
    if (process.env.CONTRACT_DEBUG) { // set CONTRACT_DEBUG=1 to see what every reading voted for
      const show = (f) => tries.map((t) => (t.cands[f] || []).map((c) => c.v + (c.side === 'ar' ? '(ar)' : ''))).filter((x) => x.length).map((x) => x.join(',')).join(' ; ');
      console.log('   [debug] dob readings: ' + show('dob') + '   close-ups: ' + extra.dob.join(', '));
      console.log('   [debug] name readings: ' + show('name') + '   close-ups: ' + extra.name.join(', '));
      console.log('   [debug] passport readings: ' + show('passport') + '   close-ups: ' + extra.passport.join(', '));
    }
  }

  const out = [];
  const ppMisfit = !!(b.passport && b.nat && passportFits(b.passport, b.nat) === false); // not a usual shape of this country's passports
  // An unusual shape that was NOT confirmed is not trusted (left empty: a wrong passport would waste the lookups). One that 2+ independent sightings agree on
  // (English cell + Arabic half + close-ups) is real - a rare passport type - so it is kept and only marked for a person to look at (FORM PPUNUSUAL).
  const ppKeep = !!b.passport && (!ppMisfit || !!b.sure.passport);
  if (ppKeep) out.push('FORM PASSPORT: ' + b.passport);
  if (ppKeep && ppMisfit) out.push('FORM PPUNUSUAL: ' + b.nat);
  if (b.dob) out.push('FORM DOB: ' + b.dob);
  if (b.nat) out.push('FORM NAT: ' + b.nat);
  if (b.name) out.push('FORM NAME: ' + b.name);
  const unsure = ['passport', 'dob'].filter((k) => b[k] && (!b.sure[k] || (k === 'passport' && ppMisfit && !ppKeep)));
  if (b.nat && !b.sure.nat && !b.exactNat) unsure.push('nationality');
  if (b.name && !b.sure.name) unsure.push('name');
  if (unsure.length) out.push('FORM CHECK: ' + unsure.join(' + ') + ' not confirmed by a second reading');
  console.log('   contract (position reading): name ' + (b.name || '-') + ' | nationality ' + (b.nat || '-') + ' | birth date ' + (b.dob || '-') + ' | passport ' + (!ppKeep && ppMisfit ? '- (read ' + b.passport + ', not a ' + b.nat + ' passport shape: left empty)' : (b.passport || '-') + (ppKeep && ppMisfit ? ' (unusual shape for ' + b.nat + ', seen more than once: kept, to check)' : '')) + (unsure.length ? '   (to check: ' + unsure.join(', ') + ')' : ''));
  return out.join('\n');
}

// ---------- Sheets ----------
const digitWord = /^[0-9OoDQIl|!SsBZzGg.,]{5,13}$/;
const looksNumeric = (words) => words.filter((x) => /\d/.test(x.text) && digitWord.test(x.text.trim())).length >= 2;
const sameNumbers = (a, b) => a.length === b.length && a.every((x, k) => x.n === b[k].n);

// Read a table column by column. Every number column is read up to 3 times (normal, digits-only, digits-only on the
// grey picture) and the reads vote; rows are then paired by position (so wrapped names do not matter).
// Returns the sheet as text ("UID   LC" + one line per row) or ''. `reader` can be replaced for testing.
async function readSheet(img, baseText, reader) {
  const read = reader || (async (buf, psm, whitelist) => ocr(await getEng(), buf, psm, whitelist).then((r) => r.words));
  const thr = await grayRaw(sharp(img).grayscale().threshold(175)); // also removes light grid lines
  const { segs, rules } = analyzeTable(thr.data, thr.W, thr.H);
  if (segs.length < 2 || segs.length > 12) return '';
  const gray = await grayRaw(sharp(img).grayscale());
  whiten(thr.data, thr.W, thr.H, rules, 1); // table lines would be read as "|" and "_"
  whiten(gray.data, gray.W, gray.H, rules, 2);
  const thrPng = await rawToPng(thr.data, thr.W, thr.H);
  const grayPng = await rawToPng(gray.data, gray.W, gray.H);

  const strips = await Promise.all(segs.map(async (seg, i) => { // the columns are read at the same time
    const left = Math.max(0, segs[i][0] - 12);
    const right = Math.min(thr.W, segs[i][1] + 12);
    const crop = (png) => sharp(png)
      .extract({ left, top: 0, width: right - left, height: thr.H })
      .extend({ top: PAD, bottom: PAD, left: PAD, right: PAD, background: { r: 255, g: 255, b: 255, alpha: 1 } })
      .png().toBuffer();
    const rd = async (buf, psm, whitelist, kind) => {
      const ws = await read(buf, psm, whitelist, { strip: i, kind });
      return ws.map((x) => ({ text: x.text, x0: x.x0 - PAD, x1: x.x1 - PAD, y0: x.y0 - PAD, y1: x.y1 - PAD }));
    };
    const binStrip = await crop(thrPng);
    const w1 = await rd(binStrip, 6, '', 'normal');
    const bad = alnumBoxes(w1); // letters+digits words (MB326611016AE ...): never numbers, also not in the digits-only reads
    const it1 = numericItems(dropAlnum(w1, bad));
    let reads = [it1];
    if (looksNumeric(w1) || it1.length >= 2) {
      const it2 = numericItems(dropAlnum(await rd(binStrip, 6, DIGITS, 'digits'), bad));
      reads = [it2, it1];
      if (!sameNumbers(it1, it2)) { // the two reads differ somewhere: a third read (grey picture) breaks the tie
        const it3 = numericItems(dropAlnum(await rd(await crop(grayPng), 6, DIGITS, 'gray'), bad));
        reads = [it2, it3, it1];
      }
    }
    return { idx: i, head: headOf(w1, [].concat(...reads)), reads };
  }));
  const sheet = sheetFromStrips(strips, baseText, rowBands(rules.h)); // rules.h = the horizontal table lines: the rows
  if (sheet && sheet.bands) console.log('   table: UIDs and LCs matched row by row with the table lines');
  return sheet ? sheet.text : '';
}

const countNumbers = (text) => new Set((text.replace(/(?<!\d)(?:(?:\+|00)?\s?971[ -]?\(?0?\)?[ -]?|0)5[02-8](?:[ -]?\d){7}(?!\d)/g, ' ').match(/(?<!\d)\d{7,9}(?!\d)/g) || [])).size;
// a picture that is a table: at least 3 text lines hold TWO numbers of 7-10 digits (UID + LC). Used when the header words could not be read.
const tableLike = (t) => t.split('\n').filter((l) => (l.match(/(?<![\dA-Za-z])\d{7,10}(?![\dA-Za-z])/g) || []).length >= 2).length >= 3;
const foundSomething = (r) => r.uids.length || r.lcs.length || r.passport || r.otps.length || r.isEstab; // (mobiles in pictures are ignored)

// opts.pdf: the picture is a page of a PDF - the OTP photo scan is skipped there (a PDF page has other 6-digit numbers)
async function readImage(buf, testReader, opts) {
  const w = await getEng();

  // Without "sharp" only the plain read is possible
  if (!sharp) {
    let t = '';
    for (const psm of [6, 3]) t += '\n' + (await ocr(w, buf, psm)).text;
    const a = await getAra();
    if (a) t += '\n' + (await ocr(a, buf, 6)).text;
    return t;
  }

  // 1) phone photos carry an orientation tag; then check for sideways / upside-down
  const base = await sharp(buf).rotate().toBuffer();
  const deg = await bestTurn(base);
  if (deg) console.log('   photo was turned, correcting by ' + deg + ' degrees');
  const oriented = deg ? await sharp(base).rotate(deg).toBuffer() : base;

  // 2) normal read (two reading modes). Each reading is kept SEPARATE: for a table, mixing several readings
  //    of the same rows gives wrong extra rows, so a table uses only one reading (or the column reading below).
  const img = await prep(oriented);
  const reads = [];
  reads.push(...await Promise.all([6, 3].map((psm) => ocr(w, img, psm)))); // both reading modes at the same time (same order as before)
  const passes = reads.map((r) => r.text);
  let res = extractFields(passes.join('\n\f\n'));

  // 2b) a photo of a phone screen with OTP codes (or nothing readable at all): flatten the lighting, read many times, let the readings vote line by line.
  //     Not for visas, establishment papers, sheets or anything with a UID / LC / passport (those are handled below).
  const otpTalk = res.otps.length > 0 || res.otpHint; // the text mentions OTP / a code: then a table-header look-alike line (OCR noise on a phone screen) must not switch the OTP scan off
  if (!(opts && opts.pdf) && !(res.isVisa || res.isEstab || res.isContract || (res.listHint && !otpTalk) || res.uids.length || res.lcs.length || res.pairs.length || res.passport)) {
    try {
      let scan = await otpScan(oriented);
      if (!scan.codes.length && deg) scan = await otpScan(base); // the turn guess may have been wrong on a photo with glare
      if (scan.codes.length) {
        console.log('   OTP photo: ' + scan.codes.map((o) => o.c + (o.sure ? '' : '?')).join(' ') + '   (voted over ' + scan.passes + ' readings' + (scan.weak ? '; ' + scan.weak + ' of them seen by one reading only, marked ?' : '') + ')');
        // the other readings are dropped for 6-digit numbers (their misreads must not become OTPs); the voted codes are added instead
        return passes.join('\n\f\n').replace(/(?<![\dA-Za-z])\d{6}(?![\dA-Za-z])/g, ' ') + '\n' + scan.codes.map((o) => 'OTP: ' + o.c + (o.sure ? '' : ' ' + CHECK)).join('\n');
      }
    } catch (e) {
      console.log('   OTP scan failed: ' + e.message);
    }
  }

  // 3) nothing found, a label without its number, or "OTP" without its number: second look
  //    (highlighted text / screen photo / very small text)
  const visaIncomplete = (res.isVisa && !(res.uids.length && res.passport && res.dob && res.nationality)) // MOHRE needs passport + nationality + DOB, the Desk needs the UID
    || (res.isContract && !(res.passport && res.dob && res.nationality)); // an employment contract has no UID / LC: the three details of the worker are what the lookups need
  if (!foundSomething(res) || res.orphans > 0 || (res.otpHint && !res.otps.length) || visaIncomplete) {
    try {
      const v = await highlightVariant(oriented);
      const [r6, r11, rb] = await Promise.all([ocr(w, v, 6), ocr(w, v, 11), binVariant(img, 1.5).then((bin) => ocr(w, bin, 6))]);
      passes.push(r6.text, r11.text, rb.text);
      res = extractFields(passes.join('\n\f\n'));
    } catch (e) {
      console.log('   second look failed: ' + e.message);
    }
  }

  // 3a-0) employment contract: only the WORKER's Nationality / Date of Birth / Passport Number are wanted; they are read by position
  if (res.isContract) {
    console.log('   employment contract detected: reading Nationality, Date of Birth and Passport Number by position');
    let formText = '';
    try {
      formText = await readContract(w, img, reads);
    } catch (e) {
      console.log('   contract reading failed: ' + e.message + '  (the plain text reading is used)');
    }
    let text = passes.join('\n\f\n') + (formText ? '\n' + formText : '');
    const r2 = extractFields(text);
    if (!(r2.passport && r2.dob && r2.nationality)) { // the Arabic half can still say the nationality
      const a = await getAra();
      if (a) text += '\n\f\n' + (await ocr(a, img, 6)).text;
    }
    return text;
  }

  // 3a) establishment / work-permit paper: LC (Card Number) and Name are read by position; no UID is taken
  if (res.isEstab) {
    console.log('   establishment paper detected: reading Card Number and Person Name by position');
    let formText = '';
    try {
      formText = await readEstablishment(w, img, reads);
    } catch (e) {
      console.log('   establishment reading failed: ' + e.message);
    }
    return passes.join('\n\f\n') + '\n' + formText;
  }

  // 3b) OTP still missing: read again with digits only
  if (res.otpHint && !res.otps.length) {
    try {
      const d = await otpDigitsLook(w, img);
      if (d) {
        console.log('   OTP read with digits only: ' + d);
        passes.push('OTP: ' + d + ' ' + CHECK);
        res = extractFields(passes.join('\n\f\n'));
      }
    } catch (e) {
      console.log('   digits-only look failed: ' + e.message);
    }
  }

  // 4) a table with UID / LC columns (or lots of numbers in columns): read it column by column and compare
  //    with the plain readings; use whichever gives the better rows
  const maybeSheet = !res.isVisa && !res.isEstab && !res.isContract && (res.listHint || (!res.otps.length && passes.some((t) => countNumbers(t) >= 4)));
  if (maybeSheet) {
    const plain = passes.map((t) => ({ t, s: sheetScore(extractFields(t)) })).sort((a, b) => b.s - a.s)[0];
    let grid = '';
    try {
      grid = await readSheet(img, passes.join('\n\f\n'), testReader);
    } catch (e) {
      console.log('   column reading failed: ' + e.message);
    }
    const g = grid ? extractFields(grid) : null;
    const gs = g ? sheetScore(g) : 0;
    if (g && gs > 0 && gs >= 0.7 * plain.s) {
      console.log('   sheet detected: ' + g.pairs.length + ' rows read column by column' + (g.flaggedRows ? ' (' + g.flaggedRows + ' to check)' : ''));
      return grid;
    }
    if ((res.listHint || tableLike(plain.t)) && plain.s > 0) { // one reading only: mixing the readings of a table gives wrong extra rows
      console.log('   sheet detected: using the best of the plain readings');
      return plain.t;
    }
  }

  // 5) Arabic labels (الرقم الموحد ...)
  let text = passes.join('\n\f\n');
  // the Arabic reading is the slowest step: when the English readings already gave a complete answer it adds nothing
  const complete = res.pairs.length > 0 || (res.uids.length && res.lcs.length) || (res.isVisa && res.uids.length && res.passport && res.dob && res.nationality) || (res.isContract && res.passport && res.dob && res.nationality);
  if (ARABIC_ONLY_IF_NEEDED && complete) return text;
  const a = await getAra();
  if (a) text += '\n\f\n' + (await ocr(a, img, 6)).text;
  return text;
}

// Text PDFs are read directly. If that does not give everything (e.g. only the passport number is
// real text and the rest is a picture), the pages are drawn as pictures and read too.
async function readPdf(buffer) {
  let text = '';
  try {
    text = (await pdfParse(buffer)).text || '';
  } catch (e) {
    console.log('   pdf text read failed: ' + e.message);
  }
  const f = extractFields(text);
  const visaComplete = f.uids.length && f.passport && f.dob && f.nationality;
  const contractComplete = f.isContract && f.passport && f.dob && f.nationality; // an employment contract has no UID / LC: its worker details are the whole answer
  const complete = !f.isEstab && (contractComplete || f.pairs.length > 0 || f.otps.length ||
    ((f.uids.length || f.lcs.length) && (!f.isVisa || visaComplete)));
  if (complete) return text;

  console.log(f.isEstab ? '   establishment paper: reading its pages as pictures (the cells are read by position)...' : '   the PDF text is incomplete, reading its pages as pictures too...');
  try {
    const { pdf } = await import('pdf-to-img');
    const doc = await pdf(buffer, { scale: PDF_SCALE });
    const imgs = [];
    for await (const page of doc) { imgs.push(page); if (imgs.length >= 5) break; } // first 5 pages only
    const texts = await Promise.all(imgs.map((pg, k) => readImage(pg, null, { pdf: true }).catch((e) => { console.log('   page ' + (k + 1) + ' could not be read: ' + e.message); return ''; }))); // read at the same time
    texts.forEach((t) => { text += '\n=== page ===\n' + t; });
  } catch (e) {
    console.log('   could not read PDF pages: ' + e.message + '   (try: npm install pdf-to-img)');
  }
  return text;
}


// ---------- PDFs with several pages / several visa copies ----------
// Text of every page separately (same text as pdf-parse gives for the whole file, just split by page)
async function pdfPageTexts(buffer) {
  const texts = [], layouts = [];   // layouts[i] = the words of page i WITH their position (see layoutWords)
  const pagerender = async (pageData) => {
    const tc = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
    let lastY, t = '';
    for (const item of tc.items) {
      if (lastY === item.transform[5] || !lastY) t += item.str; else t += '\n' + item.str;
      lastY = item.transform[5];
    }
    texts.push(t);
    try { layouts.push(layoutWords(tc.items, pageHeightOf(pageData))); } catch (e) { layouts.push([]); }
    return t;
  };
  let numpages = 0;
  try {
    const r = await pdfParse(buffer, { pagerender, max: PDF_MAX_PAGES });
    numpages = r.numpages || texts.length;
  } catch (e) {
    console.log('   pdf text read failed: ' + e.message);
  }
  return { texts, layouts, numpages };
}

// ---------- Employment contract that HAS a text layer: the worker's cells are read by POSITION from the PDF's own text ----------
// The text above is glued in the order the PDF STORES its items, and that is not the order of the page: an English cell can come after its Arabic copy, a table
// can be stored column by column, the employer's block can sit among the worker's. Read line by line, that order mixes the two parties up (the employer's passport
// or nationality ends up as the worker's). Every text item also carries its position, so the same position reader as for photos (form.js contractFields) is used here:
// exact characters (no OCR slips), found by where they stand, and the employer's block is never looked at.
function pageHeightOf(page) { // the page height in points (the pdf.js inside pdf-parse wants getViewport(1.0), newer ones getViewport({ scale: 1 }))
  for (const arg of [1.0, { scale: 1 }]) { try { const h = page.getViewport(arg).height; if (h > 0) return h; } catch (e) { /* next */ } }
  return page.view && page.view[3] > 0 ? page.view[3] : 0;
}
function layoutWords(items, pageH) { // pdf.js text items -> [{ text, x0, y0, x1, y1 }] (y downwards, one entry per word)
  const out = [];
  for (const it of items || []) {
    const s = String(it.str || '');
    if (!s.trim() || !it.transform) continue;
    const e = it.transform[4], f = it.transform[5];
    const h = Math.abs(it.height) || Math.hypot(it.transform[2], it.transform[3]) || 8;
    const w = it.width > 0 ? it.width : s.length * h * 0.5;
    const base = pageH - f;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(s))) out.push({ text: m[0], x0: e + (w * m.index) / s.length, x1: e + (w * (m.index + m[0].length)) / s.length, y0: base - h, y1: base });
  }
  return out;
}
// the nationality from the ARABIC half of the worker's block (the English cell may be missing): a PDF stores Arabic either way round, so each word is tried both ways
function arabicNatFromWords(words, region, mid) {
  const hits = new Set();
  for (const w of words) {
    if ((w.x0 + w.x1) / 2 < mid || w.y1 < region.y0 || w.y0 > region.y1 || !/[\u0600-\u06FF]/.test(w.text)) continue;
    for (const t of [w.text, [...w.text].reverse().join('')]) { const n = arabicNationality(t); if (n) hits.add(n); }
  }
  return hits.size === 1 ? [...hits][0] : '';
}
// the worker's name: the capitals right of "Name" on the row that starts with "2." (the employer's row is "1. Establishment Name")
function nameFromLayout(words, mid) {
  const left = words.filter((w) => (w.x0 + w.x1) / 2 < mid);
  for (const nm of left.filter((w) => /^name$/i.test(w.text.replace(/[^A-Za-z]/g, '')))) {
    const h = Math.max(4, nm.y1 - nm.y0), yc = (nm.y0 + nm.y1) / 2;
    const row = left.filter((w) => Math.abs((w.y0 + w.y1) / 2 - yc) <= 0.6 * h).sort((a, b) => a.x0 - b.x0);
    const i = row.indexOf(nm);
    if (i < 1 || !/^2\W{0,2}$/.test(row[i - 1].text)) continue;
    const parts = [];
    for (const w of row.slice(i + 1)) { if (/^[A-Z][A-Z.'-]+$/.test(w.text)) parts.push(w.text); else break; }
    if (parts.length >= 2) return parts.join(' ');
  }
  return '';
}
// -> null when the page shows no worker block (page 2 of a contract, any other page); else { passport, dob, nat, lines, complete }
// lines = the "FORM PASSPORT: ..." lines extract.js understands (the same ones readContract gives for a picture)
function contractFromLayout(words) {
  if (!words || words.length < 10) return null;
  const t = contractFields(words);
  if (!t.sawBlock) return null;
  const b = pickContract([t]);
  const nat = b.nat || (t.region ? arabicNatFromWords(words, t.region, t.mid) : '');
  const misfit = !!(b.passport && nat && passportFits(b.passport, nat) === false); // not a shape this country's passports have: left empty, a person checks it
  const lines = [];
  if (b.passport && !misfit) lines.push('FORM PASSPORT: ' + b.passport);
  if (b.dob) lines.push('FORM DOB: ' + b.dob);
  if (nat) lines.push('FORM NAT: ' + nat);
  if (misfit) lines.push('FORM CHECK: passport not confirmed by a second reading');
  const name = nameFromLayout(words, t.mid);
  if (name) lines.push('FORM NAME: ' + name);
  return { passport: misfit ? '' : b.passport, dob: b.dob, nat, name, lines: lines.join('\n'), complete: !!(b.passport && !misfit && b.dob && nat) };
}

const visaComplete = (f) => f.uids.length && f.passport && f.dob && f.nationality;

// Is this page (no UID / passport of its own) the second side of the visa read so far, or the visa of ANOTHER person whose numbers
// could not be read? Different date of birth or no common name word = another person (before: it was glued to the visa before it and lost).
const nameWords = (n) => String(n || '').toUpperCase().replace(/[^A-Z ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3);
function sameHolder(a, b) {
  if (a.dob && b.dob && String(a.dob).replace(/\D/g, '') !== String(b.dob).replace(/\D/g, '')) return false;
  const wa = nameWords(a.fullName), wb = nameWords(b.fullName);
  if (wa.length && wb.length && !wa.some((w) => wb.includes(w))) return false;
  return true;
}
const VISA_TITLE = /entry[ ]*permit|e-?visa|إذن[ ]*دخول/i;
const ranges = (ns) => { const out = []; let a = null, b = null; for (const n of ns.concat([Infinity])) { if (a === null) { a = b = n; } else if (n === b + 1) b = n; else { out.push(a === b ? String(a) : a + '-' + b); a = b = n; } } return out.join(', '); };

// pages: [{ n, text }]  ->  [{ pages: [n...], text }]  one entry per VISA COPY; every other kind of page is dropped.
// A page counts as a visa when it looks like an entry permit AND shows a UID or a passport number.
// A visa page without either, right after a visa page (e.g. the Arabic side printed on its own page), belongs to that visa.
function groupVisaPages(pages) {
  const recs = [];
  for (const p of pages) {
    const f = extractFields(p.text);
    if (!f.isVisa) continue;
    const prev = recs[recs.length - 1];
    if (f.uids.length || f.passport) { recs.push({ pages: [p.n], text: p.text, last: p.n }); continue; }
    // continuation: needs the real visa title ("Entry Permit" / "e-Visa" / the Arabic title), not just a phrase like "place of issue"
    if (VISA_TITLE.test(p.text)) {
      if (prev && prev.last === p.n - 1 && sameHolder(extractFields(prev.text), f)) { prev.pages.push(p.n); prev.text += '\n' + p.text; prev.last = p.n; }
      else recs.push({ pages: [p.n], text: p.text, last: p.n, unreadable: true }); // another person's visa whose UID / passport could not be read: kept, flagged
    }
  }
  return recs.map((r) => ({ pages: r.pages, text: r.text, unreadable: !!r.unreadable }));
}

// Reads a PDF page by page. Returns { visas: [{ pages, text }], text, pageCount, ocrDone }
//   visas   = one entry per visa copy found (other pages are ignored)
//   text    = all the page texts together (for the .txt file / the fallback when there is no visa)
//   ocrDone = some pages were read as pictures
// onVisa (optional) is called with { pages, text } AS SOON AS a visa copy is complete - while the pages after it are still
// being read - so the caller can save it (and show it on the website) at once instead of waiting for the whole PDF.
// It is called in page order and is NOT awaited here (the caller keeps its own queue). A visa is complete when the next
// page turns out not to be its continuation, so a visa is handed over one page after it was read.
async function readPdfDocs(buffer, onVisa) {
  const { texts, layouts, numpages } = await pdfPageTexts(buffer);
  const known = numpages || texts.length;
  if (numpages > PDF_MAX_PAGES) console.log('   PDF has ' + numpages + ' pages: only the first ' + PDF_MAX_PAGES + ' are read (PDF_MAX_PAGES in config.js)');
  const pages = [];
  for (let i = 0; i < known; i++) pages.push({ n: i + 1, text: texts[i] || '', ocr: false });

  // pages that must be drawn as pictures: a visa whose text is incomplete, or a page with (almost) no text at all (scan)
  const todo = new Set();
  for (const p of pages) {
    const f = extractFields(p.text);
    const chars = p.text.replace(/\s/g, '').length;
    const found = f.uids.length || f.lcs.length || f.pairs.length || f.otps.length;
    if (f.isContract) { // an employment contract: the worker's Nationality / Date of Birth / Passport Number are read by POSITION (never from the line order)
      const cr = contractFromLayout(layouts[p.n - 1]);
      if (cr && cr.lines) { p.text += '\n' + cr.lines; p.formRead = true; }
      if (cr && cr.complete) console.log('   page ' + p.n + ': employment contract, read by position from the PDF text: nationality ' + cr.nat + ' | birth date ' + cr.dob + ' | passport ' + cr.passport);
      else if (cr || /represented[ ]*by|work[ ]*style|transaction[ ]*n[uo]m|establishment[ ]*n[o0]/i.test(p.text)) { // a cell is missing from the text layer (or the block was not found on the first page of the contract): the page is drawn and read like a photo
        if (cr) console.log('   page ' + p.n + ': employment contract, the text layer does not hold every cell of the worker (' + [!cr.nat && 'nationality', !cr.dob && 'birth date', !cr.passport && 'passport'].filter(Boolean).join(', ') + '): reading the page as a picture too');
        todo.add(p.n);
      }
      continue;
    }
    if ((f.isVisa && !visaComplete(f)) || (chars < PDF_MIN_CHARS && !found)) todo.add(p.n);
  }
  const everyPage = known === 0; // the text reader gave nothing: read all pages as pictures
  if (todo.size || everyPage) console.log('   reading ' + (everyPage ? 'the pages' : todo.size + ' page(s)') + ' as pictures (scanned / incomplete text), ' + OCR_WORKERS + ' at a time...');

  // ---- visa copies, grouped WHILE the pages are read (same rules as groupVisaPages) ----
  const visas = [];
  const skipped = [];   // pages that are not a visa copy (reported in one line)
  const contractPages = []; // employment-contract pages (their worker details are in the text, see above)
  const unread = [];    // pages that should have been read but could not be (reported as a card)
  let cur = null;
  const closeVisa = () => {
    if (!cur) return;
    const ff = extractFields(cur.text);
    const v = { pages: cur.pages, text: cur.text, unreadable: !ff.uids.length && !ff.passport };
    cur = null;
    visas.push(v);
    if (onVisa) {
      try { Promise.resolve(onVisa(v)).catch((e) => console.log('   visa handler error: ' + e.message)); }
      catch (e) { console.log('   visa handler error: ' + e.message); }
    }
  };
  const feed = (p) => {
    const f = extractFields(p.text);
    if (!f.isVisa) { (f.isContract ? contractPages : skipped).push(p.n); closeVisa(); return; } // any other kind of page: ignored, and the visa before it is finished
    if (f.uids.length || f.passport) { closeVisa(); cur = { pages: [p.n], text: p.text, last: p.n }; return; }
    // no UID / passport on this page: the second side of the visa before it - or ANOTHER person's visa whose numbers could not be read (it is kept and flagged, never glued to the wrong person)
    if (VISA_TITLE.test(p.text)) {
      if (cur && cur.last === p.n - 1 && sameHolder(extractFields(cur.text), f)) { cur.pages.push(p.n); cur.text += '\n' + p.text; cur.last = p.n; return; }
      closeVisa(); cur = { pages: [p.n], text: p.text, last: p.n }; return;
    }
    skipped.push(p.n); closeVisa();
  };

  // The page pictures are drawn ONE AT A TIME (only the pages that need it), but READ by the OCR workers at the same time: a few pages
  // ahead of the page that is handled now. Pages are still handed over strictly in page order, so visa grouping works exactly as before.
  let doc = null, it = null, imgNo = 0, ocrReady = null;
  const startOcr = () => ocrReady || (ocrReady = (async () => {
    try {
      const { pdf } = await import('pdf-to-img');
      doc = await pdf(buffer, { scale: PDF_SCALE });
      if (typeof doc.getPage !== 'function') it = doc[Symbol.asyncIterator] ? doc[Symbol.asyncIterator]() : doc[Symbol.iterator]();
    } catch (e) {
      console.log('   could not read PDF pages: ' + e.message + '   (try: npm install pdf-to-img)');
    }
  })());
  const imageOf = async (n) => { // the picture of page n
    if (doc && typeof doc.getPage === 'function') { // newer pdf-to-img: draws exactly this page, pages that are not needed are never drawn
      try { return await doc.getPage(n); } catch (e) { return null; }
    }
    while (it && imgNo < n) { // older pdf-to-img: pages are asked for in order
      const r = await it.next();
      if (r.done) { it = null; return null; }
      imgNo++;
      if (imgNo === n) return r.value;
    }
    return null;
  };
  let renderChain = Promise.resolve(); // pages are drawn one after the other, in order
  const render = (n) => { const p = renderChain.then(() => imageOf(n)); renderChain = p.catch(() => null); return p; };

  const limit = everyPage ? PDF_MAX_PAGES : known;
  const needPic = (n) => everyPage || todo.has(n);
  const AHEAD = OCR_WORKERS + 1;
  const jobs = new Map(); // page number -> promise (picture drawn and read)
  let ptr = 1;
  let stuck = 0; // pages in a row that timed out: the reader is stuck, the rest of this PDF is not tried
  const readPage = async (n) => {
    await startOcr();
    const img = await render(n);
    if (!img) { console.log('   page ' + n + ' could not be drawn from the PDF (the other pages are still read)'); unread.push(n); return false; }
    console.log('   page ' + n + ' ...');
    let p = pages[n - 1];
    if (!p) p = pages[n - 1] = { n, text: '', ocr: false };
    let timer;
    try {
      const rd = readImage(img, null, { pdf: true });
      rd.catch(() => {});
      const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('took longer than ' + Math.round(PDF_PAGE_TIMEOUT / 1000) + ' s')), PDF_PAGE_TIMEOUT); });
      p.text += '\n' + (await Promise.race([rd, limit])); p.ocr = true; stuck = 0;
    } catch (e) { if (/took longer/.test(e.message)) stuck++; console.log('   page ' + n + ' could not be read: ' + e.message + '  (the other pages are still read)'); unread.push(n); }
    finally { clearTimeout(timer); }
    return true;
  };
  const pump = () => { while (ptr <= limit && jobs.size < AHEAD) { if (needPic(ptr)) jobs.set(ptr, readPage(ptr)); ptr++; } };
  const t0 = Date.now();
  let stoppedAt = 0, stopWhy = '';
  try {
    for (let n = 1; n <= limit; n++) {
      if (Date.now() - t0 > PDF_BUDGET || stuck >= 3) { stoppedAt = n; stopWhy = stuck >= 3 ? 'the page reader is stuck (3 pages in a row timed out)' : 'time limit of ' + Math.round(PDF_BUDGET / 1000) + ' s for one PDF reached (PDF_TIME_BUDGET_SECONDS in config.js)'; break; } // the time limit of one PDF: the pages from here on are NOT read (reported below)
      pump();
      if (jobs.has(n)) {
        const had = await jobs.get(n);
        jobs.delete(n);
        if (!had && everyPage) break; // no more pages
      }
      const p = pages[n - 1];
      if (p) feed(p); // this page is final now: a finished visa is handed over right here
    }
    closeVisa();
  } finally {
    await Promise.allSettled([...jobs.values()]);
    if (it && it.return) { try { await it.return(); } catch (e) { /* ignore */ } }
  }
  if (stoppedAt) { for (let n = stoppedAt; n <= limit; n++) unread.push(n); console.log('   !! ' + stopWhy + ': pages ' + stoppedAt + '-' + limit + ' were NOT read'); }
  if (contractPages.length) console.log('   page' + (contractPages.length > 1 ? 's ' : ' ') + ranges(contractPages) + ': employment contract (the worker\'s details are taken from it)');
  if (skipped.length) console.log('   page' + (skipped.length > 1 ? 's ' : ' ') + ranges(skipped) + ': not a visa copy (ignored)');
  const flagged = visas.filter((v) => v.unreadable);
  if (flagged.length) console.log('   !! ' + flagged.length + ' visa page(s) without a readable UID / passport number (page' + (flagged.length > 1 ? 's ' : ' ') + flagged.map((v) => v.pages.join('+')).join(', ') + '): kept as cards to check, NOT lost');
  // pages that should have been read but were not: ONE card says so (nothing is lost silently)
  if (unread.length) { const u = [...new Set(unread)].sort((a, b) => a - b); visas.push({ pages: u, text: '', unreadable: true, notRead: true }); console.log('   !! page' + (u.length > 1 ? 's ' : ' ') + ranges(u) + ' of this PDF were not read'); }

  const all = pages.filter(Boolean);
  return {
    visas,
    text: all.map((p) => '=== page ' + p.n + ' ===\n' + p.text).join('\n'),
    pageCount: all.length,
    ocrDone: all.some((p) => p.ocr || p.formRead), // (a contract page whose cells were read by position counts too: its FORM lines must not be lost by a plain re-read of the PDF text)
  };
}

async function warmUp() {
  await getEng();
  await engPool.warm(OCR_WORKERS); // every reader is started now, so the first big PDF does not wait for them
  await getAra();
}

module.exports = { readContract, otpScan, voteOtps, sixDigitTokens, readImage, readPdf, readPdfDocs, groupVisaPages, warmUp, readSheet, prep };