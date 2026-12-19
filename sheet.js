// sheet.js - turns the OCR of a table (read one column at a time) into UID / LC rows.
// Pure logic, no OCR and no images in here, so it can be tested on its own.
//
// What it solves:
//  * a name that wraps onto 2-3 lines: the UID is printed on the first line and the LC on the last line
//    of the same row. Rows are matched by POSITION (top to bottom), never by "same text line".
//  * a number read differently in different attempts: every number column is read 2-3 times and the
//    attempts vote (digit by digit when needed). Rows where the votes disagree are flagged for review.
//  * extra columns (Phone, SI, Visa status...) are ignored; columns are named by their header.

const { cellNum, labelOf, headerOrder, lcLike, lcShape, NONE, CHECK } = require('./extract');

const median = (a) => {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};
const validLen = (n) => /^\d{7,10}$/.test(n); // UID 7-9 digits, LC 9-10

// OCR words of ONE column strip -> the numbers in it, each with its vertical position.
// words: [{ text, x0, y0, x1, y1 }]   returns: [{ n, flag, y, h, x }]
function numericItems(words) {
  const ws = words
    .filter((w) => w.text && w.text.trim())
    .map((w) => ({ text: w.text.trim(), x0: w.x0, yc: (w.y0 + w.y1) / 2, h: w.y1 - w.y0 }));
  if (!ws.length) return [];
  ws.sort((a, b) => a.yc - b.yc);
  const tol = Math.max(4, 0.6 * median(ws.map((w) => w.h)));
  const lines = [];
  for (const w of ws) {
    const L = lines[lines.length - 1];
    if (L && Math.abs(w.yc - L.yc) <= tol) { L.w.push(w); L.yc = L.w.reduce((s, x) => s + x.yc, 0) / L.w.length; }
    else lines.push({ yc: w.yc, w: [w] });
  }
  const digitLike = /^[0-9OoDQIl|!SsBZzGg.,]+$/; // a split number may carry one look-alike slip (checked by cellNum)
  const items = [];
  for (const L of lines) {
    L.w.sort((a, b) => a.x0 - b.x0);
    const toks = L.w.map((w) => w.text);
    const h = median(L.w.map((w) => w.h));
    let got = null;
    if (toks.length > 1 && toks.every((t) => digitLike.test(t))) { // OCR split one number in two: "118 309187"
      const c = cellNum(toks.join(''));
      if (c) got = [c];
    }
    if (!got) got = toks.map((t) => cellNum(t)).filter(Boolean);
    for (const c of got) items.push({ n: c.n, flag: c.flag, y: L.yc, h, x: L.w[0].x0 });
  }
  return items;
}

// ---- Letters + digits mixed (MB326611016AE, 9S1F1BD53HH818 ...) are never a UID / LC ----
// The digits-only OCR pass FORCES letters into digits, so such a word would come back as a fake number.
// We find those words in the NORMAL reading (letters allowed) and blank their place in every digits-only reading.
// words: [{ text, x0, y0, x1, y1 }]
const hasLetter = (t) => /[A-Za-z]/.test(t);
const hasDigit = (t) => /\d/.test(t);
// one look-alike letter inside an otherwise numeric word = an OCR slip of a real number (low-resolution photos), NOT an alphanumeric code
const isSlipWord = (t) => /^[0-9OoDQIl|!SsBZzGg]+$/.test(t) && (t.match(/\d/g) || []).length === t.length - 1;
function alnumBoxes(words) {
  const ws = (words || []).filter((w) => w.text && w.text.trim());
  const boxes = [];
  for (const w of ws) {
    const t = w.text.trim();
    if (t.length >= 6 && hasLetter(t) && hasDigit(t) && !isSlipWord(t)) boxes.push({ x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1 });
  }
  // a pure-digit piece glued to a letter word on the same line (OCR split "MB" + "326611016" + "AE") is part of it
  for (const w of ws) {
    const t = w.text.trim();
    if (!/^[\d.,]+$/.test(t)) continue;
    const h = Math.max(1, w.y1 - w.y0);
    const yc = (w.y0 + w.y1) / 2;
    const glued = ws.some((o) => o !== w && hasLetter(o.text) && Math.abs((o.y0 + o.y1) / 2 - yc) <= 0.6 * h &&
      Math.max(o.x0 - w.x1, w.x0 - o.x1) <= 0.5 * h && o.text.trim().length <= 4);
    if (glued) boxes.push({ x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1 });
  }
  return boxes;
}
function dropAlnum(words, boxes) {
  if (!boxes || !boxes.length) return words;
  return words.filter((w) => {
    const xc = (w.x0 + w.x1) / 2, yc = (w.y0 + w.y1) / 2;
    return !boxes.some((b) => xc >= b.x0 - 3 && xc <= b.x1 + 3 && yc >= b.y0 - 0.25 * (b.y1 - b.y0) && yc <= b.y1 + 0.25 * (b.y1 - b.y0));
  });
}

// Same-length numbers: pick each digit by majority (earlier = more trusted wins ties)
function charVote(cands) {
  let out = '';
  for (let i = 0; i < cands[0].length; i++) {
    const m = new Map();
    cands.forEach((c, k) => m.set(c[i], (m.get(c[i]) || 0) + 1 - k * 1e-3));
    out += [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return out;
}

// Several reads of the same column -> one list of numbers.
// reads: [ [ {n, y, h, flag} ... ], ... ]  (most trusted read first)
function consensus(reads, tol) {
  const total = reads.length;
  const items = [];
  reads.forEach((r, ri) => r.forEach((it) => items.push(Object.assign({}, it, { ri }))));
  items.sort((a, b) => a.y - b.y);
  const clusters = [];
  for (const it of items) {
    const c = clusters[clusters.length - 1];
    if (c && it.y - c.y <= tol && !c.items.some((x) => x.ri === it.ri)) {
      c.items.push(it);
      c.y = c.items.reduce((s, x) => s + x.y, 0) / c.items.length;
    } else clusters.push({ y: it.y, items: [it] });
  }
  const out = [];
  for (const c of clusters) {
    const byN = new Map();
    for (const it of c.items) byN.set(it.n, (byN.get(it.n) || 0) + 1);
    const firstRead = (n) => Math.min(...c.items.filter((x) => x.n === n).map((x) => x.ri));
    const ranked = [...byN.entries()].sort((a, b) => b[1] - a[1] || firstRead(a[0]) - firstRead(b[0]));
    const best = ranked[0];
    const h = median(c.items.map((x) => x.h));
    let n, flag;
    if (total === 1) {
      n = best[0]; flag = c.items[0].flag;
    } else if (best[1] >= 2 && best[1] > (ranked[1] ? ranked[1][1] : 0)) {
      n = best[0]; flag = false; // the reads agree
    } else {
      const cands = c.items.slice().sort((a, b) => a.ri - b.ri).map((x) => x.n);
      if (cands.length >= 3 && cands.every((x) => x.length === cands[0].length)) n = charVote(cands);
      else n = cands.find(validLen) || cands[0];
      flag = true; // the reads disagree, or only one of them saw this number
      if (!validLen(n) && best[1] < 2) continue; // seen once and not even number-shaped: noise
    }
    if (!validLen(n)) flag = true;
    out.push({ n, y: c.y, h, flag });
  }
  return out;
}

// Match the UID column with the LC column by position, top to bottom (monotone alignment).
// Cost of a pair = vertical distance in lines; leaving a number alone costs more than any sensible pair,
// so a wrapped row (UID top, LC 1-3 lines lower) still pairs up, and one missing number does not shift the rest.
function pairByPosition(A, B, lineH) {
  const G = 2.5;     // cost of an unpaired number
  const MAXD = 3.2;  // furthest apart (in lines) two numbers may be and still be one row
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const bk = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 1 pair, 2 skip A, 3 skip B
  for (let i = 1; i <= n; i++) { dp[i][0] = i * G; bk[i][0] = 2; }
  for (let j = 1; j <= m; j++) { dp[0][j] = j * G; bk[0][j] = 3; }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let best = dp[i - 1][j] + G, b = 2;
      if (dp[i][j - 1] + G < best) { best = dp[i][j - 1] + G; b = 3; }
      const d = Math.abs(A[i - 1].y - B[j - 1].y) / lineH;
      if (d <= MAXD && dp[i - 1][j - 1] + d <= best) { best = dp[i - 1][j - 1] + d; b = 1; }
      dp[i][j] = best; bk[i][j] = b;
    }
  }
  const out = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    const b = bk[i][j];
    if (b === 1) { out.push({ uid: A[i - 1].n, lc: B[j - 1].n, flag: A[i - 1].flag || B[j - 1].flag, y: A[i - 1].y }); i--; j--; }
    else if (b === 2) { out.push({ uid: A[i - 1].n, lc: '', flag: true, y: A[i - 1].y }); i--; }
    else { out.push({ uid: '', lc: B[j - 1].n, flag: true, y: B[j - 1].y }); j--; }
  }
  return out.reverse();
}

const OTHER_HEAD = /phone|mobile|contact|\btel\b|passport|emirates|\beid\b|visa|policy|amount|salary|serial|\bsl\b|\bsr\b|s\.?\s?no|date|\bref/i;
const lcShare = (c) => c.items.reduce((t, x) => t + (lcLike(x.n) ? 1 : lcShape(x.n) ? 0.6 : 0), 0) / Math.max(1, c.items.length); // how LC-like the numbers of a column are (digit rules + config.js prefixes)
const biggest = (arr) => arr.slice().sort((a, b) => b.items.length - a.items.length)[0] || null;

// Which strip is the UID column and which is the LC column?  Named by the header words above the numbers;
// if a header was not readable, by elimination, then by the look of the numbers (LC starts with 1 and has second digit 1-5; see lcShape in extract.js),
// then by the header order seen in the whole-picture read.
function assignColumns(cols, order) {
  const numeric = cols.filter((c) => c.items.length >= 2 || (c.items.length >= 1 && (c.label === 'UID' || c.label === 'LC')));
  let uid = biggest(numeric.filter((c) => c.label === 'UID'));
  let lc = biggest(numeric.filter((c) => c.label === 'LC'));
  const rest = numeric.filter((c) => c !== uid && c !== lc && c.label !== 'UID' && c.label !== 'LC' && !OTHER_HEAD.test(c.head));
  let certain = true;
  if (!uid && !lc) {
    certain = false;
    if (rest.length >= 2) {
      const pick = rest.slice().sort((a, b) => b.items.length - a.items.length).slice(0, 2).sort((a, b) => a.idx - b.idx);
      const [p, q] = pick;
      const lp = lcShare(p), lq = lcShare(q);
      if (lp - lq >= 0.3) { lc = p; uid = q; }
      else if (lq - lp >= 0.3) { lc = q; uid = p; }
      else if (order === 'LC_FIRST') { lc = p; uid = q; }
      else { uid = p; lc = q; }
    } else if (rest.length === 1) uid = rest[0];
  } else if (!lc && rest.length === 1) lc = rest[0];     // UID found by its header, the only other number column is LC
  else if (!uid && rest.length === 1) uid = rest[0];     // LC found by its header, the only other number column is UID
  return { uid, lc, certain };
}

// Words above the first number of a strip = its header text
function headOf(words, items) {
  const firstY = items.length ? Math.min(...items.map((i) => i.y - i.h / 2)) : Infinity;
  return words
    .filter((w) => w.text && w.y1 <= firstY + 2)
    .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)
    .map((w) => w.text)
    .join(' ');
}

// strips: [{ idx, head, reads: [ [items from read 1], [items from read 2], ... ] }]   (most trusted read first)
// returns { text, pairs, hasUid, hasLc, certain } or null when the table cannot be understood
function sheetFromStrips(strips, baseText) {
  const heights = [];
  strips.forEach((s) => s.reads.forEach((r) => r.forEach((it) => heights.push(it.h))));
  const h = median(heights) || 30;
  const tol = Math.max(4, 0.6 * h);

  const cols = strips.map((s) => {
    const items = s.reads.length ? consensus(s.reads, tol) : [];
    // two numbers on the same line in one strip = the columns were not separated: give up (plain reading is used)
    const widest = s.reads.slice().sort((a, b) => b.length - a.length)[0] || [];
    const sorted = widest.slice().sort((a, b) => a.y - b.y);
    let sameLine = 0;
    for (let k = 1; k < sorted.length; k++) if (Math.abs(sorted[k].y - sorted[k - 1].y) <= tol) sameLine++;
    return { idx: s.idx, head: s.head || '', label: labelOf(s.head || ''), items, merged: sorted.length >= 3 && sameLine / sorted.length >= 0.3 };
  });
  if (cols.some((c) => c.merged && c.items.length >= 3)) return null;

  const { uid, lc, certain } = assignColumns(cols, headerOrder(baseText || ''));
  if (!uid && !lc) return null;

  const lineH = 1.5 * h;
  let pairs;
  if (uid && lc) pairs = pairByPosition(uid.items, lc.items, lineH);
  else if (uid) pairs = uid.items.map((x) => ({ uid: x.n, lc: '', flag: x.flag, y: x.y }));
  else pairs = lc.items.map((x) => ({ uid: '', lc: x.n, flag: x.flag, y: x.y }));
  // A UID with no LC followed directly by an LC with no UID (nothing between them) is ONE row whose name wrapped
  // over many lines: join them, whatever the distance (flagged so a human can look)
  pairs.sort((p, q) => p.y - q.y); // top to bottom
  for (let k = 0; k < pairs.length - 1; k++) {
    if (pairs[k].uid && !pairs[k].lc && !pairs[k + 1].uid && pairs[k + 1].lc) {
      pairs[k] = { uid: pairs[k].uid, lc: pairs[k + 1].lc, flag: true, y: pairs[k].y };
      pairs.splice(k + 1, 1);
    }
  }
  if (!certain) pairs.forEach((p) => { p.flag = true; }); // neither header was readable: columns are a best guess

  let text;
  const cell = (v) => v || NONE;
  const mark = (p) => (p.flag ? '   ' + CHECK : '');
  if (uid && lc) text = 'UID   LC\n' + pairs.map((p) => cell(p.uid) + '   ' + cell(p.lc) + mark(p)).join('\n');
  else if (uid) text = 'UID\n' + pairs.map((p) => p.uid + mark(p)).join('\n');
  else text = 'LC\n' + pairs.map((p) => p.lc + mark(p)).join('\n');
  return { text, pairs, hasUid: !!uid, hasLc: !!lc, certain };
}

// how good a reading of a sheet looks (used to choose between the column reading and the plain reading)
function sheetScore(f) {
  let s = 0;
  for (const p of f.pairs) {
    for (const v of [p.uid, p.lc]) if (v) s += validLen(v) ? 1 : -1;
    if (p.flag) s -= 0.5;
  }
  return s;
}

// Several reads of ONE value (e.g. the LC of an establishment paper): majority, else digit by digit. -> { value, sure }
function voteStrings(list) {
  const c = list.filter(Boolean);
  if (!c.length) return { value: '', sure: false };
  const counts = new Map();
  c.forEach((x) => counts.set(x, (counts.get(x) || 0) + 1));
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked[0][1] >= 2 && (!ranked[1] || ranked[0][1] > ranked[1][1])) return { value: ranked[0][0], sure: true };
  if (c.length === 1) return { value: c[0], sure: false };
  if (c.length >= 3 && c.every((x) => x.length === c[0].length)) return { value: charVote(c), sure: false };
  return { value: c[0], sure: false };
}

module.exports = { alnumBoxes, dropAlnum, numericItems, consensus, pairByPosition, assignColumns, headOf, sheetFromStrips, sheetScore, voteStrings };
