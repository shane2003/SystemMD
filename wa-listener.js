// wa-listener.js - listens to ONE WhatsApp group, reads text + photos + PDFs (English + Arabic),
// extracts UID / LC / mobile / OTP / passport / nationality / DOB / company
// and appends them to results.csv (opens in Excel).
//
// Mobile numbers are only taken from typed WhatsApp text (and photo captions) - never from the OCR of photos / PDFs.
// OTPs are taken from photos and from text.
//
// A UID and an LC that arrive in different uploads (one after another) are put on ONE row: see pairing.js.
// A row with ONLY a UID or ONLY an LC waits until its partner arrives (also when one PDF holds several, e.g. two LCs); several waiting rows are served
// first-in, first-out. After 2 minutes (PAIR_WAIT_SECONDS in config.js) a row that still waits is only marked "needs review"; it keeps waiting.
// NO waiting when a UID and an LC are found together, or for a complete visa (Passport + Nationality + UID + DOB; its LC is looked up on MOHRE).
// That waiting only applies to uploads with a SINGLE UID or LC (visa copies, a text / image with only a UID or only an LC).
// Lists / tables are saved row by row as they are read.
//
// LC LOOKUP: a visa copy with Passport No + Nationality + DOB but no LC is looked up on the MOHRE page (see mohre.js) and the LC is written into its row.
// UID LOOKUP: the same for a missing UID on the GDRFA page (see gdrfa.js; a person ticks the security check). BOTH lookups come LAST: first the other saved files
// (photo / PDF / .txt of the media folder, same passport number) are searched for the UID / LC and for a missing nationality / DOB (see mediasearch.js).
//
// MEDIA FILE: the last column of results.csv ("Media File") holds the name of the saved photo / PDF each row was read from
// (two names, separated by " | ", when the UID and the LC came from two different uploads). The UID and LC Desk opens that file on click.
//
// RESET: send   !reset   in the group from YOUR OWN account to empty results.csv and delete the media folder files (see reset.js).
//
// DATABASE: everything that is saved to results.csv is ALSO saved to the PostgreSQL database (Supabase, or Docker on your PC), see database.js, runtime.js and the .env file.
// results.csv and the media folder work exactly as before; if the database is down, only a warning is printed.
//
// WEBSITE: api-server.js starts together with this script (the website reads the database through it).
// PAUSES: the time the script was last active is saved (listener-activity.json); when you start it again it measures the pause and works on the group
// messages that arrived meanwhile (catchup.js; settings CATCHUP... in config.js). An old !reset from the pause is never executed.
// Files needed in the SAME folder: wa-listener.js, catchup.js, reader.js, extract.js, imageops.js, sheet.js, form.js, config.js, pairing.js, reset.js, mohre.js, gdrfa.js, mediasearch.js, database.js, api-server.js, chrome-guard.js, .env
// Run:  node wa-listener.js

// image work (sharp) uses libuv's thread pool: 4 threads by default are too few when several photos are prepared together (must be set before first use)
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '8';
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { extractFields, withoutMobiles } = require('./extract');
const { pick: pickUnlabelled } = require('./unlabelled'); // the unlabelled number of a reply to a "UID required" / "LC required" line (OTPs and mobile numbers are not taken)
const { readImage, readPdf, readPdfDocs, warmUp } = require('./reader');
const cfg0 = require('./config');
const chromeGuard = require('./chrome-guard'); // never more than ONE hidden Chrome for the WhatsApp client (see chrome-guard.js)
const WA_DIR = path.resolve(cfg0.WA_SESSION_DIR ? String(cfg0.WA_SESSION_DIR) : './.wwebjs_auth/'); // the folder every Chrome of the WhatsApp client is started with (--user-data-dir)
const { TARGET_GROUP_ID } = cfg0;
const { createPairing } = require('./pairing');
const { resetAll, describe } = require('./reset');
const backup = require('./backup'); // the BACKUP SHEET (Excel + JSON) that no reset / Clear / database loss can delete
const { lookupLC } = require('./mohre');
let lookupUID = null; try { ({ lookupUID } = require('./gdrfa')); } catch (e) { console.log('GDRFA UID lookup not available: ' + e.message); } // UID lookup for visas / passports whose UID could not be read (gdrfa.js)
const db = require('./database');
const { createMediaSearch } = require('./mediasearch'); // looks into the saved photos / PDFs / .txt files BEFORE a website lookup is started

const { DATA_DIR } = require('./runtime');   // DATA_DIR = this folder on your PC (as before); a persistent volume on a cloud server (DATA_DIR in the environment)
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const CSV_FILE = path.join(DATA_DIR, 'results.csv');
fs.mkdirSync(MEDIA_DIR, { recursive: true });
const mediaSearch = cfg0.MEDIA_SEARCH === false ? null : createMediaSearch(MEDIA_DIR); // MEDIA_SEARCH: false in config.js = websites only, as before
const pairing = createPairing(CSV_FILE, path.join(DATA_DIR, 'pairing-state.json'), Object.assign({}, db.hooks, { joinNote })); // db.hooks: every CSV change is mirrored to the database

// the website's Clear button (POST /api/clear) removes a UID / LC pair through pairing.js: results.csv, the waiting list and the database
try { require('./api-server').setRemover(async (uid, lc, mobile, rk, fields) => { const r = !uid && !lc && !mobile && rk ? pairing.removeByKey(rk, fields) : pairing.removeByNumbers(uid, lc, mobile); await db.flush(); if (db.enabled) backup.run('after clear'); return r; }); require('./api-server').setUndoer((uid, lc) => pairing.unmarkDone(uid, lc));
  // the website's "Completed" on a Pending / Incorrect / Waiting card: the typed UID + LC go into results.csv and the database (same row)
  require('./api-server').setBackup(async (opt) => { await db.flush(); return backup.backupNow(Object.assign({ pairing }, opt)); }); // the website's "Backup" button
  require('./api-server').setEditor(async (info) => { const r = pairing.editRow(info); await db.flush(); if (db.enabled) backup.run('after edit'); return r; }); }
catch (e) { /* api-server.js is optional */ }

let startupResolve = null; // resolved when the start-up restore below is finished: the catch-up of a pause waits for it (max 60 s)
const startupDone = db.enabled ? new Promise((r) => { startupResolve = r; }) : Promise.resolve();
if (!db.enabled) console.log('Database mirror is OFF (DB_ENABLED=false in .env): only results.csv is written.');
else {
  db.init()
    .then(() => console.log('Database connected (' + db.target + '): every row saved to results.csv is also saved there.'))
    .catch((e) => console.log('Database NOT reachable (' + db.why(e) + ').\n   results.csv keeps working; changes wait in db-pending.jsonl and are sent as soon as the database answers.'));
  db.resume(); // send what an earlier run could not send
  // START-UP, every time (Docker + script restarted, database reset or corrupted ...):
  //   1) database EMPTY -> the Reports + the Pending / Incorrect marks come back from the BACKUP SHEET (backup.js), so every card lands in its tab again
  //   2) rows of results.csv / the waiting list that the database lacks are sent again (a pair completed more than COMPLETED_KEEP_HOURS ago is not: it is in the Report)
  //   3) cards that only the backup sheet still has (and that were not removed on purpose: no reset, no Clear) are written back to results.csv + the database
  //   4) Completed cards older than COMPLETED_KEEP_HOURS (48) leave the list; the backup runs every minute
  const KEEP_H = cfg0.COMPLETED_KEEP_HOURS > 0 ? cfg0.COMPLETED_KEEP_HOURS : 48;
  const restoreToDb = async () => {
    try {
      await db.init(); await db.flush();
      await backup.load(); await backup.ensureTables();
      const snap0 = await db.snapshot();
      let t = { completions: 0, statuses: 0 };
      if (!snap0.rows.length) t = await backup.restoreTables(backup.restorePlan(snap0)); // 1) the live table is empty: the database was reset
      const r = pairing.restoreMissing(await db.snapshot(), { keepHours: KEEP_H }); // 2)
      await db.flush();
      const nb = pairing.restoreFromBackup(backup.restorePlan(await db.snapshot()).rows); // 3)
      await db.flush();
      const n = r.waiting + r.fromCsv + nb;
      console.log(n || t.completions
        ? '   == restore: ' + n + ' card(s) the database did not have were put back (' + r.waiting + ' from the waiting list, ' + r.fromCsv + ' from results.csv, ' + nb + ' from the backup sheet)' + (t.completions ? ', ' + t.completions + ' report record(s), ' + t.statuses + ' Pending / Incorrect mark(s)' : '') + (r.skippedDone ? '; ' + r.skippedDone + ' completed more than ' + KEEP_H + ' h ago left out (they are in the Report)' : '') + '. On the website press Sync.'
        : '   == restore: the database has every card' + (r.skippedDone ? ' (' + r.skippedDone + ' completed more than ' + KEEP_H + ' h ago left out)' : ''));
      await expireCompleted(); // 4)
      backup.start();
      console.log('   == backup sheet: ' + backup.files.xlsx + '  (updated every minute; !reset never deletes it)');
      if (startupResolve) startupResolve();
    } catch (e) {
      console.log('   (restore / backup is waiting for the database: ' + db.why(e) + ' - it tries again in 30 s)');
      const t = setTimeout(restoreToDb, 30000); if (t.unref) t.unref();
    }
  };
  restoreToDb();
  const expTimer = setInterval(() => { expireCompleted(); }, 5 * 60 * 1000); if (expTimer.unref) expTimer.unref();
}

// A COMPLETED card stays COMPLETED_KEEP_HOURS (config.js, default 48) in the Completed tab; then it leaves the list and its pair stays in the Reports (see backup.js)
async function expireCompleted() {
  try { return await backup.expireCompleted(pairing); } catch (e) { return 0; } // the next round (5 minutes) tries again
}

// WEBSITE API: api-server.js starts together with the listener, so ONE "node wa-listener.js" (or ONE press of the VS Code Run button,
// which stops the program that is already running when you run a second file) runs everything.
// Off with API_AUTOSTART=false in .env - then run  node api-server.js  in a second terminal instead.
if (!/^(false|0|no|off)$/i.test(String(process.env.API_AUTOSTART || 'true').trim())) {
  try { require('./api-server').start(); }
  catch (e) { console.log('   !! the website API could not start: ' + e.message + '  (the listener keeps working)'); }
}

const HEADER = 'Date/Time,Sender,UID,LC,Mobile,OTP,Passport No,Nationality,DOB,Full Name,Company,Source,Confidence,Needs Review,Document,Note,Media File\n';
if (fs.existsSync(CSV_FILE)) {
  const all = fs.readFileSync(CSV_FILE, 'utf8').split('\n');
  const firstLine = all[0].replace('\uFEFF', '').replace(/\r$/, '');
  if (firstLine + '\n' !== HEADER) {
    if (HEADER.startsWith(firstLine + ',')) {
      // an older results.csv with fewer columns: keep every row, just add the new column names
      all[0] = HEADER.trim();
      fs.writeFileSync(CSV_FILE, '\uFEFF' + all.join('\n'));
      console.log('results.csv: added the new columns (' + HEADER.trim().slice(firstLine.length + 1) + '); your rows are kept.');
    } else fs.renameSync(CSV_FILE, path.join(DATA_DIR, 'results_old_' + Date.now() + '.csv'));
  }
}
if (!fs.existsSync(CSV_FILE)) fs.writeFileSync(CSV_FILE, '\uFEFF' + HEADER);

// ---- WhatsApp start-up: when the hidden browser does not finish loading WhatsApp Web ("Waiting failed: 30000ms exceeded"), it is started again by itself ----
let waReady = false, waAttempts = 0, waRetryTimer = null, waWatchdog = null;
const WA_WATCHDOG_MS = (cfg0.WA_WATCHDOG_SECONDS > 0 ? cfg0.WA_WATCHDOG_SECONDS : 180) * 1000; // NO progress (no QR, no connection, no loading percent) for this long = the start-up is stuck
let waStage = 'starting the hidden browser', waStartedAt = Date.now(), waLoadPct = -1;
const waSince = () => Math.round((Date.now() - waStartedAt) / 1000) + ' s';
function waArm(ms) { clearTimeout(waWatchdog); waWatchdog = setTimeout(() => startFailed('no progress for ' + Math.round((ms || WA_WATCHDOG_MS) / 1000) + ' s - stuck at: ' + waStage), ms || WA_WATCHDOG_MS); }
function waDisarm() { clearTimeout(waWatchdog); waWatchdog = null; }
function startFailed(why) {
  if (waReady || waRetryTimer) return; // already connected, or a new try is already planned
  waDisarm();
  waAttempts++;
  const wait = Math.min(10 * waAttempts, 60);
  console.log('   !! WhatsApp did not start (' + why + '). New try in ' + wait + ' s  (try ' + waAttempts + ')');
  if (waAttempts === 2) { // the saved copy of the WhatsApp Web page may be broken: delete it (this does NOT log you out)
    for (const base of new Set([process.cwd(), __dirname])) { try { fs.rmSync(path.join(base, '.wwebjs_cache'), { recursive: true, force: true }); } catch (e) { /* ignore */ } }
    console.log('   (the saved WhatsApp Web page .wwebjs_cache was deleted; your login is untouched)');
  }
  if (waAttempts === 3 || waAttempts % 10 === 0) {
    console.log('   !! Still not starting. Please check:' +
      '\n   !!  1) web.whatsapp.com opens in a normal browser on this PC (internet / Tailscale DNS "Override DNS servers")' +
      '\n   !!  2) no other Chrome of an earlier run is still open (PowerShell: taskkill /F /IM chrome.exe)' +
      '\n   !!  3) the library is up to date for the current WhatsApp Web:  npm install github:wwebjs/whatsapp-web.js   (needs Git)' +
      '\n   !!  4) last resort: delete the .wwebjs_auth folder and scan the QR again (results.csv / media / database stay)');
  }
  waRetryTimer = setTimeout(async () => {
    waRetryTimer = null;
    try { await Promise.race([client.destroy(), new Promise((r) => setTimeout(r, 15000))]); } catch (e) { /* the browser may already be gone */ }
    startWhatsApp();
  }, wait * 1000);
}
function startWhatsApp() {
  // Before EVERY start: stop any Chrome of the WhatsApp client that is still running (left by a failed try, or by a run that was stopped hard).
  // client.destroy() only closes a browser the library still knows about; each failed try used to leave one more Chrome behind (6-7 processes each).
  chromeGuard.killProfileChrome(WA_DIR, waAttempts ? 'before try ' + (waAttempts + 1) : 'start-up');
  waStartedAt = Date.now(); waStage = 'starting the hidden browser'; waLoadPct = -1;
  console.log('Starting WhatsApp (the hidden browser opens WhatsApp Web) ...' + (waAttempts ? '  try ' + (waAttempts + 1) : ''));
  waArm();
  client.initialize().catch((e) => startFailed((e && e.message) || String(e)));
}

process.on('unhandledRejection', (err) => {
  const m = err && err.message ? err.message : String(err);
  console.log('Warning:', m);
  // a start-up failure that is not reported through initialize() itself
  if (!waReady && /Waiting failed|waiting for selector|timeout.*exceeded|Navigation timeout|Target closed|Protocol error|Execution context was destroyed|ERR_/i.test(m)) startFailed(m);
});

// Ctrl+C: let the queued database writes finish (max 5 s) so the last rows are not lost
// SIGTERM = what a cloud host sends at every deploy / restart: it gets the same graceful stop as Ctrl+C
let stopping = false;
const stopGracefully = (sig) => {
  if (stopping) return; stopping = true;
  console.log('\nStopping (' + sig + ') ... finishing the database writes');
  Promise.race([db.flush().then(() => (db.enabled ? backup.run('exit') : null)), new Promise((r) => setTimeout(r, 6000))]).then(() => db.close()).finally(() => process.exit(0));
};
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => stopGracefully(sig));

let libVersion = '?';
try { libVersion = require('whatsapp-web.js/package.json').version; } catch (e) { /* ignore */ }

const LIB_HELP =
  '\n   !! Downloading photos/PDFs failed because of a known bug in whatsapp-web.js ' + libVersion +
  '\n   !! (WhatsApp changed its website in July 2026; the fix is on GitHub but not yet in the npm release).' +
  '\n   !! Fix: stop this script, then run:   npm install github:wwebjs/whatsapp-web.js' +
  '\n   !! (needs Git: https://git-scm.com/download/win).  No Git?  npm install https://github.com/wwebjs/whatsapp-web.js/tarball/main\n';

// WA_SESSION_DIR (config.js, optional): where the hidden browser keeps the WhatsApp login + its working files. It reads / writes this folder constantly while it
// starts, so it should be on the FAST internal drive, not on a slow external one. '' = the .wwebjs_auth folder next to the script (as before).
const client = new Client({
  authStrategy: new LocalAuth(cfg0.WA_SESSION_DIR ? { dataPath: String(cfg0.WA_SESSION_DIR) } : undefined),
  puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--no-first-run', '--mute-audio'] },
});
if (cfg0.WA_SESSION_DIR) console.log('WhatsApp login folder: ' + cfg0.WA_SESSION_DIR);

const seen = new Set();
const cur = { id: '', author: '', quotedId: '', fix: null, late: false }; // the message being handled: its WhatsApp id, and the id of the message it replies to
// PAUSE TRACKER + CATCH-UP (catchup.js): the time the script was last active is saved; after a pause the group messages that arrived meanwhile
// are worked on (same queue, same handler as live messages, never twice). Off: CATCHUP: false in config.js.
const { createCatchup } = require('./catchup');
const PIPELINE_ON = cfg0.PIPELINE !== false; // false = one message at a time (the old behaviour)
const catchup = createCatchup({
  client, groupId: TARGET_GROUP_ID, prepare, commit, fixId, cfg: PIPELINE_ON ? cfg0 : Object.assign({}, cfg0, { MSG_CONCURRENCY: 1, MSG_WINDOW: 1 }), dir: DATA_DIR, startupDone,
  isHeavy: (m) => !!m.hasMedia,                                      // only files use one of the parallel reading slots
  isBarrier: (m) => !m.hasMedia && RESET_CMD.test(m.body || ''),     // nothing behind a !reset is read / saved before the reset is done
  // a typed mobile number / OTP (nothing else in it) is saved at once, even while a long PDF in front of it is still being read: it takes no part in the UID <-> LC order
  isExpress: (m, P) => cfg0.EXPRESS_NUMBERS !== false && !!P && P.kind === 'text' && !!P.f && (P.f.mobiles.length || P.f.otps.length) && !P.f.uids.length && !P.f.lcs.length && !P.f.pairs.length && !P.f.passport && !P.f.isEstab,
  isReset: (m) => !m.hasMedia && RESET_CMD.test(m.body || ''), // an old !reset from the pause must never be executed
});
catchup.start();
// when the program ends, the last active time is saved at once (a crash / power cut leaves the last heartbeat, at most 15 s old)
process.on('exit', () => { try { catchup.stop(); } catch (e) { /* ignore */ } try { pairing.flush(); } catch (e) { /* ignore */ } try { chromeGuard.killProfileChrome(WA_DIR, 'exit'); } catch (e) { /* ignore */ } });
for (const sig of ['SIGHUP', 'SIGBREAK']) { try { process.on(sig, () => process.exit(0)); } catch (e) { /* signal not available here */ } }

const csv = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';

function copyToClipboard(t) {
  try {
    if (process.platform === 'win32') execSync('clip', { input: t });
    else if (process.platform === 'darwin') execSync('pbcopy', { input: t });
  } catch (e) { /* ignore */ }
}

// WhatsApp renamed id._serialized to id.$1 in July 2026; put it back so downloads can find the message
function fixId(msg) {
  try {
    const id = msg.id;
    if (id && !id._serialized) {
      let s = id.$1;
      if (!s) {
        const ser = (x) => (x && typeof x === 'object' ? (x._serialized || x.$1 || '') : x || '');
        const part = ser(id.participant);
        s = [id.fromMe, ser(id.remote), id.id].concat(part ? [part] : []).join('_');
      }
      id._serialized = s;
    }
  } catch (e) { /* ignore */ }
}


// ---- MEDIA FILES FIRST: what do the OTHER saved files (photo / PDF / .txt) already say about this person? ----
// The MOHRE (LC) and GDRFA (UID) websites are only used for what the saved files do NOT hold (GDRFA even needs a person to tick the security check).
// Same person = the same passport number (exactly). Fills the row with the UID / LC found there and with the nationality / DOB / gender the row still lacked
// (so a lookup that was missing one of them can run). Returns true when something was added. Rules: see mediasearch.js.
function fromMedia(row, T) {
  if (!mediaSearch || !row || !row.passport || (row.uid && row.lc)) return false;
  let r;
  try { r = mediaSearch.lookup(row); } catch (e) { console.log(T + ' media search error: ' + e.message); return false; }
  const patch = { notes: [], media: [] };
  const got = [];
  if (r.uid && !row.uid) { patch.uid = r.uid; patch.media.push(r.uidFile); patch.notes.push('UID found in the saved file ' + r.uidFile + ' (same passport)'); got.push('UID ' + r.uid + ' (file ' + r.uidFile + ')'); }
  if (r.lc && !row.lc) { patch.lc = r.lc; patch.media.push(r.lcFile); patch.notes.push('LC found in the saved file ' + r.lcFile + ' (same passport)'); got.push('LC ' + r.lc + ' (file ' + r.lcFile + ')'); }
  for (const [k, label] of [['nat', 'nationality'], ['dob', 'date of birth'], ['gender', 'gender']]) {
    if (r[k] && !row[k]) { patch[k] = r[k]; got.push(label + ' ' + r[k]); }
  }
  if (patch.nat || patch.dob || patch.gender) { r.detailFiles.forEach((x) => patch.media.push(x)); patch.notes.push('details taken from the saved file ' + r.detailFiles.join(', ') + ' (same passport)'); }
  if (r.conflicts.length) { patch.notes.push('saved files of this passport disagree (' + r.conflicts.join('; ') + '): not used'); patch.review = true; console.log(T + ' -> the saved files of this passport disagree (' + r.conflicts.join('; ') + '): not used, please check'); }
  if (!got.length && !r.conflicts.length) return false;
  const ok = pairing.fill(row, patch);
  if (got.length) console.log(T + ' == found in the saved media files: ' + got.join(', ') + (ok ? '  -> sheet row updated' : '  (row could not be updated in the sheet)'));
  return !!got.length && ok;
}

// ---- MOHRE lookup of an LC for a visa row (runs in the background, see saveResult) ----
const MOHRE_BG = cfg0.MOHRE_BACKGROUND !== false;
const mohreRunning = new Set();
async function mohreJob(row) {
  if (mohreRunning.has(row)) return;
  mohreRunning.add(row);
  const MT = '   [MOHRE ' + row.passport + ']';
  try {
      fromMedia(row, MT); // the LC may be printed in another saved file of this person (photo / PDF / .txt): then MOHRE is not needed
      if (row.lc) { console.log(MT + ' -> the LC is already known from the saved files: no MOHRE lookup needed'); return; }
      console.log(MT + ' -> no LC on this document or in the saved media files: looking it up on MOHRE (passport ' + row.passport + ') ...');
      let look = await lookupLC({ passport: row.passport, nationality: row.nat, dob: row.dob });
      let usedPassport = row.passport;
      // the photo may have been read with a slip (8 / B, 5 / S ...): when MOHRE finds NO card for this passport, the other readings of the same photo are tried
      for (const alt of (row.passportAlts || [])) {
        if (look.lc || look.off || !/^no Card Number on the result page/.test(String(look.error || ''))) break;
        console.log(MT + ' -> nothing found for passport ' + usedPassport + ': trying the other reading ' + alt + ' ...');
        const again = await lookupLC({ passport: alt, nationality: row.nat, dob: row.dob });
        if (again.lc) { look = again; usedPassport = alt; break; }
      }
      if (look.lc) {
        const ok = pairing.fill(row, { lc: look.lc, passport: usedPassport !== row.passport ? usedPassport : '', notes: ['LC found automatically on MOHRE (Card Number)'] });
        console.log(MT + ' == LC found on MOHRE: ' + look.lc + (ok ? '  -> sheet row updated' : '  (row could not be updated in the sheet)'));
      } else if (!look.off) {
        const why = String(look.error || 'no result').replace(/\s*\[see .*$/, '').slice(0, 140);
        // no LC from MOHRE: the row now WAITS for its LC like a lone UID (the next LC that arrives - typed, photo or PDF - joins it)
        pairing.fill(row, { notes: ['MOHRE lookup failed: ' + why], waitLc: true });
        console.log(MT + ' -> MOHRE lookup failed: ' + String(look.error || 'no result') + '\n   -> UID=' + row.uid + ' now WAITS for its LC (the next LC that arrives is put on this row; first waiting = first served)');
      } else {
        pairing.fill(row, { notes: ['MOHRE lookup is switched off (config.js)'], waitLc: true }); // lookup off: the LC can only come from the group
        console.log(MT + ' -> MOHRE lookup is switched off: UID=' + row.uid + ' WAITS for its LC');
      }
  } catch (e) {
    console.log(MT + ' lookup error: ' + e.message);
    try { pairing.fill(row, { notes: ['MOHRE lookup failed: ' + String(e.message).slice(0, 140)], waitLc: true }); console.log(MT + ' -> UID=' + row.uid + ' now WAITS for its LC'); } catch (e2) { /* ignore */ }
  } finally {
    row.mohrePending = false; mohreRunning.delete(row); pairing.persist();
  }
}

// ---- GDRFA lookup of the UID for a visa / passport row that has Passport + Nationality + DOB but NO UID (runs in the background, see saveResult) ----
// It fills the form on the GDRFA site; a PERSON has to tick "I'm not a robot" in the Chrome window (see gdrfa.js).
const gdrfaRunning = new Set();
async function uidJob(row) {
  if (!lookupUID || gdrfaRunning.has(row)) return;
  gdrfaRunning.add(row);
  const GT = '   [GDRFA ' + row.passport + ']';
  try {
    fromMedia(row, GT); // the UID may be printed in another saved file of this person (photo / PDF / .txt): then nobody has to tick the security check
    if (row.uid) { console.log(GT + ' -> the UID is already known from the saved files: no GDRFA lookup needed'); return; }
    console.log(GT + ' -> no UID on this document or in the saved media files: looking it up on the GDRFA site (passport ' + row.passport + ') ...');
    const look = await lookupUID({ passport: row.passport, nationality: row.nat, dob: row.dob, gender: row.gender },
      { skip: () => { if (row.uid) return true; fromMedia(row, GT); return !!row.uid; } }); // (a lookup that waited in the queue is asked again: the file may have arrived meanwhile)
    if (look.skipped) console.log(GT + ' -> the UID arrived from another file meanwhile: no lookup needed');
    else if (look.uid) {
      const ok = pairing.fill(row, { uid: look.uid, notes: ['UID found automatically on GDRFA (Unified Number inquiry)' + (look.genderAssumed ? ' - gender ' + cfg0.GDRFA_DEFAULT_GENDER + ' was assumed (not on the document)' : '')] });
      console.log(GT + ' == UID found on GDRFA: ' + look.uid + (ok ? '  -> sheet row updated' : '  (row could not be updated in the sheet)'));
      // MOHRE already finished without an LC while the UID was still being looked up: the row now waits for its LC (see mohreJob)
      if (ok && !row.lc && row.mohreTried && !row.mohrePending) pairing.fill(row, { waitLc: true });
    } else if (!look.off) {
      const why = String(look.error || 'no result').replace(/\s*\[see .*$/, '').slice(0, 140);
      pairing.fill(row, { notes: ['GDRFA UID lookup failed: ' + why + (look.genderAssumed ? ' (gender ' + cfg0.GDRFA_DEFAULT_GENDER + ' was assumed: not on the document - if the worker is female, look her up by hand)' : '')], review: true });
      console.log(GT + ' -> GDRFA lookup failed: ' + String(look.error || 'no result'));
    }
  } catch (e) {
    console.log(GT + ' lookup error: ' + e.message);
    try { pairing.fill(row, { notes: ['GDRFA UID lookup failed: ' + String(e.message).slice(0, 140)], review: true }); } catch (e2) { /* ignore */ }
  } finally {
    row.gdrfaPending = false; gdrfaRunning.delete(row); pairing.persist();
  }
}

// ---- handwriting + manual cards ----
let handwriting = null;
try { handwriting = require('./handwriting'); } catch (e) { /* handwriting.js not copied: the printed-text reading works as before */ }
const MANUAL_CARDS = cfg0.MANUAL_CARDS !== false;                 // a photo / PDF with no UID, LC or passport still becomes a card (file attached) that you fill by hand
const HANDWRITING_REVIEW = cfg0.HANDWRITING_REVIEW !== false;     // numbers read from handwriting are marked "needs review"

async function saveResult(time, sender, source, f, fileName, savedAs) { // savedAs = the name of the file in the media folder (shown / opened in the UID and LC Desk)
  // Rows: sheet rows keep each UID with the LC from the same row; otherwise match by order
  let rows;
  if (f.pairs && f.pairs.length) {
    rows = f.pairs.map((p) => ({ uid: p.uid, lc: p.lc, mobile: '', otp: '', flag: !!p.flag }));
    f.mobiles.forEach((mb, i) => { if (rows[i]) rows[i].mobile = mb; else rows.push({ uid: '', lc: '', mobile: mb, otp: '' }); });
    f.otps.forEach((o, i) => { if (rows[i]) rows[i].otp = o; else rows.push({ uid: '', lc: '', mobile: '', otp: o }); });
  } else {
    const n = Math.max(f.uids.length, f.lcs.length, f.mobiles.length, f.otps.length, 1);
    rows = [];
    for (let i = 0; i < n; i++) rows.push({ uid: f.uids[i] || '', lc: f.lcs[i] || '', mobile: f.mobiles[i] || '', otp: f.otps[i] || '' });
  }

  // waiting / joining across uploads: only when this upload holds ONE number (a visa copy, a text / image with only a UID or only an LC)
  const total = new Set([].concat(f.uids, f.lcs)).size;
  let toCheck = 0, manualCardMade = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    // visa details belong to one person: on every row if there is one row, else on the first row only
    const showVisa = rows.length === 1 || i === 0;
    const pass = showVisa ? f.passport : '';
    const nat = showVisa ? f.nationality : '';
    const dob = showVisa ? f.dob : '';
    const gender = showVisa ? (f.gender || '') : '';
    const name = showVisa ? f.fullName : '';
    const comp = showVisa ? f.company : '';
    const fileSource = source === 'image' || source === 'pdf';
    const badNumber = (r.uid && !/^\d{7,9}$/.test(r.uid)) || (r.lc && !/^\d{7,10}$/.test(r.lc)); // UID 7-9 digits, LC 7-10
    const missingCell = f.pairs && f.pairs.length && f.sheetBoth && (!r.uid || !r.lc); // a sheet row with only one of UID / LC
    const rowDoubt = badNumber || r.flag || missingCell; // this row only (the rest of a sheet can be fine)
    const conf = rowDoubt && f.confidence === 'High' ? 'Medium' : f.confidence;
    const noLC = f.isEstab && !r.lc; // establishment paper without an LC
    const review = conf !== 'High' || noLC || (fileSource && !r.uid && !r.lc && !r.mobile && !r.otp && !f.isEstab) || (f.extraNotes && f.extraNotes.length) ? 'YES' : '';
    // the document: its kind (+ the file name when WhatsApp gave one)
    const doc = f.docName ? f.docName + (fileName ? ' [' + fileName + ']' : '') : '';
    const notes = [];
    (f.extraNotes || []).forEach((x) => notes.push(x)); // e.g. a visa page whose UID / passport could not be read, pages of a PDF that were not read
    if (noLC) notes.push('NO LC on this document');
    if (f.isEstab && !f.fullName) notes.push('name not found');
    if (f.isEstab && f.estab && (f.estab.lcSource === 'text' || f.estab.nameSource === 'text')) notes.push('read from plain text (no cell positions): check LC / name');
    if (f.isEstab && f.estab && f.estab.check) notes.push('LC digits not confirmed: check');
    if (f.guessed) notes.push('UID / LC chosen by number pattern (nothing was labelled)');
    if (f.isVisa && showVisa && f.otherUids && f.otherUids.length) notes.push('this visa picture / page shows more than one UID (' + [r.uid || f.uids[0]].concat(f.otherUids).join(' / ') + '): another application may be in this file, or a digit was misread - please check the file');
    if (f.uidNoLabel && showVisa) notes.push('UID = the only clean number on the visa (its "U.I.D" label could not be read): please check');
    if (showVisa && f.isVisa && f.passportAlts && f.passportAlts.length) notes.push('passport read two ways (' + [f.passport].concat(f.passportAlts).join(' / ') + '): the first one is used' + (noLC ? ', the others are tried on MOHRE' : ''));
    if (r.flag || missingCell) notes.push('check this row');
    if (cur.late) notes.push('this message reached the script late (missed by the live feed, or its download had to be retried): it was saved after messages that came behind it - check the pairing order');
    if (badNumber && !f.isEstab) notes.push('unusual number length');
    const manualRow = fileSource && !r.uid && !r.lc && !r.mobile && !r.otp && !pass && !f.isEstab; // nothing to pair on: the card is for a person to fill
    if (manualRow) notes.push(f.manual ? 'UID and LC could not be read from this ' + (source === 'pdf' ? 'PDF' : 'photo') + ' (handwritten or unclear): open the file and type them in the card' : 'no UID / LC read from this file: open it and type them in the card');
    const o = { manual: manualRow, time, sender, uid: r.uid, lc: r.lc, mobile: r.mobile, otp: r.otp, passport: pass, passportAlts: showVisa ? (f.passportAlts || []) : [], gender, nat, dob, name, company: comp, source, conf, review, doc, notes, media: savedAs ? [savedAs] : [] };
    pairing.noteMessage(cur.id, r.uid, r.lc, cur.author); // remember which message held this UID / LC and who sent it (status replies go to it; "Completed" tags the sender)
    o.msgId = cur.id; o.author = cur.author; // the message this row came from: "OTP needed" is sent as a reply to it
    // an OTP that arrives on its own (a reply, a photo of the code, "123456") goes UNDER its mobile number (max OTP_MAX per number)
    if (r.otp && !r.uid && !r.lc && !r.mobile && !pass && !f.isEstab) {
      const a = pairing.addOtp(r.otp, { time, quotedId: cur.quotedId });
      if (a.ok) {
        console.log('   -> OTP ' + r.otp + ' put under ' + a.row.mobile + '  (matched by: ' + a.via + ')');
        copyToClipboard(r.otp);
        console.log('\u0007   *** OTP ' + r.otp + ' copied to clipboard ***');
        continue;
      }
      // No mobile number is known yet. An OTP with no number is NOT saved as a row of its own: it would sit under "Waiting for pair" with no UID, no LC
      // and no number, and the website could not clear it. (The photo and its text stay in the media folder.) Post the number first, then send the OTP again.
      // ... BUT a document photo whose handwriting / noise was read as "OTP codes" must not vanish: it becomes ONE card to fill by hand (file attached;
      // the website clears a card without numbers by its row key)
      if (fileSource && MANUAL_CARDS && !manualCardMade) {
        manualCardMade = true;
        o.otp = ''; r.otp = ''; o.manual = true; o.review = 'YES'; // r.otp too: the fake code is not logged, not copied to the clipboard
        o.notes.push('a number that looks like an OTP was read but no mobile number is known; if this is a document, open the file and type the UID and LC in the card (if it was an OTP photo, just clear the card)');
        console.log('   -> OTP ' + r.otp + ' has no mobile number to go under: this file is saved as a card to fill by hand (the file is attached)');
      } else {
        console.log('   -> OTP ' + r.otp + ' NOT saved: no mobile number received yet to put it under (post the number first, then send the OTP)');
        continue;
      }
    }
    // A COMPLETE visa (image / PDF with Passport No + Nationality + UID + DOB) never waits: its LC comes from the MOHRE lookup below.
    // Waiting only applies when ONLY a UID or ONLY an LC was found (a UID + LC found together are saved at once as well).
    const completeVisa = fileSource && !f.isEstab && !!(r.uid && pass && nat && dob);
    // Waiting is decided PER ROW: a row with ONLY a UID or ONLY an LC waits for its partner - also when one upload holds several of them
    // (e.g. a PDF with two LCs: each waits for its own UID). A table with BOTH a UID and an LC column (sheetBoth) is saved as read, row by row.
    // NOT blocked by f.listHint: that turns on for any document with a header-looking line (a title like "Labour Card", a label on its own line),
    // which is almost every LC / visa document. Only a real table with BOTH a UID and an LC column (sheetBoth) is saved as read.
    const loneRow = !!r.uid !== !!r.lc;
    const pairable = !f.sheetBoth && (total <= 1 || loneRow);
    if (!pairable && loneRow) console.log('   -> not waiting: this is a table with UID and LC columns (its rows are saved as read)');
    const res = pairing.place(o, pairable, { noWait: completeVisa }); // single UID / LC uploads: keeps each UID with ITS LC across uploads; lists are saved as read
    const bits = [];
    if (r.uid) bits.push('UID=' + r.uid);
    if (r.lc) bits.push('LC=' + r.lc);
    if (r.mobile) bits.push('MOBILE=' + r.mobile);
    if (r.otp) bits.push('OTP=' + r.otp);
    if (pass) bits.push('PASSPORT=' + pass);
    if (nat) bits.push('NAT=' + nat);
    if (dob) bits.push('DOB=' + dob);
    if (comp) bits.push('COMPANY=' + comp);
    if (f.isEstab) bits.push('NAME=' + (name || '-'), 'DOC=' + doc);
    if (noLC) bits.push('*** NO LC ON THIS DOCUMENT ***');
    if (review) toCheck++;
    console.log('   -> saved: ' + bits.join('  ') + '  [' + conf + ']' + (review ? '  (needs review)' : ''));
    if (res.how === 'waiting') console.log('   -> waiting for its ' + (res.row.uid ? 'LC' : 'UID') + ' (the next one that arrives is put on this row; first waiting = first served; it keeps waiting until it comes)');
    if (res.how === 'joined') console.log('   == joined on ONE row:  UID=' + res.row.uid + '  LC=' + res.row.lc + (res.late ? '   (its own partner did not come within ' + pairing.waitLabel + ': paired by order, needs review)' : ''));
    if (res.how === 'merged') console.log('   == same employee as an earlier row: updated it (UID=' + (res.row.uid || '-') + '  LC=' + (res.row.lc || '-') + ')');
    if (r.otp) {
      copyToClipboard(r.otp);
      console.log('\u0007   *** OTP ' + r.otp + ' copied to clipboard ***');
    }

    // SAVED FILES FIRST: a missing UID / LC (or missing nationality / DOB / gender) may be printed in another photo / PDF / .txt of the same person
    const row = res.row;
    if (row && row.passport && (!row.uid || !row.lc)) fromMedia(row, '   [MEDIA ' + row.passport + ']');

    // Passport No + Nationality + DOB but no LC (in this file or in any saved media file): look the LC ("Card Number") up on the MOHRE page
    if (row && !row.lc && !row.mohreTried && row.passport && row.nat && row.dob) {
      row.mohreTried = true; row.mohrePending = true; pairing.persist();
      // MOHRE can take 10-30 s per person. It runs IN THE BACKGROUND (one lookup at a time, inside mohre.js): the next messages are not held back,
      // and the LC is written into the row as soon as it is found. MOHRE_BACKGROUND: false = wait for it here, as before.
      const job = mohreJob(row);
      if (MOHRE_BG) { job.catch(() => {}); } else await job;
    } else if ((f.isVisa || f.isContract) && row && !row.lc && !row.mohreTried) {
      const missing = [!row.passport && 'passport no', !row.nat && 'nationality', !row.dob && 'date of birth'].filter(Boolean);
      if (missing.length) {
        pairing.fill(row, { notes: ['MOHRE lookup skipped: ' + missing.join(', ') + ' not read from the visa'] });
        console.log('   -> MOHRE lookup skipped: ' + missing.join(', ') + ' not read from this visa');
      }
    }
    // No UID in this file or in any saved media file (photo / PDF / .txt), but Passport + Nationality + DOB are known: look the UID up on the GDRFA site (a person completes its security check)
    if (row && !row.uid && !row.gdrfaTried && lookupUID && cfg0.GDRFA_LOOKUP !== false && !f.isEstab && row.passport && row.nat && row.dob) {
      row.gdrfaTried = true; row.gdrfaPending = true; pairing.persist();
      console.log('   -> no UID on this ' + (f.isVisa ? 'visa' : 'document') + ': looking it up on the GDRFA site' + (row.gender ? ' (gender ' + row.gender + ')' : cfg0.GDRFA_DEFAULT_GENDER ? ' (gender not on the document: ' + cfg0.GDRFA_DEFAULT_GENDER + ' is used)' : ' (gender not read: the person picks it in the window)'));
      uidJob(row).catch(() => {});
    } else if ((f.isVisa || f.isContract) && row && !row.uid && !row.gdrfaTried && lookupUID && cfg0.GDRFA_LOOKUP !== false) {
      const missingU = [!row.passport && 'passport no', !row.nat && 'nationality', !row.dob && 'date of birth'].filter(Boolean);
      if (missingU.length) {
        pairing.fill(row, { notes: ['GDRFA UID lookup skipped: ' + missingU.join(', ') + ' not read from the visa or the saved files'] });
        console.log('   -> GDRFA UID lookup skipped: ' + missingU.join(', ') + ' not read from this visa or the saved files');
      }
    }
  }
  if (rows.length > 1) console.log('   == ' + rows.length + ' rows saved' + (toCheck ? ', ' + toCheck + ' marked "needs review" (see the last column of results.csv)' : ', none need review'));
}

// "!reset" / "/reset" (forgiving: spaces, capitals, invisible marks). Only YOUR OWN account can use it, in ANY chat
// (the group, another group, or "Message yourself").
const RESET_CMD = /^[\s\u200e\u200f\u202a-\u202e]*[!\/]\s*reset[\s.!]*$/i;
let resetRun = null; // the running reset (awaited by commit so the messages behind a !reset are never saved before it is finished)
function handleReset(msg) {
  resetRun = null;
  if (msg.hasMedia || !RESET_CMD.test(msg.body || '')) return false;
  const time = new Date(msg.timestamp * 1000).toLocaleString();
  if (!msg.fromMe) { console.log('[' + time + '] "' + msg.body.trim() + '" from ' + (msg.author || msg.from) + ' ignored: only YOUR OWN account can reset'); return true; }
  if (Date.now() / 1000 - msg.timestamp > 600) { console.log('[' + time + '] an OLD !reset (sent more than 10 minutes ago) was NOT executed'); return true; }
  console.log('[' + time + '] !reset received ... resetting');
  // the backup sheet keeps every card first (marked "reset command": they stay in the sheet and are never restored), then the reset runs
  resetRun = Promise.resolve(db.enabled ? backup.beforeReset() : null).catch(() => {}).then(() => {
    const r = resetAll({ csvFile: CSV_FILE, mediaDir: MEDIA_DIR, stateFile: path.join(DATA_DIR, 'pairing-state.json') });
    if (!r.csvFailed) {
      // forget the rows that were waiting for their UID / LC
      if (typeof pairing.reset === 'function') pairing.reset();
      else console.log('   NOTE: your pairing.js is an old version - copy the new pairing.js and restart, otherwise old waiting UIDs / LCs can still pair with new uploads.');
    }
    console.log('   ' + describe(r));
  });
  return true;
}

// The status lines the website makes the listener post in the group ("UID:123 | LC:456 :- completed") are NOT employee data:
// the listener also sees its own messages, so they are ignored here (otherwise they would become new rows).
// our own "<number> - OTP Needed" requests (sent by the website's OTP button) are not data either
// our own "Number already Exist" / "Need a Number" messages (website buttons) are not data either
const NUMBER_MSG = /^[\s\u200e\u200f]*(?:(?:\+?[\d\s()-]{8,18}-\s*)?Number already Exist|Need a Number)\s*$/i;
const OTP_REQ_MSG = /^[\s\u200e\u200f]*(?:\+?[\d\s()-]{8,18}-\s*)?OTP Needed\s*$/i;
const STATUS_MSG = /^[\s\u200e\u200f]*(?:@[\w.+-]+\s+)*UID\s*:\s*\d*\s*\|\s*LC\s*:\s*\d*\s*:-\s*(?:Already completed|completed|Mismatching|LC required|UID required)\s*$/i;
// ... and the short replies the website makes the listener send to the original message ("Completed", "LC required" ...)
const PLAIN_STATUS_MSG = /^[\s\u200e\u200f]*(?:@[\w.+-]+\s+)*(?:Already completed|Completed|Mismatching|Incorrect|(?:LC|UID) required)\s*$/i;
// wording of the short reply for an Incorrect card (config.js MSG_INCORRECT_WORD, default Mismatching), also ignored when it is read back
const MSG_INCORRECT_WORD = String(cfg0.MSG_INCORRECT_WORD || 'Mismatching').trim() || 'Mismatching';
const TAG_SENDER = cfg0.MSG_TAG_SENDER !== false;               // "@sender Completed"
const PAIR_ONLY_IF_MANY = cfg0.MSG_PAIR_ONLY_IF_MANY !== false; // Already completed / Incorrect name the UID + LC only when the file holds several pairs
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const OWN_WORD_MSG = new RegExp('^[\\s\u200e\u200f]*(?:@[\\w.+-]+\\s+)*' + escRe(MSG_INCORRECT_WORD) + '\\s*$', 'i');

// A REPLY to our "Mismatching" / "LC required" / "UID required" line (cur.fix is set) corrects THAT row instead of becoming a new row:
//   * an OTP or a mobile number in the reply is NOT a UID / LC: it goes where it belongs (OTP under its mobile number, a number as a mobile row)
//   * a number labelled UID / LC replaces that one
//   * ONE number without a label takes the place of what is missing / waiting (see applyFix in pairing.js)
// raw = the text the numbers are searched in. Returns true when the reply was dealt with here (nothing else is saved from it).
async function handleFixReply(f, raw, time, sender, source, mediaNames, fileName) {
  if (f.isVisa) return false; // a whole visa copy is a new document: normal handling
  // 1) OTP / mobile numbers go to their own place (never into UID / LC)
  const otherPart = f.otps.length || f.mobiles.length;
  if (otherPart) {
    console.log('   -> reply to a ' + (cur.fix.kind || 'mismatch') + ' line holds ' + [f.otps.length && 'OTP ' + f.otps.join(', '), f.mobiles.length && 'mobile ' + f.mobiles.join(', ')].filter(Boolean).join(' and ') + ': kept out of UID / LC');
    await saveResult(time, sender, source, Object.assign({}, f, { uids: [], lcs: [], pairs: [], guessed: false }), fileName || '', (mediaNames && mediaNames[0]) || '');
  }
  // 2) the UID / LC numbers
  let uids = [], lcs = [], lone = [];
  const labelled = !f.guessed && (f.uids.length || f.lcs.length || (f.pairs && f.pairs.length));
  if (labelled) {
    uids = [].concat(f.uids, (f.pairs || []).map((p) => p.uid)).filter(Boolean);
    lcs = [].concat(f.lcs, (f.pairs || []).map((p) => p.lc)).filter(Boolean);
  } else {
    // Nothing labelled. The row is WAITING for one of them ("LC required" -> the number is its LC, "UID required" -> its UID), so the first number of the
    // reply that is not an OTP and not a mobile number is taken as that one (see unlabelled.js). A "Mismatching" line (both filled) keeps the old rule (applyFix).
    const fx = cur.fix || {};
    let slot = '';
    if (fx.uid && !fx.lc) slot = 'lc'; else if (fx.lc && !fx.uid) slot = 'uid';
    else if (fx.kind === 'uid_required') slot = 'uid'; else if (fx.kind === 'lc_required') slot = 'lc';
    const pk = pickUnlabelled(raw, { slot, avoid: slot === 'lc' ? fx.uid : slot === 'uid' ? fx.lc : '' });
    lone = pk.numbers;
    if (slot) lone = lone.slice(0, 1); // the waiting kind is known: ONE number is needed
    pk.skipped.forEach((x) => console.log('   -> ' + x.n + ' ignored: ' + x.why));
    if (!lone.length && pk.skipped.length) { console.log('   -> reply to a ' + (fx.kind || 'mismatch') + ' line has no usable UID / LC number (only OTP / mobile numbers): nothing saved from it'); return true; }
    if (lone.length && slot) console.log('   -> unlabelled number ' + lone[0] + ' taken as the ' + slot.toUpperCase() + ' this row is waiting for');
  }
  if (!uids.length && !lcs.length && !lone.length) return !!otherPart; // no UID / LC number in the reply
  const nums = {};
  if (uids.length || lcs.length) { nums.uid = uids[0] || ''; nums.lc = lcs[0] || ''; }
  else {
    if (lone.length > 1) console.log('   -> the reply holds ' + lone.length + ' unlabelled numbers (' + lone.join(', ') + '): only the first one is used');
    nums.lone = lone[0];
  }
  const r = pairing.applyFix(cur.quotedId, nums, { time, media: mediaNames || [] });
  if (r.ok) {
    console.log('   == CORRECTED by reply: ' + [r.uidChanged && 'UID ' + (r.oldUid || '-') + ' -> ' + r.uid, r.lcChanged && 'LC ' + (r.oldLc || '-') + ' -> ' + r.lc].filter(Boolean).join('   '));
    try { await db.flush(); } catch (e) { /* the CSV is done; the database catches up */ }
  } else console.log('   -> reply to a ' + (cur.fix.kind || 'mismatch') + ' line NOT applied: ' + r.why);
  return true;
}

// =====================================================================================================================
// A message is worked on in TWO stages (pipeline.js):
//   prepare(msg)        PARALLEL, touches no rows / pairing:  download, save the file, read it (OCR / PDF), extractFields
//   commit(msg, P)      ONE AT A TIME, in arrival order:      rows, pairing (first-in-first-out), csv, database, replies to our own lines
// so a bulk load (20-30 files, a PDF with 30 pairs, numbers and OTPs in between) is read at the same time but saved exactly in the order sent.
// config.js: PIPELINE: false (or MSG_CONCURRENCY: 1) = one message at a time, as before.
// =====================================================================================================================
const crypto = require('crypto');
const OCR_CACHE_MAX = cfg0.OCR_CACHE >= 0 && cfg0.OCR_CACHE !== undefined ? cfg0.OCR_CACHE : 150;
const readCache = new Map(); // sha1 of a photo / PDF -> Promise<{ text, source, pdfInfo }>   (the same file sent twice is read once; the reading is deterministic)
function readOnce(hash, fn) {
  if (!hash || OCR_CACHE_MAX <= 0) return fn();
  if (readCache.has(hash)) { console.log('   same file as one read before: reading skipped (result reused)'); const p = readCache.get(hash); readCache.delete(hash); readCache.set(hash, p); return p; }
  const p = fn();
  readCache.set(hash, p);
  p.catch(() => { if (readCache.get(hash) === p) readCache.delete(hash); }); // a failed reading is not remembered
  while (readCache.size > OCR_CACHE_MAX) readCache.delete(readCache.keys().next().value);
  return p;
}

// Files that could not be downloaded / read leave a hole in the sequence. A lone UID and a lone LC that are joined ACROSS such a hole were
// paired by order only, so the pair is marked "needs review" (nothing is changed or lost; a person just looks at it).
const gapTimes = [];
function noteUnread() { gapTimes.push(Date.now()); while (gapTimes.length > 200) gapTimes.shift(); }
function joinNote(E) {
  const now = Date.now(), since = E && E.at ? E.at : 0;
  const n = gapTimes.filter((t) => t >= since || now - t < 20 * 60e3).length; // a hole after the waiting row was made, or a recent one (a missing file shifts every pair behind it)
  return n ? 'pair made by order, but ' + n + ' file(s) could not be read / downloaded between the two uploads: please check this pair' : '';
}

// the reading of one photo / PDF / text file (stage 1)
async function readFileBuffer(buffer, kind, mimeOrName) {
  if (kind === 'image') {
    console.log('   reading the photo...');
    let text = await readImage(buffer);
    if (handwriting) { try { text = await handwriting.augment(buffer, text, extractFields); } catch (e) { console.log('   handwriting reader: ' + e.message); } } // never stops the reading
    return { source: 'image', text, pdfInfo: null };
  }
  if (kind === 'pdf') {
    console.log('   reading the PDF...');
    const r = await readPdfDocs(buffer); // page by page: only the VISA copies are kept
    if (r.visas.length) {
      const used = r.visas.reduce((n, v) => n + v.pages.length, 0);
      console.log('   PDF has ' + r.pageCount + ' page(s): ' + r.visas.length + ' visa cop' + (r.visas.length === 1 ? 'y' : 'ies') + ' found (page' + (used === 1 ? ' ' : 's ') + r.visas.map((v) => v.pages.join('+')).join(', ') + ')' + (r.pageCount > used ? ', ' + (r.pageCount - used) + ' other page(s) ignored' : ''));
      return { source: 'pdf', text: r.text, pdfInfo: r };
    }
    return { source: 'pdf', text: r.ocrDone ? r.text : await readPdf(buffer), pdfInfo: null }; // no visa inside: handled as before (lists, OTP, establishment paper ...)
  }
  console.log('   reading the text file...');
  return { source: 'text', text: buffer[0] === 0xff && buffer[1] === 0xfe ? buffer.toString('utf16le') : buffer.toString('utf8').replace(/^\uFEFF/, ''), pdfInfo: null }; // Notepad "Unicode" files are UTF-16
}

// ---------------- stage 1 ----------------
async function prepare(msg) {
  const body = msg.body || '';
  if (!msg.hasMedia && RESET_CMD.test(body)) return { kind: 'reset' };
  if (!msg.hasMedia && (STATUS_MSG.test(body) || PLAIN_STATUS_MSG.test(body) || OWN_WORD_MSG.test(body) || OTP_REQ_MSG.test(body) || NUMBER_MSG.test(body))) return { kind: 'skip' };
  const gid = msg.fromMe ? msg.to : msg.from;
  if (!gid || !gid.endsWith('@g.us')) return { kind: 'skip' };
  if (!TARGET_GROUP_ID) {
    if (!seen.has(gid)) {
      seen.add(gid);
      console.log('Group ID: ' + gid + '   first message: "' + (body || '[' + msg.type + ']').slice(0, 60) + '"');
    }
    return { kind: 'skip' };
  }
  if (gid !== TARGET_GROUP_ID) return { kind: 'skip' };

  const P = { kind: 'skip' };
  P.sender = msg.fromMe ? 'me' : (msg.author || msg.from);
  P.time = new Date(msg.timestamp * 1000).toLocaleString();
  fixId(msg);
  P.id = (msg.id && msg.id._serialized) || '';
  P.author = !msg.fromMe && /@(?:c\.us|lid)$/.test(msg.author || '') ? msg.author : ''; // the person who sent it (a group message carries the sender's id)
  P.quotedId = '';
  if (msg.hasQuotedMsg) { try { const qm = await msg.getQuotedMessage(); fixId(qm); P.quotedId = (qm && qm.id && qm.id._serialized) || ''; } catch (e) { /* not a reply we can read */ } }
  const time = P.time, sender = P.sender;

  // ---- Plain text ----
  if (!msg.hasMedia) {
    if (!msg.body) return P;
    console.log('[' + time + '] ' + sender + ' (text): ' + msg.body.slice(0, 80).replace(/\n/g, ' '));
    P.kind = 'text';
    P.f = extractFields(msg.body);
    return P;
  }

  // ---- Photo / PDF / document ----
  console.log('[' + time + '] ' + sender + ' sent a file (type: ' + msg.type + ') ... downloading');
  // A download that fails under load is usually fine a few seconds later. It is tried again RIGHT HERE (the messages behind it are read meanwhile,
  // but saved only after this one), so the order of a bulk load stays intact. Only if it keeps failing the file is reported as missing.
  let media = null, dlError = null;
  const dlWaits = [0].concat(Array.isArray(cfg0.DOWNLOAD_RETRY_SECONDS) ? cfg0.DOWNLOAD_RETRY_SECONDS : [2, 6, 15]);
  for (let k = 0; k < dlWaits.length && !media; k++) {
    if (dlWaits[k]) await new Promise((r) => setTimeout(r, dlWaits[k] * 1000));
    try { media = await msg.downloadMedia(); dlError = null; if (!media) dlError = new Error('WhatsApp returned no file'); }
    catch (e) { dlError = e; media = null; }
    if (!media && k < dlWaits.length - 1) console.log('   download did not work (' + dlError.message + ') - trying again in ' + dlWaits[k + 1] + ' s ...');
  }
  if (!media) {
    console.log(dlError && dlError.message !== 'WhatsApp returned no file' ? '   download error: ' + dlError.message : '   -> WhatsApp returned no file (it may have expired on the phone).');
    console.log(LIB_HELP);
    P.kind = 'unread'; // not finished: a missed file is tried again (pipeline.js / catchup.js) instead of being forgotten
    return P;
  }

  const mime = (media.mimetype || '').toLowerCase();
  const name = (media.filename || '').toLowerCase();
  const isPdf = mime === 'application/pdf' || name.endsWith('.pdf');
  const isImg = mime.startsWith('image/') || /\.(jpe?g|png|webp)$/.test(name);
  const isTxt = !isPdf && !isImg && (mime.startsWith('text/plain') || /\.txt$/.test(name)); // a .txt file: read like a typed text message
  const ext = isPdf ? 'pdf' : isTxt ? 'txt' : ((mime.split('/')[1] || 'bin').split(';')[0]);
  const file = path.join(MEDIA_DIR, msg.id.id + '.' + ext);
  const buffer = Buffer.from(media.data, 'base64');
  fs.writeFileSync(file, buffer);
  console.log('   saved ' + file + ' (' + (mime || 'unknown type') + ')');
  if (!isPdf && !isImg && !isTxt) { console.log('   -> file type ' + (mime || name) + ' is not supported yet'); return P; }

  const kind = isPdf ? 'pdf' : isImg ? 'image' : 'text';
  const rd = await readOnce(kind === 'text' ? '' : crypto.createHash('sha1').update(buffer).digest('hex'), () => readFileBuffer(buffer, kind));
  const text = rd.text, source = rd.source, pdfInfo = rd.pdfInfo;
  P.file = path.basename(file);
  P.fileName = media.filename || '';
  P.source = source;

  // Keep what was read, so you can check it (or send it to me) if something is missing
  fs.writeFileSync(file + '.txt', text);
  console.log('   read ' + text.replace(/\s/g, '').length + ' characters (text saved as ' + file + '.txt)');

  P.kind = 'file';
  // PDF with visa copies: every visa is saved as its own row
  if (pdfInfo) {
    const multi = pdfInfo.visas.length > 1;
    if (multi && msg.body && extractFields(msg.body).mobiles.length) console.log('   (the caption mobile number is not attached to any visa because the PDF has several)');
    P.visas = pdfInfo.visas.map((v) => {
      const fv = extractFields(multi ? v.text : (msg.body || '') + '\n' + v.text); // a caption is mixed in only when there is a single visa
      fv.mobiles = !multi && msg.body ? extractFields(msg.body).mobiles : [];
      const pg = v.pages.length > 4 ? v.pages[0] + '-' + v.pages[v.pages.length - 1] : v.pages.join('+');
      fv.extraNotes = v.notRead ? ['page(s) ' + pg + ' of this PDF were NOT read (page timeout / could not be drawn / time limit): check the file or send it again']
        : v.unreadable ? ['visa page ' + pg + ' of the PDF: UID / passport number could not be read - check the file (the person is not lost)'] : [];
      return { fv, label: (media.filename ? media.filename + ' ' : '') + 'p.' + pg, pages: v.pages, notRead: !!v.notRead };
    });
    return P;
  }

  const f = extractFields((msg.body || '') + '\n' + text, { bareOtp: source !== 'pdf' }); // a bare 6-digit number is an OTP in photos and text (not in PDFs)
  // mobile numbers are NOT taken from photos / PDFs; only from the typed caption, if there is one
  f.mobiles = source === 'text' ? extractFields((msg.body || '') + '\n' + text).mobiles : msg.body ? extractFields(msg.body).mobiles : []; // a .txt file is text: its mobile numbers count (photos / PDFs: only the caption)
  if (HANDWRITING_REVIEW && /\[handwriting-ai\]/i.test(text) && (f.uids.length || f.lcs.length)) f.extraNotes = (f.extraNotes || []).concat(['UID / LC read from HANDWRITING by the AI reader' + (/\[handwriting-ai\] unsure/i.test(text) ? ' (some digits unsure)' : '') + ': check the digits against the photo']);
  P.f = f;
  P.fixRaw = (msg.body || '') + '\n' + text;
  return P;
}

// ---------------- stage 2 (one at a time, in arrival order) ----------------
async function commit(msg, P, opts) {
  if (P.kind === 'reset') { if (handleReset(msg)) { if (resetRun) await resetRun; } return; }
  if (P.kind === 'skip') return;
  cur.id = P.id; cur.author = P.author; cur.quotedId = P.quotedId; cur.late = !!(opts && opts.late);
  cur.fix = cur.quotedId ? pairing.fixFor(cur.quotedId) : null; // set when this message REPLIES to one of our Mismatching / required lines
  if (P.kind === 'unread') { noteUnread(); return 'retry'; }
  const { time, sender } = P;

  if (P.kind === 'text') {
    const f = P.f;
    if (cur.fix && await handleFixReply(f, msg.body, time, sender, 'text', [], '')) return;
    if (f.uids.length || f.lcs.length || f.pairs.length || f.mobiles.length || f.otps.length) await saveResult(time, sender, 'text', f);
    else console.log('   -> nothing found');
    return;
  }

  // file
  if (P.visas) {
    for (let i = 0; i < P.visas.length; i++) {
      const v = P.visas[i];
      console.log('   --- ' + (v.notRead ? 'NOT READ' : 'visa ' + (i + 1)) + ' of ' + P.visas.length + ' (page' + (v.pages.length > 1 ? 's ' : ' ') + (v.pages.length > 4 ? v.pages[0] + '-' + v.pages[v.pages.length - 1] : v.pages.join('+')) + ') ---');
      try { await saveResult(time, sender, P.source, v.fv, v.label, P.file); } catch (e) { console.log('   Error on this visa: ' + e.message); }
    }
    return;
  }
  const f = P.f, source = P.source;
  if (cur.fix && await handleFixReply(f, P.fixRaw, time, sender, source, [P.file], P.fileName)) return;
  if (f.uids.length || f.lcs.length || f.pairs.length || f.mobiles.length || f.otps.length || f.passport || f.isEstab) await saveResult(time, sender, source, f, P.fileName, P.file);
  else if (MANUAL_CARDS && (source === 'image' || source === 'pdf')) {
    // no UID, LC, passport or mobile could be read (handwriting, a blurred photo, a PDF of scans ...): the file still goes to the website as a card, with the
    // file attached and "needs review", so a person can open it and type the UID and LC. What WAS found (a name, a company ...) is on the card too.
    console.log('   -> no UID / LC could be read from this ' + (source === 'pdf' ? 'PDF' : 'photo') + ': saved as a card to fill by hand (the file is attached)');
    f.manual = true;
    f.docName = f.docName || (source === 'pdf' ? 'PDF - UID / LC not read' : 'Photo - UID / LC not read');
    await saveResult(time, sender, source, f, P.fileName, P.file);
    noteUnread(); // still a hole for the pairing order: pairs joined across it are marked for review
  }
  else { console.log('   -> nothing found in this file'); noteUnread(); } // a hole in the sequence: pairs joined across it are marked for review
}

// kept for tests / other callers: a whole message in one call
async function handle(msg) { return commit(msg, await prepare(msg)); }

client.on('loading_screen', (percent, message) => {
  const p = Number(percent) || 0;
  waStage = 'loading WhatsApp Web ' + p + '%';
  waArm(); // WhatsApp Web is still loading: that is progress, so the "stuck" timer starts again
  if (waLoadPct < 0 || p >= waLoadPct + 20 || p === 100) { waLoadPct = p; console.log('   ... WhatsApp Web loading ' + p + '%' + (message ? ' (' + message + ')' : '') + '   [' + waSince() + ']'); }
});

client.on('qr', (qr) => {
  waStage = 'waiting for the QR scan';
  waDisarm(); // WhatsApp loaded: now it waits for you to scan
  console.log('Scan this QR: WhatsApp > Settings > Linked Devices > Link a Device');
  qrcode.generate(qr, { small: true });
});

client.on('ready', () => {
  waReady = true; waAttempts = 0; waDisarm();
  console.log('Connected.  (whatsapp-web.js ' + libVersion + ')   [start took ' + waSince() + ']');
  console.log('Reset command: send  !reset  from your own account (any chat) to empty results.csv and the media folder.');
  console.log(TARGET_GROUP_ID ? 'Listening only to group ID: ' + TARGET_GROUP_ID : 'Discovery mode: post in your group to see its ID, then paste it into config.js');
  warmUp().catch((e) => console.log('Could not start the reader: ' + e.message + ' (needs internet the first time)'));
  try { const todoU = pairing.pendingUidLookups(); if (todoU.length && cfg0.GDRFA_LOOKUP !== false) { console.log('   == ' + todoU.length + ' GDRFA UID lookup(s) cut by the last stop are started again'); todoU.forEach((r) => { uidJob(r).catch(() => {}); }); } } catch (e) { /* ignore */ }
  try { const todo = pairing.pendingLookups(); if (todo.length) { console.log('   == ' + todo.length + ' MOHRE lookup(s) cut by the last stop are started again'); todo.forEach((r) => { mohreJob(r).catch(() => {}); }); } } catch (e) { /* ignore */ }
  catchup.onReady(); // measures the pause (last active time -> now) and works on the group messages of that time
  // the website (api-server.js) can now post its status lines in the group
  try {
    require('./api-server').setSender(async (text, info) => {
      if (!TARGET_GROUP_ID) throw new Error('TARGET_GROUP_ID is empty in config.js');
      info = info || {}; // the website's "Need a Number" button sends only the text (no info): without this, info.status below threw "Cannot read properties of undefined (reading 'status')"
      // text = the line "UID:... | LC:... :- status". Reply to the original file with it; if the reply is refused, post it as a normal message.
      let lastSent = null; // the message that was really posted (a Mismatching / LC required / UID required line is remembered: a reply to it corrects the row)
      const post = async (body, quoteId) => {
        if (quoteId) {
          try { lastSent = await client.sendMessage(TARGET_GROUP_ID, body, { quotedMessageId: quoteId }); return true; }
          catch (e) { console.log('   (could not reply to the original message: ' + e.message + ' - posted as a normal line instead)'); }
        }
        lastSent = await client.sendMessage(TARGET_GROUP_ID, quoteId ? text : body);
        return false;
      };
      // "@Sender Completed": a reply to the file that tags the person who sent it (a failed tag never blocks the message)
      const postTagged = async (msgId, author, word, fullLine) => {
        if (TAG_SENDER) {
          let id = author;
          // who sent the original file / text? The saved author first; otherwise read it from the message itself
          // (a message sent from your own account is tagged with your own number)
          if (!id) {
            try {
              const om = await client.getMessageById(msgId);
              if (om) {
                if (om.fromMe) id = (client.info && client.info.wid && client.info.wid._serialized) || '';
                else if (/@(?:c\.us|lid)$/.test(om.author || '')) id = om.author;
                else { try { const oc = await om.getContact(); if (oc && oc.id) id = oc.id._serialized; } catch (e) { /* no contact */ } }
              }
            } catch (e) { console.log('   (could not read the original message to find its sender: ' + e.message + ')'); }
          }
          if (id) {
            let c = null;
            try { c = await client.getContactById(id); } catch (e) { console.log('   (could not load the contact ' + id + ': ' + e.message + ')'); }
            const user = (c && c.id && c.id.user) || String(id).split('@')[0];
            const shown = '@' + ((c && (c.pushname || c.name || c.shortName)) || user) + ' ' + word;
            // try the contact object first, then the plain id (different whatsapp-web.js versions accept different forms)
            for (const m of [c ? [c] : null, [id]]) {
              if (!m) continue;
              try {
                lastSent = await client.sendMessage(TARGET_GROUP_ID, '@' + user + ' ' + word, { quotedMessageId: msgId, mentions: m });
                return { quoted: true, text: shown };
              } catch (e) { console.log('   (could not tag the sender: ' + e.message + ')'); }
            }
          } else console.log('   (the sender of the original message is not known - the reply is sent without a tag)');
        }
        const q = await post(word, msgId);
        return { quoted: q, text: q ? word : fullLine };
      };
      const has = info && (info.uid || info.lc);
      if (has && (info.status === 'completed' || info.status === 'already')) {
        const d = pairing.markDone(info.uid, info.lc, info.status);
        if (!d) { await client.sendMessage(TARGET_GROUP_ID, text); return { quoted: false, text }; } // the file is not known: the line, as before
        let out = { quoted: false, text: '' };
        if (info.status === 'already') { // not "completed": a reply to the file. Only "Already completed" when the file holds ONE pair; with several pairs the line names which one
          const bare = PAIR_ONLY_IF_MANY && d.total <= 1 ? 'Already completed' : text;
          out = await postTagged(d.msgId, d.author, bare, text); // tags the person who sent the file
        }
        if (d.ready) { // every pair of the file is finished: ONE "Completed" to the file, tagging the person who sent it
          const c = await postTagged(d.msgId, d.author, 'Completed', text);
          pairing.markSent(d.msgId);
          if (info.status === 'completed') out = c;
        } else if (info.status === 'completed') out = { held: true, left: d.total - d.done, quoted: false, text: '' }; // waits for the other pairs of this file
        return out;
      }
      // mismatching, LC required, UID required: the full line, as a reply to the file that holds the numbers
      const f = has ? pairing.findMessage(info.uid, info.lc) : null;
      // Incorrect (Mismatching): only the word when the file holds ONE pair; with several pairs the full line names which one
      const bare = info.status === 'mismatching' && PAIR_ONLY_IF_MANY && f && f.pairs <= 1 ? MSG_INCORRECT_WORD : text;
      const quoted = await post(bare, f && f.msgId);
      if (lastSent && ['mismatching', 'lc_required', 'uid_required'].includes(info.status)) {
        try { fixId(lastSent); pairing.addFix(lastSent.id && lastSent.id._serialized, { uid: info.uid, lc: info.lc, rk: info.rk, kind: info.status }); }
        catch (e) { console.log('   (could not remember this line for corrections: ' + e.message + ')'); }
      }
      return { quoted, text };
    });
  } catch (e) { /* api-server.js is optional */ }
  // the website's OTP button: post "<number> - OTP Needed" in the group, as a reply to the message that had the number
  try {
    require('./api-server').setOtpRequester(async (mobile, kind) => {
      if (!TARGET_GROUP_ID) throw new Error('TARGET_GROUP_ID is empty in config.js');
      const quoteId = pairing.requestInfo(mobile).msgId;
      const exists = kind === 'exists'; // the website's "Exist" button: the number is already known / used
      const BODY = exists ? 'Number already Exist' : 'OTP needed';
      let sent = null, quoted = false;
      if (quoteId) {
        try { sent = await client.sendMessage(TARGET_GROUP_ID, BODY, { quotedMessageId: quoteId }); quoted = true; } // a reply to the number's message: no number needed in the text
        catch (e) { console.log('   (could not reply to the message of ' + mobile + ': ' + e.message + ' - sent as a normal message)'); }
      }
      if (!sent) sent = await client.sendMessage(TARGET_GROUP_ID, mobile + ' - ' + BODY); // not a reply: the number must be in the text
      if (exists) { pairing.removeByNumbers('', '', mobile); await db.flush(); return { quoted, removed: true }; } // the message is out: now the number leaves the list, results.csv and the database
      try { fixId(sent); pairing.markRequested(mobile, sent && sent.id && sent.id._serialized); } catch (e) { /* ignore */ }
      return { quoted };
    });
  } catch (e) { /* api-server.js is optional */ }
});

client.on('authenticated', () => { waStage = 'logged in, loading your chats'; console.log('   ... logged in   [' + waSince() + ']  (now WhatsApp loads your chats; with a big account this can take a few minutes)'); waArm(); }); // logged in: the connection must follow soon

client.on('disconnected', (reason) => {
  waReady = false;
  catchup.onDisconnect(); // the time of the disconnection is the start of a pause
  console.log('WhatsApp disconnected (' + reason + '): status lines from the website wait until it is connected again.');
  try { require('./api-server').setSender(null); require('./api-server').setOtpRequester(null); } catch (e) { /* optional */ }
});

client.on('message_create', (msg) => {
  catchup.enqueue(msg);
});

startWhatsApp();