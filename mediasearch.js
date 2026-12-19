// mediasearch.js - looks into the SAVED media files (the media folder: photos, PDFs, .txt files) for what they already say about ONE person.
//
// Why: the MOHRE (LC) and GDRFA (UID) websites are only for what the saved files really do NOT hold. GDRFA even needs a person to tick
// "I'm not a robot", so nobody should be asked to do that when the UID is already lying in another picture / PDF / .txt of the same person.
//
// The listener saves, next to every photo / PDF / .txt in the media folder, a .txt with the text it read (3A81....jpeg.txt). This module reads those
// (the same files backfill-media.js uses), and for a row that has a PASSPORT number it answers:
//   * uid     the UID printed in another file of the same person                       (only when it is unambiguous)
//   * lc      the LC (Card Number) printed in another file of the same person           (only when it is unambiguous)
//   * nat / dob / gender   what the row still lacks and another file of the same person shows (so the website lookups can run at all)
//
// A file belongs to the person ONLY when:
//   * the passport number in it is EXACTLY the row's passport (or one of the row's other readings of it). Never "nearly the same": two workers
//     of one agency can have passport numbers that differ by one digit.
//   * the file is about ONE person: no reading of it shows two different passport numbers (a PDF with 20 visas, a list, is never used)
//   * the file holds ONE UID (for the UID) / ONE LC (for the LC). Two different ones, or different files that disagree = not used (reported as "conflict").
// Anything not clear is left alone: the website lookup then runs as before.
//
//   const ms = createMediaSearch(mediaDir);
//   ms.lookup({ passport, passportAlts, uid, lc, nat, dob, gender })
//     -> { uid, uidFile, lc, lcFile, nat, dob, gender, detailFiles: [], conflicts: [], files: n }      (empty strings when nothing is known)

const fs = require('fs');
const path = require('path');
const { extractFields } = require('./extract');

const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const PP_SHAPE = /(?<![A-Z0-9])[A-Z]{1,2}\d{6,9}[A-Z]?(?![A-Z0-9])/g;

// the most passport-shaped words ONE reading of the file shows (a visa prints the same passport twice: that is ONE). 2 or more = several people
function peopleIn(text) {
  let most = 0;
  for (const rd of String(text || '').split('\f')) {
    const set = new Set((rd.toUpperCase().match(PP_SHAPE) || []));
    if (set.size > most) most = set.size;
  }
  return most;
}

function describeFile(media, text) {
  const info = { media, passports: new Set(), nat: '', dob: '', gender: '', uids: [], lcs: [], single: true, isEstab: false, uidNoLabel: false, ambiguous: false };
  let f;
  try { f = extractFields(text); } catch (e) { return info; }
  [f.passport].concat(f.passportAlts || []).map(norm).filter((p) => p.length >= 7).forEach((p) => info.passports.add(p));
  info.main = norm(f.passport);
  info.nat = f.nationality || '';
  info.dob = f.dob || '';
  info.gender = f.gender || '';
  info.isEstab = !!f.isEstab;
  info.single = !!f.isContract || peopleIn(text) <= 1; // an employment contract shows TWO passports (the employer's representative + the worker), but extractFields reads only the worker's: it is ONE person
  info.uids = f.uids || [];
  info.lcs = f.lcs || [];
  info.uidNoLabel = !!f.uidNoLabel;
  info.ambiguous = !!f.uidAmbiguous || !!(f.otherUids && f.otherUids.length) || !!(f.pairs && f.pairs.length > 1) || !!f.guessed || !!f.sheetBoth;
  return info;
}

function createMediaSearch(mediaDir) {
  const cache = new Map(); // sidecar name -> info | null   (a sidecar is written once and never changes, so it is read once)

  function refresh() {
    let names;
    try { names = fs.readdirSync(mediaDir); } catch (e) { cache.clear(); return []; }
    const live = new Set();
    for (const name of names) {
      if (!/\.txt$/i.test(name)) continue;
      live.add(name);
      if (cache.has(name)) continue;
      const media = name.slice(0, -4);                                     // 3A81....jpeg.txt -> 3A81....jpeg
      let info = null;
      try {
        if (media && fs.existsSync(path.join(mediaDir, media))) {          // only the text of a file that really exists (like backfill-media.js)
          info = describeFile(media, fs.readFileSync(path.join(mediaDir, name), 'utf8'));
        }
      } catch (e) { info = null; }
      cache.set(name, info);
    }
    for (const k of [...cache.keys()]) if (!live.has(k)) cache.delete(k);  // files deleted (a !reset) are forgotten
    return [...cache.values()].filter(Boolean);
  }

  const pickOne = (values, what, conflicts) => { // values: [{ v, file }] -> { v, files } when they all agree, else a conflict
    if (!values.length) return null;
    const distinct = [...new Set(values.map((x) => x.v))];
    if (distinct.length > 1) { conflicts.push(what + ': ' + distinct.join(' / ')); return null; }
    return { v: distinct[0], files: values.map((x) => x.file) };
  };

  function lookup(row) {
    const out = { uid: '', uidFile: '', lc: '', lcFile: '', nat: '', dob: '', gender: '', detailFiles: [], conflicts: [], files: 0 };
    const keys = [row && row.passport].concat((row && row.passportAlts) || []).map(norm).filter((p) => p.length >= 7);
    if (!keys.length) return out;
    const mine = refresh().filter((i) => i.single && !i.isEstab && !i.ambiguous && [...i.passports].some((p) => keys.includes(p)));
    out.files = mine.length;
    if (!mine.length) return out;

    if (!row.uid) {
      const hit = pickOne([].concat(...mine.filter((i) => i.uids.length === 1).map((i) => [{ v: i.uids[0], file: i.media }])), 'UID', out.conflicts);
      if (hit && !mine.some((i) => i.uids.length > 1)) { out.uid = hit.v; out.uidFile = hit.files[0]; }
    }
    if (!row.lc) {
      const hit = pickOne([].concat(...mine.filter((i) => i.lcs.length === 1).map((i) => [{ v: i.lcs[0], file: i.media }])), 'LC', out.conflicts);
      if (hit && !mine.some((i) => i.lcs.length > 1)) { out.lc = hit.v; out.lcFile = hit.files[0]; }
    }
    for (const [key, label] of [['nat', 'nationality'], ['dob', 'date of birth'], ['gender', 'gender']]) {
      if (row[key]) continue;
      const hit = pickOne(mine.filter((i) => i[key]).map((i) => ({ v: i[key], file: i.media })), label, out.conflicts);
      if (hit) { out[key] = hit.v; hit.files.forEach((x) => { if (!out.detailFiles.includes(x)) out.detailFiles.push(x); }); }
    }
    return out;
  }

  return { lookup, refresh };
}

module.exports = { createMediaSearch, peopleIn };