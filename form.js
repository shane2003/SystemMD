// form.js - reads the Employee part of an establishment / work-permit paper from OCR words WITH positions.
//
// The paper is a grid: every value sits BELOW its grey header cell ("Person Name", "Nationality", "Card Number" ...),
// so the value is never on the same text line as its label. We find the header cells, work out the column of each
// one, and read what is inside that column between its header and the next row of headers.
//   "Card Number"  -> LC   (a 7-10 digit number)
//   "Person Name"  -> Name (the UPPERCASE English words; the Arabic spelling next to them is ignored)
// No UID is ever taken from this paper.

const { numTok, numTokSlip, nameTokens, trimInitials, lcLike, lcShape, normPassport, dateCandidates, KNOWN_NAT, fixByShape, passportFits, plausibleName } = require('./extract');

// In the Card Number cell a pure-digit number counts; ONE look-alike letter (OCR slip) is repaired; anything else is not a number
function cellDigits(t) {
  const x = t.replace(/[-\s]/g, '').replace(/^[|!\[\]()]+|[|!\[\]()\s,;:.]+$/g, '');
  const r = numTokSlip(x);
  return r ? r.n : null;
}

const median = (a) => {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};

// header cells we know (English part only; the Arabic half of each label is not needed)
const HEADS = [
  ['name', /pers[o0]n[ ]*name/i],
  ['nat', /nat[il1]onal[il1]ty/i],
  ['card', /(?<!\bpay[ ]*)card[ ]*n[uo]m[bh]er/i],
  ['cls', /pers[o0]n[ ]*classification/i],
  ['type', /card[ ]*type/i],
  ['expiry', /exp[il1]ry[ ]*date/i],
  ['passport', /passp[o0]rt[ ]*(?:n[uo]m[bh]er|expiry)/i],
  ['estab', /establishment[ ]*(?:n[uo]m|category|special|name|classification)|licen[sc]e[ ]*(?:n[uo]m|expiry)|labou?r[ ]*office|p\.?o\.?[ ]*box|emirates/i],
];

function groupLines(ws, tol) {
  const sorted = ws.slice().sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
  const lines = [];
  for (const w of sorted) {
    const yc = (w.y0 + w.y1) / 2;
    const L = lines[lines.length - 1];
    if (L && Math.abs(yc - L.yc) <= tol) { L.w.push(w); L.yc = L.w.reduce((s, x) => s + (x.y0 + x.y1) / 2, 0) / L.w.length; }
    else lines.push({ yc, w: [w] });
  }
  lines.forEach((L) => L.w.sort((a, b) => a.x0 - b.x0));
  return lines;
}

function findHeads(lines) {
  const heads = [];
  for (const L of lines) {
    let str = '';
    const starts = [];
    L.w.forEach((w) => { starts.push(str.length); str += w.text + ' '; });
    for (const [key, re] of HEADS) {
      const r = new RegExp(re.source, 'gi');
      let m;
      while ((m = r.exec(str))) {
        const a = m.index, b = m.index + m[0].length;
        const ws = L.w.filter((_, i) => starts[i] < b && starts[i] + L.w[i].text.length > a);
        if (!ws.length) continue;
        const x0 = Math.min(...ws.map((w) => w.x0)), x1 = Math.max(...ws.map((w) => w.x1));
        heads.push({ key, x0, x1, y0: Math.min(...ws.map((w) => w.y0)), y1: Math.max(...ws.map((w) => w.y1)), xc: (x0 + x1) / 2, yc: L.yc });
      }
    }
  }
  return heads;
}

// column of a header cell = halfway to the neighbouring headers of the same header row (a bit widened)
function columnOf(h, heads, pitch) {
  const row = heads.filter((p) => p !== h && Math.abs(p.yc - h.yc) <= 0.8 * pitch).sort((a, b) => a.xc - b.xc);
  const left = row.filter((p) => p.xc < h.xc).pop();
  const right = row.find((p) => p.xc > h.xc);
  const wide = 1.2;
  let dl, dr;
  if (left && right) { dl = (h.xc - left.xc) / 2; dr = (right.xc - h.xc) / 2; }
  else if (left) { dl = dr = (h.xc - left.xc) / 2; }
  else if (right) { dl = dr = (right.xc - h.xc) / 2; }
  else { dl = dr = 3 * (h.x1 - h.x0); }
  return { x0: h.xc - dl * wide, x1: h.xc + dr * wide };
}

// words under a header: inside its column, below it, above the next row of headers
function zoneWords(h, heads, ws, pitch) {
  const col = columnOf(h, heads, pitch);
  const below = heads.filter((p) => p.y0 > h.y1 + 0.5 * pitch).map((p) => p.y0);
  const bottom = Math.min(below.length ? Math.min(...below) : Infinity, h.y1 + 7 * pitch);
  const inZone = ws.filter((w) => {
    const xc = (w.x0 + w.x1) / 2, yc = (w.y0 + w.y1) / 2;
    return xc >= col.x0 && xc <= col.x1 && w.y0 >= h.y1 - 0.3 * pitch && yc < bottom - 0.15 * pitch;
  });
  return { words: inZone, col, bottom };
}

// words: [{ text, x0, y0, x1, y1 }]  ->  { lc, lcBox, name, sawCard, sawName }
function formFields(words) {
  const empty = { lc: '', lcBox: null, name: '', sawCard: false, sawName: false };
  const ws = (words || []).filter((w) => w.text && w.text.trim()).map((w) => ({ text: w.text.trim(), x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 }));
  if (!ws.length) return empty;
  const hMed = median(ws.map((w) => w.y1 - w.y0)) || 10;
  const pitch = 1.5 * hMed;
  const lines = groupLines(ws, Math.max(4, 0.6 * hMed));
  const heads = findHeads(lines);
  const out = Object.assign({}, empty);

  // ----- LC under "Card Number" -----
  const card = heads.filter((h) => h.key === 'card').sort((a, b) => a.yc - b.yc)[0];
  if (card) {
    out.sawCard = true;
    const z = zoneWords(card, heads, ws, pitch);
    const cands = [];
    for (const L of groupLines(z.words, Math.max(4, 0.6 * hMed))) {
      const toks = L.w;
      const tries = [];
      const digitLike = /^[0-9OoDQIl|!SsBZzGg.,\-]+$/;
      if (toks.length > 1 && toks.every((t) => digitLike.test(t.text))) tries.push({ text: toks.map((t) => t.text).join(''), ws: toks }); // number split in two
      toks.forEach((t) => tries.push({ text: t.text, ws: [t] }));
      for (const t of tries) {
        const n = cellDigits(t.text);
        if (n && n.length >= 7 && n.length <= 10) {
          cands.push({ n, y: L.yc, box: { x0: Math.min(...t.ws.map((w) => w.x0)), y0: Math.min(...t.ws.map((w) => w.y0)), x1: Math.max(...t.ws.map((w) => w.x1)), y1: Math.max(...t.ws.map((w) => w.y1)) } });
          break;
        }
      }
    }
    const rank = (n) => (lcLike(n) ? 2 : lcShape(n) ? 1 : 0);
    cands.sort((a, b) => rank(b.n) - rank(a.n) || a.y - b.y);
    if (cands.length) { out.lc = cands[0].n; out.lcBox = cands[0].box; }
  }

  // ----- Name under "Person Name" -----
  const nameHead = heads.filter((h) => h.key === 'name').sort((a, b) => a.yc - b.yc)[0];
  if (nameHead) {
    out.sawName = true;
    const z = zoneWords(nameHead, heads, ws, pitch);
    const toks = [];
    for (const L of groupLines(z.words, Math.max(4, 0.6 * hMed))) {
      toks.push(...nameTokens(L.w.map((w) => w.text.replace(/[^\x20-\x7e]/g, ' ')).join(' '), true));
    }
    out.name = trimInitials(toks).slice(0, 10).join(' ');
  }
  return out;
}


// =====================================================================================================================
// EMPLOYMENT CONTRACT / work-permit page  ("Renew Employment Contract Full Work")
// Only THREE things are wanted from it, all of them from part 2 = the WORKER ("2. Name ..."):
//      Nationality   |   Date of Birth   |   Passport Number
// Part 1 (the employer and ITS representative: another passport, another nationality, another phone) is never read.
//
// The worker's block is a small grid. The English half is on the LEFT, the photo is in the middle, and the Arabic half on the RIGHT prints the
// same three values again. In the English half the label "Date of Birth" is stacked on 3 lines (Date / of / Birth) between the Nationality and
// Passport cells, so a plain line-by-line reading mixes the cells up. Here every word has its POSITION, so:
//   * the BLOCK of part 2 is found by several anchors (a low-resolution photo loses some of them):
//        "2. Name" row  |  the "Herein after referred to as the First Party / Employer" row (the block starts under it)  |
//        the "Academic Qualification" row (the last row of the block; this label exists only in part 2)  |  the "Article (1)" title (the block ends above it)
//     nothing above the block is ever looked at
//   * a value is recognised by what it LOOKS like inside the block (a date, a passport shape, a country in capitals); the label on its row
//     (Nationality / Passport Number), or the row of the birth date (the nationality is printed on it, left of the "Date" label), only decides between candidates
//   * every value is collected from BOTH halves and from every reading; reader.js re-reads the block enlarged, then the cell of each value close up
//   * the readings vote (pickContract); a value that is not confirmed by a second sighting is marked "check"
// =====================================================================================================================
const lev = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};
const lettersOf = (t) => String(t).toLowerCase().replace(/[^a-z]/g, '');
const isLabelWord = (t, word, maxd) => { const s = lettersOf(t); return s.length >= 5 && Math.abs(s.length - word.length) <= 3 && lev(s, word) <= maxd; }; // "Natonality", "Pasanart" still count
const trueDigitsOf = (t) => (String(t).match(/\d/g) || []).length;
const isMobileShape = (t) => /^(?:971|00971|0)?5[02-8]\d{7}$/.test(t.replace(/\D/g, '')) && /^[\d\s+()-]+$/.test(t);
const asDigits = (t) => String(t).toUpperCase().replace(/[OQD]/g, '0').replace(/[IL|]/g, '1').replace(/S/g, '5').replace(/B/g, '8').replace(/Z/g, '2').replace(/G/g, '6');
const isPhoneLike = (t) => isMobileShape(asDigits(t).replace(/[^0-9+()\s-]/g, '?').replace(/\?/g, '')) && /^[0-9OQDILSBZG|+()\s-]+$/i.test(t);
const PP_LOOSE = /^[A-Z]{1,2}[0-9OISBZDQG]{6,8}[A-Z]?$/;
const PP_STRICT = /^(?:[A-Z]\d{6,8}|[A-Z]{2}\d{6,7}|[A-Z]\d{7}[A-Z])$/;

// countries a nationality cell may hold: the list of extract.js + more (only used to SNAP an OCR-garbled word to the nearest country)
const MORE_COUNTRIES = ['IVORY COAST', 'CONGO', 'TOGO', 'BENIN', 'BURKINA FASO', 'GUINEA', 'RWANDA', 'BURUNDI', 'ZAMBIA', 'MALAWI', 'MOZAMBIQUE', 'MADAGASCAR', 'MAURITIUS', 'MALDIVES',
  'TURKEY', 'SAUDI ARABIA', 'OMAN', 'KUWAIT', 'QATAR', 'BAHRAIN', 'SOUTH SUDAN', 'CHAD', 'ANGOLA', 'NAMIBIA', 'BOTSWANA', 'SEYCHELLES', 'CAMBODIA', 'LAOS', 'MONGOLIA', 'AZERBAIJAN',
  'ARMENIA', 'GEORGIA', 'TAJIKISTAN', 'KYRGYZSTAN', 'TURKMENISTAN', 'BELARUS', 'MOLDOVA', 'ALBANIA', 'SERBIA', 'BOSNIA', 'SOUTH AFRICA', 'UNITED KINGDOM', 'CANADA', 'AUSTRALIA', 'FRANCE', 'GERMANY', 'ITALY', 'SPAIN'];
const COUNTRIES = [...new Set(KNOWN_NAT.concat(MORE_COUNTRIES))];

// a country name from OCR: exact, or one / two letters off (OGANDA -> UGANDA, PAK1STAN -> PAKISTAN); '' when nothing is close or two are equally close
function closestCountry(word) {
  const w = String(word || '').toUpperCase().replace(/[^A-Z ]/g, '').trim();
  if (w.length < 3) return { v: '', exact: false };
  if (COUNTRIES.includes(w)) return { v: w, exact: true };
  const maxd = w.length >= 8 ? 2 : w.length >= 5 ? 1 : 0;
  if (!maxd) return { v: '', exact: false };
  const ranked = COUNTRIES.map((c) => [c, lev(w, c)]).filter((x) => x[1] <= maxd && Math.abs(x[0].length - w.length) <= maxd).sort((a, b) => a[1] - b[1]);
  if (!ranked.length || (ranked[1] && ranked[1][1] === ranked[0][1])) return { v: '', exact: false };
  return { v: ranked[0][0], exact: false };
}

const boxOf = (ws) => ({ x0: Math.min(...ws.map((w) => w.x0)), y0: Math.min(...ws.map((w) => w.y0)), x1: Math.max(...ws.map((w) => w.x1)), y1: Math.max(...ws.map((w) => w.y1)) });

// dates on ONE line of words (the date may be split by OCR: "12/02/ 1983"); each hit keeps the words it was made of
function datesOnLine(lw) {
  let str = '';
  const starts = [];
  lw.forEach((w) => { starts.push(str.length); str += w.text + ' '; });
  return dateCandidates(str).map((c) => ({ v: c.v, ws: lw.filter((w, i) => starts[i] < c.e && starts[i] + w.text.length > c.i) })).filter((c) => c.ws.length);
}

// passport-shaped words on ONE line: { p, strict, ws }.  "VB 1823941" (split) counts; one look-alike letter inside the digits is repaired by normPassport
function passportsOnLine(lw) {
  const out = [];
  const add = (txt, ws) => {
    const t = txt.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!PP_LOOSE.test(t) || trueDigitsOf(t) < 5) return;
    const p = normPassport(t);
    if (isMobileShape(p) || isPhoneLike(t)) return;
    out.push({ p, strict: PP_STRICT.test(p), ws });
  };
  for (let i = 0; i < lw.length; i++) {
    add(lw[i].text, [lw[i]]);
    if (i + 1 < lw.length && /^[A-Za-z]{1,2}$/.test(lw[i].text.trim()) && /^[0-9OISBZDQG]{6,8}$/i.test(lw[i + 1].text.trim())) add(lw[i].text + lw[i + 1].text, [lw[i], lw[i + 1]]);
  }
  return out;
}

// A passport made of DIGITS ONLY (the older Nepali passports: 11305666). passportsOnLine needs letters, so such a passport was invisible to the position
// reader. Used for the Arabic half (where each value has its own cell) - the English cell has its own weak reading below.
// 7-9 digits, not a UAE mobile number; the first part of a split mobile number ("055" + "9386840") is not taken.
function numericPassportsOnLine(lw, hMed) {
  const out = [];
  const digitsOnly = (t) => String(t).replace(/[\s.,]/g, '');
  for (let i = 0; i < lw.length; i++) {
    const t = digitsOnly(lw[i].text);
    if (!/^\d{7,9}$/.test(t) || isMobileShape(t)) continue;
    const touching = lw.filter((o, k) => k !== i && /^\d{2,4}$/.test(digitsOnly(o.text)) && (Math.abs(o.x1 - lw[i].x0) <= 1.5 * hMed || Math.abs(lw[i].x1 - o.x0) <= 1.5 * hMed));
    if (touching.some((o) => isMobileShape(digitsOnly(o.text) + t) || isMobileShape(t + digitsOnly(o.text)))) continue;
    out.push({ p: t, ws: [lw[i]] });
  }
  return out;
}

// ---- where is the worker's block? (lines = groupLines of the page; leftText(L) = the English half of a line) ----
// returns { y0, y1, how, nameRow } or null
function findContractBlock(lines, leftText, leftWords, pitch) {
  const nameLike = (L) => {
    const lw = leftWords(L);
    if (/^[^A-Za-z0-9]*2[^A-Za-z0-9]{0,3}[ ]*name\b/i.test(leftText(L))) return true;
    return lw.length >= 2 && /^\W*2\W*$/.test(lw[0].text) && lev(lettersOf(lw[1].text), 'name') <= 1; // "2. Narne"
  };
  const hits = (L, list) => leftWords(L).filter((w) => list.some(([word, d]) => isLabelWord(w.text, word, d))).length;
  const article = lines.find((L) => leftWords(L).some((w, i) => i < 2 && isLabelWord(w.text, 'article', 2)));
  const above = (L) => !article || L.yc < article.yc;
  // Rows that exist ONLY in part 1 (the employer): "Represented by", "Establishment ...", "Authorized ...", "Emirate", "E-Mail". Part 2 never has them, so the worker's
  // block can never start above the last of them. (When the block was only GUESSED from the "Herein after referred ... Second Party" row counting upward, a bad
  // photo made the guess too high and the employer's nationality / passport were read as the worker's: JORDAN for GHANA.)
  const EMP = [['represented', 3], ['establishment', 3], ['authorized', 3], ['emirate', 2]];
  const empRows = lines.filter((L) => above(L) && (hits(L, EMP) >= 1 || /e-?mail/i.test(leftText(L))));
  const lastEmp = empRows.length ? empRows[empRows.length - 1] : null;
  let nameRow = lines.filter(above).find(nameLike) || null;
  // "Herein after referred to as the First / Second Party ..." rows (clusters of rows close together)
  const afterRows = lines.filter((L) => above(L) && hits(L, [['referred', 3], ['employer', 2], ['employment', 3], ['employee', 2], ['herein', 2], ['refereed', 2]]) >= 2);
  const clusters = [];
  for (const L of afterRows) {
    const c = clusters[clusters.length - 1];
    if (c && L.yc - c[c.length - 1].yc <= 2.6 * pitch) c.push(L); else clusters.push([L]);
  }
  const isSecond = (c) => c.some((L) => leftWords(L).some((w) => isLabelWord(w.text, 'employee', 2) || lev(lettersOf(w.text), 'second') <= 1));
  const isFirst = (c) => !isSecond(c) && c.some((L) => leftWords(L).some((w) => isLabelWord(w.text, 'employer', 2)));
  const firstC = clusters.find(isFirst), secondC = clusters.find((c) => isSecond(c) && (!firstC || c[0].yc > firstC[firstC.length - 1].yc));
  const acad = lines.filter(above).find((L) => hits(L, [['academic', 3], ['qualification', 4]]) >= 1 && (!firstC || L.yc > firstC[firstC.length - 1].yc));
  if (!nameRow) { // "2." lost in a poor photo: the row between the employer's part and the Academic Qualification / Second Party rows whose first words hold "Name" ("Nane", "Narne", "Nine")
    const limit = Math.min(acad ? acad.yc : Infinity, secondC ? secondC[0].yc : Infinity);
    if (Number.isFinite(limit)) {
      nameRow = lines.find((L) => L.yc < limit && L.yc > limit - 12 * pitch && (!lastEmp || L.yc > lastEmp.yc) && hits(L, EMP) === 0 &&
        leftWords(L).some((w, i) => i < 3 && lettersOf(w.text).length >= 3 && lev(lettersOf(w.text), 'name') <= 1)) || null;
    }
  }

  let top = null, how = '';
  if (nameRow) { top = nameRow.yc - 0.4 * pitch; how = 'name'; }
  else if (firstC) { top = firstC[firstC.length - 1].yc + 0.6 * pitch; how = 'after'; }
  else if (acad) { top = acad.yc - 8.2 * pitch; how = 'academic'; }
  else if (secondC) { top = secondC[0].yc - 9.4 * pitch; how = 'second'; }
  if (top == null) return null;
  if (lastEmp && top < lastEmp.yc + 0.6 * pitch) { top = lastEmp.yc + 0.6 * pitch; how = how || 'after'; }
  const bounds = [];
  if (acad) bounds.push(acad.yc + 1.2 * pitch);
  if (secondC) bounds.push(secondC[0].yc - 0.4 * pitch);
  if (article) bounds.push(article.yc - 0.4 * pitch);
  bounds.push(top + 14 * pitch);
  const y1 = Math.min(...bounds.filter((y) => y > top + 3 * pitch));
  return { y0: top, y1: Number.isFinite(y1) ? y1 : top + 14 * pitch, how, nameRow };
}

// words: [{ text, x0, y0, x1, y1 }] of ONE reading ->
//   { sawBlock, how, region, mid, textH, nat, dob, passport, natArBox, cands: { passport: [...], dob: [...], nat: [...] } }
//   each candidate: { v, side: 'en' | 'ar', strict, onLabel, box }      (nat / dob / passport = the best candidate of THIS reading)
// opts.blockMode: the words are an enlarged crop of the block only (no anchors needed);  opts.mid: the page's centre line (English half | Arabic half)
function contractFields(words, opts) {
  opts = opts || {};
  const out = { sawBlock: false, how: '', region: null, mid: 0, textH: 0, natArBox: null, nat: '', dob: '', passport: '', name: '', cands: { passport: [], dob: [], nat: [], name: [] } };
  const ws = (words || []).filter((w) => w.text && w.text.trim()).map((w) => ({ text: w.text.trim(), x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 }));
  if (ws.length < (opts.blockMode ? 6 : 10)) return out;
  const hMed = median(ws.map((w) => w.y1 - w.y0)) || 10;
  const pitch = 1.5 * hMed;
  const mid = opts.mid || (Math.min(...ws.map((w) => w.x0)) + Math.max(...ws.map((w) => w.x1))) / 2; // English half left of it, Arabic half right of it (the photo sits on the line)
  const isLeft = (w) => (w.x0 + w.x1) / 2 < mid;
  const lines = groupLines(ws, Math.max(4, 0.6 * hMed));
  const leftWords = (L) => L.w.filter(isLeft);
  const leftText = (L) => leftWords(L).map((w) => w.text).join(' ');
  out.mid = mid; out.textH = hMed;

  // the WORKER'S NAME: the capitals right of the label "2. Name" in the English half (the Arabic spelling is on the other half and never read).
  // A long name may WRAP onto a second row directly under it: that row (capitals only, no label, no country, no digit) belongs to the name.
  const nameLabelAt = (L) => leftWords(L).findIndex((w, i) => i < 3 && lettersOf(w.text).length >= 3 && lev(lettersOf(w.text), 'name') <= 1);
  const LABELISH = [['nationality', 3], ['passport', 3], ['telephone', 3], ['academic', 3], ['qualification', 4], ['number', 2], ['birth', 1], ['herein', 2], ['article', 2]];
  const readName = (L) => {
    const k = nameLabelAt(L);
    if (k < 0) return null;
    const lwL = leftWords(L);
    let ws = lwL.slice(k + 1).filter((w) => /[A-Za-z]/.test(w.text));
    if (!ws.length) return null;
    const rowsBelow = lines.filter((M) => M !== L && M.yc > L.yc + 0.5 * pitch && M.yc < L.yc + 1.6 * pitch);
    for (const M of rowsBelow.slice(0, 1)) {
      const mw = leftWords(M);
      const txt = mw.map((w) => w.text).join(' ');
      const caps = mw.filter((w) => /^[A-Z][A-Z'.-]*$/.test(w.text.replace(/[^A-Za-z'.-]/g, '')) && !/[a-z]/.test(w.text));
      const labelish = mw.some((w) => LABELISH.some(([word, d]) => isLabelWord(w.text, word, d)) || /^(?:date|of)$/i.test(w.text));
      const country = mw.some((w) => closestCountry(w.text).v);
      if (mw.length && caps.length === mw.length && !labelish && !country && !/\d/.test(txt) && !datesOnLine(mw).length) ws = ws.concat(mw);
    }
    const v = plausibleName(ws.map((w) => w.text).join(' '));
    return v ? { v, box: boxOf(ws) } : null;
  };
  const addName = (L) => { const n = L && readName(L); if (n) out.cands.name.push({ v: n.v, side: 'en', strict: true, onLabel: true, box: n.box }); };

  let block;
  if (opts.blockMode) {
    addName(lines.find((L) => nameLabelAt(L) >= 0 && leftWords(L).length >= 2) || null);
    block = lines.slice();
  } else {
    const f = findContractBlock(lines, leftText, leftWords, pitch);
    if (!f) return out;
    addName(f.nameRow);
    block = lines.filter((L) => L !== f.nameRow && L.yc > f.y0 && L.yc < f.y1);
    out.how = f.how;
    out.region = { x0: Math.min(...ws.map((w) => w.x0)), x1: Math.max(...ws.map((w) => w.x1)), y0: f.y0, y1: f.y1 };
  }
  // the name row ("2. Name HENRY NABIMANYA") is never a nationality: drop a top row that carries the word Name
  if (block.length && leftWords(block[0]).some((w, i) => i < 3 && lev(lettersOf(w.text), 'name') <= 1)) block = block.slice(1);
  if (!block.length) return out;
  out.sawBlock = true;
  if (opts.blockMode) out.how = 'block';

  const lw = [].concat(...block.map(leftWords));
  const natLabel = lw.find((w) => isLabelWord(w.text, 'nationality', 3));
  const ppLabel = lw.find((w) => isLabelWord(w.text, 'passport', 3));
  const onRow = (L, lab) => !!lab && Math.abs(L.yc - ((lab.y0 + lab.y1) / 2)) <= 0.9 * pitch;

  // pass 1: passports and birth dates (both halves)
  for (const L of block) {
    const left = leftWords(L), right = L.w.filter((w) => !isLeft(w));
    for (const [side, ww] of [['en', left], ['ar', right]]) {
      for (const c of passportsOnLine(ww)) out.cands.passport.push({ v: c.p, side, strict: c.strict, onLabel: side === 'en' && onRow(L, ppLabel), box: boxOf(c.ws) });
      if (side === 'ar') for (const c of numericPassportsOnLine(ww, hMed)) out.cands.passport.push({ v: c.p, side, strict: false, onLabel: false, box: boxOf(c.ws) }); // digits-only passport (Nepal)
      // the English cell on the Passport label's row whose shape is odd (a letter read as a digit: "400643724"): kept, but only as a weak candidate
      if (side === 'en' && onRow(L, ppLabel)) {
        const tel = ww.find((x) => isLabelWord(x.text, 'telephone', 3));
        for (const w of ww) {
          if (tel && w.x0 >= tel.x0 - 2) continue;
          const t = w.text.toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (t.length >= 7 && t.length <= 10 && trueDigitsOf(t) >= 6 && !isMobileShape(t) && !isPhoneLike(t) && w.x0 > ppLabel.x1 - 2 && !out.cands.passport.some((c) => c.v === t)) {
            out.cands.passport.push({ v: normPassport(t), side, strict: false, onLabel: true, box: boxOf([w]) });
          }
        }
      }
      for (const c of datesOnLine(ww)) out.cands.dob.push({ v: c.v, side, strict: true, onLabel: false, box: boxOf(c.ws), yc: L.yc });
    }
  }
  const dateEn = out.cands.dob.filter((c) => c.side === 'en')[0] || null;
  const dateAr = out.cands.dob.filter((c) => c.side === 'ar')[0] || null;
  // the Arabic nationality sits on the row of the Arabic birth date, to the right of it (reader.js can read that cell with the Arabic reader)
  if (dateAr) {
    const right = Math.max(...ws.map((w) => w.x1));
    out.natArBox = { x0: dateAr.box.x1 + 0.5 * hMed, x1: right, y0: dateAr.box.y0 - 0.7 * hMed, y1: dateAr.box.y1 + 0.7 * hMed };
  }

  // pass 2: nationality (English half): capitals on the Nationality label's row, or on the birth date's row to the LEFT of the date
  const onDateRow = (L, w) => !!dateEn && Math.abs(L.yc - dateEn.yc) <= 1.3 * pitch && w.x1 <= dateEn.box.x0;
  for (const L of block) {
    const caps = leftWords(L).filter((w) => /^[A-Z]{3,}$/.test(w.text.replace(/[^A-Za-z]/g, '')) && !/[a-z]/.test(w.text));
    const label = onRow(L, natLabel);
    for (let i = 0; i < caps.length; i++) {
      const row = label || onDateRow(L, caps[i]);
      const two = i + 1 < caps.length && caps[i + 1].x0 - caps[i].x1 <= 2.5 * hMed ? closestCountry(caps[i].text + ' ' + caps[i + 1].text) : { v: '' };
      const one = closestCountry(caps[i].text);
      const onDate = onDateRow(L, caps[i]); // on the birth date's row = certainly the WORKER's (the employer's part has no birth date)
      if (two.v) { out.cands.nat.push({ v: two.v, side: 'en', strict: !!two.exact, onLabel: row, onDate, box: boxOf([caps[i], caps[i + 1]]) }); i++; }
      else if (one.v) out.cands.nat.push({ v: one.v, side: 'en', strict: one.exact, onLabel: row, onDate, box: boxOf([caps[i]]) });
      else if (row && caps[i].text.replace(/[^A-Z]/g, '').length >= 4) out.cands.nat.push({ v: caps[i].text.replace(/[^A-Z]/g, ''), side: 'en', strict: false, unknown: true, onLabel: true, onDate, box: boxOf([caps[i]]) });
    }
  }
  // a block found by the name row is the most reliable; one only guessed from the row below it the least
  const trust = { name: 1, block: 1, after: 0.9, academic: 0.75, second: 0.6 }[out.how] || 0.7;
  for (const k of ['passport', 'dob', 'nat']) out.cands[k].forEach((c) => { c.trust = trust; });
  const best = pickContract([out]);
  out.nat = best.nat; out.dob = best.dob; out.passport = best.passport; out.name = best.name;
  return out;
}

// weight of one sighting: the English cell on the label's row is the most trusted; the Arabic half is a second, independent sighting
const sightW = (c) => (c.side === 'ar' ? 0.9 : 1) * (c.onLabel ? 1.2 : 1) * (c.onDate ? 1.25 : 1) * (c.strict === false ? 0.5 : 1) * (c.unknown ? 0.6 : 1) * (c.trust || 1);

// the digit-by-digit weighted vote of same-length strings that differ by a slip or two
function weightedCharVote(list) { // [{ v, w }]
  let out = '';
  for (let i = 0; i < list[0].v.length; i++) {
    const m = new Map();
    list.forEach((c) => m.set(c.v[i], (m.get(c.v[i]) || 0) + c.w));
    out += [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return out;
}

// several readings (and close-up re-readings) -> ONE value per field.
// tries: [ { cands: { passport, dob, nat } } ]   extra: { passport: [strings], dob: [strings], nat: [strings] }  (close-up readings of a cell: they vote as full sightings)
// returns { passport, dob, nat, sure: { passport, dob, nat }, boxes: { passport, dob }, boxesAr: { passport, dob }, seen: { passport, dob, nat } }
function pickContract(tries, extra) {
  extra = extra || {};
  const res = { passport: '', dob: '', nat: '', name: '', sure: { passport: false, dob: false, nat: false, name: false }, boxes: { passport: null, dob: null, nat: null, name: null }, boxesAr: { passport: null, dob: null }, seen: { passport: 0, dob: 0, nat: 0, name: 0 }, exactNat: false };
  for (const field of ['nat', 'passport', 'dob']) { // the nationality first: its passport shape repairs the passport sightings
    const list = [];
    for (const t of tries) for (const c of (t.cands && t.cands[field]) || []) list.push({ v: c.v, w: sightW(c), box: c.box, side: c.side, exact: c.strict !== false && !c.unknown, x: false });
    for (const v of (extra[field] || [])) if (v) list.push({ v, w: 1, exact: true, x: true }); // x = a close-up of a cell that an earlier reading had already found
    if (field === 'passport' && res.nat) for (const c of list) { c.v = fixByShape(c.v, res.nat); const fit = passportFits(c.v, res.nat); if (fit === true) c.w *= 1.3; else if (fit === false) c.w *= 0.3; }
    if (!list.length) continue;
    const by = new Map();
    list.forEach((c) => { const e = by.get(c.v) || { v: c.v, w: 0, n: 0, ni: 0, nx: 0, box: null, exact: false }; e.w += c.w; e.n++; if (c.x) e.nx++; else e.ni++; if (c.exact) e.exact = true; if (!e.box && c.box && c.side !== 'ar') e.box = c.box; by.set(c.v, e); });
    const ranked = [...by.values()].sort((a, b) => b.w - a.w || b.n - a.n);
    let top = ranked[0];
    const second = ranked[1] ? ranked[1].w : 0;
    // "sure" needs INDEPENDENT confirmation: two readings of the page, or one reading plus several close-ups (the close-ups of one cell repeat the same slip:
    // a date read as 02/12/1991 was confirmed by its own close-ups and saved as certain)
    let sure = top.n >= 2 && top.w >= 1.6 * second && ((top.ni || 0) >= 2 || ((top.ni || 0) >= 1 && (top.nx || 0) >= 3));
    if (field === 'passport' && res.nat && passportFits(top.v, res.nat) === false) sure = false; // a passport that does not look like one of this country's: a person checks it
    if (field === 'passport' && !sure) { // one digit read differently in different readings: vote digit by digit over the same-length candidates (they stay "check" unless the winner is the same string)
      const near = ranked.filter((r) => r.v.length === top.v.length && [...r.v].filter((ch, k) => ch !== top.v[k]).length <= 2);
      if (near.length >= 3) {
        const voted = weightedCharVote(near);
        if (voted !== top.v) top = { v: fixByShape(voted, res.nat), w: top.w, n: top.n, box: top.box };
        else sure = top.n >= 2;
      }
    }
    res[field] = top.v;
    res.sure[field] = sure;
    res.seen[field] = top.n;
    if (field === 'nat') { res.exactNat = !!(by.get(top.v) || {}).exact; res.boxes.nat = top.box || (ranked.find((r) => r.box) || {}).box || null; }
    if (field !== 'nat') {
      res.boxes[field] = top.box || (ranked.find((r) => r.box) || {}).box || null;
      const ham = (a, b) => (a.length === b.length ? [...a].filter((ch, k) => ch !== b[k]).length : 99); // the cell of the SAME value in the Arabic half: a second, independent picture for the close-up reading
      const ar = list.filter((c) => c.side === 'ar' && c.box).sort((a, b) => ham(a.v, top.v) - ham(b.v, top.v))[0];
      res.boxesAr[field] = ar && ham(ar.v, top.v) <= 2 ? ar.box : null;
    }
  }
  // the NAME: readings with the same number of words vote word by word (one reading slipped on a letter, the others did not); the group with the most weight wins
  const nl = [];
  for (const t of tries) for (const c of (t.cands && t.cands.name) || []) nl.push({ v: c.v, w: 1, box: c.box });
  for (const v of (extra.name || [])) if (v) nl.push({ v, w: 1 });
  if (nl.length) {
    const groups = new Map();
    nl.forEach((c) => { const k = c.v.split(' ').length; const g = groups.get(k) || { k, items: [], w: 0 }; g.items.push(c); g.w += c.w; groups.set(k, g); });
    const g = [...groups.values()].sort((a, b) => b.w - a.w || b.k - a.k)[0];
    const words = [];
    let unanimous = true;
    for (let i = 0; i < g.k; i++) {
      const m = new Map();
      g.items.forEach((c) => { const t = c.v.split(' ')[i]; m.set(t, (m.get(t) || 0) + c.w); });
      const ranked = [...m.entries()].sort((a, b) => b[1] - a[1]);
      words.push(ranked[0][0]);
      if (ranked.length > 1) unanimous = false;
    }
    res.name = words.join(' ');
    res.seen.name = g.items.length;
    res.sure.name = g.items.length >= 2 && unanimous && nl.length === g.items.length; // any disagreement (even 2 against 1) = a person looks
    res.boxes.name = (g.items.find((c) => c.v === res.name && c.box) || g.items.find((c) => c.box) || {}).box || null;
  }
  return res;
}

module.exports = { formFields, findHeads, columnOf, contractFields, pickContract, closestCountry, findContractBlock };