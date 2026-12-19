// clean-orphans.js - removes OTP-only rows: rows that hold only an OTP (no UID, no LC, no mobile number, no passport, no name, no company).
// They show on the website under "Waiting for pair" as "UID missing / LC missing", and the website's Clear button cannot remove them
// (Clear needs a UID, an LC or a number). Run this ONCE to get rid of the ones that are already there.
//
//   node clean-orphans.js          removes them
//   node clean-orphans.js --dry    only shows what would be removed, changes nothing
//
// Nothing is lost:
//   * results.csv   -> the rows are removed; a copy of each is added to  cleared-rows.csv  (the same file the Clear button uses)
//   * database      -> the rows are MOVED from  wa_employees  to  wa_employees_removed  (reason 'cleared')
// Rows that have a UID, an LC, a mobile number, a passport, a name or a company are never touched.
//
// Best run with wa-listener.js STOPPED (Ctrl+C), and with results.csv closed in Excel. Start the listener again afterwards;
// the website (Live) drops the cards by itself, or press Sync.

const fs = require('fs');
const path = require('path');

const DRY = process.argv.includes('--dry');
const CSV_FILE = path.join(__dirname, 'results.csv');
const SIDE_FILE = path.join(__dirname, 'cleared-rows.csv');

// ---- results.csv ---------------------------------------------------------------------------------------------
// columns: 0 Date/Time, 1 Sender, 2 UID, 3 LC, 4 Mobile, 5 OTP, 6 Passport No, 7 Nationality, 8 DOB, 9 Full Name, 10 Company, ...
const csvCell = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
function splitCsv(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
const has = (c, i) => String(c[i] == null ? '' : c[i]).trim() !== '';
const isOrphan = (c) => has(c, 5) && !has(c, 2) && !has(c, 3) && !has(c, 4) && !has(c, 6) && !has(c, 9) && !has(c, 10);

function cleanCsv() {
  if (!fs.existsSync(CSV_FILE)) return { ok: true, found: 0, note: 'results.csv not found (nothing to clean there)' };
  const txt = fs.readFileSync(CSV_FILE, 'utf8');
  const eol = txt.includes('\r\n') ? '\r\n' : '\n';
  const lines = txt.split(/\r?\n/);
  const kept = [], removed = [];
  lines.forEach((l, i) => {
    if (i === 0 || !l.trim()) { kept.push(l); return; }
    if (isOrphan(splitCsv(l))) removed.push(l); else kept.push(l);
  });
  if (!removed.length || DRY) return { ok: true, found: removed.length, removed };
  try {
    fs.closeSync(fs.openSync(CSV_FILE, 'r+')); // is it writable? (open in Excel = locked): check BEFORE anything is copied or removed
    const header = (lines[0] || '').replace(/^\uFEFF/, '');
    const stamp = new Date().toLocaleString();
    let out = '';
    if (!fs.existsSync(SIDE_FILE)) out += '\uFEFF' + csvCell('Cleared At') + ',' + header + '\n';
    out += removed.map((l) => csvCell(stamp) + ',' + l).join('\n') + '\n';
    fs.appendFileSync(SIDE_FILE, out); // the copy first, then the removal
    fs.writeFileSync(CSV_FILE, kept.join(eol));
  } catch (e) {
    return { ok: false, found: removed.length, error: 'results.csv could not be changed (is it open in Excel? close it and run again): ' + e.message };
  }
  return { ok: true, found: removed.length, removed };
}

// ---- database ------------------------------------------------------------------------------------------------
// must match the columns of database.js
const COLS = 'time_text, sender, uid, lc, mobile, otp, passport_no, nationality, dob, full_name, company, source, confidence, needs_review, document, note, media_files';
const ORPHAN = "uid = '' AND lc = '' AND mobile = '' AND passport_no = '' AND full_name = '' AND company = '' AND otp <> ''";

async function cleanDb() {
  let db;
  try { db = require('./database'); } catch (e) { return { ok: false, found: 0, error: 'database.js could not be loaded: ' + e.message }; }
  if (!db.enabled) { await db.close(); return { ok: true, found: 0, note: 'database mirror is OFF (DB_ENABLED=false): not touched' }; }
  const T = db.tables;
  try {
    await db.init();
    const list = (await db.pool.query('SELECT row_key, time_text, otp, media_files FROM ' + T.main + ' WHERE ' + ORPHAN + ' ORDER BY id')).rows;
    if (!list.length || DRY) return { ok: true, found: list.length, list };
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO ' + T.gone + ' (row_key, ' + COLS + ', reason) SELECT row_key, ' + COLS + ", 'cleared' FROM " + T.main + ' WHERE ' + ORPHAN);
      await client.query('DELETE FROM ' + T.main + ' WHERE ' + ORPHAN);
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    } finally { client.release(); }
    return { ok: true, found: list.length, list };
  } catch (e) {
    return { ok: false, found: 0, error: db.why ? db.why(e) : e.message };
  } finally {
    await db.close();
  }
}

(async () => {
  console.log(DRY ? 'DRY RUN: nothing will be changed.\n' : '');
  const a = cleanCsv();
  if (!a.ok) { console.log('NOTHING WAS CHANGED. ' + a.error); process.exitCode = 1; return; } // csv locked: the database is left alone too
  console.log('results.csv : ' + (a.note || a.found + ' OTP-only row(s) ' + (DRY ? 'found' : 'removed (a copy is in cleared-rows.csv)')));
  const b = await cleanDb();
  if (!b.ok) { console.log('database    : NOT cleaned - ' + b.error); process.exitCode = 1; return; }
  console.log('database    : ' + (b.note || b.found + ' OTP-only row(s) ' + (DRY ? 'found' : 'moved to wa_employees_removed (reason "cleared")')));
  (b.list || []).forEach((r) => console.log('   - ' + r.time_text + '   OTP ' + r.otp + (r.media_files && r.media_files.length ? '   file ' + [].concat(r.media_files).join(' | ') : '')));
  if (!DRY && (a.found || b.found)) console.log('\nDone. On the website press Sync (or wait a few seconds if Live is on): the cards are gone.');
  else if (!a.found && !b.found) console.log('\nNothing to clean.');
})();
