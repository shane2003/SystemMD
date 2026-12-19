// backup.js - the BACKUP SHEET: an Excel workbook (+ a JSON copy) that keeps every card, in its tab, outside the database.
//
//   backup-sheet\UID-LC-Backup.xlsx   for you to open: sheets  All cards | Workable | Waiting for pair | Pending | Incorrect | Completed (48 h) | Report | Info
//   backup-sheet\backup-data.json     the same data for the script (it can be written while the .xlsx is open in Excel, which locks that file)
//   backup-sheet\history\             one copy of both per day (kept SHEET_KEEP_DAYS days)
//
// WHAT IT DOES
//   * every minute (and after every !reset / expiry) the database (wa_employees, wa_completions, wa_card_status) is merged into the backup.
//     A card that leaves the website list is NOT deleted from the backup: it stays in "All cards" with Active = NO and the reason
//     (reset command / cleared / duplicate / completed, removed after 48 h ...). The !reset command, reset.js, the Reports' Clear and "Clean storage" never touch this folder.
//   * at every start (wa-listener.js): cards that the database lost (Docker rebuilt, database corrupted ...) and that are still ACTIVE in the backup are put back
//     into results.csv + the database, in their tab (Pending / Incorrect / Completed ...). Cards that were removed on purpose (reset, Clear, 48 h over) are NOT restored.
//   * a card that vanished from the database WITHOUT leaving a trace in wa_employees_removed is "lost" and stays Active here; one that has a trace was removed on purpose.
//
//   * ALREADY COMPLETED: when a UID / LC pair that was completed before arrives again, database.js asks previousCompletion() below. The backup sheet
//     (Report records + Completed cards, never deleted) is checked together with the database Reports, so the answer is right even after "Clean storage",
//     the Reports' Clear, the monthly roll-over or a lost database. Such a card is in the Workable tab with the column "Already completed on".
//
// Settings (config.js, all optional):  SHEET_DIR  (default: the folder "backup-sheet" next to the scripts)   SHEET_KEEP_DAYS (30)   SHEET_EVERY_SECONDS (60)
//                                      COMPLETED_KEEP_HOURS (48)  SHEET_KEEP_HISTORY_DAYS (400: older inactive cards are dropped from the sheet)
// Needs:  npm install exceljs   (without it only backup-data.json is written)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let cfg = {};
try { cfg = require('./config'); } catch (e) { /* no config.js */ }
let ExcelJS = null;
try { ExcelJS = require('exceljs'); } catch (e) { /* JSON only */ }

const DIR = path.resolve(process.env.SHEET_DIR || cfg.SHEET_DIR || require('./runtime').file('backup-sheet'));
const XLSX_FILE = path.join(DIR, 'UID-LC-Backup.xlsx');
const JSON_FILE = path.join(DIR, 'backup-data.json');
const HIST_DIR = path.join(DIR, 'history');
const KEEP_DAYS = cfg.SHEET_KEEP_DAYS > 0 ? cfg.SHEET_KEEP_DAYS : 30;
const EVERY_MS = (cfg.SHEET_EVERY_SECONDS > 0 ? cfg.SHEET_EVERY_SECONDS : 60) * 1000;
const KEEP_H = cfg.COMPLETED_KEEP_HOURS > 0 ? cfg.COMPLETED_KEEP_HOURS : 48;
const HISTORY_DAYS = cfg.SHEET_KEEP_HISTORY_DAYS > 0 ? cfg.SHEET_KEEP_HISTORY_DAYS : 400;
const log = (m) => console.log(m);

const FIELDS = ['time_text', 'sender', 'uid', 'lc', 'mobile', 'otp', 'passport_no', 'nationality', 'dob', 'full_name', 'company', 'source', 'confidence', 'needs_review', 'document', 'note', 'media_files'];
const DDL_DONE = "CREATE TABLE IF NOT EXISTS wa_completions (key TEXT PRIMARY KEY, uid TEXT NOT NULL DEFAULT '', lc TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, done_at TIMESTAMPTZ NOT NULL DEFAULT now())";
const DDL_STAT = "CREATE TABLE IF NOT EXISTS wa_card_status (key TEXT PRIMARY KEY, uid TEXT NOT NULL DEFAULT '', lc TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now())";

const iso = (d) => { try { const x = new Date(d); return isNaN(x) ? '' : x.toISOString(); } catch (e) { return ''; } };
const num = (v) => String(v == null ? '' : v).trim().replace(/^0+(?=\d)/, '');
const emptyStore = () => ({ version: 1, savedAt: '', rows: {}, completions: {}, statuses: {}, resets: [] });
const isDoneTab = (t) => t === 'Completed' || t === 'Already completed';

let db = null;
const getDb = () => db || (db = require('./database'));
let S = null;              // the backup in memory
let lastHash = '';
let xlsxDirty = true;
let running = Promise.resolve();
let timer = null;
let warnedX = false, warnedNoLib = false;
let lastX = 'none';        // what happened to the .xlsx at the last write: saved | busy (open in Excel) | nolib (exceljs missing) | error | none

// ---------------------------------------------------------------------------------------------------------------
// the files
// ---------------------------------------------------------------------------------------------------------------
function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  try { fs.renameSync(tmp, file); }
  catch (e) { fs.copyFileSync(tmp, file); try { fs.rmSync(tmp, { force: true }); } catch (e2) { /* ignore */ } }
}

function readStoreFile(f) {
  const s = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
  if (!s || typeof s.rows !== 'object') throw new Error('not a backup file');
  return Object.assign(emptyStore(), s);
}

// the newest readable copy: backup-data.json, then the daily copies, then the "All cards" + "Report" sheets of the workbook
async function load() {
  if (S) return S;
  const tries = [JSON_FILE];
  try { fs.readdirSync(HIST_DIR).filter((n) => /^backup-data_\d{4}-\d{2}-\d{2}\.json$/.test(n)).sort().reverse().forEach((n) => tries.push(path.join(HIST_DIR, n))); } catch (e) { /* no history yet */ }
  for (const f of tries) {
    try { S = readStoreFile(f); if (f !== JSON_FILE) log('   == backup: backup-data.json was missing or damaged - the copy ' + path.basename(f) + ' is used'); return S; } catch (e) { /* next */ }
  }
  if (ExcelJS && fs.existsSync(XLSX_FILE)) {
    try { S = await readXlsx(XLSX_FILE); log('   == backup: backup-data.json was missing - the data was read from UID-LC-Backup.xlsx'); return S; } catch (e) { /* none */ }
  }
  S = emptyStore();
  return S;
}

async function readXlsx(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const out = emptyStore();
  const ws = wb.getWorksheet('All cards');
  const cell = (r, i) => { const v = r.getCell(i).value; return v == null ? '' : (v.text != null ? v.text : (v instanceof Date ? v.toISOString() : String(v))); };
  if (ws) {
    const head = {};
    ws.getRow(1).eachCell((c, i) => { head[String(c.value)] = i; });
    ws.eachRow((r, n) => {
      if (n === 1) return;
      const g = (h) => (head[h] ? cell(r, head[h]) : '');
      const key = g('Row key');
      if (!key) return;
      out.rows[key] = { row_key: key, time_text: g('Received'), sender: g('Sender'), uid: g('UID'), lc: g('LC'), mobile: g('Mobile'), otp: g('OTP'), passport_no: g('Passport No'), nationality: g('Nationality'),
        dob: g('DOB'), full_name: g('Full Name'), company: g('Company'), source: g('Source'), confidence: g('Confidence'), needs_review: g('Needs review') === 'YES', document: g('Document'), note: g('Note'),
        media_files: g('Media files').split(/\s*\|\s*/).filter(Boolean), tab: g('Tab'), completedAt: g('Completed at'), active: g('Active') === 'YES', leftReason: g('Left the list (reason)'),
        leftAt: g('Left the list (date)'), firstSeen: g('First seen'), lastSeen: g('Last seen') };
    });
  }
  const wr = wb.getWorksheet('Report');
  if (wr) {
    const head = {};
    wr.getRow(1).eachCell((c, i) => { head[String(c.value)] = i; });
    wr.eachRow((r, n) => {
      if (n === 1) return;
      const g = (h) => (head[h] ? cell(r, head[h]) : '');
      const uid = g('UID'), lc = g('LC');
      if (!uid && !lc) return;
      out.completions[uid + '|' + lc] = { uid, lc, company: g('Company') === 'Others' ? '' : g('Company'), status: /already/i.test(g('Status')) ? 'already' : 'completed', doneAt: g('Date (ISO)'), inReport: g('In the website report') === 'YES' };
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// the database -> the backup
// ---------------------------------------------------------------------------------------------------------------
async function ensureTables() {
  const d = getDb();
  await d.init();
  await d.pool.query(DDL_DONE);
  await d.pool.query(DDL_STAT);
}

// the tab of a card: the same rules the website uses
function tabOf(r, done, stat) {
  const key = (r.uid || '') + '|' + (r.lc || '');
  if (!r.uid && !r.lc) return { tab: 'Mobile number', at: '' };
  if (r.uid && r.lc) {
    const s = stat.get(key), d = done.get(key);
    if (s && s.status === 'again') { // completed before, came again: Workable, with the date of the first completion
      const p = d ? { at: d.at } : previousCompletion(r.uid, r.lc);
      if (p) return { tab: 'Workable', at: '', again: p.at };
    }
    if (s && s.status === 'incorrect') return { tab: 'Incorrect', at: '' };
    if (d) return { tab: d.status === 'already' ? 'Already completed' : 'Completed', at: d.at };
    return { tab: 'Workable', at: '' };
  }
  const s = stat.get(key);
  return { tab: s && s.status === 'pending' ? 'Pending' : 'Waiting for pair', at: '' };
}

const reasonText = (reason, x) => {
  if (reason === 'reset') return 'reset command';
  if (reason === 'duplicate') return 'older duplicate (the same UID / LC came again)';
  if (reason === 'cleared') return isDoneTab(x.tab) ? 'completed: left the list (' + KEEP_H + ' h over or the Backup button) - the pair is in the Report' : 'cleared on the website';
  return String(reason || 'removed');
};

async function merge(force) {
  const d = getDb();
  await ensureTables();
  await load();
  const q = (sql, p) => d.pool.query(sql, p).then((r) => r.rows);
  const live = await q('SELECT row_key, ' + FIELDS.join(', ') + ' FROM ' + d.tables.main);
  const doneRows = await q('SELECT key, uid, lc, company, status, done_at FROM wa_completions');
  const statRows = await q('SELECT key, uid, lc, status, at FROM wa_card_status');
  const now = new Date().toISOString();
  const done = new Map(doneRows.map((x) => [x.key, { status: x.status, at: iso(x.done_at) }]));
  const stat = new Map(statRows.map((x) => [x.key, { status: x.status, at: iso(x.at) }]));
  const liveKeys = new Set(live.map((r) => r.row_key));
  const liveUid = new Set(live.map((r) => num(r.uid)).filter(Boolean)), liveLc = new Set(live.map((r) => num(r.lc)).filter(Boolean));

  for (const r of live) {
    const old = S.rows[r.row_key] || {};
    const t = tabOf(r, done, stat);
    const f = {};
    FIELDS.forEach((k) => { f[k] = k === 'media_files' ? (r[k] || []).slice() : r[k]; });
    S.rows[r.row_key] = Object.assign({}, old, f, { row_key: r.row_key, tab: t.tab, completedAt: t.at, alreadyOn: t.again || '', active: true, leftReason: '', leftAt: '', firstSeen: old.firstSeen || now, lastSeen: now });
  }

  // cards the backup knows as active, but the database does not list any more
  const missing = Object.values(S.rows).filter((x) => x.active && !liveKeys.has(x.row_key));
  let lost = 0;
  if (missing.length) {
    const gone = await q('SELECT DISTINCT ON (row_key) row_key, reason, removed_at FROM ' + d.tables.gone + ' WHERE row_key = ANY($1::text[]) ORDER BY row_key, removed_at DESC', [missing.map((x) => x.row_key)]);
    const goneMap = new Map(gone.map((g) => [g.row_key, g]));
    for (const x of missing) {
      const g = goneMap.get(x.row_key);
      if (g) { x.active = false; x.leftReason = reasonText(g.reason, x); x.leftAt = iso(g.removed_at) || now; }
      else if ((num(x.uid) && liveUid.has(num(x.uid))) || (num(x.lc) && liveLc.has(num(x.lc)))) { x.active = false; x.leftReason = 'replaced by a row with the same number'; x.leftAt = now; }
      else lost++; // gone without a trace: the database lost it. It stays ACTIVE, the next start puts it back.
    }
  }

  // the Reports: never deleted from the backup; "In the website report" says whether the database still has the record
  for (const x of doneRows) {
    const o = S.completions[x.key] || {};
    S.completions[x.key] = { uid: x.uid, lc: x.lc, company: x.company || '', status: x.status, doneAt: iso(x.done_at), inReport: true, removedAt: '' };
  }
  if (!lost) for (const [k, c] of Object.entries(S.completions)) if (!done.has(k) && c.inReport) { c.inReport = false; c.removedAt = now; }
  for (const x of statRows) S.statuses[x.key] = { uid: x.uid, lc: x.lc, status: x.status, at: iso(x.at) };
  if (!lost) for (const k of Object.keys(S.statuses)) if (!stat.has(k)) delete S.statuses[k];

  // very old inactive cards leave the sheet
  const cut = Date.now() - HISTORY_DAYS * 86400e3;
  for (const [k, x] of Object.entries(S.rows)) if (!x.active && x.leftAt && new Date(x.leftAt).getTime() < cut) delete S.rows[k];

  return { lost, live: live.length };
}

// ---------------------------------------------------------------------------------------------------------------
// the workbook
// ---------------------------------------------------------------------------------------------------------------
const fmt = (s) => (s ? new Date(s).toLocaleString('en-GB') : '');
const COLS_ALL = [
  ['Tab', 'tab', 18], ['Active', 'active', 8], ['Left the list (reason)', 'leftReason', 34], ['Left the list (date)', 'leftAtT', 20],
  ['Received', 'time_text', 20], ['UID', 'uid', 13], ['LC', 'lc', 13], ['Mobile', 'mobile', 15], ['OTP', 'otp', 18], ['Passport No', 'passport_no', 14],
  ['Nationality', 'nationality', 14], ['DOB', 'dob', 12], ['Full Name', 'full_name', 30], ['Company', 'company', 30], ['Completed at', 'completedAtT', 20], ['Already completed on', 'alreadyOnT', 20],
  ['Needs review', 'review', 12], ['Source', 'source', 12], ['Confidence', 'confidence', 11], ['Document', 'document', 28], ['Note', 'note', 50], ['Media files', 'media', 40],
  ['First seen', 'firstSeen', 22], ['Last seen', 'lastSeen', 22], ['Sender', 'sender', 10], ['Row key', 'row_key', 38],
];
const flat = (x) => Object.assign({}, x, { active: x.active ? 'YES' : 'NO', leftAtT: fmt(x.leftAt), completedAtT: fmt(x.completedAt), alreadyOnT: x.alreadyOn ? fmt(x.alreadyOn).slice(0, 10).replace(/\//g, '.') : '', review: x.needs_review ? 'YES' : '', media: (x.media_files || []).join(' | ') });

async function writeXlsx(St) {
  if (!ExcelJS) { if (!warnedNoLib) { warnedNoLib = true; log('   !! backup sheet: the "exceljs" package is missing, only backup-data.json is written.  Run:  npm install exceljs'); } return false; }
  const wb = new ExcelJS.Workbook();
  wb.creator = 'UID and LC Desk'; wb.created = new Date();
  const all = Object.values(St.rows).sort((a, b) => (b.active - a.active) || String(b.lastSeen).localeCompare(String(a.lastSeen)));
  const sheet = (name, rows, cols, widths) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = cols.map((c, i) => ({ header: c, key: 'c' + i, width: widths[i] }));
    rows.forEach((r) => ws.addRow(r));
    const h = ws.getRow(1); h.font = { bold: true, color: { argb: 'FFFFFFFF' } }; h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    if (cols.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
    return ws;
  };
  const cards = (list) => list.map((x) => { const f = flat(x); return COLS_ALL.map(([, k]) => f[k]); });
  const heads = COLS_ALL.map((c) => c[0]), widths = COLS_ALL.map((c) => c[2]);
  sheet('All cards', cards(all), heads, widths);
  const act = all.filter((x) => x.active);
  const byTab = (...tabs) => act.filter((x) => tabs.includes(x.tab));
  sheet('Workable', cards(byTab('Workable')), heads, widths);
  sheet('Waiting for pair', cards(byTab('Waiting for pair')), heads, widths);
  sheet('Pending', cards(byTab('Pending')), heads, widths);
  sheet('Incorrect', cards(byTab('Incorrect')), heads, widths);
  sheet('Completed (' + KEEP_H + ' h)', cards(byTab('Completed', 'Already completed').sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)))), heads, widths);
  const comps = Object.values(St.completions).sort((a, b) => String(a.company || 'zzz').toUpperCase().localeCompare(String(b.company || 'zzz').toUpperCase()) || String(b.doneAt).localeCompare(String(a.doneAt)));
  sheet('Report', comps.map((c) => [c.company || 'Others', c.uid, c.lc, c.status === 'already' ? 'Already completed' : 'Completed', fmt(c.doneAt), c.doneAt, c.inReport ? 'YES' : 'NO']),
    ['Company', 'UID', 'LC', 'Status', 'Date', 'Date (ISO)', 'In the website report'], [32, 13, 13, 18, 22, 26, 22]);
  const cnt = (t) => act.filter((x) => x.tab === t).length;
  const info = [
    ['Written', new Date().toLocaleString('en-GB')], ['Workable', cnt('Workable')], ['Waiting for pair', cnt('Waiting for pair')], ['Pending', cnt('Pending')], ['Incorrect', cnt('Incorrect')],
    ['Completed (stay ' + KEEP_H + ' h)', cnt('Completed') + cnt('Already completed')], ['Cards in "All cards"', all.length], ['Report records', comps.length], ['', ''],
    ['Read this', 'This workbook is the BACKUP. The !reset command, reset.js, the Reports Clear and Clean storage never delete it. Do not edit "All cards": the script restores from backup-data.json (this file is the fallback).'],
    ['', 'A card with Active = NO left the website list on purpose (reset, cleared, duplicate, completed + ' + KEEP_H + ' h). Active = YES cards that the database lost are put back at the next start.'],
    ['', ''], ['Reset commands', ''],
  ].concat((St.resets || []).slice(-30).reverse().map((r) => [fmt(r.at), r.count + ' active card(s) were reset']));
  sheet('Info', info, ['Item', 'Value'], [34, 120]);
  const tmp = XLSX_FILE + '.tmp';
  fs.mkdirSync(DIR, { recursive: true });
  await wb.xlsx.writeFile(tmp);
  try { fs.renameSync(tmp, XLSX_FILE); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch (e2) { /* ignore */ } throw e; }
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// run: database -> backup -> files
// ---------------------------------------------------------------------------------------------------------------
function dailyCopy() {
  try {
    const day = new Date().toISOString().slice(0, 10);
    fs.mkdirSync(HIST_DIR, { recursive: true });
    const j = path.join(HIST_DIR, 'backup-data_' + day + '.json');
    if (!fs.existsSync(j)) fs.copyFileSync(JSON_FILE, j);
    const x = path.join(HIST_DIR, 'UID-LC-Backup_' + day + '.xlsx');
    if (!fs.existsSync(x) && fs.existsSync(XLSX_FILE)) fs.copyFileSync(XLSX_FILE, x);
    const cut = Date.now() - KEEP_DAYS * 86400e3;
    for (const n of fs.readdirSync(HIST_DIR)) { const f = path.join(HIST_DIR, n); if (fs.statSync(f).mtimeMs < cut) fs.rmSync(f, { force: true }); }
  } catch (e) { /* the daily copy is a bonus */ }
}

async function save(force) {
  const body = JSON.stringify(Object.assign({}, S, { savedAt: '' }));
  const h = crypto.createHash('md5').update(body).digest('hex');
  const changed = h !== lastHash;
  if (changed || force) { S.savedAt = new Date().toISOString(); writeAtomic(JSON_FILE, JSON.stringify(S)); lastHash = h; xlsxDirty = true; }
  if (xlsxDirty) {
    try {
      if (await writeXlsx(S)) { xlsxDirty = false; warnedX = false; lastX = 'saved'; }
      else { xlsxDirty = false; lastX = 'nolib'; }
    } catch (e) {
      lastX = e.code === 'EBUSY' || e.code === 'EPERM' ? 'busy' : 'error';
      if (!warnedX) { warnedX = true; log('   !! backup sheet: UID-LC-Backup.xlsx could not be written (' + (e.code === 'EBUSY' || e.code === 'EPERM' ? 'it is open in Excel - close it' : e.message) + '). backup-data.json is safe; the sheet is written again at the next run.'); }
    }
  }
  dailyCopy();
  return changed;
}

function run(reason, force) {
  running = running.then(async () => {
    let r = { lost: 0, live: 0, dbError: '' };
    try { await load(); } catch (e) { S = S || emptyStore(); }
    try { r = await merge(force); } catch (e) { r.dbError = (getDb().why && getDb().why(e)) || e.message; if (S) log('   !! backup: the database could not be read (' + ((getDb().why && getDb().why(e)) || e.message) + ') - the backup is kept as it is'); }
    try { await save(force); } catch (e) { log('   !! backup: ' + e.message); }
    return r;
  }).catch(() => ({ lost: 0, live: 0, dbError: 'unknown error' }));
  return running;
}

// THE WEBSITE'S "Backup" BUTTON: take a backup NOW (the database is read, the JSON and the .xlsx are written even if nothing changed) -> a summary for the page
async function backupNow(opt) {
  opt = opt || {};
  let r = await run('button', true); // 1) everything is written first: the completed cards are in the sheet
  let archived = 0;
  if (opt.archive && opt.pairing && !r.dbError) { // 2) the Backup button: every Completed card leaves the list; its pair stays in the Reports (company + date)
    try { archived = await expireCompleted(opt.pairing, null, 0); } catch (e) { log('   !! backup: the completed cards could not be archived: ' + e.message); }
    if (archived) r = await run('after archive', true); // 3) the sheet again: Completed is empty, the Report has them
  }
  const act = Object.values((S && S.rows) || {}).filter((x) => x.active);
  const n = (t) => act.filter((x) => x.tab === t).length;
  return {
    ok: !r.dbError && (lastX === 'saved' || lastX === 'nolib'), archived,
    savedAt: (S && S.savedAt) || new Date().toISOString(),
    xlsx: lastX, dbError: r.dbError || '', lost: r.lost || 0,
    cards: Object.keys((S && S.rows) || {}).length, active: act.length,
    tabs: { workable: n('Workable'), waiting: n('Waiting for pair'), pending: n('Pending'), incorrect: n('Incorrect'), completed: n('Completed') + n('Already completed') },
    report: Object.keys((S && S.completions) || {}).length,
    file: XLSX_FILE, dir: DIR,
  };
}

// before a reset: the newest cards are captured, then EVERY active card is marked "reset command" so a later restore never brings them back
async function beforeReset() {
  await load();
  await run('before reset');
  running = running.then(async () => {
    let n = 0;
    const at = new Date().toISOString();
    for (const x of Object.values(S.rows)) if (x.active) { x.active = false; x.leftReason = 'reset command'; x.leftAt = at; n++; }
    S.resets = (S.resets || []).concat([{ at, count: n }]);
    try { await save(true); } catch (e) { log('   !! backup: ' + e.message); }
    log('   == backup sheet: ' + n + ' active card(s) kept in ' + XLSX_FILE + ' (marked "reset command"); they stay there');
  }).catch(() => {});
  return running;
}

// ---------------------------------------------------------------------------------------------------------------
// was this UID / LC pair COMPLETED before?  (read from the backup: the Report records + the cards of the Completed tabs)
// -> { status: 'completed' | 'already', at: ISO date, via } or null. Works inside wa-listener.js (memory) and from a separate api-server.js (reads backup-data.json).
// ---------------------------------------------------------------------------------------------------------------
let peekCache = { mtime: 0, data: null };
function peek() {
  if (S) return S;
  try {
    const st = fs.statSync(JSON_FILE);
    if (peekCache.data && peekCache.mtime === st.mtimeMs) return peekCache.data;
    peekCache = { mtime: st.mtimeMs, data: readStoreFile(JSON_FILE) };
    return peekCache.data;
  } catch (e) { return null; }
}

function previousCompletion(uid, lc) {
  const u = num(uid), l = num(lc);
  if (!u || !l) return null;
  const St = peek();
  if (!St) return null;
  let best = null;
  const take = (status, at, via) => {
    const t = new Date(at).getTime();
    if (isNaN(t)) return;
    if (!best || t > best.t) best = { status: status === 'already' ? 'already' : 'completed', at: new Date(t).toISOString(), via, t };
  };
  for (const c of Object.values(St.completions || {})) if (num(c.uid) === u && num(c.lc) === l) take(c.status, c.doneAt, 'Report');
  for (const x of Object.values(St.rows || {})) if (isDoneTab(x.tab) && x.completedAt && num(x.uid) === u && num(x.lc) === l) take(x.tab === 'Already completed' ? 'already' : 'completed', x.completedAt, 'card');
  if (best) delete best.t;
  return best;
}

// the website's Undo: that pair is NOT completed after all, so it must not count as "completed before" (called after the database record was deleted)
function forgetCompletion(uid, lc) {
  if (!S) return;
  const u = num(uid), l = num(lc);
  for (const [k, c] of Object.entries(S.completions || {})) if (num(c.uid) === u && num(c.lc) === l) delete S.completions[k];
  for (const x of Object.values(S.rows || {})) if (isDoneTab(x.tab) && num(x.uid) === u && num(x.lc) === l) { x.tab = 'Workable'; x.completedAt = ''; }
}

// ---------------------------------------------------------------------------------------------------------------
// restore (at every start)
// ---------------------------------------------------------------------------------------------------------------
// snap = database.snapshot(): { rows: [{ row_key, uid, lc, mobile }], done: [{ uid, lc, done_at }] }
// -> { rows: [cards the database lost], completions: [...], statuses: [...], expired: n }
function restorePlan(snap) {
  const plan = { rows: [], completions: [], statuses: [], expired: 0 };
  if (!S) return plan;
  const have = { keys: new Set(), uids: new Set(), lcs: new Set(), mobs: new Set() };
  for (const r of (snap && snap.rows) || []) {
    if (r.row_key) have.keys.add(r.row_key);
    if (num(r.uid)) have.uids.add(num(r.uid));
    if (num(r.lc)) have.lcs.add(num(r.lc));
    if (num(r.mobile) && !num(r.uid) && !num(r.lc)) have.mobs.add(num(r.mobile));
  }
  const haveDone = new Set(((snap && snap.done) || []).map((d) => (d.uid || '') + '|' + (d.lc || '')));
  const cut = Date.now() - KEEP_H * 3600e3;
  for (const x of Object.values(S.rows)) {
    if (!x.active) continue;
    if (have.keys.has(x.row_key) || (num(x.uid) && have.uids.has(num(x.uid))) || (num(x.lc) && have.lcs.has(num(x.lc))) || (!num(x.uid) && !num(x.lc) && num(x.mobile) && have.mobs.has(num(x.mobile)))) continue;
    if (!num(x.uid) && !num(x.lc) && !num(x.mobile)) continue;
    if (isDoneTab(x.tab) && x.completedAt && new Date(x.completedAt).getTime() < cut) { plan.expired++; continue; } // completed more than KEEP_H ago: it is in the Report only
    plan.rows.push(x);
  }
  const m0 = new Date(); m0.setDate(1); m0.setHours(0, 0, 0, 0);
  for (const [k, c] of Object.entries(S.completions || {})) {
    if (c.inReport && !haveDone.has(k) && new Date(c.doneAt).getTime() >= m0.getTime()) plan.completions.push(Object.assign({ key: k }, c)); // older months are already in reports_YYYY-MM.csv
  }
  plan.statuses = Object.entries(S.statuses || {}).map(([k, s]) => Object.assign({ key: k }, s));
  return plan;
}

async function restoreTables(plan) {
  const d = getDb();
  await ensureTables();
  let c = 0, s = 0;
  for (const x of plan.completions) {
    const r = await d.pool.query('INSERT INTO wa_completions (key, uid, lc, company, status, done_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO NOTHING', [x.key, x.uid || '', x.lc || '', x.company || '', x.status, new Date(x.doneAt)]);
    c += r.rowCount || 0;
  }
  for (const x of plan.statuses) {
    const r = await d.pool.query('INSERT INTO wa_card_status (key, uid, lc, status, at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key) DO NOTHING', [x.key, x.uid || '', x.lc || '', x.status, new Date(x.at || Date.now())]);
    s += r.rowCount || 0;
  }
  return { completions: c, statuses: s };
}

// A COMPLETED card stays KEEP_H hours (48) in the Completed tab; then it leaves the list (results.csv + database; a copy stays in cleared-rows.csv and in the backup sheet)
// and its pair stays in the Reports (wa_completions) under its company, with its date. pairing = the createPairing() object of wa-listener.js. -> number of cards removed
async function expireCompleted(pairing, log2, hours) { // hours: completed longer ago than this leave the list (default KEEP_H; 0 = every completed card: the Backup button)
  const say = log2 || log;
  const hrs = hours >= 0 && hours != null ? hours : KEEP_H;
  const d = getDb();
  if (!d.enabled) return 0;
  await ensureTables();
  // a card that came AGAIN (status 'again') is a Workable card: it never leaves the list through this expiry, whatever the age of its first completion
  const done = (await d.pool.query("SELECT uid, lc, done_at FROM wa_completions c WHERE c.status IN ('completed', 'already') AND c.done_at <= now() - make_interval(hours => $1::int) AND NOT EXISTS (SELECT 1 FROM wa_card_status s WHERE s.key = c.key AND s.status = 'again')", [hrs])).rows;
  let n = 0, captured = false;
  for (const x of done) {
    const live = await d.pool.query('SELECT 1 FROM ' + d.tables.main + ' WHERE uid = $1 AND lc = $2 LIMIT 1', [x.uid || '', x.lc || '']);
    if (!live.rowCount) continue;
    if (!captured) { await run('before expiry'); captured = true; } // the card is in the backup sheet first
    const r = pairing.removeByNumbers(x.uid, x.lc, '');
    if (r && r.ok) { n++; say('   == completed' + (hrs ? ' more than ' + hrs + ' h ago' : '') + ': UID ' + x.uid + ' / LC ' + x.lc + ' left the list (it stays in the Reports and in the backup sheet)'); }
    else say('   !! UID ' + x.uid + ' / LC ' + x.lc + ' could not leave the list yet: ' + ((r && r.error) || 'unknown') + ' - it is tried again in 5 minutes');
  }
  await d.flush();
  if (n) run('after expiry');
  return n;
}

// every minute; the first run is immediate
function start() {
  if (timer) return;
  run('start');
  timer = setInterval(() => { run('timer'); }, EVERY_MS);
  if (timer.unref) timer.unref();
}
const stop = () => { if (timer) { clearInterval(timer); timer = null; } };

module.exports = { start, stop, run, backupNow, previousCompletion, forgetCompletion, load, beforeReset, restorePlan, restoreTables, ensureTables, expireCompleted, files: { dir: DIR, xlsx: XLSX_FILE, json: JSON_FILE }, keepHours: KEEP_H, _store: () => S, _reset: () => { S = null; lastHash = ''; xlsxDirty = true; } };