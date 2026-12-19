// database.js - mirrors every row of results.csv into the PostgreSQL database (Docker).
//
// results.csv and the media folder work exactly as before. Every time pairing.js saves, updates or removes a row in the CSV,
// the same thing is done here:
//   * a new row / a row completed later (UID + LC joined, LC found on MOHRE, "needs review" flag changed)  -> INSERT or UPDATE in  wa_employees
//   * older rows with the same UID or the same LC (the duplicate rule of results.csv)                       -> moved to  wa_employees_removed  (reason 'duplicate')
//   * a waiting UID / LC that was joined into another row                                                   -> deleted from  wa_employees
//   * !reset                                                                                                -> all rows moved to  wa_employees_removed  (reason 'reset'), wa_employees emptied
//
// The database can NEVER break the CSV work. Changes are sent in order; if the database is not reachable (Docker stopped / restarting),
// the changes are kept in  db-pending.jsonl  and sent, still in order, as soon as it answers again (retry every 10 s, also after a restart of the script).
//
// Settings come from the .env file in this folder (or from the environment of the cloud server):
//   DATABASE_URL           Supabase: the SESSION POOLER connection string (Supabase > Connect).  Used instead of the DB_* lines below.
//   DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD   (local Docker, as before)
//   DB_SSL=false           only to force SSL off (it is on automatically for any host that is not localhost); see runtime.js
//   DATA_DIR               where db-pending.jsonl and the other files live (runtime.js)
//   DB_ENABLED=false       -> switch the database mirror off (CSV only)
//   DB_MIRROR_RESET=false  -> !reset empties results.csv but leaves the database untouched

const fs = require('fs');
const path = require('path');

try { require('dotenv').config({ path: path.join(__dirname, '.env') }); }
catch (e) { console.log('database.js: the "dotenv" package is missing.  Run:  npm install pg dotenv'); throw e; }
let Pool;
try { ({ Pool } = require('pg')); }
catch (e) { console.log('database.js: the "pg" package is missing.  Run:  npm install pg dotenv'); throw e; }

const rt = require('./runtime');
const env = process.env;
const ENABLED = !/^(false|0|no|off)$/i.test(String(env.DB_ENABLED || 'true').trim());
const MIRROR_RESET = !/^(false|0|no|off)$/i.test(String(env.DB_MIRROR_RESET || 'true').trim());

const cfg = rt.pg.config;      // host / port / user / password / ssl / pool size: from DATABASE_URL (Supabase) or the DB_* lines (see runtime.js)
const target = rt.pg.target;   // for the log only (never contains the password)

const pool = new Pool(cfg);
// an idle connection that dies (Docker restarted) must not crash the listener
pool.on('error', (e) => console.log('   !! database connection lost: ' + why(e) + ' (it reconnects on the next save)'));

// ---- tables ------------------------------------------------------------------------------------------------
// One column per CSV column (UID / LC are TEXT on purpose: no leading zeros lost, no size limit).
const COLS = ['time_text', 'sender', 'uid', 'lc', 'mobile', 'otp', 'passport_no', 'nationality', 'dob', 'full_name', 'company',
  'source', 'confidence', 'needs_review', 'document', 'note', 'media_files'];
const COLUMN_DDL = `
  time_text    TEXT    NOT NULL DEFAULT '',
  sender       TEXT    NOT NULL DEFAULT '',
  uid          TEXT    NOT NULL DEFAULT '',
  lc           TEXT    NOT NULL DEFAULT '',
  mobile       TEXT    NOT NULL DEFAULT '',
  otp          TEXT    NOT NULL DEFAULT '',
  passport_no  TEXT    NOT NULL DEFAULT '',
  nationality  TEXT    NOT NULL DEFAULT '',
  dob          TEXT    NOT NULL DEFAULT '',
  full_name    TEXT    NOT NULL DEFAULT '',
  company      TEXT    NOT NULL DEFAULT '',
  source       TEXT    NOT NULL DEFAULT '',
  confidence   TEXT    NOT NULL DEFAULT '',
  needs_review BOOLEAN NOT NULL DEFAULT FALSE,
  document     TEXT    NOT NULL DEFAULT '',
  note         TEXT    NOT NULL DEFAULT '',
  media_files  TEXT[]  NOT NULL DEFAULT '{}'`;

// Own table names, so they can never collide with a table you already have (e.g. an older  employees  table with other columns)
const T_MAIN = 'wa_employees';
const T_GONE = 'wa_employees_removed';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${T_MAIN} (
  id         BIGSERIAL PRIMARY KEY,
  row_key    TEXT NOT NULL UNIQUE,
  ${COLUMN_DDL},
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ${T_MAIN}_uid_idx ON ${T_MAIN} (uid);
CREATE INDEX IF NOT EXISTS ${T_MAIN}_lc_idx  ON ${T_MAIN} (lc);
CREATE TABLE IF NOT EXISTS ${T_GONE} (
  id         BIGSERIAL PRIMARY KEY,
  row_key    TEXT NOT NULL,
  ${COLUMN_DDL},
  reason     TEXT NOT NULL,
  removed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`;

const COL_LIST = COLS.join(', ');
const UPSERT = `INSERT INTO ${T_MAIN} (row_key, ${COL_LIST})
  VALUES ($1, ${COLS.map((_, i) => '$' + (i + 2)).join(', ')})
  ON CONFLICT (row_key) DO UPDATE SET ${COLS.map((c) => c + ' = EXCLUDED.' + c).join(', ')}, updated_at = now()`;
// the duplicate rule of results.csv: every OTHER row with the same UID or the same LC goes to employees_removed
const DEDUPE = `WITH gone AS (
    DELETE FROM ${T_MAIN}
     WHERE row_key <> $1::text AND (($2::text <> '' AND uid = $2::text) OR ($3::text <> '' AND lc = $3::text))
    RETURNING *
  )
  INSERT INTO ${T_GONE} (row_key, ${COL_LIST}, reason)
  SELECT row_key, ${COL_LIST}, 'duplicate' FROM gone`;
const DELETE_ONE = `DELETE FROM ${T_MAIN} WHERE row_key = $1`;
// the website's Clear button: rows with this UID or LC are moved to employees_removed (reason 'cleared')
const CLEAR_PAIR = `WITH gone AS (
    DELETE FROM ${T_MAIN}
     WHERE ($1::text <> '' AND uid = $1::text) OR ($2::text <> '' AND lc = $2::text)
    RETURNING *
  )
  INSERT INTO ${T_GONE} (row_key, ${COL_LIST}, reason)
  SELECT row_key, ${COL_LIST}, 'cleared' FROM gone`;
// the website's Clear button on a mobile number: a row that is ONLY a number (no UID / LC) is moved to employees_removed (reason 'cleared');
// a UID / LC row that carries the number keeps its UID / LC and only loses the number and its OTPs
const CLEAR_MOBILE = `WITH gone AS (
    DELETE FROM ${T_MAIN}
     WHERE $1::text <> '' AND mobile = $1::text AND uid = '' AND lc = ''
    RETURNING *
  )
  INSERT INTO ${T_GONE} (row_key, ${COL_LIST}, reason)
  SELECT row_key, ${COL_LIST}, 'cleared' FROM gone`;
const BLANK_MOBILE = `UPDATE ${T_MAIN} SET mobile = '', otp = '', updated_at = now() WHERE $1::text <> '' AND mobile = $1::text`;
// a mismatch that was corrected by a reply (only for a row pairing.js no longer tracks): the row gets the corrected UID / LC; RETURNING gives its key for the duplicate rule
const FIX_ROW = `UPDATE ${T_MAIN} SET uid = $3, lc = $4, needs_review = FALSE, updated_at = now()
   WHERE ($1::text <> '' AND row_key = $1::text) OR ($1::text = '' AND uid = $2::text AND lc = $5::text)
   RETURNING row_key`;
const CLEAR_ALL = `WITH gone AS (DELETE FROM ${T_MAIN} RETURNING *)
  INSERT INTO ${T_GONE} (row_key, ${COL_LIST}, reason)
  SELECT row_key, ${COL_LIST}, 'reset' FROM gone`;

// ---- helpers -----------------------------------------------------------------------------------------------
function why(e) { return rt.pg.explain(e); }

// pairing.js row object -> database columns (a snapshot: the row object keeps changing after this)
function toDbRow(o) {
  return {
    row_key: o.dbKey,
    time_text: o.time || '', sender: o.sender || '', uid: o.uid || '', lc: o.lc || '', mobile: o.mobile || '', otp: o.otp || '',
    passport_no: o.passport || '', nationality: o.nat || '', dob: o.dob || '', full_name: o.name || '', company: o.company || '',
    source: o.source || '', confidence: o.conf || '', needs_review: o.review === 'YES', document: o.doc || '',
    note: (o.notes || []).join('; '), media_files: (o.media || []).slice(),
  };
}

let ready = null;
function init() { // creates the tables if needed; safe to call many times; a failed attempt is retried next time
  if (!ENABLED) return Promise.resolve(false);
  if (!rt.pg.hasCredentials) return Promise.reject(new Error('DATABASE_URL (or DB_PASSWORD) is empty in .env / the server environment'));
  if (!ready) ready = pool.query(SCHEMA).then(() => pool.query(DDL_DONE)).then(() => pool.query(DDL_STAT)).then(secure).then(() => true).catch((e) => { ready = null; throw e; });
  return ready;
}

async function saveRow(row) {
  await pool.query(UPSERT, [row.row_key].concat(COLS.map((c) => row[c])));
  if (row.uid || row.lc) await pool.query(DEDUPE, [row.row_key, row.uid, row.lc]);
}

// empties employees (rows are kept in employees_removed, reason 'reset'); returns how many rows were moved
async function clearAll() {
  await init();
  const r = await pool.query(CLEAR_ALL);
  return r.rowCount || 0;
}

// ---- ALREADY COMPLETED: a UID / LC pair that was completed before arrives AGAIN ---------------------------------
// The card goes back to the Workable list (same buttons as every other card) with the remark "Already completed on dd.mm.yyyy".
// "Completed before" is checked in TWO places that must agree: the Reports table of the database (wa_completions) and the BACKUP SHEET
// (backup.js: the Report records and the Completed cards, which no reset / Clear / Clean storage ever deletes).
// The mark is the status 'again' in wa_card_status; it is removed as soon as the card is completed (or edited / cleared) on the website.
const DDL_DONE = "CREATE TABLE IF NOT EXISTS wa_completions (key TEXT PRIMARY KEY, uid TEXT NOT NULL DEFAULT '', lc TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, done_at TIMESTAMPTZ NOT NULL DEFAULT now())";
const DDL_STAT = "CREATE TABLE IF NOT EXISTS wa_card_status (key TEXT PRIMARY KEY, uid TEXT NOT NULL DEFAULT '', lc TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now())";
const dmy = (d) => { const x = new Date(d); return String(x.getDate()).padStart(2, '0') + '.' + String(x.getMonth() + 1).padStart(2, '0') + '.' + x.getFullYear(); };
let backupMod = null;
const getBackup = () => { if (backupMod === null) { try { backupMod = require('./backup'); } catch (e) { backupMod = false; } } return backupMod || null; }; // loaded late: backup.js needs this file too

// SUPABASE: every table in the "public" schema is reachable through Supabase's public REST API with the (public) anon key unless Row Level Security is ON.
// This script connects as the database owner, which is NOT affected by RLS, so switching it on (with no policies) closes that door and breaks nothing.
const SECURE_TABLES = [T_MAIN, T_GONE, 'wa_completions', 'wa_card_status'];
const secure = () => pool.query(SECURE_TABLES.map((t) => 'ALTER TABLE ' + t + ' ENABLE ROW LEVEL SECURITY').join(';\n'))
  .catch((e) => console.log('   !! database: Row Level Security could not be switched on (' + why(e) + '). Switch it on by hand in Supabase > Authentication > Policies - the tables hold passport numbers.'));

// -> { status: 'completed' | 'already', at: ISO date, via: 'database' | 'backup sheet' | 'database + backup sheet' } or null when the pair was never completed
async function previousCompletion(uid, lc) {
  uid = String(uid || '').trim(); lc = String(lc || '').trim();
  if (!uid || !lc) return null;
  await pool.query(DDL_DONE);
  const r = await pool.query("SELECT status, done_at FROM wa_completions WHERE key = $1 AND status IN ('completed', 'already')", [uid + '|' + lc]);
  const a = r.rows[0] ? { status: r.rows[0].status, at: new Date(r.rows[0].done_at).toISOString() } : null;
  let b = null;
  try { const bk = getBackup(); b = bk && bk.previousCompletion ? bk.previousCompletion(uid, lc) : null; } catch (e) { b = null; }
  if (a && b) return { status: a.status, at: a.at, via: 'database + backup sheet' };
  if (a) return Object.assign(a, { via: 'database' });
  if (b) return { status: b.status, at: b.at, via: 'backup sheet' };
  return null;
}

// rk = the row's database key ('' when unknown: the row is then found by its UID + LC). Returns the previous completion or null.
async function markAgain(rk, uid, lc) {
  if (!ENABLED) return null;
  uid = String(uid || '').trim(); lc = String(lc || '').trim();
  if (!uid || !lc) return null;
  const prev = await previousCompletion(uid, lc);
  if (!prev) return null;
  await pool.query(DDL_STAT);
  await pool.query("INSERT INTO wa_card_status (key, uid, lc, status, at) VALUES ($1, $2, $3, 'again', now()) ON CONFLICT (key) DO UPDATE SET status = 'again', at = CASE WHEN wa_card_status.status = 'again' THEN wa_card_status.at ELSE now() END", [uid + '|' + lc, uid, lc]);
  await pool.query('UPDATE ' + T_MAIN + ' SET updated_at = now() WHERE ($1::text <> \'\' AND row_key = $1::text) OR (uid = $2::text AND lc = $3::text)', [rk || '', uid, lc]); // the website notices the change at its next check
  console.log('   == ALREADY COMPLETED on ' + dmy(prev.at) + ' (' + (prev.status === 'already' ? 'Already completed' : 'Completed') + '; found in: ' + prev.via + '): UID ' + uid + ' / LC ' + lc + ' came again -> back in the Workable list');
  return prev;
}

// ---- the outbox: changes are applied ONE BY ONE, in the order the CSV changed -----------------------------------
// op = { t: 'save', row } | { t: 'delete', key } | { t: 'reset' }
const OUTBOX = rt.file('db-pending.jsonl');
const RETRY_MS = (Number(env.DB_RETRY_SECONDS) || 10) * 1000;
let pending = [];        // changes not in the database yet, oldest first
let backlog = false;     // true while something could not be sent: then the list is also kept in db-pending.jsonl
let pumping = null;      // the running pass, or null
let retryTimer = null;
let warned = false;
try { pending = fs.readFileSync(OUTBOX, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); backlog = pending.length > 0; } catch (e) { pending = []; }

function persist() {
  try {
    if (pending.length) fs.writeFileSync(OUTBOX, pending.map((x) => JSON.stringify(x)).join('\n') + '\n');
    else fs.rmSync(OUTBOX, { force: true });
  } catch (e) { /* the list stays in memory */ }
}

async function apply(op) {
  await init(); // tables exist before anything is written
  if (op.t === 'save') await saveRow(op.row);
  else if (op.t === 'delete') await pool.query(DELETE_ONE, [op.key]);
  else if (op.t === 'clear') {
    if (op.uid || op.lc) await pool.query(CLEAR_PAIR, [op.uid || '', op.lc || '']);
    else if (op.mobile) { await pool.query(CLEAR_MOBILE, [op.mobile]); await pool.query(BLANK_MOBILE, [op.mobile]); }
  }
  else if (op.t === 'fix') {
    const r = await pool.query(FIX_ROW, [op.rk || '', op.ouid || '', op.uid || '', op.lc || '', op.olc || '']);
    for (const x of r.rows) await pool.query(DEDUPE, [x.row_key, op.uid || '', op.lc || '']);
  }
  else if (op.t === 'arrive') await markAgain(op.rk, op.uid, op.lc);
  else if (op.t === 'reset') {
    const n = await clearAll();
    console.log('   == database: ' + n + ' row(s) moved to ' + T_GONE + ' (reason "reset"), ' + T_MAIN + ' is empty');
  }
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; pump(); }, RETRY_MS);
  if (retryTimer.unref) retryTimer.unref();
}

function pump() {
  if (pumping) return pumping;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  pumping = (async () => {
    while (pending.length) {
      try {
        await apply(pending[0]);
        pending.shift();
        if (backlog) persist();
      } catch (e) {
        backlog = true;
        persist();
        if (!warned) {
          warned = true;
          console.log('   !! database: ' + why(e) + '.\n   !! ' + pending.length + ' change(s) are kept in db-pending.jsonl and are sent when the database answers again (retry every ' + RETRY_MS / 1000 + ' s). results.csv is not affected.');
        }
        scheduleRetry();
        return;
      }
    }
    if (backlog) { backlog = false; persist(); }
    if (warned) { warned = false; console.log('   == database is back: every pending change was saved'); }
  })().finally(() => { pumping = null; if (pending.length && !retryTimer) pump(); });
  return pumping;
}

function enqueue(op) {
  if (!ENABLED) return;
  pending.push(op);
  if (backlog) persist();
  if (!retryTimer) pump(); // while the database is known to be down, changes just wait for the next retry
}

const flush = async () => { if (pumping) await pumping; }; // resolves when the running pass is over (never rejects)
const resume = () => { if (ENABLED && pending.length) pump(); }; // call once at start: sends what an earlier run could not send
const pendingCount = () => pending.length;
function discardPending() { pending = []; backlog = false; if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } persist(); }

// called by pairing.js (synchronously: they only queue the work)
const hooks = {
  onSave(o) { if (ENABLED && o && o.dbKey) enqueue({ t: 'save', row: toDbRow(o) }); },
  onDelete(o) { if (ENABLED && o && o.dbKey) enqueue({ t: 'delete', key: o.dbKey }); },
  onClear(uid, lc, mobile) { if (ENABLED && (uid || lc || mobile)) enqueue({ t: 'clear', uid, lc, mobile: mobile || '' }); },
  onFix(rk, ouid, olc, uid, lc) { if (ENABLED) enqueue({ t: 'fix', rk: rk || '', ouid: ouid || '', olc: olc || '', uid: uid || '', lc: lc || '' }); },
  onReset() { if (ENABLED && MIRROR_RESET) enqueue({ t: 'reset' }); },
  onArrive(o) { if (ENABLED && o && o.dbKey && o.uid && o.lc) enqueue({ t: 'arrive', rk: o.dbKey, uid: String(o.uid), lc: String(o.lc) }); }, // a row with UID + LC was received / completed: is it a pair that was completed before?
};

// empties wa_completions (Reports) and / or wa_employees_removed (the archive of removed rows) with TRUNCATE, so the disk space is given back at once.
// wa_employees (the live rows) is never touched. which = { completions: true, removed: true }  ->  { completions: rowsDeleted, removed: rowsDeleted }
async function purgeTables(p, which) {
  const out = {};
  for (const [k, t] of [['completions', 'wa_completions'], ['removed', T_GONE]]) {
    if (!which || !which[k]) continue;
    const ex = (await p.query('SELECT to_regclass($1) AS r', [t])).rows[0].r; // a table that was never created has nothing to empty
    if (!ex) { out[k] = 0; continue; }
    out[k] = (await p.query('SELECT count(*)::int AS n FROM ' + t)).rows[0].n;
    await p.query('TRUNCATE TABLE ' + t + ' RESTART IDENTITY');
  }
  return out;
}

// what the database holds right now (used by the restore at every start): the live rows' keys / UIDs / LCs / mobiles and the completions of the Reports
async function snapshot() {
  await init();
  const rows = (await pool.query('SELECT row_key, uid, lc, mobile FROM ' + T_MAIN)).rows;
  let done = [];
  try {
    const ex = (await pool.query("SELECT to_regclass('wa_completions') AS r")).rows[0].r; // the Reports table may not exist yet
    await pool.query(DDL_STAT);
    if (ex) done = (await pool.query("SELECT uid, lc, done_at FROM wa_completions WHERE status IN ('completed', 'already') AND key NOT IN (SELECT key FROM wa_card_status WHERE status = 'again')")).rows; // a card that came again is Workable, not done
  } catch (e) { /* no completions known */ }
  return { rows, done };
}

const close = () => pool.end().catch(() => {});

module.exports = { init, hooks, markAgain, previousCompletion, clearAll, purgeTables, snapshot, flush, resume, pendingCount, discardPending, close, pool, target, tables: { main: T_MAIN, gone: T_GONE }, enabled: ENABLED, mirrorReset: MIRROR_RESET, why };