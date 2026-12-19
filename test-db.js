// test-db.js - checks the connection to the Docker PostgreSQL database and the code the listener uses to save rows.
//   Run:  node test-db.js
//
// It creates the tables (if they are not there yet), saves ONE fake row (UID "TEST-UID"), updates it, deletes it again,
// and shows how many real rows are in the  wa_employees  table. Your real rows are not touched.

const db = require('./database');

const ok = (m) => console.log('  OK    ' + m);
const bad = (m) => { console.log('  FAIL  ' + m); failed = true; };
let failed = false;

(async () => {
  console.log('Database target: ' + db.target);
  if (!db.enabled) { console.log('DB_ENABLED=false in .env - the mirror is switched off. Remove that line to test.'); return; }

  try {
    // 1) connection
    const r = await db.pool.query('SELECT version() AS v, current_database() AS d, current_user AS u');
    ok('connected to "' + r.rows[0].d + '" as "' + r.rows[0].u + '"  (' + r.rows[0].v.split(',')[0] + ')');

    // 2) tables
    await db.init();
    ok('tables ' + db.tables.main + ' and ' + db.tables.gone + ' are ready');

    // 3) save -> update -> delete, through the SAME hooks pairing.js uses
    const key = 'test-' + Date.now();
    const row = {
      dbKey: key, time: '05/11/2026, 08:35:58', sender: 'test-db.js', uid: 'TEST-UID', lc: 'TEST-LC', mobile: '', otp: '',
      passport: 'P1234567', nat: 'INDIA', dob: '01/01/1990', name: '', company: '', source: 'pdf', conf: 'High', review: '',
      doc: 'test row', notes: ['this is a test row'], media: ['first.pdf', 'second.pdf'],
    };
    const find = async () => (await db.pool.query('SELECT * FROM ' + db.tables.main + ' WHERE row_key = $1', [key])).rows;

    db.hooks.onSave(row); await db.flush();
    let got = await find();
    if (got.length === 1 && got[0].uid === 'TEST-UID' && got[0].media_files.length === 2) ok('a row was saved (UID, LC, passport, media files)');
    else bad('the test row was not saved - see the "!! database" message above');

    row.lc = 'TEST-LC-2'; row.review = 'YES';
    db.hooks.onSave(row); await db.flush();
    got = await find();
    if (got.length === 1 && got[0].lc === 'TEST-LC-2' && got[0].needs_review === true) ok('the same row was UPDATED (not duplicated)');
    else bad('the update did not work');

    db.hooks.onDelete(row); await db.flush();
    got = await find();
    if (got.length === 0) ok('the test row was deleted again');
    else bad('the test row could not be deleted');

    // 4) what is in there
    if (db.pendingCount()) console.log('\nNote: ' + db.pendingCount() + ' change(s) from an earlier run are waiting in db-pending.jsonl (they are sent when wa-listener.js starts).');
    const n = await db.pool.query('SELECT count(*)::int AS n FROM ' + db.tables.main);
    const m = await db.pool.query('SELECT count(*)::int AS n FROM ' + db.tables.gone);
    console.log('\n' + db.tables.main + ': ' + n.rows[0].n + ' row(s)   |   ' + db.tables.gone + ': ' + m.rows[0].n + ' row(s)');
    console.log(failed ? '\nSomething failed - see above.' : '\nAll good: the listener can save to the database.');
  } catch (e) {
    console.log('\n  FAIL  ' + db.why(e));
    console.log('  Check: 1) docker ps   (is the Postgres container running, and is port ' + (process.env.DB_PORT || 5432) + ' mapped?)');
    console.log('         2) the values in .env (DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD)');
  } finally {
    await db.close();
  }
})();