// mohre.js - finds the LC ("Card Number") of an employee on the MOHRE public page, no login:
//   https://mobile.mohre.gov.ae/Mob_Mol/MolWeb/TransactionEntry.aspx?Service_Code=1005&lang=en
// Input: Passport No + Nationality + Date of Birth (all three are read from the visa copy).
// Output: { lc, error }   (lc is digits only, 7-10 digits)
//
// It opens the page in a hidden Chrome (puppeteer, already installed with whatsapp-web.js), finds the three fields by their
// LABELS (not by fixed ids, so a small change on the site does not break it), presses the search button and reads the
// number written next to "Card Number".
//
// NATIONALITY: on this page the Nationality box can not be typed into. Clicking it opens a "Select Country" panel with a Search bar and a
// list. mohre.js opens it, finds the right country in that list (the page spells some countries its own way, e.g. ARGANTINA, ARMINYA,
// ARETERYA, AFGANISTAN, so the match is "fuzzy": exact name, INDIAN -> INDIA, spaces, small spelling differences, same consonants), clicks it,
// and checks that the box really got filled BEFORE pressing SUBMIT.
//
// If something does not work it saves a screenshot + the page HTML in the folder "mohre-debug" - send me those files.
// (When a country is not found, mohre-debug also gets a  ...country-not-in-list.txt  with every name that is in the page's list.)
// Optional settings in config.js:
//   MOHRE_LOOKUP: false        -> switch the automatic lookup off (default: on)
//   MOHRE_SHOW_BROWSER: true   -> show the Chrome window while it works (good for the first tests)
//   MOHRE_COUNTRY_MAP: { 'PHILIPPINES': 'FILIPINES' }   -> only if a country is not found: nationality on the visa -> the name as it is
//                                                          written in the page's list (copy it from ...country-not-in-list.txt). Usually NOT needed.

const fs = require('fs');
const path = require('path');

const URL = process.env.MOHRE_URL || 'https://mobile.mohre.gov.ae/Mob_Mol/MolWeb/TransactionEntry.aspx?Service_Code=1005&lang=en';
const DEBUG_DIR = path.join(__dirname, 'mohre-debug');
const NO_DATA = /no (?:data|record|result)s?\b|not found|invalid|incorrect|does not match|doesn'?t match/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cfg = {};
try { cfg = require('./config'); } catch (e) { /* no config */ }

// ---- nothing may block the queue: a browser call that never answers is given up after a time limit ----
const withTimeout = (p, ms, fallback) => Promise.race([
  Promise.resolve(p).catch(() => fallback),
  new Promise((r) => { const t = setTimeout(() => r(fallback), ms); if (t.unref) t.unref(); }),
]);
let activePage = null; // the page of the lookup that is being worked on now (so a stuck one can be closed by force)
async function safeClose(page) { // page.close() that cannot hang: if the page will not close, the whole Chrome is dropped (the next lookup starts a clean one)
  let done = false;
  await Promise.race([page.close().then(() => { done = true; }, () => { done = true; }), new Promise((r) => setTimeout(r, 10000))]);
  if (!done) closeBrowser();
}

// ---------------------------------------------------------------- pure helpers (tested on their own)

// "12/03/1990", "12-3-90", "1990-03-12" -> { d, m, y } (day first, as printed on UAE visas)
function parseDob(s) {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/);
  if (m) return { d: +m[3], m: +m[2], y: +m[1] };
  m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (!m) return null;
  let y = +m[3];
  if (m[3].length === 2) y += y > 30 ? 1900 : 2000;
  const r = { d: +m[1], m: +m[2], y };
  if (r.m > 12 && r.d <= 12) { const x = r.d; r.d = r.m; r.m = x; } // 03/25/1990 typed month-first
  if (r.d < 1 || r.d > 31 || r.m < 1 || r.m > 12) return null;
  return r;
}
const pad = (n) => String(n).padStart(2, '0');
function formatDob(p, hint) {
  const h = String(hint || '').toLowerCase();
  if (/yyyy[\/\-.]mm/.test(h)) return p.y + '-' + pad(p.m) + '-' + pad(p.d);
  if (/mm[\/\-.]dd/.test(h)) return pad(p.m) + '/' + pad(p.d) + '/' + p.y;
  if (/dd-mm|dd-mmm/.test(h)) return pad(p.d) + '-' + pad(p.m) + '-' + p.y;
  return pad(p.d) + '/' + pad(p.m) + '/' + p.y;
}

// pick the dropdown option that matches a nationality written on the visa (INDIA / INDIAN / SRI LANKA / PAKISTANI ...)
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z]/g, '');
const stem = (s) => norm(s).replace(/(IAN|ESE|ISH|AN|I|N)$/, '');
function matchOption(options, nationality) {
  const want = norm(nationality), ws = stem(nationality);
  if (!want) return null;
  let best = null, bs = 0;
  for (const o of options) {
    const t = norm(o.text), ts = stem(o.text);
    if (!t || /^SELECT|^CHOOSE/.test(t)) continue;
    let sc = 0;
    if (t === want) sc = 10;
    else if (ts && ts === ws) sc = 8;
    else if (t.startsWith(want) || want.startsWith(t)) sc = 5;
    else if (ws.length >= 4 && (ts.startsWith(ws) || ws.startsWith(ts))) sc = 4;
    else if (ws.length >= 4 && (t.includes(ws) || ws.includes(ts))) sc = 2;
    if (sc > bs) { bs = sc; best = o; }
  }
  return bs >= 2 ? best : null;
}

// ---- country matching (the page's list spells some countries its own way) ----
// visa nationality -> the names that country can have in a list (adjectives first, then other spellings)
const COUNTRY_ALIASES = {
  INDIAN: ['INDIA'], PAKISTANI: ['PAKISTAN'], BANGLADESHI: ['BANGLADESH'], FILIPINO: ['PHILIPPINES'], FILIPINA: ['PHILIPPINES'],
  PHILIPPINES: ['PHILIPPINES', 'PHILIPPINE', 'FILIPINES', 'FILIBEEN', 'FILIPEEN'], PHILIPPINE: ['PHILIPPINES', 'FILIPINES', 'FILIBEEN'],
  'SRI LANKAN': ['SRI LANKA', 'SRILANKA'], NEPALI: ['NEPAL'], NEPALESE: ['NEPAL'], EGYPTIAN: ['EGYPT', 'MISR'], SUDANESE: ['SUDAN'],
  ETHIOPIAN: ['ETHIOPIA'], KENYAN: ['KENYA'], UGANDAN: ['UGANDA'], NIGERIAN: ['NIGERIA'], GHANAIAN: ['GHANA'], GHANAN: ['GHANA'],
  INDONESIAN: ['INDONESIA'], YEMENI: ['YEMEN'], YEMENIS: ['YEMEN'], SYRIAN: ['SYRIA'], JORDANIAN: ['JORDAN'], LEBANESE: ['LEBANON'],
  MOROCCAN: ['MOROCCO'], TUNISIAN: ['TUNISIA'], ALGERIAN: ['ALGERIA'], LIBYAN: ['LIBYA'], IRAQI: ['IRAQ'], IRANIAN: ['IRAN'],
  AFGHAN: ['AFGHANISTAN', 'AFGANISTAN'], AFGHANI: ['AFGHANISTAN', 'AFGANISTAN'], TURKISH: ['TURKEY', 'TURKIYE'], CHINESE: ['CHINA'],
  JAPANESE: ['JAPAN'], KOREAN: ['SOUTH KOREA', 'KOREA'], VIETNAMESE: ['VIETNAM', 'VIET NAM'], THAI: ['THAILAND'], BURMESE: ['UNIONMYANMAR', 'MYANMAR', 'BURMA'],
  CAMEROONIAN: ['CAMEROON'], TANZANIAN: ['TANZANIA'], ZIMBABWEAN: ['ZIMBABWE'], ZAMBIAN: ['ZAMBIA'], MALAWIAN: ['MALAWI'], SOMALI: ['SOMALIA'],
  ERITREAN: ['ERITREA'], SENEGALESE: ['SENEGAL'], MALIAN: ['MALI'], LIBERIAN: ['LIBERIA'], RUSSIAN: ['RUSSIA', 'RUSSIAN FEDERATION'],
  ATHYUOBYA: ['ATHYUOBYA', 'ETHIOPIA'], 'SYRIAN ARAB REPUBLIC': ['SYRIA'], 'SYRIA ARAB REPUBLIC': ['SYRIA'], 'ARAB REPUBLIC OF SYRIA': ['SYRIA'], UKRAINIAN: ['UKRAINE'], BRITISH: ['UNITED KINGDOM', 'GREAT BRITAIN', 'BRITAIN', 'ENGLAND', 'UK'], ENGLISH: ['UNITED KINGDOM', 'ENGLAND'],
  AMERICAN: ['UNITED STATES', 'UNITED STATES OF AMERICA', 'AMERICA', 'USA'], CANADIAN: ['CANADA'], AUSTRALIAN: ['AUSTRALIA'],
  'SOUTH AFRICAN': ['SOUTH AFRICA'], FRENCH: ['FRANCE'], GERMAN: ['GERMANY'], ITALIAN: ['ITALY'], SPANISH: ['SPAIN'],
  UK: ['UNITED KINGDOM', 'GREAT BRITAIN'], USA: ['UNITED STATES', 'UNITED STATES OF AMERICA', 'AMERICA'], 'UNITED STATES OF AMERICA': ['UNITED STATES', 'AMERICA', 'USA'],
  'UNITED KINGDOM': ['UNITED KINGDOM', 'GREAT BRITAIN', 'BRITAIN'], MYANMAR: ['UNIONMYANMAR', 'MYANMAR', 'BURMA'], UNIONMYANMAR: ['UNIONMYANMAR', 'MYANMAR', 'BURMA'], 'IVORY COAST': ['IVORY COAST', 'COTE D IVOIRE'],
  'SOUTH KOREA': ['SOUTHKOREA', 'SOUTH KOREA', 'KOREA SOUTH', 'KOREA REPUBLIC OF', 'REPUBLIC OF KOREA', 'KOREA'], SOUTHKOREA: ['SOUTHKOREA', 'SOUTH KOREA', 'KOREA SOUTH', 'KOREA REPUBLIC OF', 'REPUBLIC OF KOREA', 'KOREA'],
  'REPUBLIC OF KOREA': ['SOUTHKOREA', 'SOUTH KOREA', 'KOREA SOUTH', 'KOREA REPUBLIC OF', 'KOREA'], 'KOREA REPUBLIC OF': ['SOUTHKOREA', 'SOUTH KOREA', 'KOREA SOUTH', 'REPUBLIC OF KOREA', 'KOREA'], 'VIET NAM': ['VIETNAM', 'VIET NAM'], 'RUSSIAN FEDERATION': ['RUSSIA'],
};
// letters only, upper case, "&" = AND, no "THE"
const nname = (s) => String(s || '').toUpperCase().replace(/&/g, ' AND ').replace(/[^A-Z ]/g, ' ').replace(/\bTHE\b/g, ' ').replace(/\s+/g, ' ').trim();

// Visa nationality SYRIAN ARAB REPUBLIC -> on the MOHRE page search for SYRIA. Only the MOHRE search changes; the CSV keeps what the visa says.
// Covered: SYRIAN ARAB REPUBLIC, SYRIA ARAB REPUBLIC, SYRIAN ARAB REP., ARAB REPUBLIC OF SYRIA, SYRIAN, SYRIA, and an OCR slip in the other words
// (anything where one word is SYR / SYRIA / SYRIAN / SYRIANS).
const isSyria = (n) => /(?:^| )SYR[A-Z]{0,4}(?: |$)/.test(n);

// Visa nationality ETHIOPIA -> on the MOHRE page search for ATHYUOBYA (that is how the page spells it). Only the MOHRE search changes; the CSV keeps what the visa says.
// Covered: ETHIOPIA, ETHIOPIAN, FEDERAL DEMOCRATIC REPUBLIC OF ETHIOPIA (the word ETHIOPIA anywhere) and an OCR slip like ETHOPIA / ETHIOPA / ETHIOPIAN.
const isEthiopia = (n) => /(?:^| )ETH[A-Z]{0,2}OP[A-Z]{0,4}(?: |$)/.test(n);

// Visa nationality MYANMAR -> on the MOHRE page search for UNIONMYANMAR (not MYANMAR). Only the MOHRE search changes; the CSV keeps what the visa says.
// Every way the visa (or the OCR of it) can write it is covered: MYANMAR, MYANMAR (BURMA), BURMA, BURMESE, MYANMARESE, UNION OF MYANMAR, UNIONMYANMAR,
// and an OCR slip like MYANMA / MYAN MAR. Any other country is returned unchanged.
// Visa nationality REPUBLIC OF KOREA -> on the MOHRE page search for SOUTHKOREA (that is how the page spells it, one word). Only the MOHRE search changes; the CSV keeps what the visa says.
// Covered: REPUBLIC OF KOREA, KOREA REPUBLIC OF / KOREA, REPUBLIC OF, KOREA (SOUTH), SOUTH KOREA, SOUTHKOREA, KOREAN, KOREA, KOR, and an OCR slip like KORFA.
// NEVER touched (North Korea is a different country): anything with NORTH, DEMOCRATIC, PEOPLE(S), DPR / DPRK / PRK in it.
const isKorea = (n) => /(?:^| )KOR[A-Z]{0,3}(?: |$)|SOUTH ?KOR/.test(n) && !/(?:^| )(?:NORTH|DEMOCRATIC|PEOPLES?|DPRK?|PRK)(?: |$)/.test(n);

const siteName = (nationality) => {
  const n = nname(nationality).replace(/\bUNION(?: OF)? ?/, ''); // UNION OF MYANMAR / UNION MYANMAR / UNIONMYANMAR -> MYANMAR
  if (/(?:^| )(?:MYAN ?M[A-Z]{1,5}|BURMA|BURMESE)(?: |$)/.test(n)) return 'UNIONMYANMAR';
  if (isSyria(n)) return 'SYRIA';
  if (isEthiopia(n)) return 'ATHYUOBYA';
  if (isKorea(n)) return 'SOUTHKOREA';
  return nationality;
};
function lev(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
// the consonant "skeleton" of a name: ARGENTINA / ARGANTINA -> RGNTN, ARMENIA / ARMINYA -> RMN, ERITREA / ARETERYA -> RTR, PH = F
function skeleton(s) {
  const map = { B: 'B', P: 'B', F: 'F', V: 'F', C: 'K', K: 'K', Q: 'K', G: 'G', J: 'G', S: 'S', Z: 'S', X: 'S', D: 'T', T: 'T' };
  let out = '';
  for (const ch of String(s).replace(/ /g, '').replace(/PH/g, 'F').replace(/CK/g, 'K')) {
    if ('AEIOUYHW'.includes(ch)) continue;
    const c = map[ch] || ch;
    if (out[out.length - 1] !== c) out += c;
  }
  return out;
}
// every name a visa nationality can have in the page's list (your MOHRE_COUNTRY_MAP first)
function countryNames(nationality, userMap) {
  const key = nname(nationality);
  const names = [];
  const add = (v) => { for (const x of [].concat(v || [])) { const n = nname(x); if (n && !names.includes(n)) names.push(n); } };
  if (userMap) for (const k of Object.keys(userMap)) if (nname(k) === key) add(userMap[k]);
  add(key);
  add(COUNTRY_ALIASES[key]);
  return names;
}
function scoreCountry(t, n) { // t = text in the list, n = wanted name (both through nname)
  if (!t || !n) return 0;
  if (t === n) return 100;
  const ts = t.replace(/ /g, ''), ns = n.replace(/ /g, '');
  if (ts === ns) return 98;                                           // SRILANKA / SRI LANKA
  if (t.startsWith(n + ' ')) return 85 - Math.min(10, (t.length - n.length) / 4); // UNITED STATES OF AMERICA for UNITED STATES
  const m = Math.max(ts.length, ns.length);
  const sim = 1 - lev(ts, ns) / m;
  if (m >= 5 && sim >= 0.8) return 60 + sim * 30;                      // ARGENTINA / ARGANTINA
  const a = skeleton(ts), b = skeleton(ns);
  // same consonants and about the same length: ARMENIA / ARMINYA, ERITREA / ARETERYA (but NIGER is not NIGERIA)
  if (a.length >= 3 && a === b && Math.abs(ts.length - ns.length) <= 1) return 55 + sim * 8;
  return 0;
}
// texts = what the list shows (any order). Returns { index, text, score } or null when nothing fits or two fit equally (never guess)
function bestCountry(texts, nationality, userMap) {
  const names = countryNames(nationality, userMap);
  const scored = [];
  texts.forEach((raw, index) => {
    const t = nname(raw);
    let sc = 0;
    names.forEach((n, k) => { sc = Math.max(sc, scoreCountry(t, n) - k * 0.01); });
    if (sc >= 45) scored.push({ index, text: raw, score: sc });
  });
  if (!scored.length) return null;
  scored.sort((x, y) => y.score - x.score);
  const [a, b] = scored;
  if (b && b.text !== a.text && a.score < 90 && a.score - b.score < 3) return null; // two different countries fit about equally: do not guess
  return a;
}

// the number written next to "Card Number": digits only, never touching a letter, never the "Pay Card Number"
function parseCardNumber(text) {
  const re = /(?<!pay[ \t]*)card[ \t]*(?:no\.?|number|num)\b[\s:\-|]*(?<![A-Za-z0-9])(\d{7,10})(?![A-Za-z0-9])/gi;
  const found = [];
  let m;
  while ((m = re.exec(String(text || '')))) found.push(m[1]);
  return found[0] || '';
}

// ---------------------------------------------------------------- the browser part
let browserP = null;
async function getBrowser() {
  if (browserP) { try { const b = await browserP; if (b.isConnected()) return b; } catch (e) { /* relaunch */ } browserP = null; }
  let puppeteer;
  try { puppeteer = require('puppeteer'); } catch (e) { throw new Error('puppeteer is not installed (it comes with whatsapp-web.js): npm install puppeteer'); }
  browserP = puppeteer.launch({ headless: cfg.MOHRE_SHOW_BROWSER ? false : true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
  return browserP;
}
async function closeBrowser() {
  const bp = browserP; browserP = null; // (cleared first: the next lookup launches a clean Chrome even if this one is stuck)
  if (!bp) return;
  try {
    const b = await withTimeout(bp, 5000, null);
    if (!b) return;
    const proc = b.process && b.process();
    b.close().catch(() => {});
    if (proc) { const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ } }, 5000); if (t.unref) t.unref(); }
  } catch (e) { /* ignore */ }
}

async function dump(page, tag, extra) {
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const base = path.join(DEBUG_DIR, new Date().toISOString().replace(/[:.]/g, '-') + '-' + tag);
    await page.screenshot({ path: base + '.png', fullPage: true }).catch(() => {});
    fs.writeFileSync(base + '.html', await page.content());
    if (extra) fs.writeFileSync(base + '.txt', typeof extra === 'string' ? extra : JSON.stringify(extra, null, 2));
    return base;
  } catch (e) { return ''; }
}

// runs INSIDE the page: tags the fields we need with data-mx="..." and describes what it found
function findFieldsInPage() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const textBefore = (el) => {
    let t = '';
    if (el.id) { const l = document.querySelector('label[for="' + el.id + '"]'); if (l) t += ' ' + l.innerText; }
    const wrap = el.closest('label'); if (wrap) t += ' ' + wrap.innerText;
    let n = el, hops = 0;
    while (n && hops < 4 && t.replace(/\s/g, '').length < 3) { // the nearest text before the field (table cell / div label)
      let p = n.previousElementSibling;
      if (!p && n.parentElement) { p = n.parentElement.previousElementSibling; n = n.parentElement; } else n = p || n;
      if (p) t += ' ' + (p.innerText || '');
      hops++;
    }
    return t;
  };
  const els = [...document.querySelectorAll('input, select, textarea')].filter((e) => !['hidden', 'submit', 'button', 'image', 'checkbox', 'radio', 'file'].includes((e.type || '').toLowerCase()) && vis(e));
  els.forEach((e, i) => { e.setAttribute('data-mx-i', i); });
  const desc = els.map((e, i) => ({
    i, tag: e.tagName.toLowerCase(), type: e.type || '', id: e.id || '', name: e.name || '', placeholder: e.placeholder || '', readonly: !!e.readOnly,
    text: [e.id, e.name, e.placeholder, e.getAttribute('aria-label') || '', textBefore(e)].join(' ').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 200),
    options: e.tagName === 'SELECT' ? [...e.options].map((o) => ({ value: o.value, text: o.text })) : undefined,
  }));
  const body = (document.body.innerText || '').toLowerCase();
  const captcha = !!document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, [id*="captcha" i], [class*="captcha" i], img[src*="captcha" i]');
  const btns = [...document.querySelectorAll('button, input[type=submit], input[type=button], a.btn, a[id*="btn" i], a[class*="btn" i]')].filter(vis).map((b, i) => {
    b.setAttribute('data-mx-b', i);
    return { i, text: (b.innerText || b.value || b.title || b.id || '').trim().slice(0, 60), type: (b.type || '').toLowerCase(), id: b.id || '' };
  });
  return { desc, btns, captcha, bodyHead: body.slice(0, 300) };
}

// runs INSIDE the page: finds the open "Select Country" panel and tags what we need
//   data-mx-s = its Search box, data-mx-root = the panel that holds the list, data-mx-c="n" = every country in it
function readCountryPanel() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const own = (e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
  const skip = /^(select\s*(a\s*)?(country|nationality)|search|submit|close|cancel|back|ok|done|clear|reset|nationality)\*?$/i;
  document.querySelectorAll('[data-mx-c]').forEach((e) => e.removeAttribute('data-mx-c'));
  const cands = (root) => [...root.querySelectorAll('*')].filter((e) => {
    if (['SCRIPT', 'STYLE', 'OPTION', 'SELECT', 'INPUT', 'TEXTAREA', 'BUTTON'].includes(e.tagName) || !vis(e)) return false;
    const t = own(e);
    return t.length >= 3 && t.length <= 45 && /^[A-Za-z][A-Za-z&.,'()\/ \-]*$/.test(t) && !skip.test(t);
  });
  let root = document.querySelector('[data-mx-root]');
  let search = document.querySelector('[data-mx-s]');
  if (search && !vis(search)) search = null;
  if (!root || !search) {
    search = [...document.querySelectorAll('input')].find((i) => vis(i) && /search/i.test([i.placeholder, i.id, i.name, i.getAttribute('aria-label') || ''].join(' '))) || null;
    const head = [...document.querySelectorAll('body *')].find((e) => vis(e) && /^select\s*(a\s*)?(country|nationality)/i.test(own(e)));
    const anchor = search || head;
    root = null;
    if (anchor) {
      let n = anchor;
      while (n && n !== document.documentElement) { if (cands(n).length >= 6) { root = n; break; } n = n.parentElement; }
    }
    document.querySelectorAll('[data-mx-root],[data-mx-s]').forEach((e) => { e.removeAttribute('data-mx-root'); e.removeAttribute('data-mx-s'); });
    if (root) root.setAttribute('data-mx-root', '1');
    if (search) search.setAttribute('data-mx-s', '1');
  }
  if (!root || !vis(root)) return { open: false, items: [], search: !!search };
  const seen = new Set();
  const items = [];
  cands(root).forEach((e) => {
    const text = own(e);
    if (seen.has(text.toUpperCase())) return;
    seen.add(text.toUpperCase());
    e.setAttribute('data-mx-c', String(items.length));
    items.push({ i: items.length, text });
  });
  return { open: true, items, search: !!search };
}

// Nationality = a box that opens a "Select Country" panel (Search bar + list). Opens it, picks the country, checks it was taken.
// Returns { ok, chosen } or { ok: false, error }
async function chooseNationality(page, natEl, nationality) {
  const natSel = '[data-mx-i="' + natEl.i + '"]';
  const fail = async (tag, error, extra) => { const where = await dump(page, tag, extra); return { ok: false, error: error + (where ? ' [see ' + where + '.*]' : '') }; };
  const natValue = () => page.evaluate((s) => { const el = document.querySelector(s); return el ? String(el.value || el.innerText || '').trim() : ''; }, natSel).catch(() => '');

  // 1) open the panel by clicking the box
  await page.click(natSel).catch(() => page.evaluate((s) => document.querySelector(s).click(), natSel).catch(() => {}));
  let panel = { open: false, items: [] };
  for (let k = 0; k < 10; k++) {
    await sleep(500);
    panel = await page.evaluate(readCountryPanel).catch(() => ({ open: false, items: [] }));
    if (panel.open && panel.items.length >= 5) break;
  }
  if (!panel.open || panel.items.length < 5) {
    if (!natEl.readonly) { // a normal text box after all: type it like a person
      await page.click(natSel, { clickCount: 3 }).catch(() => {});
      await page.type(natSel, String(nationality), { delay: 25 });
      return { ok: true, chosen: String(nationality) };
    }
    return fail('country-panel-not-found', 'the Nationality box did not open a country list');
  }

  // 2) the right country: first in the whole list, then (a list that loads / filters as you type) with the Search bar
  const userMap = cfg.MOHRE_COUNTRY_MAP;
  let pick = bestCountry(panel.items.map((x) => x.text), nationality, userMap);
  let allNames = panel.items.map((x) => x.text);
  if (!pick && panel.search) {
    const nm = nname(nationality);
    const tries = [...new Set([nm, nm.replace(/(IAN|ESE|ISH|I|AN)$/, ''), nm.slice(0, 5), nm.slice(0, 4), nm.slice(0, 3)].filter((q) => q.length >= 3))];
    for (const q of tries) {
      await page.click('[data-mx-s]', { clickCount: 3 }).catch(() => {});
      await page.type('[data-mx-s]', q, { delay: 40 });
      await sleep(500);
      panel = await page.evaluate(readCountryPanel).catch(() => panel);
      allNames = allNames.concat(panel.items.map((x) => x.text));
      pick = bestCountry(panel.items.map((x) => x.text), nationality, userMap);
      if (pick) break;
    }
  }
  if (!pick) {
    return fail('country-not-in-list', 'nationality "' + nationality + '" was not found (or is ambiguous) in the page\'s country list - add it to MOHRE_COUNTRY_MAP in config.js, the names on the page are in the ...country-not-in-list.txt file',
      [...new Set(allNames)].join('\n'));
  }
  const chosen = pick.text;

  // 3) click it (a real click, then a script click, then a tap) and check that the box got filled / the panel closed
  const item = () => '[data-mx-c="' + panel.items.find((x) => x.text === chosen).i + '"]';
  const done = async () => {
    await sleep(700);
    const st = await page.evaluate(readCountryPanel).catch(() => ({ open: false }));
    const v = await natValue();
    return !st.open || (!!v && !/^nationality\*?$/i.test(v));
  };
  const ways = [
    () => page.click(item()),
    () => page.evaluate((s) => {
      const el = document.querySelector(s);
      const t = el.closest('li, a, tr, [onclick]') || el;
      for (const e of [el, t]) { ['mousedown', 'mouseup', 'click'].forEach((ev) => e.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))); }
    }, item()),
    async () => {
      const box = await page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, item());
      await page.touchscreen.tap(box.x, box.y);
    },
  ];
  for (const way of ways) {
    try { await way(); } catch (e) { continue; }
    if (await done()) return { ok: true, chosen };
    // if the panel has its own confirm button (OK / Done / Select ...), press it
    const pressed = await page.evaluate(() => {
      const root = document.querySelector('[data-mx-root]');
      if (!root) return false;
      const b = [...root.querySelectorAll('button, input[type=button], input[type=submit], a')].find((x) => /^(ok|done|select|confirm|apply|choose|save)$/i.test((x.innerText || x.value || '').trim()));
      if (b) { b.click(); return true; }
      return false;
    }).catch(() => false);
    if (pressed && await done()) return { ok: true, chosen };
  }
  return fail('country-not-taken', 'clicked "' + chosen + '" in the country list but the Nationality box was not filled', allNames.join('\n'));
}

async function lookup(rec) {
  const out = { lc: '', error: '' };
  const passport = String(rec.passport || '').replace(/\s/g, '').toUpperCase();
  const dob = parseDob(rec.dob);
  const natSite = siteName(rec.nationality);
  if (!passport || !rec.nationality || !dob) { out.error = 'passport / nationality / date of birth missing or unreadable'; return out; }

  let page;
  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    activePage = page;
    page.setDefaultTimeout(30000);
    await page.setViewport({ width: 1200, height: 1600 });
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 45000 });

    const info = await page.evaluate(findFieldsInPage);
    const pick = (re, not) => info.desc.find((d) => re.test(d.text) && !(not && not.test(d.text)));
    const passEl = pick(/passport/, /expir|issue|place/);
    const natEl = pick(/nationalit/);
    const isDobText = (d) => /birth|dob\b/.test(d.text) && !/place/.test(d.text);
    const dobEl = info.desc.find((d) => isDobText(d) && d.tag !== 'select') ||
      info.desc.find((d) => isDobText(d) && d.tag === 'select' && !/\b(day|month|year)\b/.test(d.text)); // one box, not three dropdowns
    const dayEl = !dobEl && info.desc.find((d) => d.tag === 'select' && /day/.test(d.text) && /birth|dob/.test(d.text));
    const monEl = !dobEl && info.desc.find((d) => d.tag === 'select' && /month/.test(d.text) && /birth|dob/.test(d.text));
    const yrEl = !dobEl && info.desc.find((d) => d.tag === 'select' && /year/.test(d.text) && /birth|dob/.test(d.text));
    const missing = [];
    if (!passEl) missing.push('Passport No field');
    if (!natEl) missing.push('Nationality field');
    if (!dobEl && !(dayEl && monEl && yrEl)) missing.push('Date of Birth field');
    if (missing.length) {
      const where = await dump(page, 'fields-not-found', info);
      out.error = 'could not find on the page: ' + missing.join(', ') + (info.captcha ? ' (the page shows a captcha)' : '') + (where ? ' [see ' + where + '.*]' : '');
      return out;
    }
    const sel = (el) => '[data-mx-i="' + el.i + '"]';

    // Passport: typed like a person
    await page.click(sel(passEl), { clickCount: 3 }).catch(() => {});
    await page.type(sel(passEl), passport, { delay: 25 });

    // Nationality: dropdown (or a text box)
    if (natEl.tag === 'select') {
      const opt = matchOption(natEl.options || [], natSite);
      if (!opt) { const where = await dump(page, 'nationality-not-in-list', { wanted: rec.nationality, options: natEl.options }); out.error = 'nationality "' + rec.nationality + '" is not in the dropdown' + (where ? ' [see ' + where + '.*]' : ''); return out; }
      await page.select(sel(natEl), opt.value);
    } else {
      const nat = await chooseNationality(page, natEl, natSite);
      if (!nat.ok) { out.error = nat.error; return out; }  // never press SUBMIT with an empty nationality
      // Choosing a country can reload the page: it then forgets the tags put on the boxes and may have emptied the passport box
      const alive = await page.evaluate((i) => !!document.querySelector('[data-mx-i="' + i + '"]'), passEl.i).catch(() => false);
      if (!alive) { await sleep(800); await page.evaluate(findFieldsInPage).catch(() => {}); } // tag the boxes again (same order as before)
      const passNow = await page.evaluate((s) => { const el = document.querySelector(s); return el ? String(el.value || '').trim() : ''; }, sel(passEl)).catch(() => '');
      if (passNow.toUpperCase() !== passport) {
        await page.click(sel(passEl), { clickCount: 3 }).catch(() => {});
        await page.type(sel(passEl), passport, { delay: 25 });
      }
    }

    // Date of birth: one box, or three dropdowns
    if (dobEl) {
      const text = dobEl.type === 'date' ? formatDob(dob, 'yyyy-mm') : formatDob(dob, dobEl.placeholder + ' ' + dobEl.name);
      await page.evaluate((s, v) => {
        const el = document.querySelector(s);
        el.removeAttribute('readonly');
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
        setter.call(el, v);
        ['input', 'change', 'blur'].forEach((ev) => el.dispatchEvent(new Event(ev, { bubbles: true })));
        if (window.jQuery) { try { window.jQuery(el).trigger('change'); } catch (e) { /* ignore */ } }
      }, sel(dobEl), text);
    } else {
      const optOf = (el, v) => (el.options || []).find((o) => +String(o.text).replace(/\D/g, '') === v || +o.value === v || norm(o.text).startsWith(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][v - 1] || '#'));
      for (const [el, v] of [[dayEl, dob.d], [monEl, dob.m], [yrEl, dob.y]]) {
        const o = optOf(el, v);
        if (!o) { out.error = 'date of birth value ' + v + ' not found in a dropdown'; await dump(page, 'dob-dropdown', el); return out; }
        await page.select(sel(el), o.value);
      }
    }

    if (info.captcha) { const where = await dump(page, 'captcha', info); out.error = 'the page asks for a captcha - cannot continue automatically' + (where ? ' [see ' + where + '.*]' : ''); return out; }

    // Search button
    const want = /search|submit|inquir|enquir|view|show|get|next|continue|proceed|check|^ok$|^go$/i;
    const btn = info.btns.find((b) => want.test(b.text)) || info.btns.find((b) => b.type === 'submit') || info.btns[0];
    const nav = page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => null);
    if (btn) await page.evaluate((i) => document.querySelector('[data-mx-b="' + i + '"]').click(), btn.i);
    else await page.keyboard.press('Enter');
    nav.catch(() => {}); // (a full page reload and an in-page update are both handled by the polling below; do not wait for the reload)

    // wait until "Card Number" + a number shows up (a page reload or an in-page update)
    let found = '', body = '';
    for (let k = 0; k < 20 && !found; k++) {
      await sleep(1000);
      body = await withTimeout(page.evaluate(() => document.body.innerText), 15000, '');
      found = parseCardNumber(body);
      if (!found && k >= 2 && NO_DATA.test(body)) break; // the page already says there is nothing: do not wait the full 20 seconds
    }
    if (found) { out.lc = found; return out; }
    const msg = (body.match(/(no (?:data|record|result)s?[^\n]{0,60}|not found[^\n]{0,60}|invalid[^\n]{0,60}|incorrect[^\n]{0,60}|does not match[^\n]{0,60})/i) || [])[1] || '';
    const where = await dump(page, 'no-card-number', body.slice(0, 3000));
    out.error = 'no Card Number on the result page' + (msg ? ': "' + msg.trim() + '"' : '') + (where ? ' [see ' + where + '.*]' : '');
    return out;
  } catch (e) {
    out.error = e.message;
    if (page) { const where = await dump(page, 'error', e.stack || e.message); if (where) out.error += ' [see ' + where + '.*]'; }
    return out;
  } finally {
    if (page) { if (activePage === page) activePage = null; await safeClose(page); }
  }
}

// A lookup may never hold back the ones behind it. If one is still running after the limit (a page that stopped answering, a window that
// will not close) its page is closed by force, it is reported as failed and the NEXT lookup starts in a clean Chrome.
// Limit = MOHRE_HARD_TIMEOUT_SECONDS (default 180).
async function lookupWithLimit(rec) {
  const ms = (cfg.MOHRE_HARD_TIMEOUT_SECONDS > 0 ? cfg.MOHRE_HARD_TIMEOUT_SECONDS : 180) * 1000;
  let timer, stuckHit = false;
  const work = lookup(rec);
  work.catch(() => {});
  const stuck = new Promise((resolve) => {
    timer = setTimeout(() => {
      stuckHit = true;
      const p = activePage; activePage = null;
      if (p) safeClose(p).catch(() => {});
      resolve({ lc: '', error: 'the MOHRE lookup did not finish within ' + Math.round(ms / 1000) + ' s (the page stopped answering) - given up so the next lookup can start' });
    }, ms);
    if (timer.unref) timer.unref();
  });
  try { return await Promise.race([work, stuck]); }
  finally { clearTimeout(timer); if (stuckHit) await closeBrowser(); }
}

// one lookup at a time, and the same person is not asked twice
let chain = Promise.resolve();
const cache = new Map();
function lookupLC(rec) {
  if (cfg.MOHRE_LOOKUP === false) return Promise.resolve({ lc: '', error: 'lookup switched off in config.js', off: true });
  const key = [rec.passport, rec.nationality, rec.dob].join('|').toUpperCase();
  if (cache.has(key) && cache.get(key).lc) return Promise.resolve(cache.get(key));
  const run = chain.then(() => lookupWithLimit(rec)).then((r) => { if (r.lc) cache.set(key, r); return r; });
  chain = run.catch(() => {});
  return run;
}

module.exports = { siteName, lookupLC, closeBrowser, parseDob, formatDob, matchOption, parseCardNumber, bestCountry, countryNames, skeleton };