// reset.js - wipes the collected data so you can start clean:
//   * results.csv   -> emptied (only the column names stay). A copy of the old rows is saved first in the "backup" folder.
//   * media folder  -> every saved photo / PDF / .txt is deleted (the folder itself stays)
//   * pairing-state.json -> the list of UIDs / LCs that were still "waiting" for their partner is cleared
//   * backup-sheet folder -> NOT touched: every card is first written to UID-LC-Backup.xlsx (marked "reset command") and stays there
//   * database (Docker)  -> the rows of the  wa_employees  table are MOVED to  wa_employees_removed  (reason 'reset'), so nothing is lost.
//                           (!reset in WhatsApp does this through pairing.js; `node reset.js` does it below. Off with DB_MIRROR_RESET=false in .env)
//
// Two ways to use it:
//   1) While wa-listener.js is RUNNING: send   !reset   in the WhatsApp group FROM YOUR OWN ACCOUNT (messages from other people are ignored).
//   2) With the script STOPPED:  node reset.js        (resets at once, no question asked - also works with the VS Code Run button)
//                                 node reset.js --ask   (asks you to type YES first)
//
// If results.csv is open in Excel, Windows will not let it be emptied: close it first (nothing is deleted in that case).

const fs = require('fs');
const path = require('path');

const HEADER = 'Date/Time,Sender,UID,LC,Mobile,OTP,Passport No,Nationality,DOB,Full Name,Company,Source,Confidence,Needs Review,Document,Note,Media File\n';

function resetAll(o) {
  const csvFile = o.csvFile, mediaDir = o.mediaDir, stateFile = o.stateFile;
  const backupDir = o.backupDir || path.join(path.dirname(csvFile), 'backup');
  const res = { ok: false, csvFailed: false, rows: 0, backup: '', files: 0, error: '' };

  // 1) results.csv: back up the old rows, then empty it (done first: if Excel has it locked, nothing else is touched)
  try {
    if (fs.existsSync(csvFile)) {
      res.rows = Math.max(0, fs.readFileSync(csvFile, 'utf8').split('\n').filter((l) => l.trim()).length - 1);
      if (res.rows > 0) {
        fs.mkdirSync(backupDir, { recursive: true });
        res.backup = path.join(backupDir, 'results_' + new Date().toISOString().replace(/[:.]/g, '-') + '.csv');
        fs.copyFileSync(csvFile, res.backup);
      }
    }
    fs.writeFileSync(csvFile, '\uFEFF' + HEADER);
  } catch (e) {
    res.csvFailed = true;
    res.error = 'results.csv could not be reset (is it open in Excel? close it and try again): ' + e.message;
    return res;
  }

  // 2) media folder: delete what is inside, keep the folder
  try {
    fs.mkdirSync(mediaDir, { recursive: true });
    for (const name of fs.readdirSync(mediaDir)) {
      try { fs.rmSync(path.join(mediaDir, name), { recursive: true, force: true }); res.files++; } catch (e) { res.error += 'could not delete ' + name + ': ' + e.message + '  '; }
    }
  } catch (e) { res.error += 'media folder: ' + e.message; }

  // 3) the list of rows that were waiting for their UID / LC
  try { if (stateFile) fs.writeFileSync(stateFile, JSON.stringify({ rows: [] })); } catch (e) { res.error += 'pairing-state.json: ' + e.message; }

  res.ok = !res.error;
  return res;
}

function describe(r) {
  if (r.csvFailed) return 'NOTHING WAS DELETED. ' + r.error;
  return 'RESET DONE: results.csv emptied (' + r.rows + ' row(s) removed' + (r.backup ? ', old copy saved: ' + r.backup : '') + '), ' +
    r.files + ' file(s) deleted from the media folder, waiting list cleared.' + (r.error ? '  WARNING: ' + r.error : '');
}

module.exports = { resetAll, describe, HEADER };

// ---- command line:  node reset.js [--ask] ----
if (require.main === module) {
  const run = async () => {
    // the BACKUP SHEET keeps every card first (marked "reset command"; it is never deleted and never restored by a reset)
    try { const dbm = require('./database'); if (dbm.enabled) { await require('./backup').beforeReset(); } } catch (e) { console.log('Backup sheet not updated before the reset: ' + e.message); }
    const r = resetAll({
      csvFile: require('./runtime').file('results.csv'),
      mediaDir: require('./runtime').file('media'),
      stateFile: require('./runtime').file('pairing-state.json'),
    });
    console.log(describe(r));
    if (r.csvFailed) return; // nothing was reset, so the database is left alone too
    let db = null;
    try {
      db = require('./database');
      if (!db.enabled) console.log('Database: mirror is OFF (DB_ENABLED=false), not touched.');
      else if (!db.mirrorReset) console.log('Database: left as it is (DB_MIRROR_RESET=false).');
      else {
        db.discardPending(); // changes that were still waiting for the database belong to the rows that were just wiped
        console.log('Database: ' + (await db.clearAll()) + ' row(s) moved to ' + db.tables.gone + ' (reason "reset"), ' + db.tables.main + ' is empty.');
      }
    } catch (e) {
      console.log('Database NOT reset: ' + (db && db.why ? db.why(e) : e.message));
    } finally {
      if (db && db.close) await db.close();
    }
  };
  if (!process.argv.includes('--ask')) run();
  else {
    console.log('This EMPTIES results.csv (a backup copy is kept in the "backup" folder), and DELETES every file in the "media" folder.');
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Type YES to continue: ', (a) => { rl.close(); if (a.trim().toUpperCase() === 'YES') run(); else console.log('Cancelled, nothing was changed.'); });
  }
}