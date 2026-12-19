// api-server.js - the bridge between the Docker PostgreSQL database and your website.
//
// A web page can NOT talk to PostgreSQL directly (browsers only speak HTTP). This small program runs on your PC next to the
// listener, reads the  wa_employees  table and answers the website over HTTP. The database is only READ: nothing in it can be changed
// through this API. The one thing the website can do is ask the listener to post a status line in your WhatsApp group (POST /api/status).
//
//   GET /api/health                 is the API (and the database) up?                          (no key needed, shows nothing private)
//   GET /api/rows                   every row of wa_employees as JSON { count, sig, rows: [...] }
//   GET /api/signature              a short fingerprint of the table: the website asks it every few seconds and
//                                   only loads the rows again when it changed  (= live updates)
//   GET /api/media?name=FILE        the saved photo / PDF from the media folder (shown inside the website when a file name is clicked)
//   POST /api/status                { id, uid, lc, status, rk }  status = completed | already | mismatching | lc_required | uid_required   (rk = the row's database key, used by "mismatching")
//                                   When the listener knows the WhatsApp message (photo / PDF / text) that holds the UID / LC it REPLIES to that message:
//                                   completed   -> just "Completed", sent ONCE when the last UID / LC pair of that file is finished (earlier ones are held)
//                                   the others  -> the full line  UID:... | LC:... :- status   (the same line is posted as a normal message when the file is not known)
//                                   the LISTENER posts this line in the group TARGET_GROUP_ID (config.js):
//                                       UID:123456789 | LC:153000000 :- completed          (completed)
//                                       UID:123456789 | LC:153000000 :- Already completed  (already)
//                                       UID:123456789 | LC:153000000 :- Mismatching       (mismatching)
//                                   Only digits for UID / LC and one of the 3 words are accepted, so nothing else can be sent to the group.
//                                   The same id is sent only once (a retry of the website never posts twice). Needs the listener to be connected.
//
//   POST /api/complete              { uid, lc, company, status, t }  status = completed | already | undo: the website's Reports (one record per UID / LC pair)
//   GET /api/rows                   (every row also carries "Card Status" = completed | already | incorrect | pending | again and "Status At" when the database knows the tab of the card.
//                                   again = a pair that was COMPLETED BEFORE came again: the card is Workable, "Done Before" = the date of the first completion (database Reports
//                                   cross-checked with the backup sheet) and "Done Before Status" = completed | already)
//   GET /api/report                 (also { items: { COMPANY: [{ uid, lc, status, at }] } } = the pairs of every company with their date)  this month's work per company (no company = "Others") + total. When a month is over, its records are saved in
//                                   backup/reports_YYYY-MM.csv (BACKUP_DIR in .env to change the folder) and then removed from the table wa_completions.
//   POST /api/report-clear          { backups }  the Reports' Clear button: deletes EVERY record of wa_completions; with backups:true the backup/reports_*.csv files too
//   POST /api/purge                 { completions, removed, files }  the website's Clean storage button: empties wa_completions and wa_employees_removed (TRUNCATE);
//                                   with files:true also removed-duplicates.csv and cleared-rows.csv. wa_employees (the live rows) is never touched.
//   POST /api/backup-now            the website's "Backup" button: the backup sheet (backup-sheet\UID-LC-Backup.xlsx + backup-data.json) is written now; answers a summary
//   POST /api/edit                  { rk, ouid, olc, uid, lc }  the website's "Completed" button on a Pending / Incorrect / Waiting-for-pair card: the row gets the typed UID + LC (7-10 digits each),
//                                   in results.csv and in the database (same row), and it is a normal Workable pair again. Needs the API to run inside wa-listener.js.
//   POST /api/passport              { rk, passport }  the website's editable Passport field on a card: saved in results.csv and the database (6-12 letters / digits)
//   POST /api/lookup                { rk, kind }  kind = lc | uid: the website's "Lookup LC" / "Lookup UID" buttons. Runs the saved-files search, then MOHRE (LC) / GDRFA (UID) again for that card
//   GET /api/lookup-state           { running: [{ rk, kind }], last: { 'rk|kind': { at, found, why } } }  what the website polls after pressing a lookup button
//   POST /api/need-number           {}          posts "Need a Number" in the group (the website shows this button when no mobile number is in the list)
//   POST /api/number-exists         { mobile }  replies "Number already Exist" to the message of that number (or posts "<number> - Number already Exist"), then clears the number
//   POST /api/otp-request           { mobile }  the website's OTP button: the listener posts  "<mobile> - OTP Needed"  in the group, as a REPLY to the
//                                   message that had the number (when that message is known). OTPs that arrive later are put under the number (up to OTP_MAX).
//   POST /api/clear                 { rk }  a card with NO UID / LC / number (passport-only visa row, paper without an LC): removed by its row key
//   POST /api/clear                 { uid, lc }  or  { mobile }  (a mobile number: its row is removed, a UID / LC row only loses the number)  the website's Clear button: removes every row with this UID or LC from results.csv (copy in cleared-rows.csv)
//                                   and moves its database row to wa_employees_removed (reason 'cleared'). Needs the API to run inside wa-listener.js.
//
//   GET /  (or /desk)              the website itself (MOHRE_DESK.html or uid-lc-desk-live1.html, kept next to this file; another file: WEB_FILE in .env). No key needed to load the page.
// Every request except /api/health needs the API key:  header   x-api-key: <API_KEY>
//
// Settings (.env, same file as the database settings):
//   DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD   the same as for database.js
//   API_KEY          the secret the website must send. If it is missing, a random one is created and saved in .env at the first start.
//   API_PORT         default 3001
//   API_HOST         default 127.0.0.1 (only this PC). Use 0.0.0.0 to let other devices on your network in (then use a long API_KEY).
//   API_ALLOW_ORIGIN default *   (the key protects the data; set e.g. https://desk.example.com to also pin the website address)
//   MEDIA_DIR        default  ./media  (next to this file)
//
// Run:  node api-server.js        (leave it open in a second terminal, next to  node wa-listener.js)
// Needs:  npm install pg dotenv   (already installed for database.js)

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

try { require('dotenv').config({ path: path.join(__dirname, '.env') }); }
catch (e) { console.log('api-server.js: the "dotenv" package is missing.  Run:  npm install pg dotenv'); throw e; }
let Pool;
try { ({ Pool } = require('pg')); }
catch (e) { console.log('api-server.js: the "pg" package is missing.  Run:  npm install pg dotenv'); throw e; }

const env = process.env;
const T_MAIN = 'wa_employees'; // the table database.js fills

// ---- status lines for the WhatsApp group (the listener gives us the function that really sends them) ----
const STATUS_LABEL = { completed: 'completed', already: 'Already completed', mismatching: 'Mismatching', lc_required: 'LC required', uid_required: 'UID required' };
let sender = null;            // async (text) => posts the text in the group; set by wa-listener.js when WhatsApp is connected
const setSender = (fn) => { sender = typeof fn === 'function' ? fn : null; };
let remover = null;           // async (uid, lc) => { ok, removed, error }; set by wa-listener.js (it owns results.csv)
const setRemover = (fn) => { remover = typeof fn === 'function' ? fn : null; };
let undoer = null;            // (uid, lc) => ...; set by wa-listener.js: the website's Undo takes a pair out of its file's completion count
const setUndoer = (fn) => { undoer = typeof fn === 'function' ? fn : null; };
let editor = null;            // async ({ rk, ouid, olc, uid, lc }) => { ok, uid, lc, dups }; set by wa-listener.js (the website's manual edit of a Pending / Incorrect / Waiting card)
const setEditor = (fn) => { editor = typeof fn === 'function' ? fn : null; };
let passportEditor = null;   // async ({ rk, passport }) => { ok, passport, changed }; set by wa-listener.js (the website's editable Passport field on a card)
const setPassportEditor = (fn) => { passportEditor = typeof fn === 'function' ? fn : null; };
let lookupApi = null;        // { start({ rk, kind }) => { ok, started | running | found }, state() => { running, last } }; set by wa-listener.js (the website's Lookup LC / Lookup UID buttons)
const setLookup = (o) => { lookupApi = o && typeof o.start === 'function' && typeof o.state === 'function' ? o : null; };
let backupFn = null;          // async () => summary; set by wa-listener.js: the website's "Backup" button writes the backup sheet now
const setBackup = (fn) => { backupFn = typeof fn === 'function' ? fn : null; };
let requester = null;         // async (mobile) => { quoted }; set by wa-listener.js (it owns the WhatsApp connection and the message ids)
const setOtpRequester = (fn) => { requester = typeof fn === 'function' ? fn : null; };
const sentIds = new Map();    // id -> time: the same id is never posted twice
const sentAt = [];            // times of the last posts (max 20 per minute: WhatsApp does not like floods)
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let n = 0; const c = [];
    req.on('data', (d) => { n += d.length; if (n > max) { reject(new Error('body too big')); req.destroy(); } else c.push(d); });
    req.on('end', () => resolve(Buffer.concat(c).toString('utf8')));
    req.on('error', reject);
  });
}

function start(opt) {
  opt = opt || {};
  const rt = require('./runtime');
  const cfg = rt.pg.config;      // Supabase (DATABASE_URL) or the DB_* lines: see runtime.js
  const target = rt.pg.target;
  const HOST = opt.host || env.API_HOST || '127.0.0.1';
  const PORT = Number(opt.port || env.API_PORT || env.PORT) || 3001;
  const ORIGIN = env.API_ALLOW_ORIGIN || '*';
  const MEDIA_DIR = path.resolve(env.MEDIA_DIR || rt.file('media'));
  const log = opt.log || ((m) => console.log(m));

  // ---- the API key: required for everything private ----
  let KEY = String(opt.key || env.API_KEY || '').trim();
  let created = false;
  if (!KEY) {
    KEY = crypto.randomBytes(24).toString('hex');
    created = true;
    try {
      const envFile = path.join(__dirname, '.env');
      const old = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
      fs.appendFileSync(envFile, (old && !/\n$/.test(old) ? '\n' : '') + 'API_KEY=' + KEY + '\n');
    } catch (e) { log('   !! the new API key could not be saved in .env (' + e.message + '). Add this line to .env yourself:  API_KEY=' + KEY); }
  }
  const keyBuf = Buffer.from(KEY);
  const authed = (req) => {
    const got = Buffer.from(String(req.headers['x-api-key'] || ''));
    return got.length === keyBuf.length && crypto.timingSafeEqual(got, keyBuf);
  };

  const pool = new Pool(cfg);
  pool.on('error', (e) => log('   !! database connection lost: ' + why(e) + ' (reconnects on the next request)'));

  function why(e) {
    const code = (e && e.code) || (e && e.errors && e.errors[0] && e.errors[0].code) || '';
    if (code && code !== '42P01') return rt.pg.explain(e);
    if (code === '42P01') return 'table ' + T_MAIN + ' does not exist yet - start wa-listener.js (or node test-db.js) once to create it';
    return (e && e.message) || code || String(e);
  }

  // ---- helpers ----
  const MIME = {
    '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
    '.webp': 'image/webp', '.bmp': 'image/bmp', '.txt': 'text/plain; charset=utf-8',
  };
  function cors(res) {
    res.setHeader('Access-Control-Allow-Origin', ORIGIN);
    res.setHeader('Access-Control-Allow-Headers', 'x-api-key, content-type, accept');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true'); // Chrome: a website calling an API on your own PC
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
  }
  function send(res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
  }

  // database row -> the keys the website already knows (the same names as the CSV columns)
  // (the OTP column holds up to OTP_MAX codes separated by " | ")
  const toRow = (r) => ({
    'Date/Time': r.time_text, 'UID': r.uid, 'LC': r.lc, 'Mobile': r.mobile, 'OTP': r.otp, 'Passport No': r.passport_no, 'Nationality': r.nationality,
    'DOB': r.dob, 'Full Name': r.full_name, 'Company': r.company, 'Source': r.source, 'Confidence': r.confidence,
    'Needs Review': r.needs_review ? 'YES' : '', 'Document': r.document, 'Note': r.note,
    'Media File': (r.media_files || []).join(' | '), row_key: r.row_key, updated_at: r.updated_at,
  });

  async function signature() {
    const r = await pool.query('SELECT count(*)::int AS n, coalesce(max(updated_at), \'epoch\'::timestamptz) AS m, coalesce(max(id), 0)::text AS i FROM ' + T_MAIN);
    const x = r.rows[0];
    return { sig: x.n + '-' + new Date(x.m).getTime() + '-' + x.i, count: x.n };
  }

  async function rows(limit) {
    const r = await pool.query(
      'SELECT row_key, time_text, uid, lc, mobile, otp, passport_no, nationality, dob, full_name, company, source, confidence, needs_review, document, note, media_files, updated_at ' +
      'FROM ' + T_MAIN + ' ORDER BY id DESC LIMIT $1', [limit]);
    // the tab of a card as the database knows it: a completed pair (wa_completions) or a Pending / Incorrect mark (wa_card_status)
    const done = new Map(), stat = new Map();
    try {
      await doneInit(); await statInit();
      (await pool.query('SELECT key, status, done_at FROM ' + T_DONE + " WHERE status IN ('completed', 'already')")).rows.forEach((x) => done.set(x.key, x));
      (await pool.query('SELECT key, status, at FROM ' + T_STAT)).rows.forEach((x) => stat.set(x.key, x));
    } catch (e) { /* no status information: the website keeps its own */ }
    const backupSaw = (uid, lc) => { try { return require('./backup').previousCompletion(uid, lc); } catch (e) { return null; } }; // the backup sheet knows pairs the database Reports may have lost
    return r.rows.map((x) => {
      const o = toRow(x), key = (x.uid || '') + '|' + (x.lc || ''), d = done.get(key), st = stat.get(key);
      const prev = x.uid && x.lc && st && st.status === 'again' ? (d ? { status: d.status, at: d.done_at } : backupSaw(x.uid, x.lc)) : null;
      if (prev) { // completed before, came again: a Workable card that carries the date of its first completion
        o['Card Status'] = 'again'; o['Status At'] = new Date(st.at).toISOString();
        o['Done Before'] = new Date(prev.at).toISOString(); o['Done Before Status'] = prev.status;
      }
      else if (x.uid && x.lc && st && st.status === 'incorrect') { o['Card Status'] = 'incorrect'; o['Status At'] = new Date(st.at).toISOString(); } // marked Incorrect after it came again: Incorrect wins over the old completion
      else if (x.uid && x.lc && d) { o['Card Status'] = d.status; o['Status At'] = new Date(d.done_at).toISOString(); }
      else if (st && (!x.uid || !x.lc) && st.status === 'pending') { o['Card Status'] = st.status; o['Status At'] = new Date(st.at).toISOString(); }
      return o;
    });
  }

  // ---- Reports: the website sends every completion (POST /api/complete); they are counted per company for the current month ----
  const T_DONE = 'wa_completions';
  const BACKUP_DIR = path.resolve(env.BACKUP_DIR || rt.file('backup'));
  let doneReady = null;
  const doneInit = () => doneReady || (doneReady = pool.query('CREATE TABLE IF NOT EXISTS ' + T_DONE + " (key TEXT PRIMARY KEY, uid TEXT NOT NULL DEFAULT '', lc TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, done_at TIMESTAMPTZ NOT NULL DEFAULT now())").catch((e) => { doneReady = null; throw e; }));
  // ---- card statuses kept in the DATABASE (not only in the browser): Pending / Incorrect. Completed cards are the records of wa_completions. ----
  // The website gets them with every row ("Card Status", "Status At"), so after a restart / a new browser every card is in its tab again, and the backup sheet knows them.
  const T_STAT = 'wa_card_status';
  let statReady = null;
  const statInit = () => statReady || (statReady = pool.query('CREATE TABLE IF NOT EXISTS ' + T_STAT + " (key TEXT PRIMARY KEY, uid TEXT NOT NULL DEFAULT '', lc TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now())").catch((e) => { statReady = null; throw e; }));
  const statSet = async (uid, lc, status) => {
    await statInit();
    await pool.query('INSERT INTO ' + T_STAT + ' (key, uid, lc, status, at) VALUES ($1, $2, $3, $4, now()) ON CONFLICT (key) DO UPDATE SET status = EXCLUDED.status, at = CASE WHEN ' + T_STAT + '.status = EXCLUDED.status THEN ' + T_STAT + '.at ELSE now() END', [uid + '|' + lc, uid, lc, status]);
  };
  const statClear = async (uid, lc) => { // a card that is completed / edited / cleared has no Pending / Incorrect mark any more
    await statInit();
    await pool.query('DELETE FROM ' + T_STAT + ' WHERE key = $1 OR ($2::text <> \'\' AND uid = $2::text) OR ($3::text <> \'\' AND lc = $3::text)', [uid + '|' + lc, uid, lc]);
  };
  const statSafe = (fn) => fn().catch((e) => { log('   !! card status not saved in the database: ' + ((e && e.message) || e)); });
  const qv = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const ym = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  // a month is over: its records are written to backup/reports_YYYY-MM.csv first, and only then removed from the table
  async function rollover() {
    await doneInit();
    const start = new Date(); start.setDate(1); start.setHours(0, 0, 0, 0);
    const old = (await pool.query('SELECT key, uid, lc, company, status, done_at FROM ' + T_DONE + ' WHERE done_at < $1 ORDER BY done_at', [start])).rows;
    if (!old.length) return;
    const by = new Map();
    old.forEach((r) => { const m = ym(new Date(r.done_at)); if (!by.has(m)) by.set(m, []); by.get(m).push(r); });
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    for (const [m, list] of by) {
      const file = path.join(BACKUP_DIR, 'reports_' + m + '.csv');
      const lines = list.map((r) => [m, r.company || 'Others', r.uid, r.lc, r.status === 'already' ? 'Already completed' : 'Completed', new Date(r.done_at).toLocaleString()].map(qv).join(',')).join('\n') + '\n';
      if (fs.existsSync(file)) fs.appendFileSync(file, lines);
      else fs.writeFileSync(file, '\uFEFF' + ['Month', 'Company', 'UID', 'LC', 'Status', 'Completed At'].map(qv).join(',') + '\n' + lines);
      log('   == reports: ' + list.length + ' record(s) of ' + m + ' saved in ' + file + ' and removed from the report');
    }
    await pool.query('DELETE FROM ' + T_DONE + ' WHERE done_at < $1 AND key = ANY($2::text[])', [start, old.map((r) => r.key)]);
  }

  function serveMedia(req, res, name) {
    // only a plain file name inside the media folder: no folders, no "..", no hidden files
    if (!name || name !== path.basename(name) || /^\./.test(name) || /[\\/\0]/.test(name)) return send(res, 400, { error: 'bad file name' });
    const full = path.resolve(MEDIA_DIR, name);
    if (!full.startsWith(MEDIA_DIR + path.sep)) return send(res, 400, { error: 'bad file name' });
    fs.stat(full, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, { error: 'file not found in the media folder: ' + name });
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(name),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(full).on('error', () => res.destroy()).pipe(res);
    });
  }

  let lastErr = '';
  const fail = (res, e) => {
    const m = why(e);
    if (m !== lastErr) { lastErr = m; log('   !! ' + m); } // the same problem is printed once, not at every request
    send(res, 503, { error: m });
  };

  const server = http.createServer(async (req, res) => {
    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
    let u;
    try { u = new URL(req.url, 'http://local'); } catch (e) { return send(res, 400, { error: 'bad request' }); }
    const p = u.pathname.replace(/\/+$/, '') || '/';

    if (p === '/api/health') {
      try { await pool.query('SELECT 1'); lastErr = ''; return send(res, 200, { ok: true, db: true }); }
      catch (e) { return send(res, 200, { ok: true, db: false, error: why(e) }); }
    }
    // the website itself:  http://<this PC>:3001/  opens it on any device that can reach this address (the page holds nothing private; the key is typed in Settings)
    if ((p === '/' || p === '/desk') && (req.method === 'GET' || req.method === 'HEAD')) {
      const webFile = [env.WEB_FILE, 'SystemMD.html', 'MOHRE_DESK.html', 'uid-lc-desk-live1.html'].filter(Boolean).map((n) => path.resolve(__dirname, n)).find((x) => fs.existsSync(x)) || path.join(__dirname, 'SystemMD.html'); // WEB_FILE in .env, else SystemMD.html, else MOHRE_DESK.html, else uid-lc-desk-live1.html
      try {
        const html = fs.readFileSync(webFile, 'utf8').replace("const DEF_API='http://localhost:3001';", 'const DEF_API=location.origin;'); // opened from here, the API address is this address
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(req.method === 'HEAD' ? undefined : html);
      } catch (e) { return send(res, 404, { error: 'the website file ' + path.basename(webFile) + ' was not found next to api-server.js' }); }
    }
    // the security-check page (no key needed to load it; it sends the key from Settings like the desk does)
    if (p === '/gdrfa' && (req.method === 'GET' || req.method === 'HEAD')) {
      try { const html = fs.readFileSync(path.join(__dirname, 'gdrfa-remote.html'), 'utf8'); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(req.method === 'HEAD' ? undefined : html); }
      catch (e) { return send(res, 404, { error: 'gdrfa-remote.html was not found next to api-server.js' }); }
    }
    if (!authed(req)) return send(res, 401, { error: 'missing or wrong API key (header x-api-key)' });
    // ---- GDRFA security check from the website: live picture of the waiting Chrome page + clicks sent back to it ----
    if (p === '/api/gdrfa/state' || p === '/api/gdrfa/frame' || p === '/api/gdrfa/input') {
      let g; try { g = require('./gdrfa'); } catch (e) { return send(res, 503, { error: 'gdrfa.js not available: ' + e.message }); }
      // an older gdrfa.js has no remote security check (remoteState / remoteFrame / remoteInput): the website asks every 2 seconds,
      // so answer "nothing is waiting" instead of throwing (that printed "Warning: g.remoteState is not a function" in the listener window each time)
      if (typeof g.remoteState !== 'function' || typeof g.remoteFrame !== 'function' || typeof g.remoteInput !== 'function') {
        if (p === '/api/gdrfa/state') return send(res, 200, { waiting: false, unsupported: true });
        return send(res, 501, { error: 'this gdrfa.js has no remote security check: complete it in the Chrome window on the PC' });
      }
      if (p === '/api/gdrfa/state') return send(res, 200, g.remoteState());
      if (p === '/api/gdrfa/frame') {
        const f = await g.remoteFrame().catch(() => null);
        if (!f) return send(res, 404, { error: 'nothing is waiting for a person' });
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': f.buf.length, 'Cache-Control': 'no-store', 'Access-Control-Expose-Headers': 'x-vw, x-vh', 'x-vw': String(f.w), 'x-vh': String(f.h) });
        return res.end(f.buf);
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      let b; try { b = JSON.parse(await readBody(req, 2048) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const r = await g.remoteInput(b);
      return send(res, r.ok ? 200 : 409, r);
    }
    if (req.method === 'POST' && p !== '/api/status' && p !== '/api/clear' && p !== '/api/complete' && p !== '/api/report-clear' && p !== '/api/otp-request' && p !== '/api/purge' && p !== '/api/need-number' && p !== '/api/number-exists' && p !== '/api/edit' && p !== '/api/backup-now' && p !== '/api/passport' && p !== '/api/lookup') return send(res, 405, { error: 'read-only API; only POST /api/status (status line to the group) POST /api/clear (remove one UID / LC pair) POST /api/edit (type the UID / LC of a card) and POST /api/complete (report record) can write' });
    if ((p === '/api/status' || p === '/api/clear' || p === '/api/complete' || p === '/api/report-clear' || p === '/api/otp-request' || p === '/api/purge' || p === '/api/need-number' || p === '/api/number-exists' || p === '/api/edit' || p === '/api/backup-now' || p === '/api/passport' || p === '/api/lookup') && req.method !== 'POST') return send(res, 405, { error: 'use POST' });

    if (p === '/api/purge') {
      let b;
      try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      try {
        const r = await require('./database').purgeTables(pool, { completions: b.completions !== false, removed: b.removed !== false });
        let files = 0;
        if (b.files === true) for (const n of ['removed-duplicates.csv', 'cleared-rows.csv']) { const f = rt.file(n); if (fs.existsSync(f)) { try { fs.rmSync(f, { force: true }); files++; } catch (e) { /* locked */ } } }
        log('   -> storage cleaned from the website: ' + (r.completions == null ? '' : r.completions + ' report record(s), ') + (r.removed == null ? '' : r.removed + ' archived row(s), ') + files + ' side file(s) deleted');
        lastErr = '';
        return send(res, 200, { ok: true, completions: r.completions || 0, removed: r.removed || 0, files });
      } catch (e) { return fail(res, e); }
    }

    if (p === '/api/report-clear') {
      let b;
      try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      try {
        await doneInit();
        const r = await pool.query('DELETE FROM ' + T_DONE);
        let files = 0;
        if (b.backups === true) {
          try { for (const n of fs.readdirSync(BACKUP_DIR)) if (/^reports_\d{4}-\d{2}\.csv$/.test(n)) { fs.rmSync(path.join(BACKUP_DIR, n), { force: true }); files++; } } catch (e) { /* no backup folder yet */ }
        }
        log('   -> reports cleared from the website: ' + (r.rowCount || 0) + ' record(s) deleted, ' + (b.backups === true ? files + ' backup file(s) deleted' : 'backup files kept'));
        lastErr = '';
        return send(res, 200, { ok: true, removed: r.rowCount || 0, backups: files });
      } catch (e) { return fail(res, e); }
    }

    if (p === '/api/complete') {
      let b;
      try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const uid = String(b.uid == null ? '' : b.uid).trim(), lc = String(b.lc == null ? '' : b.lc).trim(), st = String(b.status || '');
      if (!['completed', 'already', 'undo'].includes(st)) return send(res, 400, { error: 'status must be completed, already or undo' });
      if (!/^\d{0,12}$/.test(uid) || !/^\d{0,12}$/.test(lc) || (!uid && !lc)) return send(res, 400, { error: 'uid / lc must be numbers (at least one)' });
      const key = uid + '|' + lc, t = Math.min(Number(b.t) || Date.now(), Date.now());
      try {
        await doneInit();
        if (st === 'undo') { await pool.query('DELETE FROM ' + T_DONE + ' WHERE key = $1', [key]); try { require('./backup').forgetCompletion(uid, lc); } catch (e) { /* no backup module */ } if (undoer) { try { undoer(uid, lc); } catch (e) { /* ignore */ } } }
        else await pool.query('INSERT INTO ' + T_DONE + ' (key, uid, lc, company, status, done_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO UPDATE SET company = EXCLUDED.company, status = EXCLUDED.status, done_at = EXCLUDED.done_at',
          [key, uid, lc, String(b.company || '').replace(/\s+/g, ' ').trim().slice(0, 200), st, new Date(t)]);
        if (st !== 'undo') await statSafe(() => statClear(uid, lc));
        lastErr = '';
        return send(res, 200, { ok: true });
      } catch (e) { return fail(res, e); }
    }

    if (p === '/api/clear') {
      let b;
      try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const uid = String(b.uid == null ? '' : b.uid).trim(), lc = String(b.lc == null ? '' : b.lc).trim(), mobile = String(b.mobile == null ? '' : b.mobile).replace(/[\s+()-]/g, '');
      const rk = /^[0-9a-fA-F-]{8,64}$/.test(String(b.rk || '').trim()) ? String(b.rk).trim() : ''; // a card with no UID / LC / number is cleared by its row key
      if (!/^\d{0,12}$/.test(uid) || !/^\d{0,12}$/.test(lc) || !/^\d{0,15}$/.test(mobile) || (!uid && !lc && !mobile && !rk)) return send(res, 400, { error: 'uid / lc / mobile must be numbers (at least one), or send the card\'s row key (rk)' });
      if (!remover) return send(res, 503, { error: 'clearing needs wa-listener.js to run the API (it owns results.csv): start only "node wa-listener.js"' });
      try {
        let fields = null;
        if (rk && !uid && !lc && !mobile) { // the database row tells which line of results.csv it is (time + sender + file)
          try { const dbm = require('./database'); if (dbm.enabled) fields = (await dbm.pool.query('SELECT time_text, sender, uid, lc, mobile, document, media_files FROM ' + dbm.tables.main + ' WHERE row_key = $1', [rk])).rows[0] || null; } catch (e) { /* the waiting list may still know it */ }
        }
        const r = await remover(uid, lc, mobile, rk, fields);
        if (!r || !r.ok) return send(res, 409, { error: (r && r.error) || 'could not clear the row' });
        log('   -> cleared from the website: ' + ([uid && 'UID=' + uid, lc && 'LC=' + lc, mobile && 'MOBILE=' + mobile].filter(Boolean).join(' ') || 'card ' + rk));
        if (uid || lc) await statSafe(() => statClear(uid, lc));
        return send(res, 200, { ok: true, removed: r.removed });
      } catch (e) { return send(res, 500, { error: (e && e.message) || String(e) }); }
    }

    if (p === '/api/backup-now') {
      if (!backupFn) return send(res, 503, { error: 'the backup sheet needs wa-listener.js to run the API: start only "node wa-listener.js"' });
      try {
        const r = await backupFn({ archive: true }); // the Backup button also moves the Completed cards to the Reports
        log('   -> backup sheet written from the website: ' + r.active + ' active card(s), ' + r.report + ' report record(s)' + (r.archived ? ', ' + r.archived + ' completed card(s) moved to the Reports' : '') + (r.xlsx === 'busy' ? '  (UID-LC-Backup.xlsx is open in Excel: only backup-data.json was written)' : ''));
        return send(res, 200, r);
      } catch (e) { return send(res, 500, { error: (e && e.message) || String(e) }); }
    }

    if (p === '/api/edit') {
      let b;
      try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const g = (v) => String(v == null ? '' : v).trim();
      const uid = g(b.uid), lc = g(b.lc), ouid = g(b.ouid), olc = g(b.olc), rk = g(b.rk).slice(0, 80), mode = g(b.mode) === 'edit' ? 'edit' : ''; // mode edit = the Edit button of a Workable card
      if (!/^\d{7,10}$/.test(uid) || !/^\d{7,10}$/.test(lc)) return send(res, 400, { error: 'UID and LC must both be numbers of 7-10 digits' });
      if (uid === lc) return send(res, 400, { error: 'UID and LC cannot be the same number' });
      if (!/^\d{0,12}$/.test(ouid) || !/^\d{0,12}$/.test(olc)) return send(res, 400, { error: 'ouid / olc must be numbers' });
      if (!editor) return send(res, 503, { error: 'editing needs wa-listener.js to run the API (it owns results.csv): start only "node wa-listener.js"' });
      try {
        const r = await editor({ rk, ouid, olc, uid, lc, mode, time: new Date().toLocaleString() });
        if (!r || !r.ok) return send(res, 409, { error: (r && (r.why || r.error)) || 'could not change the row' });
        log('   -> ' + (mode === 'edit' ? 'edited' : 'completed') + ' by hand on the website: UID=' + uid + ' LC=' + lc + (r.dups ? '  (' + r.dups + ' older row(s) with the same number removed)' : ''));
        await statSafe(async () => { await statClear(ouid, olc); await statClear(uid, lc); }); // no Pending / Incorrect mark on a card that was completed by hand
        if (uid !== ouid || lc !== olc) await statSafe(() => require('./database').markAgain(rk, uid, lc)); // typed numbers that were completed before: the card says so
        return send(res, 200, { ok: true, uid: r.uid, lc: r.lc, dups: r.dups || 0 });
      } catch (e) { return send(res, 500, { error: (e && e.message) || String(e) }); }
    }

    if (p === '/api/passport') {
      let b;
      try { b = JSON.parse(await readBody(req, 2048) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const rk = String(b.rk == null ? '' : b.rk).trim().slice(0, 80), passport = String(b.passport == null ? '' : b.passport).toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!rk) return send(res, 400, { error: 'no row key: press Sync first' });
      if (passport.length < 6 || passport.length > 12) return send(res, 400, { error: 'a passport number has 6-12 letters / digits' });
      if (!passportEditor) return send(res, 503, { error: 'editing the passport needs wa-listener.js to run the API (it owns results.csv): start only "node wa-listener.js"' });
      try {
        const r = await passportEditor({ rk, passport });
        if (!r || !r.ok) return send(res, 409, { error: (r && (r.error || r.why)) || 'could not change the passport' });
        return send(res, 200, { ok: true, passport: r.passport, changed: !!r.changed });
      } catch (e) { return send(res, 500, { error: (e && e.message) || String(e) }); }
    }

    if (p === '/api/lookup') {
      let b;
      try { b = JSON.parse(await readBody(req, 2048) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const rk = String(b.rk == null ? '' : b.rk).trim().slice(0, 80), kind = b.kind === 'uid' ? 'uid' : b.kind === 'lc' ? 'lc' : '';
      if (!rk) return send(res, 400, { error: 'no row key: press Sync first' });
      if (!kind) return send(res, 400, { error: 'kind must be "lc" or "uid"' });
      if (!lookupApi) return send(res, 503, { error: 'lookups need wa-listener.js to run the API: start only "node wa-listener.js"' });
      try {
        const r = lookupApi.start({ rk, kind });
        if (!r || !r.ok) return send(res, 409, { error: (r && r.error) || 'the lookup could not be started' });
        log('   -> ' + kind.toUpperCase() + ' lookup asked on the website' + (r.started ? ': started' : r.running ? ': already running' : ': ' + (r.from || 'done')));
        return send(res, 200, r);
      } catch (e) { return send(res, 500, { error: (e && e.message) || String(e) }); }
    }

    if (p === '/api/need-number') {
      try { await readBody(req, 1024); } catch (e) { /* no body needed */ }
      if (!sender) return send(res, 503, { error: 'the WhatsApp listener is not connected (run wa-listener.js and wait for "Connected")' });
      const now = Date.now();
      while (sentAt.length && now - sentAt[0] > 60000) sentAt.shift();
      if (sentAt.length >= 20) return send(res, 429, { error: 'too many messages in one minute - wait a little' });
      try {
        await sender('Need a Number');
        sentAt.push(now);
        log('   -> posted in the group: Need a Number');
        return send(res, 200, { ok: true });
      } catch (e) { log('   !! "Need a Number" not sent: ' + ((e && e.message) || e)); return send(res, 502, { error: 'WhatsApp could not send it: ' + ((e && e.message) || e) }); }
    }

    if (p === '/api/number-exists') {
      let b;
      try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const mobile = String(b.mobile == null ? '' : b.mobile).replace(/[\s+()-]/g, '');
      if (!/^\d{9,15}$/.test(mobile)) return send(res, 400, { error: 'mobile must be a phone number (digits only)' });
      if (!requester) return send(res, 503, { error: 'the WhatsApp listener is not connected (run wa-listener.js and wait for "Connected")' });
      const now = Date.now();
      while (sentAt.length && now - sentAt[0] > 60000) sentAt.shift();
      if (sentAt.length >= 20) return send(res, 429, { error: 'too many messages in one minute - wait a little' });
      try {
        const r = await requester(mobile, 'exists'); // the listener sends the reply FIRST, then clears the number (nothing is cleared when the send fails)
        sentAt.push(now);
        log('   -> posted in the group: ' + (r && r.quoted ? 'Number already Exist  (as a reply to the message of ' + mobile + ')' : mobile + ' - Number already Exist') + '  - number cleared');
        return send(res, 200, { ok: true, quoted: !!(r && r.quoted), removed: !!(r && r.removed) });
      } catch (e) { log('   !! "Number already Exist" not sent (the number stays): ' + ((e && e.message) || e)); return send(res, 502, { error: 'WhatsApp could not send it: ' + ((e && e.message) || e) }); }
    }

    if (p === '/api/otp-request') {
      let b;
      try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const mobile = String(b.mobile == null ? '' : b.mobile).replace(/[\s+()-]/g, '');
      if (!/^\d{9,15}$/.test(mobile)) return send(res, 400, { error: 'mobile must be a phone number (digits only)' });
      if (!requester) return send(res, 503, { error: 'the WhatsApp listener is not connected (run wa-listener.js and wait for "Connected")' });
      const now = Date.now();
      while (sentAt.length && now - sentAt[0] > 60000) sentAt.shift();
      if (sentAt.length >= 20) return send(res, 429, { error: 'too many messages in one minute - wait a little' });
      try {
        const r = await requester(mobile);
        sentAt.push(now);
        log('   -> posted in the group: ' + (r && r.quoted ? 'OTP needed  (as a reply to the message of ' + mobile + ')' : mobile + ' - OTP needed'));
        return send(res, 200, { ok: true, quoted: !!(r && r.quoted) });
      } catch (e) { log('   !! OTP request not sent: ' + ((e && e.message) || e)); return send(res, 502, { error: 'WhatsApp could not send it: ' + ((e && e.message) || e) }); }
    }

    if (p === '/api/status') {
      let b;
      try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, 400, { error: 'bad JSON' }); }
      const uid = String(b.uid == null ? '' : b.uid).trim(), lc = String(b.lc == null ? '' : b.lc).trim(), id = String(b.id || '').slice(0, 64), rk = /^[0-9a-fA-F-]{0,64}$/.test(String(b.rk || '')) ? String(b.rk || '') : '';
      if (!STATUS_LABEL[b.status]) return send(res, 400, { error: 'status must be completed, already, mismatching, lc_required or uid_required' });
      if (!/^\d{0,12}$/.test(uid) || !/^\d{0,12}$/.test(lc) || (!uid && !lc)) return send(res, 400, { error: 'uid / lc must be numbers (at least one)' });
      if (id && sentIds.has(id)) return send(res, 200, { ok: true, duplicate: true });
      // the card's status is saved in the database first (it does not depend on WhatsApp): mismatching = Incorrect, LC / UID required = Pending, completed = no mark
      if (b.status === 'mismatching') await statSafe(() => statSet(uid, lc, 'incorrect'));
      else if (b.status === 'lc_required' || b.status === 'uid_required') await statSafe(() => statSet(uid, lc, 'pending'));
      else await statSafe(() => statClear(uid, lc));
      if (!sender) return send(res, 503, { error: 'the WhatsApp listener is not connected (run wa-listener.js and wait for "Connected")' });
      const now = Date.now();
      while (sentAt.length && now - sentAt[0] > 60000) sentAt.shift();
      if (sentAt.length >= 20) return send(res, 429, { error: 'too many status messages in one minute - wait a little' });
      const text = 'UID:' + uid + ' | LC:' + lc + ' :- ' + STATUS_LABEL[b.status];
      let out = null;
      try { out = await sender(text, { uid, lc, status: b.status, rk }); }
      catch (e) { log('   !! status line not sent to the group: ' + ((e && e.message) || e)); return send(res, 502, { error: 'WhatsApp could not send it: ' + ((e && e.message) || e) }); }
      sentAt.push(now);
      if (id) { sentIds.set(id, now); if (sentIds.size > 1000) sentIds.delete(sentIds.keys().next().value); }
      if (out && out.held) { log('   -> completed: waiting for ' + out.left + ' more pair(s) of the same file, then "Completed" is sent to it'); return send(res, 200, { ok: true, held: true, left: out.left }); }
      const shown = (out && out.text) || text, quoted = !!(out && out.quoted);
      log('   -> posted in the group: ' + shown + (quoted ? '  (as a reply to the message with these numbers)' : ''));
      return send(res, 200, { ok: true, text: shown, quoted });
    }

    try {
      if (p === '/api/lookup-state') return send(res, 200, lookupApi ? lookupApi.state() : { running: [], last: {} });
      if (p === '/api/signature') { const s = await signature(); lastErr = ''; return send(res, 200, s); }
      if (p === '/api/rows') {
        const limit = Math.min(Math.max(parseInt(u.searchParams.get('limit'), 10) || 5000, 1), 20000);
        const s = await signature();
        const list = await rows(limit);
        lastErr = '';
        return send(res, 200, { count: list.length, sig: s.sig, rows: list });
      }
      if (p === '/api/report') {
        await rollover().catch(() => {}); // a finished month is backed up and removed first
        await doneInit();
        const r = await pool.query("SELECT coalesce(nullif(upper(trim(company)), ''), 'OTHERS') AS key, coalesce(max(nullif(trim(company), '')), '') AS name, count(*) FILTER (WHERE status = 'completed')::int AS completed, count(*) FILTER (WHERE status = 'already')::int AS already, count(*)::int AS total FROM " + T_DONE + ' GROUP BY 1 ORDER BY total DESC, 1');
        const total = r.rows.reduce((a, x) => ({ completed: a.completed + x.completed, already: a.already + x.already, total: a.total + x.total }), { completed: 0, already: 0, total: 0 });
        let backups = [];
        try { backups = fs.readdirSync(BACKUP_DIR).filter((n) => /^reports_\d{4}-\d{2}\.csv$/.test(n)).sort(); } catch (e) { /* no backup yet */ }
        lastErr = '';
        const it = await pool.query("SELECT coalesce(nullif(upper(trim(company)), ''), 'OTHERS') AS key, uid, lc, status, done_at FROM " + T_DONE + ' ORDER BY done_at DESC LIMIT 20000');
        const items = {};
        it.rows.forEach((x) => { (items[x.key] = items[x.key] || []).push({ uid: x.uid, lc: x.lc, status: x.status, at: new Date(x.done_at).toISOString() }); });
        return send(res, 200, { month: ym(new Date()), rows: r.rows, total, backups, items });
      }
      if (p === '/api/media' || p.startsWith('/api/media/')) {
        const name = u.searchParams.get('name') || (p.startsWith('/api/media/') ? decodeURIComponent(p.slice('/api/media/'.length)) : '');
        return serveMedia(req, res, name);
      }
      return send(res, 404, { error: 'unknown address' });
    } catch (e) { return fail(res, e); }
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') log('   !! port ' + PORT + ' is already used (is api-server.js already running?). Change API_PORT in .env.');
    else log('   !! ' + e.message);
  });

  server.listen(PORT, HOST, () => {
    log('API ready: http://' + (HOST === '0.0.0.0' ? 'localhost' : HOST) + ':' + PORT + '   (database ' + target + ', media folder ' + MEDIA_DIR + ')');
    if (created) log('A new API key was created and saved in .env as API_KEY:\n   ' + KEY + '\n   Paste it in the website: Settings > API key.');
    else log('API key: the value of API_KEY in .env (the website sends it in the x-api-key header).');
    if (HOST !== '127.0.0.1' && HOST !== 'localhost') log('   NOTE: API_HOST=' + HOST + ' lets other devices reach this API: keep the key secret.');
    pool.query('SELECT count(*)::int AS n FROM ' + T_MAIN).then((r) => log('Database reachable: ' + r.rows[0].n + ' row(s) in ' + T_MAIN))
      .catch((e) => { lastErr = why(e); log('   !! ' + why(e)); });
  });

  const roll = setInterval(() => { rollover().catch(() => {}); }, 3600e3); if (roll.unref) roll.unref(); // month rollover also runs while nobody opens the report
  rollover().catch(() => {});

  return { server, pool, key: KEY, stop: () => new Promise((r) => { server.close(() => pool.end().then(r, r)); }) };
}

module.exports = { start, setSender, setRemover, setOtpRequester, setUndoer, setEditor, setBackup, setPassportEditor, setLookup };

if (require.main === module) {
  const api = start();
  process.on('SIGINT', () => { api.stop().then(() => process.exit(0)); });
}