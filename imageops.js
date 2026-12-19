// imageops.js - small image helpers that work on plain 8-bit grayscale pixel buffers
// (no extra libraries; reader.js feeds them pixels from "sharp").

// Highlighted (selected) text is light text on a dark band. Tesseract loses it, so find those dark
// bands and flip them to dark-on-light.
function invertHighlights(data, W, H) {
  const out = Buffer.from(data);
  const dark = (v) => v < 110;
  const rowFrac = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    let c = 0;
    for (let x = 0; x < W; x++) if (dark(data[y * W + x])) c++;
    rowFrac[y] = c / W;
  }
  const minBand = Math.max(10, Math.round(H * 0.03));
  let y = 0;
  const found = [];
  while (y < H) {
    if (rowFrac[y] > 0.28) {
      const y0 = y;
      while (y < H && rowFrac[y] > 0.28) y++;
      if (y - y0 >= minBand) {
        const bh = y - y0;
        // runs of columns that are mostly dark in this band; light digits break a run, so nearby runs are joined
        const runs = [];
        let runStart = -1;
        for (let x = 0; x <= W; x++) {
          let isDark = false;
          if (x < W) {
            let c = 0;
            for (let yy = y0; yy < y; yy++) if (dark(data[yy * W + x])) c++;
            isDark = c / bh > 0.5;
          }
          if (isDark && runStart < 0) runStart = x;
          if (!isDark && runStart >= 0) { runs.push([runStart, x]); runStart = -1; }
        }
        const joinGap = Math.max(20, Math.round(W * 0.05));
        const merged = [];
        for (const r of runs) {
          const last = merged[merged.length - 1];
          if (last && r[0] - last[1] <= joinGap) last[1] = r[1]; else merged.push([r[0], r[1]]);
        }
        for (const [a, b] of merged) {
          if (b - a > W * 0.1) {
            for (let yy = y0; yy < y; yy++) for (let xx = a; xx < b; xx++) out[yy * W + xx] = 255 - out[yy * W + xx];
            found.push([a, y0, b, y]);
          }
        }
      }
    } else y++;
  }
  return { data: out, bands: found };
}

// Find the text columns of a sheet / table (vertical white gaps). Returns [[x0, x1], ...]
// Table border lines are ignored: rows that are dark across most of the width are horizontal rules,
// and columns that are dark from top to bottom are vertical rules.
function findColumns(data, W, H) {
  const valid = [];
  for (let y = 0; y < H; y++) {
    let c = 0;
    for (let x = 0; x < W; x++) if (data[y * W + x] < 140) c++;
    if (c / W <= 0.5) valid.push(y);
  }
  if (valid.length < 5) return [];
  const ink = new Array(W).fill(0);
  for (const y of valid) {
    const row = y * W;
    for (let x = 0; x < W; x++) if (data[row + x] < 140) ink[x]++;
  }
  const has = (x) => ink[x] >= Math.max(2, 0.004 * valid.length) && ink[x] < 0.85 * valid.length;
  const minGap = Math.max(24, Math.round(0.02 * W));
  const segs = [];
  let start = -1, lastInk = -1;
  for (let x = 0; x < W; x++) {
    if (has(x)) {
      if (start < 0) start = x;
      lastInk = x;
    } else if (start >= 0 && x - lastInk >= minGap) {
      segs.push([start, lastInk + 1]);
      start = -1;
    }
  }
  if (start >= 0) segs.push([start, lastInk + 1]);
  return segs.filter((s) => s[1] - s[0] >= 10);
}

// Turn OCR words (with positions) from several column strips into one text line per table row,
// cells separated by 3 spaces. words: [{ text, x0, y0, x1, y1, strip }]
function buildGrid(words) {
  const ws = words.filter((w) => w.text && w.text.trim());
  if (!ws.length) return '';
  const hs = ws.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  const tol = Math.max(4, 0.6 * hs[Math.floor(hs.length / 2)]);
  ws.sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
  const rows = [];
  for (const w of ws) {
    const yc = (w.y0 + w.y1) / 2;
    const last = rows[rows.length - 1];
    if (last && Math.abs(yc - last.yc) <= tol) {
      last.words.push(w);
      last.yc = (last.yc * (last.words.length - 1) + yc) / last.words.length;
    } else rows.push({ yc, words: [w] });
  }
  return rows
    .map((r) => {
      r.words.sort((a, b) => a.x0 - b.x0);
      let line = '';
      r.words.forEach((w, i) => {
        if (i) line += r.words[i - 1].strip === w.strip ? ' ' : '   ';
        line += w.text.trim();
      });
      return line;
    })
    .join('\n');
}

// How "readable" an OCR result is: known words + long numbers + OCR confidence
const KEYWORDS = /\b(?:uid|u\.?\s?i\.?\s?d|unified|passport|nationality|labou?r|lcn?|card|entry|permit|birth|employer|profession|otp|name|number)\b/gi;
function scoreText(text, confidence) {
  const hits = new Set((text.match(KEYWORDS) || []).map((s) => s.toLowerCase())).size;
  const digitRuns = (text.match(/\d{6,}/g) || []).length;
  return { hits, digitRuns, score: hits * 25 + (confidence || 0) + Math.min(digitRuns, 10) * 3 };
}


// ---------------------------------------------------------------------------------------------
// Helpers used by reader.js (otsu / estimateTextHeight / analyzeTable / whiten)
// ---------------------------------------------------------------------------------------------

// Otsu threshold of an 8-bit grayscale buffer: pixels above it are "paper", below it "ink"
function otsu(data) {
  const hist = new Array(256).fill(0);
  for (let i = 0; i < data.length; i++) hist[data[i]]++;
  const total = data.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, best = 0, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

// Longest run of dark pixels in one row / column, bridging gaps of up to `gap` light pixels
function longestRun(get, n, gap) {
  let best = 0, start = -1, last = -1;
  for (let i = 0; i < n; i++) {
    if (get(i)) {
      if (start < 0 || i - last > gap + 1) start = i;
      last = i;
      if (last - start + 1 > best) best = last - start + 1;
    }
  }
  return best;
}

// Table lines: horizontal rules (a long dark run along a row) and vertical rules (a long dark run down a column).
// Text can not make such a long unbroken run, a line can. Returns { h: [[y0, y1]...], v: [[x0, x1]...] }
function findRules(data, W, H) {
  const dark = (v) => v < 140;
  const band = (flags) => {
    const out = [];
    let s = -1;
    for (let i = 0; i <= flags.length; i++) {
      if (i < flags.length && flags[i]) { if (s < 0) s = i; }
      else if (s >= 0) { out.push([s, i - 1]); s = -1; }
    }
    return out;
  };
  const rowFlag = new Array(H), colFlag = new Array(W);
  for (let y = 0; y < H; y++) rowFlag[y] = longestRun((x) => dark(data[y * W + x]), W, 3) >= 0.2 * W;
  for (let x = 0; x < W; x++) colFlag[x] = longestRun((y) => dark(data[y * W + x]), H, 3) >= 0.35 * H;
  return { h: band(rowFlag), v: band(colFlag) };
}

// Paint table lines white (grow = extra pixels around each line)
function whiten(data, W, H, rules, grow) {
  const g = grow || 0;
  for (const [a, b] of rules.h) {
    for (let y = Math.max(0, a - g); y <= Math.min(H - 1, b + g); y++) data.fill(255, y * W, (y + 1) * W);
  }
  for (const [a, b] of rules.v) {
    for (let x = Math.max(0, a - g); x <= Math.min(W - 1, b + g); x++) for (let y = 0; y < H; y++) data[y * W + x] = 255;
  }
}

// A table picture -> its text columns and its lines. data = black/white or grayscale pixels.
// Returns { segs: [[x0, x1]...], rules }
function analyzeTable(data, W, H) {
  const rules = findRules(data, W, H);
  const copy = Buffer.from(data);
  whiten(copy, W, H, rules, 2);
  return { segs: findColumns(copy, W, H), rules };
}

// Typical height of a text line in pixels (table lines are ignored); 0 when it can not be told
function estimateTextHeight(data, W, H) {
  const t = otsu(data);
  const rules = findRules(data, W, H);
  const copy = Buffer.from(data);
  whiten(copy, W, H, rules, 2);
  const ink = new Array(H).fill(0);
  for (let y = 0; y < H; y++) { let c = 0; for (let x = 0; x < W; x++) if (copy[y * W + x] < t) c++; ink[y] = c; }
  const min = Math.max(2, 0.004 * W);
  const runs = [];
  let s = -1;
  for (let y = 0; y <= H; y++) {
    if (y < H && ink[y] >= min) { if (s < 0) s = y; }
    else if (s >= 0) { if (y - s >= 6) runs.push(y - s); s = -1; }
  }
  if (!runs.length) return 0;
  runs.sort((a, b) => a - b);
  return runs[Math.floor(runs.length / 2)];
}

module.exports = { invertHighlights, findColumns, buildGrid, scoreText, otsu, estimateTextHeight, analyzeTable, whiten, findRules };
