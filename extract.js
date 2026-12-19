// extract.js - pulls UID, LC, mobile, OTP, passport, nationality, DOB, name, company
// out of any text (WhatsApp message, OCR of a photo, PDF text, sheet screenshots), English or Arabic.
// Everything is case-insensitive, and a number can sit several spaces away from its label.

// markers that reader.js / sheet.js write into a sheet they have read column by column
const NONE = '<none>';   // an empty cell
const CHECK = '<check>'; // "a human should look at this row"

function clean(t) {
  return (t || '')
    .replace(/\r/g, '')
    .replace(/[\u200e\u200f\u202a-\u202e\u061c]/g, '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)) // Arabic-Indic digits -> 0-9
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0)) // Persian digits -> 0-9
    .replace(/[ \t\u00a0]+/g, ' '); // many blank spaces -> one space
}

// UAE mobile: 050 052 053 054 055 056 057 058 / +971 / 00971 / 971  (saved as 05XXXXXXXX)
const MOBILE_RE = /(?<!\d)(?:(?:\+|00)?\s?971[ -]?\(?0?\)?[ -]?|0)5[02-8](?:[ -]?\d){7}(?!\d)/g;
const isMobileDigits = (d) => /^(?:971|0)5[02-8]\d{7}$/.test(d);

// ---- LC number pattern ----
// A labour card (LC) number starts with a few typical digits (1154..., 1153..., 1484..., 1134..., 1532..., 1181... = 3-4 digit prefixes).
// Used ONLY when a picture / PDF / text does not say which number is the UID and which is the LC.
// Edit the list in config.js (LC_PREFIXES) if you meet new ones - or if some of your UIDs start with one of these.
const DEFAULT_LC_PREFIXES = ['113', '114', '115', '116', '117', '118', '119', '132', '133', '134', '137', '148', '153', '154'];
let _cfg = {};
try { _cfg = require('./config'); } catch (e) { /* no config */ }
const LC_PREFIXES = (Array.isArray(_cfg.LC_PREFIXES) && _cfg.LC_PREFIXES.length ? _cfg.LC_PREFIXES : DEFAULT_LC_PREFIXES).map((p) => String(p).replace(/\D/g, '')).filter(Boolean);
// 3-digit prefixes only count for 9-10 digit numbers (shorter UIDs often start the same way); 4+ digit prefixes for 8-10 digits
function lcLike(n) {
  if (!/^\d{8,10}$/.test(n)) return false;
  return LC_PREFIXES.some((p) => n.startsWith(p) && n.length >= (p.length >= 4 ? 8 : 9));
}

// ---- The digit rules (used when nothing says which number is the UID and which is the LC) ----
//   1. an LC starts with 1
//   2. a UID starts with 2-9
//   3. rarely a UID starts with 1 too: then look at the SECOND digit - an LC's second digit is always 1-5
// (config.js: LC_FIRST_DIGITS / LC_SECOND_DIGITS)
const LC_FIRST = String(_cfg.LC_FIRST_DIGITS || '1');
const LC_SECOND = String(_cfg.LC_SECOND_DIGITS || '12345');
const lcShape = (n) => n.length >= 2 && LC_FIRST.includes(n[0]) && LC_SECOND.includes(n[1]);

// A UAE mobile written WITHOUT its leading 0 (549938872 = 0549938872): 9 digits, 5[02-8]... In a sheet this is the "MOB #" column - never a UID / LC.
const mobileNoZero = (n) => /^5[02-8]\d{7}$/.test(n);
const mobileLike = (n) => mobileNoZero(n) || /^(?:971|0)5[02-8]\d{7}$/.test(n);
// An LC always starts with LC_FIRST (1). A number that sits in an LC column and does not, but does once its FIRST digit is replaced by 1
// (OCR read a 1 as a 4 / 7 ...), is repaired. Callers mark such a row "check". -> the repaired number, or null
function fixLcDigit(n) {
  if (!/^\d{8,10}$/.test(String(n)) || lcShape(n)) return null;
  const t = LC_FIRST[0] + String(n).slice(1);
  return lcShape(t) ? t : null;
}

// Two unlabelled numbers from the same line -> who is the UID and who is the LC?
//   { uid, lc, sure }  or  { uids: [a, b] } when neither can be an LC
function splitPair(a, b) {
  const sa = lcShape(a), sb = lcShape(b);
  if (sa && !sb) return { uid: b, lc: a, sure: true };
  if (sb && !sa) return { uid: a, lc: b, sure: true };
  if (!sa && !sb) return { uids: [a, b] };                       // both start 2-9 (or 1 + second digit outside 1-5): two UIDs
  // both look like an LC (a UID that starts with 1 and has a second digit 1-5): the prefix list decides if it can
  const ta = lcLike(a), tb = lcLike(b);
  if (ta && !tb) return { uid: b, lc: a, sure: true };
  if (tb && !ta) return { uid: a, lc: b, sure: true };
  return { uid: a, lc: b, sure: false };                         // cannot tell: header order UID, LC - flagged
}

// ---- Labels (English + Arabic) ----
// UID: tolerates OCR slips like "U.1.0", "ULD", "ULLD"; also "Unified ID / Unified number / Unified No"
const UID_EN = '\\bU[. ]?[IiLl1|!.]{1,3}[. ]?[D0O](?:\\b|(?=No\\b))|Unified';
const UID_AR = 'الرقم[ ]*الموحد|رقم[ ]*الهوية[ ]*الموحد|رقم[ ]*موحد|يو[ ]*آي[ ]*دي';
const UID_LABEL = '(?:' + UID_EN + '|' + UID_AR + ')';

// LC: LC, LCN, L.C, L/C, Labour / Labor (Card, Card Number), Work Card, Work Permit (No / Number),
// WP No, Card No/Number, and Arabic "بطاقة العمل" / "تصريح العمل" etc.  (all case-insensitive)
const LC_EN = '\\bLCN?\\b|\\bL\\.C\\.?N?\\b|\\bL\\/C\\b|Lab(?:ou?|uo)r|\\bWork[ ]*(?:Pe(?:rm|rrn)it|Card)|\\bWP[ ]*(?:No|Number|#)|(?<!\\bPay[ ]*)\\bCard ?(?:No|Number|Num|ID|#)';
const LC_AR = 'رقم[ ]*بطاقة[ ]*العمل|بطاقة[ ]*(?:ال)?عمل|رقم[ ]*(?:ال)?عمل|رقم[ ]*البطاقة|رقم[ ]*تصريح[ ]*العمل|تصريح[ ]*(?:ال)?عمل';
const LC_LABEL = '(?:' + LC_EN + '|' + LC_AR + ')';
const LC_SLIP = '(?:lc|lcn|ic|1c|le|l c)'; // how OCR often misreads a short "LC" header

// a UID / LC number from a regex match: digits only (groups like "115 3624449" are joined), 7-12 digits
const digitsOf = (v) => { const d = String(v).replace(/\D/g, ''); return d.length >= 7 && d.length <= 12 ? d : ''; };
const GAP = '[^\\d\\n]{0,40}'; // label ... (words/spaces/colons) ... number, same line
const NUM = '(?<![\\dA-Za-z])(\\d{7,12}|\\d{3,4}(?:[ -]\\d{2,7}){1,3})(?![\\dA-Za-z])'; // 7-12 digits (a UID / LC never has 6: a 6-digit number is an OTP); digits only: a number touching a letter (MB326611016AE) is not a UID / LC

const UID_RE = new RegExp(UID_LABEL + GAP + NUM, 'gi');
const LC_RE = new RegExp(LC_LABEL + GAP + NUM, 'gi');
const UID_AR_REV = new RegExp(NUM + GAP + '(?:' + UID_AR + ')', 'gi'); // Arabic is right-to-left
const LC_AR_REV = new RegExp(NUM + GAP + '(?:' + LC_AR + ')', 'gi');

// OTP: 6 digits next to OTP / verification code ... ("0TP" and "4 8 2 9 1 3" are OCR / big-font variants)
const OTP_WORDS = '(?:\\b[O0]\\.?T\\.?P\\b|one[ -]?time[ -]?(?:password|pin|code)?|verification[ -]?code|security[ -]?code|auth(?:entication)?[ -]?code|رمز[ ]*التحقق|كلمة[ ]*المرور[ ]*لمرة[ ]*واحدة|رمز)';
const OTP_NUM = '(?<!\\d)(\\d(?:[ -]?\\d){5})(?!\\d)';
const OTP_AFTER = new RegExp(OTP_WORDS + '[^\\d\\n]{0,40}\\n?[^\\d\\n]{0,15}' + OTP_NUM, 'gi');
const OTP_BEFORE = new RegExp(OTP_NUM + '[^\\d\\n]{0,40}' + OTP_WORDS, 'gi');
const OTP_LINE = new RegExp(OTP_WORDS, 'i');

const PASSPORT_TOKEN = '([A-Z]{1,2}\\d{6,9}[A-Z]?|(?=[A-Z0-9]*\\d)[A-Z0-9]{7,9})(?![A-Za-z0-9])';
const PASSPORT_AR = 'رقم[ ]*الجواز|رقم[ ]*جواز[ ]*السفر|جواز[ ]*السفر';
const DOB_DATE = '(\\d{1,2}[\\/\\-.]\\d{1,2}[\\/\\-.]\\d{2,4})';

const LOOK = { O: '0', o: '0', D: '0', Q: '0', I: '1', l: '1', '|': '1', '!': '1', S: '5', s: '5', B: '8', Z: '2', z: '2', G: '6', g: '9' };

// A number written by OCR with look-alike letters (O for 0, I/l for 1, S for 5, B for 8 ...) -> digits.
// Only used where a number is expected (next to UID/LC labels, or in sheet rows), never for passports.
function numTok(tok) {
  const t = tok.replace(/^[|!\[\]()\s]+|[|!\[\]()\s,;:.]+$/g, '');
  // UID / LC are digits only: a token with letters is NOT a number (see numTokSlip for the one allowed exception)
  if (/^\d{7,12}$/.test(t)) return t; // 7+ digits: a 6-digit number is an OTP, never a UID / LC
  return null;
}

// Low-resolution photos: OCR sometimes writes ONE digit as a look-alike letter (l/I/| for 1, O/D/Q for 0, S for 5, B for 8, Z for 2, G for 6, g for 9).
// Exactly ONE such letter inside an otherwise all-digit 7-10 character number is repaired, and the row is marked "check".
// Two or more letters (MB326611016AE, 9S1F1BD53HH818 ...) or any other letter is never a number.
// -> { n, slip } or null
function numTokSlip(tok) {
  const t = tok.replace(/^[|!\[\]()\s]+|[|!\[\]()\s,;:.]+$/g, '');
  if (/^\d{7,12}$/.test(t)) return { n: t, slip: false }; // 7+ digits: a 6-digit number is an OTP, never a UID / LC
  if (/^[0-9OoDQIl|!SsBZzGg]{7,10}$/.test(t) && (t.match(/\d/g) || []).length === t.length - 1) {
    return { n: t.replace(/[OoDQIl|!SsBZzGg]/, (c) => LOOK[c]), slip: true };
  }
  return null;
}

// One cell of a sheet row -> { n: digits, flag } or null if it is not a UID / LC candidate.
//  - mobile numbers (e.g. a "Phone" column) and 12+ digit numbers are not UID / LC -> null
//  - 10 digits with the LC shape (see lcLike): a real 10-digit LC, kept as it is
//  - other 10-11 digits: a cell border was probably read as a digit; cut to 9 and flag the row for review
//  - fewer than 7 digits: kept but flagged
function cellNum(tok) {
  const r = numTokSlip(tok);
  if (!r) return null;
  const n = r.n;
  if (isMobileDigits(n)) return null;
  if (n.length <= 9) return { n, flag: n.length < 7 || r.slip };
  if (n.length === 10 && lcLike(n)) return { n, flag: r.slip };
  if (n.length <= 11) return { n: n.slice(0, 9), flag: true };
  return null;
}

function fixLine(line) {
  const labelled = new RegExp(UID_LABEL + '|' + LC_LABEL, 'i').test(line);
  if (labelled && !/passport/i.test(line)) {
    line = line.replace(/\S+/g, (tok) => { const r = /^\d+$/.test(tok) ? null : numTokSlip(tok); return r && r.slip ? r.n : tok; });
  }
  if (OTP_LINE.test(line)) {
    // a 6-character code read with look-alike letters, e.g. "48Z9I3" -> 482913
    return line.replace(/\S+/g, (tok) => {
      const t = tok.replace(/^[^A-Za-z0-9|!]+|[^A-Za-z0-9|!]+$/g, '');
      if (/^[0-9OoDQIl|!SsBZzGg]{6}$/.test(t) && (t.match(/\d/g) || []).length >= 4) return t.replace(/[OoDQIl|!SsBZzGg]/g, (c) => LOOK[c]);
      return tok;
    });
  }
  return line;
}

function normMobile(s) {
  let d = s.replace(/\D/g, '');
  if (d.startsWith('00971')) d = d.slice(2);
  if (d.startsWith('971')) d = '0' + d.slice(3).replace(/^0/, '');
  return d.length === 10 ? d : null;
}

// Passport numbers: letters first (mostly 2 letters, e.g. AB1234567; or 1 letter + 7 digits, e.g. P3213318B),
// so look-alikes in the DIGIT part are corrected (O->0, I->1, S->5, B->8 ...)
function normPassport(raw) {
  const t = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const fix = (s) => s.replace(/[OQDILSBZG]/g, (c) => ({ O: '0', Q: '0', D: '0', I: '1', L: '1', S: '5', B: '8', Z: '2', G: '6' }[c]));
  let m;
  if ((m = t.match(/^([A-Z]{2})([A-Z0-9]{6,7})$/))) { const d = fix(m[2]); return /^\d+$/.test(d) ? m[1] + d : t; }
  if ((m = t.match(/^([A-Z])([A-Z0-9]{7})([A-Z]?)$/))) { const d = fix(m[2]); return /^\d+$/.test(d) ? m[1] + d + m[3] : t; }
  return t;
}
// The usual passport shapes of the countries our workers come from (L = letter, D = digit). Used only as a REPAIR: a passport whose shape fits none of its
// country's shapes gets its look-alike characters put right (A0O643724 / AD0643724 / AN0643724 / 400643724 -> A00643724 for Uganda) - and only when exactly ONE repair fits.
const PASSPORT_SHAPES = {
  UGANDA: [[1, 8, 0]], NIGERIA: [[1, 8, 0]], EGYPT: [[1, 8, 0]], SUDAN: [[1, 8, 0]], INDIA: [[1, 7, 0]], PAKISTAN: [[2, 7, 0]], BANGLADESH: [[2, 7, 0], [1, 8, 0]],
  NEPAL: [[2, 7, 0], [0, 8, 0]], // (the older Nepali passports are 8 digits only: 11305666) 'SRI LANKA': [[1, 7, 0]], KENYA: [[1, 7, 0], [1, 8, 0]], GHANA: [[1, 7, 0]], ETHIOPIA: [[2, 7, 0]], PHILIPPINES: [[1, 7, 1], [2, 7, 0]],
}; // [letters, digits, trailing letters]
const TO_DIGIT = { O: '0', Q: '0', D: '0', C: '0', U: '0', N: '0', I: '1', L: '1', T: '1', Z: '2', S: '5', G: '6', B: '8' };
const TO_LETTER = { 0: 'O', 1: 'I', 2: 'Z', 4: 'A', 5: 'S', 6: 'G', 8: 'B' };
function fixByShape(p, nat) {
  const shapes = PASSPORT_SHAPES[String(nat || '').toUpperCase()];
  p = String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!shapes || !p) return p;
  const fits = (q, [l, d, t]) => new RegExp('^[A-Z]{' + l + '}\\d{' + d + '}[A-Z]{' + t + '}$').test(q);
  if (shapes.some((sh) => fits(p, sh))) return p;
  const outs = new Set();
  for (const [l, d, t] of shapes) {
    if (p.length !== l + d + t) continue;
    const head = [...p.slice(0, l)].map((c) => (/[A-Z]/.test(c) ? c : TO_LETTER[c] || '?')).join('');
    const mid = [...p.slice(l, l + d)].map((c) => (/\d/.test(c) ? c : TO_DIGIT[c] || '?')).join('');
    const tail = [...p.slice(l + d)].map((c) => (/[A-Z]/.test(c) ? c : TO_LETTER[c] || '?')).join('');
    const q = head + mid + tail;
    if (!q.includes('?') && fits(q, [l, d, t])) outs.add(q);
  }
  return outs.size === 1 ? [...outs][0] : p;
}
// does a passport fit one of the usual shapes of its country?  true / false, or null when the country's shapes are not known
function passportFits(p, nat) {
  const shapes = PASSPORT_SHAPES[String(nat || '').toUpperCase()];
  p = String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!shapes || !p) return null;
  return shapes.some(([l, d, t]) => new RegExp('^[A-Z]{' + l + '}\\d{' + d + '}[A-Z]{' + t + '}$').test(p));
}
function passportBonus(p) {
  if (/^[A-Z]{2}\d{6,7}$/.test(p)) return 6; // two letters first
  if (/^[A-Z]\d{7}[A-Z]?$/.test(p)) return 4;
  return 0;
}


// ---------------------------------------------------------------------------------------------------------------
// DATE OF BIRTH and PASSPORT NUMBER of a visa / passport copy (readDob, passportFromMrz)
// A date may be written 01/01/1984, 01 / 01 / 1984, 01-Jan-1984, 01 JAN 1984, with an OCR slip (O1/O1/1984), on the same line as its label
// or on the line BELOW it, before an Arabic label, or without any label (only when exactly ONE plausible birth date is on the page).
// The result is always DD/MM/YYYY. Issue / expiry dates are never taken: a birth year must make the person 14-85 years old.
// ---------------------------------------------------------------------------------------------------------------
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const DGT = '[0-9OoIl|SBDQ]';
const DATE_NUM_RE = new RegExp('(?<![0-9A-Za-z])(' + DGT + '{1,2})[ ]?[\\/\\-.][ ]?(' + DGT + '{1,2})[ ]?[\\/\\-.][ ]?(' + DGT + '{4}|' + DGT + '{2})(?![0-9A-Za-z])', 'g');
const DATE_MON_RE = /(?<![0-9A-Za-z])(\d{1,2})[ .\/-]*(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*[ .,\/-]*(\d{4}|\d{2})(?![0-9A-Za-z])/gi;
const DOB_LABEL_RE = /date[ ]*of[ ]*b[il1]rth|b[il1]rth[ ]*date|\bD\.?O\.?B\b|\bborn\b|تاريخ[ ]*الميلاد|تاريخ[ ]*ميلاد/gi;
const toDigits = (t) => String(t).replace(/[OoDQ]/g, '0').replace(/[Il|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');
function dobYears() { const y = new Date().getFullYear(); return { min: y - 85, max: y - 14 }; }
function makeDob(d, m, y) { // -> 'DD/MM/YYYY' or '' (not a possible birth date)
  d = parseInt(d, 10); m = parseInt(m, 10); y = parseInt(y, 10);
  if (!(d >= 1 && m >= 1 && y >= 0)) return '';
  if (y < 100) y += (y <= (new Date().getFullYear() - 2000 - 14) ? 2000 : 1900);
  if (m > 12 && d <= 12) { const t = d; d = m; m = t; } // written month-first
  const { min, max } = dobYears();
  if (m > 12 || d > 31 || y < min || y > max) return '';
  const dt = new Date(y, m - 1, d);
  if (dt.getDate() !== d || dt.getMonth() !== m - 1) return '';
  return String(d).padStart(2, '0') + '/' + String(m).padStart(2, '0') + '/' + y;
}
function dateCandidates(text) { // every plausible birth date of the text, with its position
  const out = [];
  let m;
  const a = new RegExp(DATE_NUM_RE.source, 'g');
  while ((m = a.exec(text))) { const v = makeDob(toDigits(m[1]), toDigits(m[2]), toDigits(m[3])); if (v) out.push({ v, i: m.index, e: m.index + m[0].length }); }
  const b = new RegExp(DATE_MON_RE.source, 'gi');
  while ((m = b.exec(text))) { const v = makeDob(m[1], MONTHS[m[2].toLowerCase()], m[3]); if (v) out.push({ v, i: m.index, e: m.index + m[0].length }); }
  return out.sort((x, y) => x.i - y.i);
}
function readDob(text, isDoc) {
  const cands = dateCandidates(text);
  if (!cands.length) return '';
  const labels = [];
  let m;
  const L = new RegExp(DOB_LABEL_RE.source, 'gi');
  while ((m = L.exec(text))) labels.push({ i: m.index, e: m.index + m[0].length });
  for (const lb of labels) { // 1) the first plausible date AFTER the label (same line or the next lines), then one just BEFORE it (Arabic layouts)
    const after = cands.find((c) => c.i >= lb.e && c.i - lb.e <= 70 && !/[A-Za-z]{4,}[ ]*(?:date|expiry|issue|valid)/i.test(text.slice(lb.e, c.i)));
    if (after) return after.v;
    const before = [...cands].reverse().find((c) => c.e <= lb.i && lb.i - c.e <= 25);
    if (before) return before.v;
  }
  if (isDoc) { // 2) no label read: a visa has ONE birth date; issue / expiry dates are recent, so they were already left out
    const uniq = [...new Set(cands.map((c) => c.v))];
    if (uniq.length === 1) return uniq[0];
  }
  return '';
}

// MRZ (the two machine lines at the bottom of a passport copy): passport number + birth date, checked with the ICAO check digits
function mrzCheck(s) {
  const W = [7, 3, 1];
  let t = 0;
  for (let i = 0; i < s.length; i++) { const c = s[i]; const v = c === '<' ? 0 : /\d/.test(c) ? +c : c.charCodeAt(0) - 55; t += v * W[i % 3]; }
  return t % 10;
}
function passportFromMrz(text) {
  const out = { passport: '', dob: '', sex: '' };
  const lines = String(text).split(/\r?\n/).map((l) => l.replace(/[ \t]+/g, '').toUpperCase().replace(/[«‹<]/g, '<')).filter((l) => l.length >= 28 && /^[A-Z0-9<]+$/.test(l));
  for (const l of lines) {
    const m = l.match(/^([A-Z0-9<]{9})([0-9OIlSBZ])([A-Z<]{3})([0-9OIlSBZ]{6})([0-9OIlSBZ])([MF<])/);
    if (!m) continue;
    const fixD = (x) => x.replace(/O/g, '0').replace(/[IL]/g, '1').replace(/S/g, '5').replace(/B/g, '8').replace(/Z/g, '2');
    const pp = m[1], ppChk = +fixD(m[2]), dobS = fixD(m[4]), dobChk = +fixD(m[5]);
    if (mrzCheck(pp) === ppChk) out.passport = pp.replace(/</g, '');
    if (mrzCheck(dobS) === dobChk) {
      const yy = +dobS.slice(0, 2), mm = dobS.slice(2, 4), dd = dobS.slice(4, 6);
      const cur = new Date().getFullYear() % 100;
      let v = makeDob(dd, mm, yy > cur ? 1900 + yy : 2000 + yy);
      if (!v) v = makeDob(dd, mm, 1900 + yy);
      if (v) out.dob = v;
    }
    if ((out.passport || out.dob) && m[6] !== '<') out.sex = m[6]; // the sex letter of the machine-readable line (M / F)
    if (out.passport || out.dob) break;
  }
  return out;
}

function upperRun(value) {
  // keep the leading run of UPPERCASE-looking words (visa names are uppercase),
  // which drops the garbled Arabic that OCR turns into random Latin letters
  const toks = value.replace(/[^\x20-\x7e]/g, ' ').split(' ').filter(Boolean);
  const ok = (t) => /^[A-Z0-9&.,()'\/-]{1,}$/.test(t);
  let i = 0;
  while (i < toks.length && i < 2 && !(ok(toks[i]) && toks[i].length >= 2)) i++; // skip leading junk like "*"
  const out = [];
  for (; i < toks.length; i++) {
    const t = toks[i];
    if (ok(t) && (t.length >= 2 || out.length)) out.push(t);
    else break;
  }
  return out.join(' ').replace(/\s[-\/\\]$/, '').trim();
}

const bump = (map, k) => map.set(k, (map.get(k) || 0) + 1);
const top = (map) => [...map.entries()].sort((a, b) => b[1] - a[1])[0];

// the cells of one sheet row: numbers (UID / LC candidates), "<none>" = empty cell, "<check>" = please review
function cellsOf(row) {
  const cells = [];
  let flag = false;
  const toks = row.replace(new RegExp(MOBILE_RE.source, 'g'), ' ').split(/[ |\u00a6]+/);
  for (const t of toks) {
    if (!t) continue;
    if (t === NONE) { cells.push(null); continue; }
    if (t === CHECK) { flag = true; continue; }
    const c = cellNum(t);
    if (c) { cells.push(c.n); if (c.flag) flag = true; }
  }
  return { cells, flag };
}

// ---- Establishment / work-permit paper ("Establishment Information" + "Employee": Person Name, Card Number ...) ----
// Only LC (= its "Card Number") and Name are taken from it - never a UID.
const ESTAB_SPECIFIC = [/establishment[ ]*(?:information|number|category|classification|name)/i, /labou?r[ ]*office/i, /licen[sc]e[ ]*number/i, /بيانات[ ]*المنشأة|رقم[ ]*المنشأة/];
const ESTAB_KEYS = ESTAB_SPECIFIC.concat([/pers[o0]n[ ]*name/i, /pers[o0]n[ ]*classification/i, /card[ ]*type/i, /(?<!\bpay[ ]*)card[ ]*n[uo]m[bh]er/i, /passport[ ]*number/i, /nationality/i, /expiry[ ]*date/i]);
const CARD_LABEL = /(?<!\bpay[ ]*)card[ ]*n[uo]m[bh]er/i;
const NAME_LABEL = /pers[o0]n[ ]*name/i;
const FORM_LABEL = /pers[o0]n[ ]*(?:name|classification)|nationality|card[ ]*(?:n[uo]m[bh]er|type)|expiry[ ]*date|passport[ ]*(?:number|expiry)|establishment|labou?r[ ]*office|licen[sc]e|p\.?o\.? ?box|emirates|employee/i;
const LABEL_WORDS = new Set(['PERSON', 'NAME', 'NATIONALITY', 'CARD', 'NUMBER', 'TYPE', 'EXPIRY', 'DATE', 'PASSPORT', 'CLASSIFICATION', 'EMPLOYEE', 'ESTABLISHMENT', 'INFORMATION']);
const NATIONALITIES = new Set(['INDIA', 'PAKISTAN', 'BANGLADESH', 'NEPAL', 'SRI', 'LANKA', 'PHILIPPINES', 'EGYPT', 'SUDAN', 'ETHIOPIA', 'KENYA', 'UGANDA', 'GHANA', 'NIGERIA', 'INDONESIA', 'YEMEN', 'SYRIA', 'JORDAN', 'MOROCCO', 'TUNISIA', 'AFGHANISTAN', 'MYANMAR', 'VIETNAM', 'CHINA', 'IRAQ', 'LEBANON', 'PALESTINE', 'ERITREA', 'CAMEROON', 'TANZANIA', 'NIGER', 'BHUTAN', 'THAILAND', 'UZBEKISTAN']);

function estabTitle(text) {
  const m = text.match(/\b(?:renew|new|cancel|amend|modify|replace|transfer|issue)\w*[ ]+(?:electronic[ ]+)?work[ ]*permit\b/i);
  return m ? m[0].replace(/\s+/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : '';
}

// UPPERCASE English words of a name (drops lower-case / Arabic junk and look-alike junk, keeps single-letter initials between words)
function trimInitials(toks) {
  while (toks.length && toks[0].length < 2) toks.shift();
  while (toks.length && toks[toks.length - 1].length < 2) toks.pop();
  return toks;
}
function nameTokens(str, keepEnds) { // keepEnds: the caller joins several lines and trims at the end
  const toks = str.split(/\s+/).map((t) => t.replace(/^[^A-Za-z]+|[^A-Za-z.]+$/g, '')).filter((t) => /^[A-Z][A-Z.'\-]*$/.test(t) && !LABEL_WORDS.has(t) && !NATIONALITIES.has(t));
  return keepEnds ? toks : trimInitials(toks);
}

// Fallback for plain text (PDF text / OCR text without positions): the number after "Card Number", the name after "Person Name"
function estabFromText(lines) {
  let lc = '';
  let name = '';
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const cm = !lc && ln.match(CARD_LABEL);
    if (cm) {
      for (let j = i; j <= Math.min(i + 4, lines.length - 1) && !lc; j++) {
        const seg = (j === i ? ln.slice(cm.index) : lines[j]).replace(new RegExp(MOBILE_RE.source, 'g'), ' ');
        const nums = seg.split(/[^A-Za-z0-9|!]+/).map(numTok).filter((n) => n && n.length >= 7 && n.length <= 10 && !isMobileDigits(n));
        if (nums.length) lc = nums.find(lcLike) || nums.find(lcShape) || nums[0];
      }
    }
    const nm = !name && ln.match(NAME_LABEL);
    if (nm) {
      const toks = [];
      for (let j = i; j <= Math.min(i + 5, lines.length - 1); j++) {
        let seg = j === i ? ln.slice(nm.index + nm[0].length) : lines[j];
        if (j > i && FORM_LABEL.test(seg) && !/^\W*[A-Z' .\-]+$/.test(seg)) break; // next label row
        seg = seg.replace(/[^\x20-\x7e]/g, ' ');
        toks.push(...nameTokens(seg, true));
      }
      name = trimInitials(toks).join(' ');
    }
  }
  return { lc, name };
}

// ---- Company name (entry permit / visa copies, PDFs, work-permit cards, MOHRE pages, employee-profile screenshots) ----
// Every place that can hold it is tried; all the candidates are collected (the OCR passes are joined, so the same label appears several times) and
// the best one wins: a value on the SAME line as its label beats one found under it, then the value most passes agree on. Nothing found = ''.
const CO_LABELS = [   // the full label: "Company Name:", "Employer Name", "Establishment Name", "Sponsor Name", "Name of the Company" (+ Arabic)
  /(?:company|empl[a-z]{1,4}r|establishmen\S{0,2}|sponsor|firm|organi[sz]ation)(?:['’]?s)?[ ]*(?:legal[ ]*)?name\b/gi,
  /\bname[ ]*of[ ]*(?:the[ ]*)?(?:company|empl[a-z]{1,4}r|establishment|sponsor|firm)\b/gi,
  /اسم[ ]*(?:المنشأة|الشركة|صاحب[ ]*العمل|الكفيل|الجهة)/g,
];
const CO_HEAD = /^\W*(?:empl[a-z]{1,4}r|establishmen\S{0,2}|company|sponsor)(?![a-z])/gim; // "Employer SAMPLE LLC" (label wrapped: "Employer" / "Name:"), "Establishment : SAMPLE LLC", or the label alone
const CO_PLAIN = /^\W*n[a4](?:m|rn)e(?![a-z])/gim; // entry permit: under the red "Employer" the only line that starts with a bare "Name" is the employer's
const CO_BLOCK = /(?:empl[a-z]{1,4}r|sponsor|establishment|company)[\s\S]{0,150}?(?<!(?:full|person|father|mother|first|last)[ ]*)\bname\b/gi;
const CO_COLON = /\b(?:company|empl[a-z]{1,4}r|establishment)\b[ ]*[:\-][ ]*/gi;
const CO_STOP = new Set(['NAME', 'NATIONALITY', 'PASSPORT', 'MOB', 'MOBILE', 'PHONE', 'TEL', 'FAX', 'ADDRESS', 'EMIRATE', 'LICENSE', 'LICENCE', 'DATE', 'PROFESSION', 'PLACE', 'NUMBER', 'FILE', 'VISA', 'ENTRY', 'PERMIT', 'UID', 'EMPLOYER', 'SPONSOR', 'CODE', 'INFORMATION']);
const CO_END = /\b(?:LLC|PSC|PJSC|FZE|FZCO|LTD|LIMITED|INC|BRANCH|CORPORATION|EST|ESTABLISHMENT|PES)\.?\)?$/;
const CO_CONT = /^(?:[-&(]|LLC|L\.?L\.?C|PSC|PJSC|FZE|FZCO|FZ\b|EST\b|LTD|LIMITED|INC\b|BRANCH|SOLE|PROPRIETORSHIP|PES\b|CO\b|COMPANY|CONTRACTING|TRADING|GENERAL|SERVICES|INDUSTRIES)/;
const CO_LABELISH = /\bname\b|^\W*(?:nationality|passport|mob|mobile|phone|tel|fax|address|date|profession|place|emirate|licen[sc]e|file|full|person|code)\b/i; // a line that is the next label, not a value
function coClean(seg) { // first cell of the line, Arabic dropped, leading uppercase words only, cut at the next label
  const cell = String(seg).replace(/^[\s:.\-*|_]+/, '').split(/ {3,}|\t/)[0].replace(/[^\x20-\x7e]/g, ' ').replace(/^[\s:.\-*|_]+/, '');
  const toks = upperRun(cell).split(' ').filter(Boolean);
  const i = toks.findIndex((t) => CO_STOP.has(t.replace(/[^A-Z]/g, '')));
  return (i >= 0 ? toks.slice(0, i) : toks).join(' ');
}
const coNorm = (v) => v.replace(/(?:[ ]+\d)+$/, '').replace(/\bL\.?[ ]?L\.?[ ]?C\b\.?/g, 'LLC').replace(/[ ]+[-\/\\&]$/, '').trim(); // "LL C 5" -> "LLC"
const CO_SUFFIX = /^(?:LLC|PJSC|PSC|FZE|FZCO|FZ-LLC|LTD|LIMITED|INC)\.?\)?$/;
function coCut(v) { // nothing real follows the legal ending (LLC, FZE ...) except "- PES" / BRANCH: the rest is Arabic turned into Latin junk
  const t = v.split(' ');
  let k = -1;
  t.forEach((x, i) => { if (CO_SUFFIX.test(x)) k = i; });
  if (k < 0) return v;
  let e = k + 1;
  if (t[e] === '-' && t[e + 1]) e += 2; else if (/^\(?BRANCH\)?$/.test(t[e] || '')) e += 1;
  return t.slice(0, e).join(' ');
}
const coOk = (v) => v.replace(/[^A-Z]/g, '').length >= 3 && v.length <= 90;
function coAfter(lines, li, from, sameOnly) { // the text after a label: on its line, else (unless sameOnly) on the next lines
  let v = coClean(lines[li].slice(from)), at = li;
  const same = !!v;
  for (let j = li + 1; !sameOnly && !v && j <= Math.min(li + 2, lines.length - 1) && !CO_LABELISH.test(lines[j]); j++) { v = coClean(lines[j]); at = j; }
  v = coNorm(v);
  if (!v) return { v: '', same };
  if (lines[at + 1] && !CO_LABELISH.test(lines[at + 1]) && !CO_END.test(v)) { // a long name wrapped onto the next line (L.L.C / - SOLE PROPRIETORSHIP ...)
    const c = coClean(lines[at + 1]);
    if (c && CO_CONT.test(c) && c.split(' ').length <= 5) v = coNorm(v + ' ' + c);
  }
  v = coCut(v);
  return { v: coOk(v) ? v : '', same };
}
// "Employee Profile" screenshot of a phone app: no label, the company is the line right under "<profession>   <country>"
function profileCompany(lines) {
  if (!lines.some((l) => /employee[ ]*profile/i.test(l))) return '';
  for (let k = 0; k < lines.length - 1; k++) {
    const l = lines[k].replace(/[^\x20-\x7e]/g, ' ').trim();
    const last = (l.split(/\s+/).pop() || '').replace(/[^A-Za-z]/g, '').toUpperCase();
    if (l.length > 60 || /\d/.test(l) || !NATIONALITIES.has(last) || l.split(/\s+/).length < 2) continue;
    const toks = lines[k + 1].replace(/[^\x20-\x7e]/g, ' ').split(/\s+/).map((t) => t.replace(/^[^A-Za-z0-9&(]+|[^A-Za-z0-9.)]+$/g, '')).filter(Boolean);
    const v = coNorm(toks.join(' ').toUpperCase());
    if (toks.length >= 2 && !/\d/.test(v) && !toks.some((t) => CO_STOP.has(t.toUpperCase())) && coOk(v)) return v;
  }
  return '';
}
function findCompany(text) {
  const src = String(text || '').split('\n').filter((l) => l.trim()).join('\n');
  const lines = src.split('\n'), starts = [];
  let o = 0;
  lines.forEach((l) => { starts.push(o); o += l.length + 1; });
  const lineOf = (pos) => { let k = starts.length - 1; while (k > 0 && starts[k] > pos) k--; return k; };
  const cands = [];
  const run = (re, s, sameOnly) => {
    const r = new RegExp(re.source, re.flags);
    let m;
    while ((m = r.exec(src))) {
      if (!m[0]) { r.lastIndex++; continue; }
      const end = m.index + m[0].length, li = lineOf(end - 1);
      const a = coAfter(lines, li, end - starts[li], sameOnly);
      if (a.v) cands.push({ v: a.v, same: a.same, s });
    }
  };
  CO_LABELS.forEach((re, i) => run(re, i, false));
  run(CO_HEAD, 3, false);
  if (/entry[ ]*permit|allowed[ ]*to[ ]*enter/i.test(src)) run(CO_PLAIN, 4, true);
  run(CO_BLOCK, 5, true);
  run(CO_COLON, 6, false);
  const pc = profileCompany(lines);
  if (pc) cands.push({ v: pc, same: false, s: 7 });
  if (!cands.length) return '';
  const pool = cands.some((c) => c.same) ? cands.filter((c) => c.same) : cands; // same-line values are the reliable ones
  const g = new Map();
  pool.forEach((c) => { const e = g.get(c.v) || { v: c.v, n: 0, s: c.s }; e.n++; e.s = Math.min(e.s, c.s); g.set(c.v, e); });
  return [...g.values()].sort((a, b) => b.n - a.n || a.s - b.s)[0].v;
}

// ---- EMPLOYMENT CONTRACT / work-permit page ("Renew Employment Contract Full Work", "Work permit (Recruiting a worker from outside the country)") ----
// It has TWO parties:  1 = First Party / EMPLOYER (the establishment and ITS representative: its own passport, nationality, phone)
//                      2 = Second Party / EMPLOYEE = the WORKER we look for.
// It holds NO UID and NO LC. Only part 2 is read (contractLines cuts it out): the employer's passport / nationality are never taken, and the page is
// no "establishment paper" although it says "Establishment Name / No".
const CONTRACT_TITLE = /employ?ment[ ]*contract|عقد[ ]*(?:ال)?عمل/i;
const CONTRACT_PARTY = /(?:first|second)[ ]*part[yv][ ]*[\/|][ ]*(?:employer|employee)|الطرف[ ]*(?:الأول|الاول|الثاني)[ ]*[\/|][ ]*(?:صاحب|العامل)/i; // the form's own wording "First Party / Employer", "Second Party / Employee" (a chat line that just says "first party" is no contract)
// OCR often garbles the party wording ("Fitst Party / Emnployer", a line lost in a small picture). The form's other fixed words prove the page just as well:
// the title + at least 3 of them = an employment contract.
const CONTRACT_SIGNS = [/work[ ]*style/i, /transaction[ ]*n[uo]m/i, /establishment[ ]*n[o0]/i, /represented[ ]*by/i, /academic[ ]*qualification/i, /working[ ]*days/i,
  /contract[ ]*details/i, /(?:first|second)[ ]*par[tl]?[yv]/i, /herein[ ]*after[ ]*referred/i, /renew[ ]*employ/i, /full[ ]*work/i, /contract[ ]*preview/i];
// A contract photographed in LOW quality (a forwarded WhatsApp photo): the labels come out garbled ("Tramaction Number", "Acadenne Qualfication") and the title is lost, so
// none of the exact words above match and the page was never recognised - the position reading of reader.js never ran and every field stayed empty.
// Two more signs prove the page:  (a) its TRANSACTION NUMBER  MB + 9 digits + AE  (printed twice; digits survive a bad photo better than letters)
//                                 (b) FUZZY hits (1-3 letters off) of the form's own fixed words.
const MB_TRANS = /(?<![A-Za-z0-9])M[B8][0-9OIlSBZ]{9}A[EFL](?![A-Za-z0-9])/;
const FUZZY_SPECIFIC = ['transaction', 'academic', 'qualification', 'represented', 'employee', 'employer', 'herein', 'referred', 'working']; // words of THIS form (an establishment paper / a visa does not have them)
const FUZZY_GENERIC = ['contract', 'establishment', 'nationality', 'telephone', 'passport'];
function editDist(a, b, max) { // Levenshtein distance, given up (max + 1) as soon as it is clearly bigger than max
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (cur[j] < low) low = cur[j]; }
    if (low > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
function fuzzyHits(tokens, words) {
  let n = 0;
  for (const w of words) {
    const d = w.length >= 11 ? 3 : w.length >= 7 ? 2 : 1;
    if (tokens.some((t) => editDist(t, w, d) <= d)) n++;
  }
  return n;
}
function looseContract(t) {
  // a contract page is a full page: even from a bad photo its OCR has many lines. A chat message that merely USES the same words ("the employer asked about the working days of
  // the employee ...") has a few lines and must never be taken for a contract.
  if (String(t).split('\n').filter((l) => l.trim()).length < 10) return false;
  const tokens = [...new Set(String(t).toLowerCase().split(/[^a-z]+/).filter((x) => x.length >= 5 && x.length <= 16))];
  const spec = fuzzyHits(tokens, FUZZY_SPECIFIC);
  if (MB_TRANS.test(t) && spec >= 3) return true;
  return spec >= 5 && spec + fuzzyHits(tokens, FUZZY_GENERIC) >= 7;
}
const isContractText = (t) => (CONTRACT_TITLE.test(t) && (CONTRACT_PARTY.test(t) || CONTRACT_SIGNS.filter((re) => re.test(t)).length >= 3)) || looseContract(t);
const CONTRACT_END = /second[ ]*part[yv][^\n]*employee|referred[ ]*to[ ]*as[ ]*the[ ]*(?:as[ ]*the[ ]*)?second|الطرف[ ]*الثاني[^\n]*العامل/i;
function contractLines(lines) { // the lines of part 2 (every reading of the page that is in the text gives one block)
  const out = [];
  let on = false, n = 0;
  const AFTER = /after[ ]*referr/i; // "Herein after referred to as ..." (OCR also writes "Hervin after referred")
  for (const l of lines) {
    if (/establishment[ ]*name|article[ ]*\(?[ ]*1\b/i.test(l)) { on = false; continue; }                 // part 1 starts again / the articles begin
    // end of the employer's block = start of the worker's. Wording as the form prints it, or (OCR garbled "First" / "Employer") any "Herein after referred ... Party" line that is NOT the Second Party / Employee one
    if ((AFTER.test(l) && /part/i.test(l) && !/sec[a-z]{0,3}nd|employee/i.test(l)) || /first[ ]*part[yv][ ]*\/[ ]*employer[ ]*in/i.test(l)) { on = true; n = 0; continue; }
    if (on && AFTER.test(l)) { on = false; continue; }                                                     // the worker's own "Herein after referred to as the Second Party / Employee" ends the block
    if (!on && /^[^A-Za-z0-9]*2[^A-Za-z0-9]{0,3}[ ]*name\b/i.test(l)) { on = true; n = 0; }                 // or the line "2. Name ..." itself ("2,.Name" is the same line, misread)
    if (!on) continue;
    out.push(l);
    if (++n >= 16 || CONTRACT_END.test(l)) on = false;
  }
  return out;
}
// Is this a believable person's name?  (the English cell of the contract holds 2-6 words in capitals). OCR junk such as "EN 8 S58" was accepted before and
// saved with confidence High. One look-alike digit inside a letter word is a slip (RAH1M -> RAHIM); a word that is only digits is dropped.
const NAME_DIGIT = { 0: 'O', 1: 'I', 5: 'S', 8: 'B', 2: 'Z', 6: 'G' };
function plausibleName(v) {
  const toks = String(v || '').toUpperCase().replace(/[^A-Z0-9 .'-]/g, ' ').split(/\s+/).filter(Boolean).map((t) => {
    const letters = (t.match(/[A-Z]/g) || []).length, digits = (t.match(/\d/g) || []).length;
    if (!letters) return '';                                  // only digits / punctuation: not a name word
    if (digits && digits > 1) return '';                      // several digits inside a word: junk
    return t.replace(/\d/g, (d) => NAME_DIGIT[d] || '').replace(/[^A-Z'-]/g, '');
  }).filter(Boolean);
  if (toks.length < 2 || toks.length > 8) return '';
  const big = toks.filter((t) => t.replace(/[^A-Z]/g, '').length >= 3);
  if (big.length < 1 || toks.join('').replace(/[^A-Z]/g, '').length < 5) return ''; // "EN S": at least one real word and 5 letters are needed (MD ALI / AL AMIN are fine)
  if (toks.some((t) => t.length > 20)) return '';
  if (toks.filter((t) => t.length === 1).length > 2) return '';
  if (big.some((t) => !/[AEIOUY]/.test(t) && t.length > 3)) return ''; // a word of 4+ letters with no vowel is OCR noise
  return toks.join(' ');
}
// the worker's name: the line "2. Name SALIH RAHIM RAHIM" (the uppercase words only; the Arabic spelling is dropped)
function contractName(wLines) {
  for (const l of wLines) {
    const m = l.match(/(?:^|[^A-Za-z])name[^A-Za-z\n]{0,10}([A-Za-z][^\n]*)/i);
    if (m) { const v = plausibleName(upperRun(m[1])); if (v) return v; }
  }
  return '';
}
// The nationality as the Arabic half of the page prints it (used only when the English word could not be read)
const AR_NAT = { 'الهند': 'INDIA', 'باكستان': 'PAKISTAN', 'بنغلاديش': 'BANGLADESH', 'نيبال': 'NEPAL', 'سريلانكا': 'SRI LANKA', 'الفلبين': 'PHILIPPINES', 'مصر': 'EGYPT', 'السودان': 'SUDAN',
  'الأردن': 'JORDAN', 'الاردن': 'JORDAN', 'سوريا': 'SYRIA', 'لبنان': 'LEBANON', 'العراق': 'IRAQ', 'اليمن': 'YEMEN', 'نيجيريا': 'NIGERIA', 'كينيا': 'KENYA', 'أوغندا': 'UGANDA', 'اوغندا': 'UGANDA', 'اغندا': 'UGANDA',
  'غانا': 'GHANA', 'إثيوبيا': 'ETHIOPIA', 'اثيوبيا': 'ETHIOPIA', 'إندونيسيا': 'INDONESIA', 'اندونيسيا': 'INDONESIA', 'ميانمار': 'MYANMAR', 'الصين': 'CHINA', 'أفغانستان': 'AFGHANISTAN', 'افغانستان': 'AFGHANISTAN',
  'إيران': 'IRAN', 'ايران': 'IRAN', 'تونس': 'TUNISIA', 'المغرب': 'MOROCCO', 'الجزائر': 'ALGERIA', 'فلسطين': 'PALESTINE', 'الكاميرون': 'CAMEROON', 'السنغال': 'SENEGAL', 'تنزانيا': 'TANZANIA',
  'زيمبابوي': 'ZIMBABWE', 'إريتريا': 'ERITREA', 'اريتريا': 'ERITREA', 'الصومال': 'SOMALIA', 'تايلاند': 'THAILAND', 'فيتنام': 'VIETNAM', 'أوزبكستان': 'UZBEKISTAN', 'اوزبكستان': 'UZBEKISTAN' };
function arabicNationality(text) {
  const hits = new Set();
  for (const [ar, en] of Object.entries(AR_NAT)) if (new RegExp('(?<![\\u0600-\\u06FF])' + ar + '(?![\\u0600-\\u06FF])').test(text)) hits.add(en);
  return hits.size === 1 ? [...hits][0] : ''; // two different countries in the block = not sure = nothing
}

// opts.bareOtp (default true): a standalone 6-digit number in a picture / text is an OTP even without the word OTP next to it
// countries of the visa holders (only used when the "Nationality" label itself could not be read)
const KNOWN_NAT = ['INDIA', 'PAKISTAN', 'BANGLADESH', 'NEPAL', 'SRI LANKA', 'PHILIPPINES', 'EGYPT', 'SUDAN', 'JORDAN', 'SYRIAN ARAB REPUBLIC', 'SYRIA', 'LEBANON', 'IRAQ', 'YEMEN', 'NIGERIA', 'KENYA', 'UGANDA', 'GHANA',
  'ETHIOPIA', 'INDONESIA', 'MYANMAR', 'CHINA', 'AFGHANISTAN', 'IRAN', 'TUNISIA', 'MOROCCO', 'ALGERIA', 'PALESTINE', 'CAMEROON', 'SENEGAL', 'TANZANIA', 'ZIMBABWE', 'ERITREA', 'SOMALIA', 'THAILAND', 'VIETNAM',
  'UZBEKISTAN', 'KAZAKHSTAN', 'RUSSIA', 'UKRAINE', 'BHUTAN', 'MALAYSIA', 'NIGER', 'MALI', 'GAMBIA', 'SIERRA LEONE', 'LIBERIA', 'MAURITANIA', 'COMOROS', 'DJIBOUTI', 'LIBYA'];

function extractFields(raw, opts) {
  const cleaned = clean(raw);
  const lines = cleaned.split('\n').map((l) => fixLine(l.trim())).filter(Boolean);
  const text = lines.join('\n').replace(/\b(U[. ]?[Il1|]{1,3}[. ]?D(?:[ .:]*No\.?)?|LCN?)(?=\d{7,12}(?![\dA-Za-z]))/gi, '$1 '); // "UID262171810" -> "UID 262171810"
  let confidence = 'High';
  let m;

  // A visa / entry permit copy? (its "Mob No" is the employer's, not the worker's)
  const isVisa = /entry[ ]*permit|e-?visa|allowed[ ]*to[ ]*enter|place[ ]*of[ ]*issue|identity[ ]*(?:&|and)?[ ]*citizenship|إذن[ ]*دخول/i.test(text);

  // An establishment / work-permit paper? (only LC + Name are wanted from it)
  const isContract = !isVisa && isContractText(text); // an employment contract / work-permit page: part 2 (the worker) is what we read
  const wLines = isContract ? contractLines(lines) : [];
  const wText = wLines.join('\n');
  const estabHits = ESTAB_KEYS.filter((re) => re.test(text)).length;
  const isEstab = !isVisa && !isContract && ((ESTAB_SPECIFIC.some((re) => re.test(text)) && estabHits >= 3) || (/pers[o0]n[ ]*classification|card[ ]*type/i.test(text) && estabHits >= 4));
  const isDoc = isVisa || isEstab || isContract;

  // ---------- Mobile numbers ----------
  // (wa-listener.js only keeps these for typed WhatsApp text; numbers read from photos / PDFs are ignored)
  const mobiles = new Set();
  const mob = new RegExp(MOBILE_RE.source, 'g');
  while ((m = mob.exec(text))) {
    const n = normMobile(m[0]);
    if (n && !isVisa && !isContract) mobiles.add(n);
  }
  const textNoMobile = text.replace(new RegExp(MOBILE_RE.source, 'g'), ' ');
  const wNoMobile = wText.replace(new RegExp(MOBILE_RE.source, 'g'), ' '); // the worker's block of a contract

  // ---------- OTP (6 digits, mentioned as OTP / verification code) ----------
  const otps = new Set();
  for (const re of [OTP_AFTER, OTP_BEFORE]) {
    const r = new RegExp(re.source, 'gi');
    while ((m = r.exec(textNoMobile))) otps.add(m[1].replace(/\D/g, ''));
  }
  if (otps.size === 0 && /^\d{6}$/.test(textNoMobile.trim())) {
    otps.add(textNoMobile.trim()); // a message that is only 6 digits
    confidence = 'Medium';
  }
  if (otps.size && textNoMobile.includes(CHECK)) confidence = 'Medium'; // OTP came from the digits-only second look
  const otpHint = otps.size === 0 && OTP_LINE.test(textNoMobile); // "OTP" is written but its number was not read

  // ---------- UID / LC, labelled (counted, so repeats from several reads vote) ----------
  const uidCount = new Map();
  const lcCount = new Map();
  for (const [re, map] of [[UID_RE, uidCount], [LC_RE, lcCount]]) {
    const r = new RegExp(re.source, 'gi');
    while ((m = r.exec(textNoMobile))) { const n = digitsOf(m[1]); if (n) bump(map, n); }
  }
  // A visa whose "U.I.D No" label and number were read on two different lines: the number is on the line right below the label
  if (isVisa && uidCount.size === 0) {
    const r = new RegExp(UID_LABEL + '[^\\d\\n]{0,40}\\n[^\\d\\n]{0,15}' + NUM, 'gi');
    while ((m = r.exec(textNoMobile))) { const n = digitsOf(m[1]); if (n) bump(uidCount, n); }
  }
  // Arabic right-to-left: "number ... Arabic label". Only when the label found nothing the normal way,
  // and never a number that already belongs to another label.
  const claimed = new Set([...uidCount.keys(), ...lcCount.keys()]);
  for (const [re, map] of [[UID_AR_REV, uidCount], [LC_AR_REV, lcCount]]) {
    if (map.size) continue;
    const r = new RegExp(re.source, 'gi');
    while ((m = r.exec(textNoMobile))) { const n = digitsOf(m[1]); if (n && !claimed.has(n)) bump(map, n); }
  }
  // English "number LABEL" (262171810 UID, 128552361 UID, 1153624449 LC): only when the label-first reading found nothing, and never a number
  // that already has a label. (Without this a UID that starts with 1 was taken for an LC just because of its first digits.)
  if (!isVisa) {
    for (const [lab, map] of [[UID_EN, uidCount], [LC_EN, lcCount]]) {
      if (map.size) continue;
      const r = new RegExp(NUM + '[ :.\\-(]{0,3}(?:' + lab + ')', 'gi');
      while ((m = r.exec(textNoMobile))) { const n = digitsOf(m[1]); if (n && !claimed.has(n)) bump(map, n); }
    }
  }

  // ---------- Sheets and lists: a header (UID / LC / Unified ID / Labour Card / Work Permit No ...) then rows ----------
  const pairs = [];
  const pairKey = new Map();
  let partialRows = 0;
  let listHint = false;
  let sheetBoth = false;
  let orphans = 0;
  const addPair = (uid, lc, flag) => {
    const k = uid + '|' + lc;
    if (!pairKey.has(k)) { const p = { uid, lc, flag: !!flag }; pairKey.set(k, p); pairs.push(p); }
    else if (flag) pairKey.get(k).flag = true;
  };

  if (!isDoc) {
    const uRe = new RegExp(UID_LABEL, 'i');
    const lRe = new RegExp(LC_LABEL, 'i');
    const slipRe = new RegExp('\\b' + LC_SLIP + '\\b', 'i');
    const isHeader = (ln) => !/\d{6}/.test(ln) && ln.split(' ').length <= 12;
    const lone = (r) => r && r.cells.length === 1 && r.cells[0];

    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (!isHeader(ln)) continue;
      let uPos = ln.search(uRe);
      let lPos = ln.search(lRe);
      if (uPos < 0 && lPos < 0) {
        if (/^(?:lc|lcn|ic|1c|le)[ :.\-]*$/i.test(ln)) lPos = 0; else continue; // a lone, misread "LC"
      }
      if (uPos >= 0 && lPos < 0) { const s = ln.search(slipRe); if (s >= 0) lPos = s; } // "LE   UID"
      listHint = true;

      // read the rows underneath (a name that wraps onto 2-3 lines gives lines without numbers: allowed)
      const rows = [];
      let misses = 0;
      let j = i + 1;
      for (; j < lines.length && misses < 3; j++) {
        const row = lines[j];
        if (uRe.test(row) || lRe.test(row)) break; // next header
        const c = cellsOf(row);
        if (c.cells.length) { rows.push(c); misses = 0; } else misses++;
      }
      if (!rows.length) { orphans++; continue; }

      const both = uPos >= 0 && lPos >= 0;
      if (both) sheetBoth = true;
      let uidFirst = uPos >= 0 && lPos >= 0 ? uPos < lPos : true;
      if (uPos >= 0 && lPos < 0 && rows.some((r) => r.cells.length >= 2)) {
        // only "UID" could be read: text before it means the other column (LC) comes first
        uidFirst = ln.slice(0, uPos).trim().length === 0;
      }
      if (uPos < 0 && lPos >= 0 && rows.some((r) => r.cells.length >= 2)) uidFirst = false;

      // A MOBILE column ("MOB #" / Mobile / Phone ...): UAE mobiles written without their leading 0 (549938872) look exactly like UIDs.
      // The column is named in the header, or most rows end with such a number. Its cell is dropped from the row, so it can never become a UID.
      const MOB_HEAD = /\bmob(?:ile)?\b|phone|whats[ ]?app|\bcontact\b|\btel\b/i;
      const mPos = ln.search(MOB_HEAD);
      const labPos = [uPos, lPos].filter((x) => x >= 0);
      const mobLeading = mPos >= 0 && labPos.length > 0 && mPos < Math.min(...labPos);
      const manyCells = rows.filter((r) => r.cells.length >= 2);
      const trailMob = manyCells.filter((r) => mobileNoZero(String(r.cells[r.cells.length - 1] || ''))).length;
      if (mPos >= 0 || (manyCells.length >= 2 && trailMob >= Math.max(2, Math.ceil(0.6 * manyCells.length)))) {
        for (const r of rows) {
          const k = mobLeading ? 0 : r.cells.length - 1;
          if (r.cells.length >= 2 && r.cells[k] && mobileLike(String(r.cells[k]))) r.cells.splice(k, 1);
        }
      }

      // A row whose name wraps onto 2 lines can print the UID on one line and the LC on the next: a lone number followed by another lone number
      // = one row, but ONLY when they complete each other in the header order (a UID and an LC). Two UIDs, or two LCs, are two different rows.
      const kindOf = (v) => (lcShape(String(v)) || fixLcDigit(String(v)) ? 'lc' : 'uid'); // by the digit rules
      const merged = [];
      for (let k = 0; k < rows.length; k++) {
        if (both && lone(rows[k]) && lone(rows[k + 1]) &&
            kindOf(rows[k].cells[0]) === (uidFirst ? 'uid' : 'lc') && kindOf(rows[k + 1].cells[0]) === (uidFirst ? 'lc' : 'uid')) {
          merged.push({ cells: [rows[k].cells[0], rows[k + 1].cells[0]], flag: true });
          k++;
        } else merged.push(rows[k]);
      }

      for (const r of merged) {
        let cells = r.cells;
        if (cells.filter(Boolean).length > 2) { // extra number columns: keep the ones shaped like UID / LC
          const good = cells.filter((c) => c && /^\d{7,9}$/.test(c));
          if (good.length >= 2) cells = good;
        }
        if (cells.length >= 2) {
          const [a, b] = cells;
          let u = uidFirst ? a : b;
          let l = uidFirst ? b : a;
          let flag = !!r.flag;
          const rep = l ? fixLcDigit(l) : null;
          if (rep) { l = rep; flag = true; }                                                      // an LC read with a wrong first digit (it starts with 1): repaired, row marked "check"
          if (u && l && lcShape(u) && !lcShape(l)) { const t = u; u = l; l = t; flag = true; }    // the digit rules say the other way round: follow them, row marked "check"
          if (u) bump(uidCount, u);
          if (l) bump(lcCount, l);
          addPair(u || '', l || '', flag);
        } else if (both) {
          // ONE number only (the other cell was not read): kept on a row of its own, as UID or LC by the digit rules, marked "check" (it used to be dropped silently)
          const v = cells[0];
          if (v) {
            partialRows++;
            const rep = fixLcDigit(v);
            if (rep || lcShape(v)) { const l = rep || v; bump(lcCount, l); addPair('', l, true); }
            else { bump(uidCount, v); addPair(v, '', true); }
          }
        } else if (uPos >= 0) { bump(uidCount, cells[0]); addPair(cells[0], '', r.flag); }
        else { bump(lcCount, cells[0]); addPair('', cells[0], r.flag); }
      }
      i = j - 1;
    }
  }

  // ---------- Labelled UID / LC in plain text: keep each LC with the UID of the same row ----------
  //  * the same UID read again (2, 3 or more times) is still ONE employee, not a new row
  //  * an LC belongs to the FIRST UID found that does not have an LC yet
  //  * an LC that comes before any UID waits for the first UID that follows it
  if (!isDoc && pairs.length === 0 && (uidCount.size || lcCount.size)) {
    const events = [];
    for (const [re, kind] of [[UID_RE, 'u'], [LC_RE, 'l']]) {
      const r = new RegExp(re.source, 'gi');
      while ((m = r.exec(textNoMobile))) events.push({ kind, n: m[1], pos: m.index });
    }
    const covered = [...uidCount.keys(), ...lcCount.keys()].every((n) => events.some((e) => e.n === n));
    if (events.length && covered) {
      events.sort((a, b) => a.pos - b.pos);
      const rowsL = [];
      for (const e of events) {
        if (e.kind === 'u') {
          if (rowsL.some((r) => r.uid === e.n)) continue;
          const wait = rowsL.find((r) => !r.uid && r.lc);
          if (wait) wait.uid = e.n; else rowsL.push({ uid: e.n, lc: '' });
        } else {
          if (rowsL.some((r) => r.lc === e.n)) continue;
          const open = rowsL.find((r) => r.uid && !r.lc);
          if (open) open.lc = e.n; else rowsL.push({ uid: '', lc: e.n });
        }
      }
      rowsL.forEach((r) => addPair(r.uid, r.lc, false));
    }
  }

  // ---------- Fallback: nothing is labelled -> decide by the digit rules (see lcShape / splitPair) ----------
  // An LC starts with 1 (second digit 1-5); a UID starts with 2-9, or rarely with 1 (then the second digit is NOT 1-5).
  // Numbers starting with 0 are neither (phone / reference numbers) and are ignored.
  let guessed = false;
  if (!isDoc && uidCount.size === 0 && lcCount.size === 0 && mobiles.size === 0 && otps.size === 0) {
    let sure = true; // every number was decided without doubt
    // Read ALL the numbers in the order they appear (over every line) and build the rows like this:
    //  * a line holding a UID and an LC together = one row
    //  * the same UID shown again (2, 3 or more times) = still the same employee
    //  * an LC belongs to the FIRST UID found that does not have an LC yet (even when it is on a later line)
    //  * an LC that comes before any UID waits for the first UID that follows
    const events = [];
    const lineNums = textNoMobile.split('\n').map((ln) => ln.match(/(?<![\dA-Za-z])[1-9]\d{7,9}(?![\dA-Za-z])/g) || []);
    // a table whose header row is not in the picture: a column of mobiles written without the leading 0 ("MOB #") ends most rows - never a UID
    const multiL = lineNums.filter((n) => n.length >= 2);
    const mobCol = multiL.length >= 2 && multiL.filter((n) => mobileNoZero(n[n.length - 1])).length >= Math.max(2, Math.ceil(0.6 * multiL.length));
    for (const nums0 of lineNums) {
      let nums = nums0;
      if (mobCol && nums.length >= 2 && mobileNoZero(nums[nums.length - 1])) nums = nums.slice(0, -1);
      else if (nums.length >= 3) { const keep = nums.filter((n) => !mobileNoZero(n)); if (keep.length >= 2) nums = keep; } // 3 numbers on a line: the mobile-shaped one is not a UID / LC
      if (nums.length === 2 && !lcShape(nums[0]) && !lcShape(nums[1])) {
        // neither number has the LC shape: if exactly ONE of them becomes a typical LC (config.js LC_PREFIXES) after fixing its first digit, it is the LC with a misread digit
        const fx = nums.map((n) => { const t = fixLcDigit(n); return t && lcLike(t) ? t : null; });
        if (fx[0] && !fx[1]) { nums = [fx[0], nums[1]]; sure = false; } else if (fx[1] && !fx[0]) { nums = [nums[0], fx[1]]; sure = false; }
      }
      if (nums.length === 2) {
        const r = splitPair(nums[0], nums[1]);
        if (r.uids) r.uids.forEach((u) => events.push({ t: 'u', n: u }));
        else { events.push({ t: 'row', uid: r.uid, lc: r.lc, flag: !r.sure }); if (!r.sure) sure = false; }
      } else for (const n of nums) events.push({ t: lcShape(n) ? 'l' : 'u', n });
    }
    const rowsF = [];
    for (const e of events) {
      if (e.t === 'row') {
        const same = rowsF.find((r) => r.uid === e.uid);
        if (same) { if (!same.lc) same.lc = e.lc; if (e.flag) same.flag = true; continue; }
        const lcTaken = rowsF.find((r) => r.lc === e.lc);
        if (lcTaken) continue;
        rowsF.push({ uid: e.uid, lc: e.lc, flag: e.flag });
      } else if (e.t === 'u') {
        if (rowsF.some((r) => r.uid === e.n)) continue;
        const wait = rowsF.find((r) => !r.uid && r.lc);
        if (wait) wait.uid = e.n; else rowsF.push({ uid: e.n, lc: '' });
      } else {
        if (rowsF.some((r) => r.lc === e.n)) continue;
        const open = rowsF.find((r) => r.uid && !r.lc);
        if (open) open.lc = e.n; else rowsF.push({ uid: '', lc: e.n });
      }
    }
    for (const r of rowsF) { if (r.uid) bump(uidCount, r.uid); if (r.lc) bump(lcCount, r.lc); addPair(r.uid, r.lc, r.flag); }
    if (uidCount.size || lcCount.size) { guessed = true; confidence = sure ? 'Medium' : 'Low'; }
  }

  // ---------- Any other standalone 6-digit number is an OTP (a UID / LC never has 6 digits) ----------
  // Not in visas / establishment papers (their 6-digit numbers are something else) nor in sheets. A 6-digit group glued to a SHORT digit group
  // ("+92 300 123456") is part of a longer phone number, not an OTP; next to a full UID / LC (7+ digits) it is still an OTP.
  if (!isDoc && !listHint && !(opts && opts.bareOtp === false)) {
    const bare = /(?<![\dA-Za-z])(?<!(?<!\d)\d{1,5}[ .,:\/-])\d{6}(?![\dA-Za-z])(?![ .,:\/-]\d{1,5}(?!\d))/g;
    let bm;
    while ((bm = bare.exec(textNoMobile))) otps.add(bm[0]);
  }

  // A visa shows ONE UID: if several different reads appear, keep the one seen most often
  let uids = [...uidCount.keys()];
  let otherUids = [];       // visa: other UID-looking numbers that were NOT kept (a second application in the same picture / page, or a misread digit)
  let uidAmbiguous = false; // visa: the reads disagree (tie) - the kept UID is a best guess
  if (isVisa && uids.length > 1) {
    const rankedU = [...uidCount.entries()].sort((a, b) => b[1] - a[1]);
    uids = [rankedU[0][0]];
    otherUids = rankedU.slice(1).map((x) => x[0]);
    uidAmbiguous = rankedU[1][1] === rankedU[0][1];
  }
  // A visa photo where the "U.I.D No" label is cut off / garbled but the number itself was read ("No : 242333073"): the page holds only ONE
  // clean 7-9 digit number that is not a permit number, barcode, phone, Per No or part of a passport - that is the UID (flagged Medium).
  let uidNoLabel = false;
  if (isVisa && uids.length === 0) {
    const longRuns = textNoMobile.match(/(?<!\d)\d{12,}(?!\d)/g) || [];
    const found = new Map();
    textNoMobile.split('\n').forEach((ln, li) => {
      if (/[\u0600-\u06FF]/.test(ln) || /\b(?:tel|telephone|fax|mob|mobile|phone|p\.?o\.?[ ]?box|per[ ]?no|licen[sc]e|file[ ]?no)\b/i.test(ln)) return;
      const re = /(?<![\dA-Za-z\/])[1-9]\d{6,8}(?![\dA-Za-z\/])/g;
      let mm;
      while ((mm = re.exec(ln))) { if (longRuns.some((r) => r.includes(mm[0]))) continue; const e = found.get(mm[0]) || { n: 0, li }; e.n++; found.set(mm[0], e); }
    });
    const ranked = [...found.entries()].sort((a, b) => b[1].n - a[1].n || a[1].li - b[1].li);
    const ham = (a, b) => (a.length === b.length ? [...a].filter((c, i) => c !== b[i]).length : 99);
    const tied = ranked.filter((x) => x[1].n === ranked[0][1].n);
    if (ranked.length === 1 || (ranked.length > 1 && ranked[0][1].n > ranked[1][1].n)) {
      uids = [ranked[0][0]]; bump(uidCount, ranked[0][0]); uidNoLabel = true;
      if (confidence === 'High') confidence = 'Medium';
    } else if (tied.length > 1 && tied.every((x) => ham(x[0], tied[0][0]) <= 2)) { // same number read two ways: best guess, flagged
      uids = [tied[0][0]]; bump(uidCount, tied[0][0]); uidNoLabel = true; uidAmbiguous = true;
      otherUids = tied.slice(1).map((x) => x[0]);
      confidence = 'Low';
    }
  }
  let lcs = [...lcCount.keys()];

  // ---------- Establishment paper: LC (Card Number) and Name only, never a UID ----------
  let docName = isVisa ? 'Entry Permit (e-Visa)' : isContract ? 'Employment Contract (Work Permit)' : '';
  let estab = null;
  if (isEstab) {
    const formLine = (k) => { const l = lines.find((x) => x.startsWith('FORM ' + k + ':')); return l ? l.slice(('FORM ' + k + ':').length).trim() : ''; };
    const fromText = estabFromText(lines);
    const fLC = (formLine('LC').match(/(?<![\dA-Za-z])\d{7,10}(?![\dA-Za-z])/) || [''])[0];
    const fName = formLine('NAME');
    const lc = fLC || fromText.lc;
    const name = fName || fromText.name;
    estab = { lcSource: fLC ? 'form' : fromText.lc ? 'text' : '', nameSource: fName ? 'form' : fromText.name ? 'text' : '', check: !!formLine('CHECK'), name };
    uids = [];
    lcs = lc ? [lc] : [];
    pairs.length = 0;
    const title = estabTitle(text);
    docName = 'Establishment Information' + (title ? ' - ' + title : '');
    confidence = lc && name && estab.lcSource === 'form' && !estab.check ? 'High' : 'Medium';
  }

  // ---------- Visa details ----------
  // PASSPORT. Every READING (pass) of the picture votes ONCE for each distinct passport it shows: a visa prints the passport twice and both prints of
  // one reading usually share the same slip (8 read as B in both), so they must not count as two votes. A candidate that already has a clean passport
  // shape counts fully; one that needed a repair (look-alike letters turned into digits) counts half. The other candidates are kept (passportAlts):
  // the MOHRE lookup tries them when the first one finds nothing.
  const trueDigits = (t) => (String(t).match(/\d/g) || []).length;
  const scanPassports = (tn) => { // raw passport-shaped words of ONE reading
    const out = [];
    let q = new RegExp('passport[ ]*(?:no\\.?|number|#)?[^A-Za-z0-9\\n]{0,15}' + PASSPORT_TOKEN, 'gi');
    while ((m = q.exec(tn))) out.push(m[1]);
    q = new RegExp(PASSPORT_TOKEN + '[^\\n]{0,25}(?:' + PASSPORT_AR + ')', 'gi');
    while ((m = q.exec(tn))) out.push(m[1]);
    q = new RegExp('(?:' + PASSPORT_AR + ')[^A-Za-z0-9\\n]{0,15}' + PASSPORT_TOKEN, 'gi');
    while ((m = q.exec(tn))) out.push(m[1]);
    // the label and its value on DIFFERENT lines ("Passport No" / "AW445460"): letters first, one OCR look-alike inside is repaired
    q = new RegExp('(?:passp[o0]rt|pass[ ]?port)[ ]*(?:n[o0]\\.?|n[uo]m[bh]er|num\\.?|#)?[ ]*[:.\\-]?(?:[^A-Za-z0-9\\n]{0,30}\\n){1,2}[^A-Za-z0-9\\n]{0,30}([A-Z]{1,2}[0-9OIlSBZDQG]{6,8}[A-Z]?)(?![A-Za-z0-9])', 'gi');
    while ((m = q.exec(tn))) if (trueDigits(m[1]) >= 4) out.push(m[1]);
    // passport-shaped words anywhere (the visa prints it again on the Arabic side); one look-alike letter inside the digits is an OCR slip
    if (isVisa || isContract) {
      q = /(?<![A-Za-z0-9])([A-Z]{1,2}[0-9OISBZDQG]{6,8}[A-Z]?)(?![A-Za-z0-9])/g;
      while ((m = q.exec(tn))) if (trueDigits(m[1]) >= 5) out.push(m[1]);
    }
    return out;
  };
  const STRICT_PP = (t) => /^[A-Z]\d{7}[A-Z]?$/.test(t) || /^[A-Z]{2}\d{6,7}$/.test(t);
  const readings = String(raw || '').split('\f').map((c) => { let ls = clean(c).split('\n').map((l) => fixLine(l.trim())).filter(Boolean); if (isContract) ls = contractLines(ls); return ls.join('\n').replace(new RegExp(MOBILE_RE.source, 'g'), ' '); });
  const votes = new Map();
  for (const rd of readings) {
    const seen = new Map();
    for (const w of scanPassports(rd)) {
      const t = w.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const strict = STRICT_PP(t);
      const p = strict ? t : normPassport(t);
      if (p.length < 7 || !/\d/.test(p)) continue;
      // read as a clean passport = 1; a look-alike repair that gives a clean passport = 0.4; any other shape (some countries) = 0.2
      seen.set(p, Math.max(seen.get(p) || 0, strict ? 1 : STRICT_PP(p) ? 0.4 : 0.2));
    }
    for (const [p, w] of seen) votes.set(p, (votes.get(p) || 0) + w);
  }
  // a tie is decided by the usual shape: 1 letter + 7 digits (U8765080), then 2 letters + 6-7 digits (AR544233)
  const ppPrior = (p) => (/^[A-Z]\d{7}$/.test(p) ? 0.3 : /^[A-Z]{2}\d{6,7}$/.test(p) ? 0.2 : /^[A-Z]\d{7}[A-Z]$/.test(p) ? 0.1 : 0);
  // A contract: the passport printed in the EMPLOYER's block (the lines right after "Represented by") is never the worker's. If the text order of a PDF puts the
  // employer's lines among the worker's, this keeps it out (the position reading of reader.js is the real answer; this is the safety net when it found nothing).
  const employerPP = new Set();
  if (isContract) {
    const ri = lines.findIndex((l) => /represented[ ]*by/i.test(l));
    if (ri >= 0) for (const w of scanPassports(lines.slice(ri, ri + 4).join('\n'))) { const t = w.toUpperCase().replace(/[^A-Z0-9]/g, ''); employerPP.add(STRICT_PP(t) ? t : normPassport(t)); }
  }
  const rankedPP = [...votes.entries()].filter(([p]) => !employerPP.has(p)).map(([p, v]) => [p, v + ppPrior(p)]).sort((a, b) => b[1] - a[1]);
  let passport = rankedPP.length ? rankedPP[0][0] : '';
  let passportAlts = rankedPP.slice(1).map((x) => x[0]).filter((p) => STRICT_PP(p)).slice(0, 2); // other clean candidates (junk is dropped)
  const mz = passportFromMrz(text); // a passport copy with its machine-readable lines: the check digits make it the most reliable reading
  if (mz.passport) passport = mz.passport;

  let nationality = '';
  const natText = isContract ? wNoMobile : textNoMobile; // (a contract: the worker's block only)
  const nm = natText.match(/(?:nationality|(?<![A-Za-z])(?:ationality|tionality|ionality|onality|nality|ality))[^A-Za-z\n]{0,15}([A-Za-z]{3,}(?: [A-Za-z]{3,})?)/i); // also a label cut off at the edge of the photo
  if (nm) {
    const words = nm[1].split(' ');
    const stop = /^(place|date|passport|full|birth|profession)$/i;
    nationality = words[0];
    if (words[1] && /^[A-Z]+$/.test(words[0]) && /^[A-Z]+$/.test(words[1]) && !stop.test(words[1])) nationality += ' ' + words[1];
    if (stop.test(nationality)) nationality = '';
  }

  if (isContract && nationality && !(/^[A-Z][A-Z ]{2,}$/.test(nationality) || KNOWN_NAT.includes(nationality.toUpperCase()))) nationality = ''; // OCR noise after the label ("aan"): a country is printed in capitals; then the lines / the Arabic half are asked
  if (!nationality && (isVisa || isContract)) { // no label at all: the one known country that stands on a line of its own (never place of birth / issue / address / name lines)
    const hits = new Set();
    const skipLine = isContract ? /address|profession|employer|name|qualification|telephone|e-?mail/i : /birth|place|issue|address|profession|employer|name|authority|citizenship|emirates|U\.?A\.?E/i; // (on the contract the nationality shares its line with "Date of Birth")
    for (const ln of (isContract ? wLines : lines)) {
      if (skipLine.test(ln)) continue;
      for (const c of KNOWN_NAT) if (new RegExp('(?:^|[^A-Za-z])' + c + '(?![A-Za-z])').test(ln.toUpperCase())) hits.add(c);
    }
    const list = [...hits].filter((c) => ![...hits].some((o) => o !== c && o.includes(c)));
    if (list.length === 1) nationality = list[0];
  }
  if (isContract && /^(?:UNITED ARAB )?EMIRATES$|^UAE$|^EMIRATI$/i.test(nationality.trim())) nationality = ''; // a worker recruited on this form is never a UAE national: that is the EMPLOYER's nationality (its lines got mixed in); the position reading / the Arabic half give the worker's
  if (isContract && nationality.toUpperCase() === 'OGANDA') nationality = 'UGANDA'; // the contract prints Uganda as "OGANDA" (Arabic اغندا): the GDRFA / MOHRE country lists say UGANDA
  if (!nationality && isContract) nationality = arabicNationality(wText); // the English word was not read: the Arabic half of the same block says it too

  let dob = readDob(isContract ? wNoMobile : textNoMobile, isDoc); // (a contract: the worker's block holds ONE date, the birth date)
  if (mz.dob) dob = mz.dob;

  // EMPLOYMENT CONTRACT read BY POSITION (reader.js -> readContract, form.js -> contractFields): the worker's Nationality / Date of Birth / Passport Number
  // are read from their own cells (English half + the same values in the Arabic half + a close-up re-reading of each cell). When that reading
  // found a value it is used instead of the one guessed from the flat text, which can mix up the two halves of the page and slips on single digits.
  let contractCheck = false, formName = '';
  if (isContract) {
    const fl = (k) => { const l = lines.find((x) => x.startsWith('FORM ' + k + ':')); return l ? l.slice(('FORM ' + k + ':').length).trim() : ''; };
    const fp = fl('PASSPORT').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const fd = fl('DOB');
    const fnat = fl('NAT').toUpperCase().replace(/[^A-Z ]/g, '').trim();
    if (fp.length >= 6 && /\d{4}/.test(fp)) {
      if (passport && passport !== fp) passportAlts = [passport].concat(passportAlts.filter((p) => p !== passport && p !== fp)).slice(0, 2); // the text guess is kept as a second try for the MOHRE lookup
      passport = fp;
    }
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(fd)) dob = fd;
    if (fnat.length >= 3) nationality = fnat === 'OGANDA' ? 'UGANDA' : fnat;
    if (passport && nationality) passport = fixByShape(passport, nationality); // A0 read as AD / AN / AQ ... : the country's own passport shape puts it right
    contractCheck = !!fl('CHECK');
    formName = fl('NAME').toUpperCase().replace(/[^A-Z .'-]/g, '').replace(/\s+/g, ' ').trim(); // the worker's name read by position (PDF text layer)
    // A passport that fits NONE of its country's usual shapes and that was not confirmed (or was only guessed from the flat text) is left EMPTY, not saved as a
    // wrong number: the listener starts the MOHRE / GDRFA lookups the moment passport + nationality + DOB are all there, and a wrong passport would waste them
    // (GDRFA even needs a person to tick its security check) and block a later retry. Empty = "passport not read": the row is marked for review.
    // reader.js writes FORM PPUNUSUAL when the SAME passport was seen by 2+ independent sightings (English cell + the Arabic half, close-ups) although its shape is not
    // a usual one of the country: it is real (a rare passport type), so it is kept and only marked for a human to look at
    const ppUnusual = !!fl('PPUNUSUAL') && fp && passport === fp;
    if (ppUnusual) contractCheck = true;
    if (!ppUnusual && passport && nationality && passportFits(passport, nationality) === false && (!fp || /passport/i.test(fl('CHECK')))) {
      passport = '';
      contractCheck = true;
      if (confidence === 'High') confidence = 'Medium';
    }
    if (contractCheck && confidence === 'High') confidence = 'Medium'; // a cell was read only once / the readings disagree: a person looks
  }

  // Gender (Male / Female): the passport's machine-readable line first, else a "Gender" / "Sex" label (English or Arabic). Used for the GDRFA UID lookup.
  let gender = mz.sex === 'M' ? 'Male' : mz.sex === 'F' ? 'Female' : '';
  if (!gender) {
    const gm = textNoMobile.match(/\b(?:gender|sex)\b[^A-Za-z\n]{0,15}(female|male|m|f)\b/i);
    if (gm) gender = /^f/i.test(gm[1]) ? 'Female' : 'Male';
    else { const ga = textNoMobile.match(/الجنس[^\u0600-\u06FFA-Za-z\n]{0,15}(ذكر|أنثى|انثى)/); if (ga) gender = ga[1] === 'ذكر' ? 'Male' : 'Female'; }
  }

  const fn = textNoMobile.match(/full ?name[^A-Za-z\n]{0,10}([^\n]+)/i);
  const fullName = isEstab ? estab.name : isContract ? (plausibleName(formName) || contractName(wLines)) : (fn ? upperRun(fn[1]) : '');

  const company = isEstab ? '' : findCompany(textNoMobile);

  // A contract that gave nothing / little must never be reported as "High": the row would look finished although it is empty (seen with a low-quality photo)
  if (isContract) {
    const missing = [!passport, !dob, !nationality, !fullName].filter(Boolean).length;
    if (missing >= 2) confidence = 'Low';
    else if (missing === 1 && confidence === 'High') confidence = 'Medium';
  }

  // UID/LC normally have 7-9 digits: anything else is flagged for a human to check
  if (isVisa && (otherUids.length || uidAmbiguous) && confidence === 'High') confidence = 'Medium';
  const oddLength = [...uids, ...lcs].some((n) => !/^\d{7,10}$/.test(n));
  const flaggedRows = pairs.filter((p) => p.flag).length;
  // In a sheet, doubtful rows are flagged one by one (p.flag); the sheet as a whole is only "Medium" when rows were dropped.
  if (pairs.length ? partialRows : (partialRows || oddLength)) { if (confidence === 'High') confidence = 'Medium'; }

  return {
    uids,
    lcs,
    pairs,
    mobiles: [...mobiles],
    otps: [...otps],
    passport: isEstab ? '' : passport,
    nationality: isEstab ? '' : nationality,
    dob: isEstab ? '' : dob,
    gender: isEstab ? '' : gender,
    fullName,
    company: isEstab ? '' : company,
    confidence,
    isVisa,
    isEstab,
    isContract,
    docName,
    estab,
    guessed,
    passportAlts: isEstab ? [] : (mz.passport ? [] : passportAlts),
    uidNoLabel,
    otherUids,
    uidAmbiguous,
    listHint,
    sheetBoth,
    orphans,
    partialRows,
    flaggedRows,
    oddLength,
    otpHint,
  };
}

// The best header line of a sheet (the one naming most columns: UID / LC), or '' - used to repair a header OCR half-missed
function labelCount(line) {
  let n = 0;
  if (new RegExp(UID_LABEL, 'i').test(line)) n++;
  if (new RegExp(LC_LABEL, 'i').test(line) || new RegExp('\\b' + LC_SLIP + '\\b', 'i').test(line)) n++;
  return n;
}
function headerLine(text) {
  let best = '';
  let bestN = 0;
  for (const raw of clean(text).split('\n')) {
    const ln = raw.trim();
    if (!ln || /\d{6}/.test(ln) || ln.split(' ').length > 12) continue;
    const n = labelCount(ln);
    if (n > bestN) { best = ln; bestN = n; }
  }
  return best;
}

// If OCR of the columns lost one header word (e.g. "UID"), take the header from the whole-picture read instead
function repairHeader(grid, baseText) {
  const lines = grid.split('\n');
  const idx = lines.findIndex((l) => !/\d{6}/.test(l) && labelCount(clean(l)) > 0);
  const bh = headerLine(baseText);
  if (bh && (idx < 0 || labelCount(bh) > labelCount(clean(lines[idx])))) {
    if (idx >= 0) lines[idx] = bh; else lines.unshift(bh);
  }
  return lines.join('\n');
}

// Which column does this header text name?  'UID' | 'LC' | 'BOTH' (merged cell) | ''
function labelOf(text) {
  const t = clean(text).trim();
  const u = new RegExp(UID_LABEL, 'i').test(t);
  const l = new RegExp(LC_LABEL, 'i').test(t) || new RegExp('^' + LC_SLIP + '$', 'i').test(t);
  if (u && l) return 'BOTH';
  return u ? 'UID' : l ? 'LC' : '';
}

// Which comes first in the sheet's header line?  'UID_FIRST' | 'LC_FIRST' | ''
function headerOrder(text) {
  const h = headerLine(text);
  if (!h) return '';
  const u = h.search(new RegExp(UID_LABEL, 'i'));
  let l = h.search(new RegExp(LC_LABEL, 'i'));
  if (l < 0) l = h.search(new RegExp('\\b' + LC_SLIP + '\\b', 'i'));
  if (u >= 0 && l >= 0) return u < l ? 'UID_FIRST' : 'LC_FIRST';
  return '';
}

// the text with its UAE mobile numbers blanked (so a reply holding "0501234567  153640732" can still be searched for UID / LC numbers)
const withoutMobiles = (raw) => clean(raw).replace(new RegExp(MOBILE_RE.source, 'g'), ' ');

module.exports = { plausibleName, passportFits, fixByShape, normPassport, dateCandidates, KNOWN_NAT, arabicNationality, mobileNoZero, mobileLike, fixLcDigit, withoutMobiles, numTokSlip, extractFields, numTok, cellNum, lcLike, lcShape, splitPair, nameTokens, trimInitials, headerLine, labelCount, repairHeader, labelOf, headerOrder, NONE, CHECK, findCompany };