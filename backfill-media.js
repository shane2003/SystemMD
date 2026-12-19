// backfill-media.js - one-time helper: fills the "Media File" column for rows that were saved BEFORE the column existed.
//
// The listener saves, next to every photo / PDF in the media folder, a .txt with the text it read (3A81....jpeg.txt).
// This script looks for the UID and the LC of every row inside those .txt files and writes the name of the matching file
// (photo / PDF) into the row. Rows that already have a file are kept as they are.
//
//   node backfill-media.js
//
// results.csv is only READ. The result is written to  results-with-files.csv  (next to it): import that file in the UID and LC Desk
// ("Import CSV"); rows already in the Desk get their files added. Rows whose numbers were not readable in any .txt stay without a file.

const fs = require('fs');
const path = require('path');
// small CSV reader (quotes, commas / line breaks inside quotes, CRLF)
function parseCsv(text, delim) {
  const d = delim || ',';
  const rows = [];
  let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"' && f === '') q = true;
    else if (c === d) { row.push(f); f = ''; }
    else if (c === '\r') { /* ignore: CRLF */ }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows;
}

const csvFile = path.join(__dirname, 'results.csv');
const mediaDir = path.join(__dirname, 'media');
const outFile = path.join(__dirname, 'results-with-files.csv');

if (!fs.existsSync(csvFile)) { console.log('results.csv not found next to this script.'); process.exit(1); }
if (!fs.existsSync(mediaDir)) { console.log('media folder not found next to this script.'); process.exit(1); }

// text of every saved file:  { file: 'xxx.jpeg', text: '...' }
const texts = [];
for (const name of fs.readdirSync(mediaDir)) {
  if (!/\.txt$/i.test(name)) continue;
  const media = name.slice(0, -4);                                   // 3A81....jpeg.txt -> 3A81....jpeg
  if (!fs.existsSync(path.join(mediaDir, media))) continue;          // only files that really exist
  try { texts.push({ file: media, text: fs.readFileSync(path.join(mediaDir, name), 'utf8') }); } catch (e) { /* skip */ }
}
console.log('Read ' + texts.length + ' text file(s) from the media folder.');

const raw = fs.readFileSync(csvFile, 'utf8').replace(/^\uFEFF/, '');
const first = raw.split('\n')[0];
const delim = first.split(';').length > first.split(',').length ? ';' : ',';
const table = parseCsv(raw, delim).filter((r) => r.some((v) => String(v).trim() !== ''));
const head = table[0].map((c) => String(c).trim());
let mi = head.indexOf('Media File');
if (mi < 0) { head.push('Media File'); mi = head.length - 1; }
const ui = head.indexOf('UID'), li = head.indexOf('LC');

const has = (text, n) => !!n && new RegExp('(?<!\\d)' + n + '(?!\\d)').test(text);
let linked = 0, already = 0, none = 0;
const rows = table.slice(1).map((r) => {
  const row = head.map((_, i) => (r[i] == null ? '' : String(r[i]).trim()));
  const keep = row[mi] ? row[mi].split(/\s*\|\s*/).filter(Boolean) : [];
  if (keep.length) { already++; return row; }
  const uid = row[ui], lc = row[li];
  const files = [];
  for (const t of texts) if ((has(t.text, uid) || has(t.text, lc)) && !files.includes(t.file)) files.push(t.file);
  row[mi] = files.join(' | ');
  if (files.length) linked++; else none++;
  return row;
});

const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
fs.writeFileSync(outFile, '\uFEFF' + [head].concat(rows).map((r) => r.map(q).join(',')).join('\n') + '\n');
console.log('Rows: ' + rows.length + '  |  linked now: ' + linked + '  |  had a file already: ' + already + '  |  no file found: ' + none);
console.log('Written: ' + outFile + '   (import this one in the UID and LC Desk)');