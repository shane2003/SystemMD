// pairing.js - keeps every UID and LC together with ITS employee, ACROSS uploads (text / photo / PDF, one after another).
//
//  * a UID is found, nothing to pair with yet  -> its row is saved and WAITS for an LC
//  * an LC is found, nothing to pair with yet  -> its row is saved and WAITS for a UID
//  * a UID arrives while an LC is waiting      -> they are ONE employee: the waiting row is completed (same row)
//  * an LC arrives while a UID is waiting      -> same
//  * several UIDs (or LCs) wait one after another, then the other kind arrives -> it joins the FIRST one that waited (first in, first out)
//  * the same UID / LC again (a second document of the same employee) -> merged into its row, it never starts a new waiting row
//  * a row that already has both UID and LC is saved as it is
//  * DUPLICATES: whenever a row is saved or updated, every OLDER row of results.csv with the same UID or the same LC is removed, so only the
//    recent row stays (the removed rows are copied to removed-duplicates.csv, next to results.csv, in case you need one back).
//  * NO WAITING (the row is saved as it is) when the upload has BOTH a UID and an LC, or when it is a COMPLETE VISA (image / PDF with
//    Passport No + Nationality + UID + DOB: its LC comes from the MOHRE lookup). Such a row never waits and never takes a waiting UID / LC.
//    Waiting only applies to an upload where ONLY a UID or ONLY an LC was found.
//  * A row that has ONLY a UID, or ONLY an LC, WAITS UNTIL ITS PARTNER ARRIVES (no time limit). The next UID / LC of the other kind that arrives
//    joins the OLDEST waiting row of that kind (first in, first out) - however long it has been waiting.
//  * After 2 minutes (PAIR_WAIT_SECONDS in config.js) a row that is still waiting is only MARKED ("needs review", "still waiting"), so you can
//    see it; it keeps waiting and the flag disappears as soon as its partner is joined.
// Waiting applies to every ROW that has only a UID or only an LC - also when one PDF / image / text holds several of them (e.g. two LCs):
// each one waits for its own partner. A sheet / table with UID and LC columns is NOT touched: it is saved row by row as it is read.
// The waiting list is kept in pairing-state.json, so closing the script does not forget it
// (delete that file if you clear results.csv and want to start clean).
//
// DATABASE: every time a row is saved / updated / removed here, the same is queued for the PostgreSQL database through the
// hooks passed to createPairing (see database.js). The hooks only queue work, and any error in them is caught: the CSV never waits for the database.

const fs = require('fs');
const path = require('path');
let lcLike = () => false, lcShape = () => false;
try { ({ lcLike, lcShape } = require('./extract')); } catch (e) { /* digit rules not available: unlabeled numbers then go by closeness only */ }

let cfg = {};
try { cfg = require('./config'); } catch (e) { /* no config */ }
const WAIT_MS = (cfg.PAIR_WAIT_SECONDS > 0 ? cfg.PAIR_WAIT_SECONDS : 120) * 1000; // how long a row waits for its UID / LC
const WAIT_LABEL = WAIT_MS % 60000 === 0 ? WAIT_MS / 60000 + ' min' : WAIT_MS / 1000 + ' s';
const WAIT_NOTE = /^(?:waiting for|no (?:UID|LC) received)/;
const OTP_MAX = cfg.OTP_MAX > 0 ? cfg.OTP_MAX : 6; // most OTPs kept under one mobile number

const COLS = ['time', 'sender', 'uid', 'lc', 'mobile', 'otp', 'passport', 'nat', 'dob', 'name', 'company', 'source', 'conf', 'review', 'doc']; // + notes = the CSV columns, in order
const csv = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
const toLine = (o) => COLS.map((c) => o[c]).concat([o.notes.join('; '), (o.media || []).join(' | ')]).map(csv).join(','); // ... Note, Media File
const RANK = { High: 3, Medium: 2, Low: 1 };

function createPairing(CSV_FILE, STATE_FILE, hooks) {
  hooks = hooks || {};
  let state = { rows: [] }; // oldest first: { o: row, line: text written in the csv, wait: 'uid' | 'lc' | null }
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); if (!Array.isArray(state.rows)) state = { rows: [] }; } catch (e) { /* first run */ }

  const timers = new Map(); // waiting row -> its timer
  const clearTimer = (E) => { const t = timers.get(E); if (t) { clearTimeout(t); timers.delete(E); } };

  // the state is written a moment after the LAST change (a bulk load makes dozens of changes per second; writing the whole file each time
  // was slow). PAIR_STATE_SAVE_MS = 0 writes at once as before. flush() writes now (the program calls it when it stops).
  const SAVE_MS = cfg.PAIR_STATE_SAVE_MS >= 0 && cfg.PAIR_STATE_SAVE_MS !== undefined ? cfg.PAIR_STATE_SAVE_MS : 200;
  const KEEP_ROWS = cfg.PAIR_STATE_MAX > 0 ? cfg.PAIR_STATE_MAX : 1500; // tracked rows kept (rows that wait, or whose MOHRE lookup is still running, are never dropped)
  let saveTimer = null;
  const writeState = () => {
    saveTimer = null;
    while (state.rows.length > KEEP_ROWS) { const k = state.rows.findIndex((r) => !r.wait && !(r.o.mohrePending && Date.now() - (r.at || 0) < 6 * 3600e3)); if (k < 0) break; state.rows.splice(k, 1); }
    try { const tmp = STATE_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, STATE_FILE); }
    catch (e) { try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch (e2) { /* ignore */ } }
  };
  const save = () => { if (SAVE_MS <= 0) { writeState(); return; } if (!saveTimer) { saveTimer = setTimeout(writeState, SAVE_MS); } };
  const flush = () => { if (saveTimer) { clearTimeout(saveTimer); } writeState(); };
  const waitOf = (o) => (o.uid && !o.lc ? 'lc' : o.lc && !o.uid ? 'uid' : null); // what the row is still waiting for
  // A complete visa never waits (its LC comes from MOHRE) - EXCEPT when the MOHRE lookup ended without an LC (E.needLc): then it is a lone UID like any other
  // and waits for the LC that arrives separately (first in, first out).
  const held = (E) => !!E.noWait && !E.needLc;

  // ---- database mirror: each row gets a permanent key (o.dbKey, kept in pairing-state.json) so its later updates hit the same database row ----
  const emitSave = (o) => {
    try {
      if (!o.dbKey) { o.dbKey = require('crypto').randomUUID(); save(); }
      if (hooks.onSave) hooks.onSave(o);
    } catch (e) { console.log('   (database hook: ' + e.message + ')'); }
  };
  const emitDelete = (o) => { try { if (hooks.onDelete) hooks.onDelete(o); } catch (e) { /* the CSV work goes on */ } };
  // a row that now has BOTH a UID and an LC was received / completed: the database checks whether this pair was COMPLETED BEFORE
  // (Reports + backup sheet) and, if so, puts the card back in the Workable list with "Already completed on dd.mm.yyyy". Always called AFTER emitSave.
  const emitArrive = (o) => { try { if (o && o.uid && o.lc && o.dbKey && hooks.onArrive) hooks.onArrive(o); } catch (e) { /* the CSV work goes on */ } };

  // Find the row in results.csv again and replace it IN PLACE, so a UID and its LC always end up on ONE row.
  // The match does not depend on the exact text: if results.csv was opened and saved in Excel, the line endings became CRLF, the quotes
  // around the cells are gone and leading zeros may have been dropped - so rows are compared cell by cell (UID, LC, sender, document).
  const splitCsv = (line) => {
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
  };
  const num = (v) => String(v || '').trim().replace(/^0+(?=\d)/, '');
  const COL = { sender: 1, uid: 2, lc: 3, mobile: 4, otp: 5, doc: 14 };
  function findRow(lines, oldLine) {
    const want = splitCsv(oldLine);
    let hit = -1;
    for (let i = lines.length - 1; i >= 1; i--) if (lines[i] === oldLine) { hit = i; break; }       // exact text (the usual case)
    if (hit >= 0) return hit;
    const cand = [];
    for (let i = lines.length - 1; i >= 1; i--) {                                                      // same UID + LC (leading zeros ignored)
      if (!lines[i].trim()) continue;
      const c = splitCsv(lines[i]);
      if (num(c[COL.uid]) === num(want[COL.uid]) && num(c[COL.lc]) === num(want[COL.lc]) && (c[COL.sender] || '') === (want[COL.sender] || '')) cand.push(i);
    }
    if (!cand.length) return -1;
    return cand.find((i) => (splitCsv(lines[i])[COL.doc] || '') === (want[COL.doc] || '')) || cand[0]; // several: prefer the same document, else the latest
  }

  function rewrite(oldLine, newLine, appendIfMissing) {
    try {
      const txt = fs.readFileSync(CSV_FILE, 'utf8');
      const eol = txt.includes('\r\n') ? '\r\n' : '\n';                                                // keep the file's own line endings
      const lines = txt.split(/\r?\n/);
      const i = findRow(lines, oldLine);
      if (i >= 0) { if (newLine === null) lines.splice(i, 1); else lines[i] = newLine; fs.writeFileSync(CSV_FILE, lines.join(eol)); return true; }
    } catch (e) { if (appendIfMissing === false) return false; /* fall through */ }
    if (appendIfMissing === false) return false;
    try {
      const txt = fs.readFileSync(CSV_FILE, 'utf8');
      fs.appendFileSync(CSV_FILE, (txt.length && !/\n$/.test(txt) ? (txt.includes('\r\n') ? '\r\n' : '\n') : '') + newLine + (txt.includes('\r\n') ? '\r\n' : '\n')); // the old row is gone (deleted by hand): keep the data as a new row
    } catch (e) { fs.appendFileSync(CSV_FILE, newLine + '\n'); }
    return false;
  }

  // Remove the OLDER rows that have the same UID or LC as the row just saved / updated (keepLine = its text in results.csv, keepE = its entry in the waiting list).
  // The row that was just written is the recent one and stays. Found by cells (not exact text), so a file re-saved by Excel works too.
  function dedupe(keepLine, keepE) {
    const removed = [];
    let uid = '', lc = '', header = '';
    try {
      const txt = fs.readFileSync(CSV_FILE, 'utf8');
      const eol = txt.includes('\r\n') ? '\r\n' : '\n';
      const lines = txt.split(/\r?\n/);
      const k = findRow(lines, keepLine);
      if (k < 0) return 0;
      const kc = splitCsv(lines[k]);
      uid = num(kc[COL.uid]); lc = num(kc[COL.lc]);
      if (!uid && !lc) return 0;
      header = lines[0] || '';
      const kept = [];
      lines.forEach((l, i) => {
        if (i === 0 || i === k || !l.trim()) { kept.push(l); return; }
        const c = splitCsv(l);
        if ((uid && num(c[COL.uid]) === uid) || (lc && num(c[COL.lc]) === lc)) removed.push(l); else kept.push(l);
      });
      if (!removed.length) return 0;
      fs.writeFileSync(CSV_FILE, kept.join(eol));
    } catch (e) { return 0; } // file locked (Excel): nothing is removed this time
    // the removed rows are kept in a side file
    try {
      const side = path.join(path.dirname(CSV_FILE), 'removed-duplicates.csv');
      const stamp = new Date().toLocaleString();
      let out = '';
      if (!fs.existsSync(side)) out += '\uFEFF' + csv('Removed At') + ',' + header.replace(/^\uFEFF/, '') + '\n';
      out += removed.map((l) => csv(stamp) + ',' + l).join('\n') + '\n';
      fs.appendFileSync(side, out);
    } catch (e) { /* ignore */ }
    // and from the waiting list
    for (let i = state.rows.length - 1; i >= 0; i--) {
      const X = state.rows[i];
      if (X === keepE) continue;
      if ((uid && num(X.o.uid) === uid) || (lc && num(X.o.lc) === lc)) { clearTimer(X); state.rows.splice(i, 1); }
    }
    save();
    console.log('   -- ' + removed.length + ' older duplicate row(s) with the same ' + (uid && lc ? 'UID / LC' : uid ? 'UID' : 'LC') + ' (' + [uid && 'UID=' + uid, lc && 'LC=' + lc].filter(Boolean).join(' ') + ') removed from results.csv: only the recent one is kept');
    return removed.length;
  }

  // the 2 minutes of a row are over: it is only MARKED (needs review / still waiting). It keeps waiting for its partner.
  function expire(E) {
    if (!E.wait || E.overdue) return;
    const need = E.wait === 'lc' ? 'LC' : 'UID';
    clearTimer(E);
    E.overdue = true;
    E.o.notes = E.o.notes.filter((n) => !WAIT_NOTE.test(n));
    E.o.notes.push('no ' + need + ' received within ' + WAIT_LABEL + ' - still waiting for its ' + need);
    if (E.o.review !== 'YES') { E.o.review = 'YES'; E.o.expiredReview = true; }
    const line = toLine(E.o);
    if (rewrite(E.line, line, false)) E.line = line; // if the file is locked (Excel) the sheet row is left alone
    save();
    emitSave(E.o);
    console.log('   !! still no ' + need + ' after ' + WAIT_LABEL + ' for ' + (E.o.uid ? 'UID=' + E.o.uid : 'LC=' + E.o.lc) + ': it keeps waiting (marked "needs review" until its ' + need + ' arrives)');
  }

  // start (or keep) the countdown of a waiting row
  function arm(E) {
    clearTimer(E);
    if (!E.wait || E.overdue) return;
    if (!E.at) E.at = Date.now();
    const left = E.at + WAIT_MS - Date.now();
    if (left <= 0) { expire(E); return; }
    const t = setTimeout(() => expire(E), left);
    if (t.unref) t.unref();
    timers.set(E, t);
  }
  const sweep = () => state.rows.forEach((E) => { if (E.wait && !E.overdue && Date.now() - (E.at || 0) >= WAIT_MS) expire(E); });

  // a UID that waits alone and an LC that waits alone at the same time (only possible with leftovers of an older run): paired, oldest first
  function settle() {
    for (;;) {
      const u = state.rows.find((x) => x.wait === 'lc');  // lone UID
      const l = state.rows.find((x) => x.wait === 'uid'); // lone LC
      if (!u || !l) return;
      const keep = state.rows.indexOf(u) < state.rows.indexOf(l) ? u : l;
      const gone = keep === u ? l : u;
      clearTimer(gone); clearTimer(keep);
      merge(keep.o, gone.o, true);
      rewrite(gone.line, null, false);                      // its own row disappears from results.csv
      emitDelete(gone.o);                                   // ... and from the database
      state.rows.splice(state.rows.indexOf(gone), 1);
      keep.needLc = false; keep.wantsLc = false;
      keep.wait = waitOf(keep.o);
      keep.overdue = false;
      const line = toLine(keep.o);
      if (rewrite(keep.line, line, false)) keep.line = line;
      save();
      dedupe(line, keep);
      emitSave(keep.o);
      emitArrive(keep.o);
      console.log('   == waiting UID=' + keep.o.uid + ' and waiting LC=' + keep.o.lc + ' paired on ONE row');
    }
  }

  function merge(E, N, joined) {
    for (const k of ['uid', 'lc', 'mobile', 'otp', 'msgId', 'passport', 'nat', 'dob', 'name', 'company', 'gender']) if (!E[k] && N[k]) E[k] = N[k];
    for (const m of N.media || []) { E.media = E.media || []; if (!E.media.includes(m)) E.media.push(m); } // the files each number was read from (UID file + LC file)
    if (N.doc && !String(E.doc).includes(N.doc)) E.doc = E.doc ? E.doc + ' + ' + N.doc : N.doc;
    if (N.source && !String(E.source).split('+').includes(N.source)) E.source = E.source ? E.source + '+' + N.source : N.source;
    E.conf = (RANK[N.conf] || 2) < (RANK[E.conf] || 2) ? N.conf : E.conf;
    if (N.review === 'YES') E.review = 'YES';
    if (E.uid && E.lc) {
      E.notes = E.notes.filter((n) => !WAIT_NOTE.test(n));
      if (E.expiredReview && N.review !== 'YES') { E.review = ''; E.expiredReview = false; }
    }
    for (const n of N.notes) if (!WAIT_NOTE.test(n) && !E.notes.includes(n)) E.notes.push(n);
    if (joined) E.notes.push('UID and LC come from different uploads (joined at ' + N.time + ')');
  }

  // o: { time, sender, uid, lc, mobile, otp, passport, nat, dob, name, company, source, conf, review, doc, notes: [], media: [saved file names] }
  // returns { how: 'new' | 'waiting' | 'joined' | 'merged', row }
  function place(o, pairable, opts) {
    const noWait = !!(opts && opts.noWait); // complete visa: saved on its own row, tracked (for the MOHRE LC) but never waiting / joining
    // a mobile number on its own: ONE row per number. The same number again only updates the message the OTP request replies to; its OTPs stay.
    if (o.mobile && !o.uid && !o.lc && !o.passport) {
      const M = state.rows.find((x) => x.o.mobile === o.mobile);
      if (M) {
        if (o.msgId) M.o.msgId = o.msgId;
        if (o.otp) addOtpTo(M, o.otp, o.time, 'same message');
        const lineM = toLine(M.o);
        rewrite(M.line, lineM);
        M.line = lineM;
        save();
        emitSave(M.o);
        return { how: 'known-number', row: M.o };
      }
    }
    if (o.mobile && o.otp && !o.otps) o.otps = [{ c: o.otp, t: o.time, via: 'same message' }];
    if (pairable === false) { // a list / table: saved as read, no waiting, no joining
      const lineL = toLine(o);
      fs.appendFileSync(CSV_FILE, lineL + '\n');
      dedupe(lineL, null);
      emitSave(o);
      emitArrive(o);
      return { how: 'new', row: o };
    }
    sweep(); // rows whose 2 minutes are over are flagged (they stay open)
    const same = (x) =>
      (o.uid && x.o.uid === o.uid && (!o.lc || !x.o.lc || o.lc === x.o.lc)) ||
      (o.lc && x.o.lc === o.lc && (!o.uid || !x.o.uid || o.uid === x.o.uid)) ||
      (o.passport && x.o.passport === o.passport && (!o.uid || !x.o.uid || o.uid === x.o.uid) && (!o.lc || !x.o.lc || o.lc === x.o.lc)); // same passport = same person (visa page 2 / a second picture of the same visa)
    let E = state.rows.find(same);
    let how;
    if (E) how = 'merged';
    else if (o.uid && o.lc) how = 'new';
    else if (noWait) how = 'new';
    else if (o.uid || o.lc) {
      const want = o.uid ? 'uid' : 'lc';                    // joins the OLDEST row that waits for this kind (first in, first out), however long it has waited
      // ... but a row of the SAME sender goes first: an old lone number of somebody else must not take the number you just sent
      E = state.rows.find((x) => x.wait === want && x.o.sender === o.sender) || state.rows.find((x) => x.wait === want);
      // a visa row (its UID was sent again by text, its LC did not come from MOHRE) is waiting for the typed LC
      if (!E && want === 'lc') E = state.rows.find((x) => x.noWait && x.wantsLc && x.o.uid && !x.o.lc && x.o.sender === o.sender) || state.rows.find((x) => x.noWait && x.wantsLc && x.o.uid && !x.o.lc);
      how = E ? 'joined' : 'waiting';
    } else how = 'new';                                     // only a mobile / OTP: its own row

    // A UID sent again as text, its visa row has no LC (MOHRE pending / found nothing) and an LC waits alone: that LC belongs to this UID.
    // (Before, the UID text merged into the visa row and the waiting LC stayed alone for ever.)
    if (E && how === 'merged' && !noWait && o.uid && !o.lc && E.o.uid === o.uid && !E.o.lc) {
      const W = state.rows.find((x) => x !== E && x.wait === 'uid' && x.o.sender === o.sender) || state.rows.find((x) => x !== E && x.wait === 'uid');
      if (W) {
        clearTimer(W);
        merge(E.o, W.o, true);
        rewrite(W.line, null, false);                       // the lone LC row disappears from results.csv
        emitDelete(W.o);                                    // ... and from the database
        state.rows.splice(state.rows.indexOf(W), 1);
        how = 'joined';
        console.log('   == waiting LC=' + E.o.lc + ' joined the visa row of UID=' + E.o.uid);
      } else if (E.noWait) E.wantsLc = true;                // no LC waiting yet: the next typed LC joins this visa row
    }
    if (E) {
      const was = E.o.uid && E.o.lc;
      merge(E.o, o, how === 'joined' && !was);
      if (how === 'joined' && !was && hooks.joinNote) { // e.g. a file between the two uploads could not be read: the pair is a guess by order, a person should look
        try { const jn = hooks.joinNote(E, o); if (jn) { if (!E.o.notes.includes(jn)) E.o.notes.push(jn); E.o.review = 'YES'; } } catch (e) { /* ignore */ }
      }
      if (E.o.lc) { E.wantsLc = false; E.needLc = false; }
      if (noWait) E.noWait = true;
      E.wait = held(E) ? null : waitOf(E.o);
      if (!E.wait) E.overdue = false;
      if (held(E)) { // a complete visa never waits: drop the waiting notes / flag an earlier lone-UID row may have had
        E.o.notes = E.o.notes.filter((n) => !WAIT_NOTE.test(n));
        if (E.o.expiredReview) { E.o.review = ''; E.o.expiredReview = false; }
      }
      const line = toLine(E.o);
      rewrite(E.line, line);
      E.line = line;
      arm(E);
      save();
      dedupe(line, E);
      emitSave(E.o);
      emitArrive(E.o);
      return { how, row: E.o };
    }
    const wait = noWait ? null : waitOf(o);
    if (wait) o.notes.push('waiting for ' + (wait === 'lc' ? 'its LC' : 'its UID') + ' (next ' + WAIT_LABEL + ')');
    const line = toLine(o);
    fs.appendFileSync(CSV_FILE, line + '\n');
    let NE = null;
    if (o.uid || o.lc || o.passport || o.mobile || o.manual) { const N = { o, line, wait, at: Date.now() }; if (noWait) N.noWait = true; state.rows.push(N); arm(N); save(); NE = N; } // a visa copy with only a passport is kept too (its LC can be looked up)
    dedupe(line, NE);
    emitSave(o);
    emitArrive(o);
    return { how: wait ? 'waiting' : 'new', row: o };
  }

  // add data found later (e.g. the LC from the MOHRE lookup) to a row that was already saved; returns false when the row is not tracked
  function fill(row, patch) {
    const E = state.rows.find((x) => x.o === row);
    if (!E) return false;
    // details another saved file of the same person showed (media-folder search): only ever fill what is EMPTY, never overwrite
    for (const k of ['nat', 'dob', 'gender']) if (patch[k] && !E.o[k]) E.o[k] = patch[k];
    for (const m of patch.media || []) { E.o.media = E.o.media || []; if (!E.o.media.includes(m)) E.o.media.push(m); } // the file the UID / LC / details came from (shown in the "Media File" column)
    const gotLc = !!(patch.lc && !E.o.lc);
    if (gotLc) { E.o.lc = patch.lc; E.needLc = false; }
    // the UID found later (GDRFA lookup) for a visa / passport row that had none. A visa that is complete now (passport + nationality + DOB + UID) is a "complete visa":
    // it never waits while the MOHRE lookup for its LC is still running (same rule as for a visa whose UID was read from the file).
    const gotUid = !!(patch.uid && !E.o.uid);
    if (gotUid) { E.o.uid = patch.uid; if (E.o.passport && E.o.nat && E.o.dob && /pdf|image/.test(String(E.o.source))) E.noWait = true; }
    if (patch.uid && E.o.uid && patch.uid !== E.o.uid) { E.o.review = 'YES'; const n = 'GDRFA found a DIFFERENT UID (' + patch.uid + ') than the one on this row (' + E.o.uid + ')'; if (!E.o.notes.includes(n)) E.o.notes.push(n); }
    // the MOHRE lookup ended with NO LC: this visa row now waits for its LC like a lone UID (the next LC that arrives joins it; its own countdown starts now)
    let nowWaiting = false;
    if (patch.waitLc && E.o.uid && !E.o.lc && !E.needLc) { E.needLc = true; E.at = Date.now(); E.overdue = false; E.o.mohrePending = false; nowWaiting = true; }
    if (patch.lc && E.o.lc && patch.lc !== E.o.lc) { E.o.review = 'YES'; const n = 'MOHRE found a DIFFERENT LC (' + patch.lc + ') than the one on this row (' + E.o.lc + ')'; if (!E.o.notes.includes(n)) E.o.notes.push(n); }
    if (patch.passport && patch.passport !== E.o.passport) { E.o.notes.push('passport corrected to ' + patch.passport + ' (' + (E.o.passport || 'the first reading') + ' found nothing on MOHRE)'); E.o.passport = patch.passport; }
    if (patch.review) E.o.review = 'YES';
    for (const n of patch.notes || []) if (!E.o.notes.includes(n)) E.o.notes.push(n);
    E.o.notes = E.o.notes.filter((n) => !WAIT_NOTE.test(n));
    E.wait = held(E) ? null : waitOf(E.o);
    if (!E.wait) E.overdue = false;
    if (E.wait && !E.overdue) E.o.notes.push('waiting for ' + (E.wait === 'lc' ? 'its LC' : 'its UID') + ' (next ' + WAIT_LABEL + ')');
    const line = toLine(E.o);
    rewrite(E.line, line);
    E.line = line;
    arm(E);
    save();
    dedupe(line, E); // the LC found later may already be on an older row
    emitSave(E.o);
    if (gotLc || gotUid) emitArrive(E.o); // the pair may be complete now (LC from MOHRE / UID from GDRFA)
    if (nowWaiting) settle(); // an LC that was already waiting alone (it came while MOHRE was working) is paired with the oldest waiting UID, first in, first out
    return true;
  }

  // CLEAR one UID / LC pair (the website's Clear button): every row of results.csv with this UID or this LC, its waiting entry and (through the hook)
  // its database row. The removed lines are copied to cleared-rows.csv first. Found by cells, so a file re-saved by Excel works too.
  function removeByNumbers(uid0, lc0, mobile0) {
    const uid = num(uid0), lc = num(lc0), mob = num(mobile0);
    if (!uid && !lc && !mob) return { ok: false, removed: 0, error: 'no UID / LC / mobile given' };
    const removed = [];
    let header = '';
    try {
      const txt = fs.readFileSync(CSV_FILE, 'utf8');
      const eol = txt.includes('\r\n') ? '\r\n' : '\n';
      const lines = txt.split(/\r?\n/);
      header = lines[0] || '';
      let blanked = 0;
      const kept = [];
      lines.forEach((l, i) => {
        if (i === 0 || !l.trim()) { kept.push(l); return; }
        const c = splitCsv(l);
        const hit = (uid && num(c[COL.uid]) === uid) || (lc && num(c[COL.lc]) === lc) || (!uid && !lc && num(c[COL.mobile]) === mob);
        if (!hit) { kept.push(l); return; }
        // a number-only clear: a row that has a UID / LC stays, it only loses its mobile number and OTPs
        if (!uid && !lc && (num(c[COL.uid]) || num(c[COL.lc]))) { c[COL.mobile] = ''; c[COL.otp] = ''; kept.push(c.map(csv).join(',')); blanked++; return; }
        removed.push(l);
      });
      if (removed.length || blanked) fs.writeFileSync(CSV_FILE, kept.join(eol));
    } catch (e) {
      if (e.code !== 'ENOENT') return { ok: false, removed: 0, error: 'results.csv could not be changed (is it open in Excel? close it and try again): ' + e.message };
    }
    if (removed.length) {
      try {
        const side = path.join(path.dirname(CSV_FILE), 'cleared-rows.csv');
        const stamp = new Date().toLocaleString();
        let out = '';
        if (!fs.existsSync(side)) out += '\uFEFF' + csv('Cleared At') + ',' + header.replace(/^\uFEFF/, '') + '\n';
        out += removed.map((l) => csv(stamp) + ',' + l).join('\n') + '\n';
        fs.appendFileSync(side, out);
      } catch (e) { /* ignore */ }
    }
    for (let i = state.rows.length - 1; i >= 0; i--) {
      const X = state.rows[i];
      if ((uid && num(X.o.uid) === uid) || (lc && num(X.o.lc) === lc)) { clearTimer(X); state.rows.splice(i, 1); }
      else if (!uid && !lc && num(X.o.mobile) === mob) {
        if (X.o.uid || X.o.lc) { // an employee row keeps its UID / LC: only the number and its OTPs go
          ['otps', 'msgId', 'reqId', 'reqAt'].forEach((k) => { delete X.o[k]; });
          X.o.mobile = ''; X.o.otp = '';
          X.line = toLine(X.o);
          emitSave(X.o);
        } else { clearTimer(X); state.rows.splice(i, 1); }
      }
    }
    dropMembers(uid0, lc0);
    save();
    try { if (hooks.onClear) hooks.onClear(String(uid0 || '').trim(), String(lc0 || '').trim(), String(mobile0 || '').trim()); } catch (e) { /* the CSV work goes on */ }
    console.log('   -- cleared from the website: ' + [uid0 && 'UID=' + uid0, lc0 && 'LC=' + lc0, mobile0 && 'MOBILE=' + mobile0].filter(Boolean).join(' ') + ' (' + removed.length + ' row(s) removed from results.csv, copy in cleared-rows.csv)');
    return { ok: true, removed: removed.length };
  }


  // CLEAR one card by its ROW KEY (the website's Clear button on a card that has NO UID, NO LC and NO number: a passport-only visa row, an
  // establishment paper without an LC ...). The row is found in the waiting list by its key, or - when it was never tracked - in results.csv by
  // time + sender + file. Only a row WITHOUT UID / LC / mobile can be removed this way (a card with numbers is cleared by its numbers).
  // f = the database row (time_text, sender, document, media_files) when the caller has it. The line is copied to cleared-rows.csv first.
  function removeByKey(rk0, f) {
    const rk = String(rk0 || '').trim();
    if (!rk) return { ok: false, removed: 0, error: 'no row key given' };
    f = f || {};
    const E = state.rows.find((x) => x.o.dbKey === rk) || null;
    if (E && (E.o.uid || E.o.lc || E.o.mobile)) return { ok: false, removed: 0, error: 'this card has a UID / LC / number: clear it by its numbers' };
    if (!E && (f.uid || f.lc || f.mobile)) return { ok: false, removed: 0, error: 'this card has a UID / LC / number: clear it by its numbers' };
    const time = (E && E.o.time) || f.time_text || f.time || '';
    const sender = (E && E.o.sender) || f.sender || '';
    const doc = (E && E.o.doc) || f.document || '';
    const media = ((E && E.o.media) || f.media_files || []).join(' | ');
    const removed = [];
    let header = '';
    try {
      const txt = fs.readFileSync(CSV_FILE, 'utf8');
      const eol = txt.includes('\r\n') ? '\r\n' : '\n';
      const lines = txt.split(/\r?\n/);
      header = lines[0] || '';
      let hit = E ? findRow(lines, E.line) : -1;
      if (hit >= 0) { const c = splitCsv(lines[hit]); if (num(c[COL.uid]) || num(c[COL.lc]) || num(c[COL.mobile])) hit = -1; }
      if (hit < 0 && (time || media)) {
        for (let i = lines.length - 1; i >= 1; i--) { // newest first; the same time + sender + file, and still without any number
          if (!lines[i].trim()) continue;
          const c = splitCsv(lines[i]);
          if (num(c[COL.uid]) || num(c[COL.lc]) || num(c[COL.mobile])) continue;
          if ((c[0] || '') !== time || (c[COL.sender] || '') !== sender) continue;
          if (media ? (c[16] || '') === media : (c[COL.doc] || '') === doc) { hit = i; break; }
        }
      }
      if (hit >= 0) { removed.push(lines[hit]); lines.splice(hit, 1); fs.writeFileSync(CSV_FILE, lines.join(eol)); }
    } catch (e) {
      if (e.code !== 'ENOENT') return { ok: false, removed: 0, error: 'results.csv could not be changed (is it open in Excel? close it and try again): ' + e.message };
    }
    if (removed.length) {
      try {
        const side = path.join(path.dirname(CSV_FILE), 'cleared-rows.csv');
        let out = '';
        if (!fs.existsSync(side)) out += '\uFEFF' + csv('Cleared At') + ',' + header.replace(/^\uFEFF/, '') + '\n';
        out += removed.map((l) => csv(new Date().toLocaleString()) + ',' + l).join('\n') + '\n';
        fs.appendFileSync(side, out);
      } catch (e) { /* ignore */ }
    }
    if (E) { clearTimer(E); state.rows.splice(state.rows.indexOf(E), 1); }
    save();
    emitDelete(E ? E.o : { dbKey: rk }); // the database row goes too (even when the csv line was already gone)
    console.log('   -- cleared from the website by row key: ' + (doc || media || time || rk) + ' (' + removed.length + ' row(s) removed from results.csv)');
    return { ok: true, removed: removed.length };
  }

  // ---- mobile numbers and their OTPs (the "Mobile numbers" area of the UID and LC Desk) ----
  // o.msgId = the WhatsApp message the number came in (the OTP request replies to it); o.reqId = our own "<number> - OTP Needed" message;
  // o.otps = [{ c: code, t: time, via }], at most OTP_MAX, newest last; o.otp = the same codes joined with " | " (the OTP column of results.csv / the database).
  function addOtpTo(E, code, time, via) {
    const o = E.o;
    if (!o.otps) o.otps = o.otp ? String(o.otp).split(' | ').map((c) => ({ c, t: '', via: '' })) : [];
    if (o.otps.some((x) => x.c === code)) return false; // the same code again is not added twice
    o.otps.push({ c: code, t: time || '', via: via || '' });
    while (o.otps.length > OTP_MAX) o.otps.shift();
    o.otp = o.otps.map((x) => x.c).join(' | ');
    return true;
  }
  const lastOf = (mobile) => { for (let i = state.rows.length - 1; i >= 0; i--) if (state.rows[i].o.mobile === mobile) return state.rows[i]; return null; };
  // an OTP that came on its own goes under: 1) the number whose message (or "OTP Needed" request) it REPLIES to, 2) the number asked last, 3) the newest number
  function addOtp(code, ctx) {
    ctx = ctx || {};
    const withNo = state.rows.filter((x) => x.o.mobile);
    let E = null, via = '';
    if (ctx.quotedId) { E = withNo.find((x) => x.o.msgId === ctx.quotedId || x.o.reqId === ctx.quotedId) || null; if (E) via = 'reply'; }
    if (!E) { E = withNo.filter((x) => x.o.reqAt).sort((a, b) => b.o.reqAt - a.o.reqAt)[0] || null; if (E) via = 'last OTP request'; }
    if (!E) { E = withNo[withNo.length - 1] || null; if (E) via = 'newest number'; }
    if (!E) return { ok: false };
    if (addOtpTo(E, code, ctx.time, via)) { const line = toLine(E.o); rewrite(E.line, line); E.line = line; save(); emitSave(E.o); }
    return { ok: true, row: E.o, via };
  }
  const requestInfo = (mobile) => { const E = lastOf(mobile); return { found: !!E, msgId: (E && E.o.msgId) || '' }; };
  function markRequested(mobile, reqId) { const E = lastOf(mobile); if (!E) return; E.o.reqAt = Date.now(); if (reqId) E.o.reqId = reqId; save(); }

  // ---- which WhatsApp message held which UID / LC (the website's status lines reply to that message) ----
  // state.msgs[messageId] = { u: [UIDs], l: [LCs], n: rows saved from it, t: time }. Kept in pairing-state.json, cleared by !reset.
  function noteMessage(msgId, uid, lc, author) {
    if (!msgId || (!uid && !lc)) return;
    state.msgs = state.msgs || {};
    const m = state.msgs[msgId] || (state.msgs[msgId] = { u: [], l: [], n: 0, t: Date.now() });
    if (author && !m.a) m.a = author; // who sent the file (WhatsApp id): the "Completed" reply tags this person
    if (uid && !m.u.includes(uid)) m.u.push(uid);
    if (lc && !m.l.includes(lc)) m.l.push(lc);
    m.n++;
    m.k = m.k || [];
    if (!m.k.includes(uid || lc)) m.k.push(uid || lc); // one member per row of the file (its UID, or its LC when it has none)
    const ids = Object.keys(state.msgs);
    if (ids.length > 3000) ids.sort((a, b) => state.msgs[a].t - state.msgs[b].t).slice(0, 500).forEach((k) => { delete state.msgs[k]; });
    save();
  }
  // the message that holds this UID / LC: one with BOTH wins, then the one with the UID, then the LC; the newest among equals.
  // rows = how many rows were read from that message (a PDF with 12 visas = 12): a reply to it must then say which UID / LC it is about.
  function findMessage(uid0, lc0) {
    const uid = num(uid0), lc = num(lc0);
    let best = null;
    for (const [id, m] of Object.entries(state.msgs || {})) {
      const hu = !!uid && m.u.some((x) => num(x) === uid), hl = !!lc && m.l.some((x) => num(x) === lc);
      if (!hu && !hl) continue;
      const score = hu && hl ? 3 : hu ? 2 : 1;
      if (!best || score > best.score || (score === best.score && m.t > best.t)) best = { msgId: id, rows: m.n, score, t: m.t, pairs: (m.k && m.k.length) || Math.max(m.u.length, m.l.length), author: m.a || '' };
    }
    return best;
  }

  // ---- a file with several UID / LC pairs: "Completed" is sent to it ONCE, when its last pair is finished ----
  // m.k = the pairs (rows) read from the file, m.d = { pair: 'completed' | 'already' } the ones finished on the website, m.sent = "Completed" already sent.
  // returns null when the file is not known; ready = every pair of the file is finished (at least one 'completed') and nothing was sent yet
  function markDone(uid0, lc0, status) {
    // a card whose numbers were typed by hand (the file could not be read) is not linked to its message yet: link it now,
    // so the reply goes to the photo / PDF it came from
    const u = num(uid0), l = num(lc0);
    const E = state.rows.find((x) => x.o.msgId && (!u || num(x.o.uid) === u) && (!l || num(x.o.lc) === l));
    if (E) {
      const own = (state.msgs || {})[E.o.msgId];
      if (!own || !(own.u.some((x) => u && num(x) === u) || own.l.some((x) => l && num(x) === l))) noteMessage(E.o.msgId, String(uid0 || ''), String(lc0 || ''), E.o.author);
    }
    const hit = findMessage(uid0, lc0);
    if (!hit) return null;
    const m = state.msgs[hit.msgId], uid = num(uid0), lc = num(lc0);
    if (!m.k || !m.k.length) m.k = (m.u.length ? m.u : m.l).slice();
    let key = m.k.find((k) => (uid && num(k) === uid) || (lc && num(k) === lc));
    if (!key) { key = String(uid0 || lc0); m.k.push(key); }
    m.d = m.d || {};
    m.d[key] = status;
    const total = m.k.length, done = m.k.filter((k) => m.d[k]).length;
    const ready = !m.sent && done >= total && m.k.some((k) => m.d[k] === 'completed');
    save();
    return { msgId: hit.msgId, total, done, ready, author: m.a || '' };
  }
  function markSent(msgId) { if (state.msgs && state.msgs[msgId]) { state.msgs[msgId].sent = true; save(); } }
  const hitKey = (k, uid, lc) => (uid && num(k) === uid) || (lc && num(k) === lc);
  function unmarkDone(uid0, lc0) { // Undo on the website: that pair is not finished any more
    const uid = num(uid0), lc = num(lc0);
    for (const m of Object.values(state.msgs || {})) {
      let hit = false;
      for (const k of Object.keys(m.d || {})) if (hitKey(k, uid, lc)) { delete m.d[k]; hit = true; }
      if (hit) delete m.sent; // the file is not fully finished any more: when its pairs are Completed again, "Completed" is sent to it again
    }
    save();
  }
  function dropMembers(uid0, lc0) { // Clear on the website: that pair no longer belongs to any file
    const uid = num(uid0), lc = num(lc0);
    if (!uid && !lc) return;
    for (const m of Object.values(state.msgs || {})) {
      m.k = (m.k || []).filter((k) => !hitKey(k, uid, lc));
      for (const k of Object.keys(m.d || {})) if (hitKey(k, uid, lc)) delete m.d[k];
    }
  }

  // ---- MISMATCH -> CORRECTION ----
  // When the website marks a pair "Mismatching", the listener posts the line in the group and remembers THAT message (addFix). Whoever REPLIES to it with the
  // correct UID / LC corrects the row (applyFix): same row, same database key, new numbers; the website then puts it back in Workable.
  // state.fixes[mismatchMessageId] = { uid, lc, rk, t }  (kept in pairing-state.json, cleared by !reset, newest 500 kept)
  function addFix(msgId, info) {
    if (!msgId) return;
    state.fixes = state.fixes || {};
    state.fixes[msgId] = { uid: String(info.uid || ''), lc: String(info.lc || ''), rk: String(info.rk || ''), kind: String(info.kind || ''), t: Date.now() }; // kind = mismatching | lc_required | uid_required
    const ids = Object.keys(state.fixes);
    if (ids.length > 500) ids.sort((a, b) => state.fixes[a].t - state.fixes[b].t).slice(0, ids.length - 500).forEach((k) => { delete state.fixes[k]; });
    save();
  }
  // the record of a mismatch message: by its exact id, else by its message hash (the 3rd part of the id; the ending of an id can differ between "sent" and "quoted")
  function fixKey(msgId) {
    if (!msgId || !state.fixes) return '';
    if (state.fixes[msgId]) return msgId;
    const h = String(msgId).split('_')[2];
    return h ? Object.keys(state.fixes).find((k) => String(k).split('_')[2] === h) || '' : '';
  }
  const fixFor = (msgId) => { const k = fixKey(msgId); return k ? state.fixes[k] : null; };
  const lev = (a, b) => { // how many digits differ (edit distance)
    a = String(a || ''); b = String(b || '');
    if (!a || !b) return 99;
    const m = [];
    for (let i = 0; i <= a.length; i++) m[i] = [i];
    for (let j = 1; j <= b.length; j++) m[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return m[a.length][b.length];
  };
  // msgId = the mismatch message that was replied to; nums = { uid, lc, lone? } from the reply (lone = ONE number that had no UID / LC label);
  // extra = { time, media: [file names of the reply] }.  Returns { ok, uid, lc, oldUid, oldLc, uidChanged, lcChanged } | { ok: false, same?, why }
  function applyFix(msgId, nums, extra) {
    const key = fixKey(msgId), fx = key ? state.fixes[key] : null;
    if (!fx) return { ok: false, why: 'that message is not a Mismatching message of this script' };
    return applyTo(fx, nums, extra);
  }
  // fx = { uid, lc, rk, kind } = the row as it was marked wrong / waiting. extra.manual = typed by hand on the website (Pending / Incorrect / Waiting for pair):
  // then the same numbers again are fine too (the row is just confirmed), and a row that is only in the database still gets the new numbers.
  function applyTo(fx, nums, extra) {
    extra = extra || {};
    const oldUid = fx.uid, oldLc = fx.lc;
    let uid = (nums && nums.uid) || '', lc = (nums && nums.lc) || '';
    if (nums && nums.lone) {
      // ONE number that had no UID / LC label. It goes to the slot that is MISSING / WAITING:
      //   the row has only an LC (waiting for its UID)  -> it is the UID;   the row has only a UID (waiting for its LC) -> it is the LC;
      //   a "UID required" / "LC required" line         -> the same;
      //   both slots are filled (Mismatching)           -> the slot of the old number it looks like (a typo fixed, up to 3 digits differ),
      //                                                    else the kind its digits say (LC: starts with 1, second digit 1-5 - see config.js).
      const n = String(nums.lone);
      let slot = '';
      if (!oldUid && oldLc) slot = 'uid';
      else if (!oldLc && oldUid) slot = 'lc';
      else if (fx.kind === 'uid_required') slot = 'uid';
      else if (fx.kind === 'lc_required') slot = 'lc';
      else {
        const du = lev(n, oldUid), dl = lev(n, oldLc);
        if (du <= 3 && du < dl) slot = 'uid';
        else if (dl <= 3 && dl < du) slot = 'lc';
        else slot = (lcLike(n) || lcShape(n)) ? 'lc' : 'uid';
      }
      if (num(n) === num(slot === 'uid' ? oldLc : oldUid)) return { ok: false, same: true, why: 'the number in the reply is already the ' + (slot === 'uid' ? 'LC' : 'UID') + ' of this row' };
      if (slot === 'uid') { uid = n; lc = ''; } else { lc = n; uid = ''; }
    }
    uid = uid || oldUid; lc = lc || oldLc;
    const uidChanged = num(uid) !== num(oldUid), lcChanged = num(lc) !== num(oldLc);
    if (!uidChanged && !lcChanged && !extra.manual) return { ok: false, same: true, why: 'the reply repeats the numbers that were marked wrong' };
    const what = [uidChanged && 'UID ' + (oldUid || '-') + ' -> ' + uid, lcChanged && 'LC ' + (oldLc || '-') + ' -> ' + lc].filter(Boolean).join(', ');
    const note = extra.manual
      ? 'completed by hand on the website' + (extra.time ? ' (' + extra.time + ')' : '') + (what ? ': ' + what : ' (numbers confirmed)')
      : 'corrected by a reply in the group' + (extra.time ? ' (' + extra.time + ')' : '') + ': ' + what;
    let dups = 0;

    // the row key decides. Matching by the OLD numbers is only for a row that HAD numbers: two cards without any number (a photo whose UID / LC could not be read)
    // both have "empty" old numbers, so matching by them would change whichever of them comes first, not the one that was edited.
    const byKey = fx.rk ? state.rows.find((x) => x.o.dbKey === fx.rk) : null;
    const E = byKey || ((num(oldUid) || num(oldLc)) ? state.rows.find((x) => num(x.o.uid) === num(oldUid) && num(x.o.lc) === num(oldLc)) : null);
    if (E) { // the usual case: the row is still tracked
      const o = E.o;
      o.uid = uid; o.lc = lc; o.review = ''; o.expiredReview = false; o.conf = 'High';
      o.notes = o.notes.filter((n) => !WAIT_NOTE.test(n));
      o.notes.push(note);
      for (const m of extra.media || []) { o.media = o.media || []; if (!o.media.includes(m)) o.media.push(m); }
      E.wait = held(E) ? null : waitOf(o);
      E.overdue = false;
      if (E.wait) o.notes.push('waiting for ' + (E.wait === 'lc' ? 'its LC' : 'its UID') + ' (next ' + WAIT_LABEL + ')');
      const line = toLine(o);
      rewrite(E.line, line);
      E.line = line;
      arm(E);
      save();
      dups = dedupe(line, E); // an older row that already has the corrected UID / LC is removed: the recent one stays
      emitSave(o);            // the same database row (same key) gets the new numbers
      if (uidChanged || lcChanged) emitArrive(o); // the corrected pair may be one that was completed before
    } else { // not tracked any more (older than the last 300 rows): found in results.csv by its old numbers, the database by its key
      let newLine = '';
      try {
        const txt = fs.readFileSync(CSV_FILE, 'utf8');
        const eol = txt.includes('\r\n') ? '\r\n' : '\n';
        const lines = txt.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 1 && !newLine; i--) {
          if (!num(oldUid) && !num(oldLc)) break; // a card that had no numbers can not be found by them (the database row is changed by its key below)
          if (!lines[i].trim()) continue;
          const c = splitCsv(lines[i]);
          if (num(c[COL.uid]) === num(oldUid) && num(c[COL.lc]) === num(oldLc)) {
            c[COL.uid] = uid; c[COL.lc] = lc; c[13] = ''; c[15] = (c[15] ? c[15] + '; ' : '') + note; // Needs Review cleared, Note extended
            lines[i] = c.map(csv).join(',');
            newLine = lines[i];
          }
        }
        if (newLine) fs.writeFileSync(CSV_FILE, lines.join(eol));
      } catch (e) { return { ok: false, why: 'results.csv could not be changed (is it open in Excel?): ' + e.message }; }
      if (!newLine && !extra.manual) return { ok: false, why: 'that row is not in results.csv any more' };
      try { if (hooks.onFix) hooks.onFix(fx.rk, oldUid, oldLc, uid, lc); } catch (e) { /* the CSV work goes on */ }
      if (newLine) dups = dedupe(newLine, null);
    }
    // the file(s) that held the old numbers now also hold the corrected ones: later status replies still go to that file; the file's pair list follows
    const ou = num(oldUid), ol = num(oldLc);
    for (const m of Object.values(state.msgs || {})) {
      const had = (ou && m.u.some((x) => num(x) === ou)) || (ol && m.l.some((x) => num(x) === ol));
      if (!had) continue;
      if (uid && !m.u.some((x) => num(x) === num(uid))) m.u.push(uid);
      if (lc && !m.l.some((x) => num(x) === num(lc))) m.l.push(lc);
      const nk = uid || lc;
      m.k = (m.k || []).map((k) => (hitKey(k, ou, ol) ? nk : k)).filter((k, i, a) => a.indexOf(k) === i);
      for (const k of Object.keys(m.d || {})) if (hitKey(k, ou, ol)) delete m.d[k]; // a corrected pair is not finished yet
    }
    fx.uid = uid; fx.lc = lc; // a further reply compares against the current numbers
    save();
    return { ok: true, uid, lc, oldUid, oldLc, uidChanged, lcChanged, dups };
  }

  // ---- RESTORE FROM THE BACKUP SHEET: cards that the database lost AND that results.csv / the waiting list do not know (list = rows of backup.restorePlan) ----
  // They are written back to results.csv, put in the waiting list (a lone UID / LC can still get its partner) and saved in the database with their ORIGINAL row key.
  function restoreFromBackup(list) {
    const back = [];
    for (const r of list || []) {
      const o = { time: r.time_text || '', sender: r.sender || '', uid: r.uid || '', lc: r.lc || '', mobile: r.mobile || '', otp: r.otp || '', passport: r.passport_no || '',
        nat: r.nationality || '', dob: r.dob || '', name: r.full_name || '', company: r.company || '', source: r.source || '', conf: r.confidence || '', review: r.needs_review ? 'YES' : '',
        doc: r.document || '', notes: String(r.note || '').split('; ').filter(Boolean), media: Array.isArray(r.media_files) ? r.media_files.slice() : [], dbKey: r.row_key };
      if (state.rows.some((x) => (num(o.uid) && num(x.o.uid) === num(o.uid)) || (num(o.lc) && num(x.o.lc) === num(o.lc)) ||
        (!num(o.uid) && !num(o.lc) && num(o.mobile) && num(x.o.mobile) === num(o.mobile)))) continue;
      const wait = waitOf(o);
      back.push({ o, line: toLine(o), wait, at: 0, overdue: !!wait });
    }
    if (!back.length) return 0;
    try {
      let head = '';
      if (!fs.existsSync(CSV_FILE) || !fs.readFileSync(CSV_FILE, 'utf8').trim()) head = '\uFEFFDate/Time,Sender,UID,LC,Mobile,OTP,Passport No,Nationality,DOB,Full Name,Company,Source,Confidence,Needs Review,Document,Note,Media File\n';
      else { const t = fs.readFileSync(CSV_FILE, 'utf8'); if (!/\n$/.test(t)) head = t.includes('\r\n') ? '\r\n' : '\n'; }
      fs.appendFileSync(CSV_FILE, head + back.map((E) => E.line).join('\n') + '\n');
    } catch (e) { console.log('   !! results.csv could not get the restored rows (is it open in Excel?): ' + e.message); }
    state.rows.unshift(...back);
    back.forEach((E) => emitSave(E.o));
    save();
    return back.length;
  }

  // MANUAL EDIT: the website's "Completed" button on a Pending / Incorrect / Waiting-for-pair card. info = { rk, ouid, olc, uid, lc, time }
  // (rk = the database key of the card, ouid / olc = its numbers now). Same row, same key, the typed UID + LC; "needs review" is cleared,
  // so the card is a normal Workable pair. Older rows that already have one of the typed numbers are removed (copy in removed-duplicates.csv).
  function editRow(info) {
    const fx = { uid: String(info.ouid || ''), lc: String(info.olc || ''), rk: String(info.rk || ''), kind: 'manual' };
    return applyTo(fx, { uid: String(info.uid || ''), lc: String(info.lc || '') }, { time: info.time, manual: true });
  }

  // ---- RESTORE: rows the database does not have (it was reset / Docker was rebuilt / a change was lost) are sent again ----
  // Called by wa-listener.js at every start. snap = database.snapshot(): { rows: [{ row_key, uid, lc, mobile }], done: [{ uid, lc, done_at }] }
  // (done = the pairs the website completed). Every row of the waiting list and of results.csv that the database lacks is saved again, EXCEPT a pair
  // that was completed MORE than opt.keepHours ago (default 48: it is in the Report only, its card expired). A pair completed within the last 48 h comes back too:
  // it is a Completed card until its 48 hours are over. Rows that are already there (same key, same UID or same LC) are never touched.
  // Rows that were only in results.csv are put back into the waiting list too, so a lone UID / LC can still get its partner.
  function restoreMissing(snap, opt) {
    opt = opt || {};
    const keepMs = (opt.keepHours > 0 ? opt.keepHours : opt.doneHours > 0 ? opt.doneHours : 48) * 3600 * 1000;
    const have = { keys: new Set(), uids: new Set(), lcs: new Set(), mobiles: new Set() };
    for (const r of (snap && snap.rows) || []) {
      if (r.row_key) have.keys.add(r.row_key);
      if (num(r.uid)) have.uids.add(num(r.uid));
      if (num(r.lc)) have.lcs.add(num(r.lc));
      if (num(r.mobile) && !num(r.uid) && !num(r.lc)) have.mobiles.add(num(r.mobile));
    }
    const doneAt = new Map(); // number -> when the pair was completed (ms)
    for (const d of (snap && snap.done) || []) {
      const t = new Date(d.done_at).getTime();
      if (num(d.uid)) doneAt.set(num(d.uid), Math.max(t, doneAt.get(num(d.uid)) || 0));
      if (num(d.lc)) doneAt.set(num(d.lc), Math.max(t, doneAt.get(num(d.lc)) || 0));
    }
    const res = { waiting: 0, fromCsv: 0, skippedDone: 0, present: 0 };
    // true = completed longer ago than the 48 hours a Completed card stays: not brought back
    const isDone = (o) => { const t = Math.max(doneAt.get(num(o.uid)) || 0, doneAt.get(num(o.lc)) || 0); return t > 0 && Date.now() - t > keepMs; };
    const isThere = (o) => (o.dbKey && have.keys.has(o.dbKey)) || (num(o.uid) && have.uids.has(num(o.uid))) || (num(o.lc) && have.lcs.has(num(o.lc))) ||
      (!num(o.uid) && !num(o.lc) && num(o.mobile) && have.mobiles.has(num(o.mobile)));
    // 1) the rows the script tracks (waiting list + recent rows)
    for (const E of state.rows) {
      const o = E.o;
      if (isThere(o)) { res.present++; continue; }
      if (isDone(o)) { res.skippedDone++; continue; }
      emitSave(o); res.waiting++;
    }
    // 2) older rows that are only in results.csv
    let txt = '';
    try { txt = fs.readFileSync(CSV_FILE, 'utf8'); } catch (e) { /* no results.csv */ }
    const lines = txt.split(/\r?\n/);
    const known = (c) => state.rows.some((x) => (num(c[COL.uid]) && num(x.o.uid) === num(c[COL.uid])) || (num(c[COL.lc]) && num(x.o.lc) === num(c[COL.lc])) ||
      (!num(c[COL.uid]) && !num(c[COL.lc]) && num(c[COL.mobile]) && num(x.o.mobile) === num(c[COL.mobile])));
    const back = [];
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const c = splitCsv(lines[i]);
      const uid = String(c[2] || '').trim(), lc = String(c[3] || '').trim(), mobile = String(c[4] || '').trim();
      if (!num(uid) && !num(lc) && !num(mobile)) continue;      // an OTP-only / empty row: nothing to restore
      if (known(c)) continue;                                   // handled above
      const o = { time: c[0] || '', sender: c[1] || '', uid, lc, mobile, otp: c[5] || '', passport: c[6] || '', nat: c[7] || '', dob: c[8] || '', name: c[9] || '',
        company: c[10] || '', source: c[11] || '', conf: c[12] || '', review: c[13] || '', doc: c[14] || '',
        notes: String(c[15] || '').split('; ').filter(Boolean), media: String(c[16] || '').split(/\s*\|\s*/).filter(Boolean) };
      if (isThere(o)) { res.present++; continue; }
      if (isDone(o)) { res.skippedDone++; continue; }
      const wait = waitOf(o);
      back.push({ o, line: lines[i], wait, at: 0, overdue: !!wait }); // long past its waiting time: only the \"needs review\" mark, it keeps waiting
    }
    if (back.length) { state.rows.unshift(...back); back.forEach((E) => emitSave(E.o)); res.fromCsv = back.length; save(); }
    return res;
  }

  // forget everything that was waiting (used by the reset command)
  function reset() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear(); state = { rows: [] }; save();
    try { if (hooks.onReset) hooks.onReset(); } catch (e) { /* the CSV work goes on */ }
  }

  // rows that were waiting when the script was closed: keep counting, or flag them if their 2 minutes are over (rows saved by an older version have no start time = over).
  // Rows an earlier version had closed are opened again, so they can still get their partner.
  // Rows of a COMPLETE visa (Passport + Nationality + UID + DOB from an image / PDF) do not wait: rows an earlier version left waiting are released.
  state.rows.forEach((E) => {
    delete E.expired;
    if (E.o.uid && E.o.passport && E.o.nat && E.o.dob && /pdf|image/.test(String(E.o.source))) E.noWait = true;
    if (E.o.lc) E.needLc = false;
    if (held(E) && E.o.notes.some((n) => WAIT_NOTE.test(n))) {
      E.o.notes = E.o.notes.filter((n) => !WAIT_NOTE.test(n));
      if (E.o.expiredReview) { E.o.review = ''; E.o.expiredReview = false; }
      const line = toLine(E.o);
      if (rewrite(E.line, line, false)) E.line = line;
    }
    E.wait = held(E) ? null : waitOf(E.o);
    if (!E.wait) E.overdue = false;
  });
  state.rows.forEach((E) => { if (E.wait) arm(E); });
  settle();
  if (state.rows.length) save();

  const pendingLookups = () => state.rows.filter((x) => x.o.mohrePending && !x.o.lc).map((x) => x.o); // visa rows whose MOHRE lookup was cut by a stop
  const pendingUidLookups = () => state.rows.filter((x) => x.o.gdrfaPending && !x.o.uid).map((x) => x.o); // rows whose GDRFA UID lookup was cut by a stop
  return { flush, persist: save, pendingLookups, pendingUidLookups, removeByKey, place, reset, fill, removeByNumbers, addOtp, requestInfo, markRequested, noteMessage, findMessage, markDone, markSent, unmarkDone, addFix, fixFor, applyFix, editRow, restoreMissing, restoreFromBackup, waitLabel: WAIT_LABEL };
}

module.exports = { createPairing, toLine };