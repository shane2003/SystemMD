// clear-empty.js - removes the cards that have NO UID, NO LC and NO mobile number (they cannot be cleared on the website, because
// "Clear" needs a number): passport-only visa rows, papers without an LC, files with nothing readable ...
//
//   node clear-empty.js          shows which cards would be removed (nothing is changed)
//    removes them
//
// STOP wa-listener.js first (it owns results.csv and pairing-state.json), and close results.csv in Excel.
// What is removed: the line in results.csv (a copy goes to cleared-rows.csv, with the time), the entry in pairing-state.json,
// and the row of the database table wa_employees. The photos / PDFs in the media folder are NOT touched.
// A card with a UID, an LC or a number is never removed by this script.

const fs = require('fs');
const path = require('path');
const { createPairing } = require('./pairing');

const CSV_FILE = path.join(__dirname, 'results.csv');
const STATE_FILE = path.join(__dirname, 'pairing-state.json');
const YES = process.argv.includes('--yes');

function splitCsv(line) {
  const out = []; let f = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(f); f = ''; } else f += c;
  }
  out.push(f); return out;
}
const num = (v) => String(v || '').trim().replace(/^0+(?=\d)/, '');

(async () => {
  let db = null;
  try { db = require('./database'); if (!db.enabled) db = null; } catch (e) { db = null; }

  // 1) the cards in the database without any number (these are the cards the website shows)
  const cards = [];
  if (db) {
    try {
      await db.init();
      const r = await db.pool.query('SELECT row_key, time_text, sender, uid, lc, mobile, passport_no, document, media_files FROM ' + db.tables.main + " WHERE uid = '' AND lc = '' AND mobile = ''");
      r.rows.forEach((x) => cards.push({ key: x.row_key, f: x, label: (x.passport_no || 'no passport') + '  ' + x.time_text + '  ' + (x.document || (x.media_files || []).join(' | ')) }));
    } catch (e) { console.log('Database not read (' + (db.why ? db.why(e) : e.message) + '): only results.csv is looked at.'); }
  }
  // 2) lines of results.csv without any number that the database did not list
  let csvOnly = 0;
  try {
    const lines = fs.readFileSync(CSV_FILE, 'utf8').split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const c = splitCsv(lines[i]);
      if (num(c[2]) || num(c[3]) || num(c[4])) continue;
      const media = c[16] || '';
      if (cards.some((x) => x.f.time_text === c[0] && x.f.sender === c[1] && (x.f.media_files || []).join(' | ') === media)) continue;
      csvOnly++;
      cards.push({ key: 'csv-' + i, f: { time_text: c[0], sender: c[1], document: c[14], media_files: media ? media.split(' | ') : [] }, label: (c[6] || 'no passport') + '  ' + c[0] + '  ' + (c[14] || media) });
    }
  } catch (e) { if (e.code !== 'ENOENT') console.log('results.csv not read: ' + e.message); }

  if (!cards.length) { console.log('No card without UID / LC / number found. Nothing to do.'); if (db && db.close) await db.close(); return; }
  console.log(cards.length + ' card(s) without UID / LC / number' + (csvOnly ? ' (' + csvOnly + ' only in results.csv)' : '') + ':');
  cards.forEach((c, i) => console.log('  ' + (i + 1) + ') ' + c.label));
  if (!YES) { console.log('\nNothing was changed. Run  node clear-empty.js --yes  to remove them.'); if (db && db.close) await db.close(); return; }

  const pairing = createPairing(CSV_FILE, STATE_FILE, db ? db.hooks : {});
  let ok = 0, bad = 0;
  for (const c of cards) {
    const r = pairing.removeByKey(c.key, c.f);
    if (r.ok) ok++; else { bad++; console.log('  not removed: ' + c.label + '  -> ' + r.error); }
  }
  pairing.flush();
  if (db) { try { await db.flush(); } catch (e) { /* ignore */ } if (db.close) await db.close(); }
  console.log('\nDone: ' + ok + ' card(s) removed' + (bad ? ', ' + bad + ' could not be removed' : '') + '. Copies are in cleared-rows.csv. Start wa-listener.js again and press Sync on the website.');
})().catch((e) => { console.log('Error: ' + e.message); process.exit(1); });
