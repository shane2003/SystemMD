// unlabelled.js - picks the UNLABELLED number of a reply to a "UID required" / "LC required" line (Waiting for pair).
//
// A reply such as   153640732     or     "here it is 153640732, mobile 0501234567"     has no "UID" / "LC" label.
// The row it answers is WAITING for one of them, so the number is simply taken as that one - as long as it is a real
// candidate. These are NOT candidates:
//   * OTPs            a 4-8 digit code written after an OTP word ("OTP 1234567", "verification code 482913"); 6 digits or less is never a UID / LC anyway
//   * mobile numbers  UAE numbers (05x / +971 / 00971 / 971), any number written with + or 00 (+94 77 123 4567, +91 98765 43210),
//                     a number after a word like mobile / phone / tel / whatsapp / contact, and a 10-digit number that does not start
//                     with an LC digit (an LC starts with 1: India / Pakistan mobiles start with 3 or 6-9). Numbers with a leading 0 are never taken.
//   * a bare 9-digit number that looks like a UAE mobile without its 0 (5[02-8]xxxxxxx) is only a LAST choice: it can also be a real UID,
//     so it is used when nothing else is in the reply.
//
//   pick(raw, { slot: 'uid' | 'lc' | '', avoid: '<number of the row that must not be taken again>' })
//     -> { numbers: [best first], skipped: [{ n, why }] }

const { withoutMobiles } = require('./extract');

let cfg = {};
try { cfg = require('./config'); } catch (e) { /* no config */ }
const LC_FIRST = String(cfg.LC_FIRST_DIGITS || '1').replace(/\D/g, '') || '1';

const num = (v) => String(v || '').trim().replace(/^0+(?=\d)/, '');

// OTP word, then a 4-8 digit code (the number may be on the next line)
const OTP_AFTER = /(?:\b[O0]\.?T\.?P\b|one[ -]?time[ -]?(?:password|pin|code)?|verification[ -]?code|security[ -]?code|auth(?:entication)?[ -]?code|رمز[ ]*التحقق|كلمة[ ]*المرور[ ]*لمرة[ ]*واحدة|رمز)[^\d\n]{0,40}\n?[^\d\n]{0,15}(\d(?:[ -]?\d){3,7})(?!\d)/gi;

const PHONE_WORD = /\b(?:mob(?:ile)?|phone|ph|tel(?:ephone)?|cell|whats[ ]?app|contact|call)\b\.?[ ]*(?:no\.?|number|num|#)?[ ]*[:=-]?[ ]*/gi;

// from position i, take number groups separated by ONE space / hyphen while the digits stay <= 13
// ("+94 77 123 4567 153640732" -> the phone is "94 77 123 4567", the 9 digits after it are a separate number)
function phoneEnd(t, i) {
  let digits = 0, end = i;
  const re = /\(?\d+\)?/y;
  let pos = i;
  for (;;) {
    re.lastIndex = pos;
    const m = re.exec(t);
    if (!m) break;
    const d = m[0].replace(/\D/g, '').length;
    if (digits + d > 13) break;
    digits += d;
    end = pos + m[0].length;
    if ((t[end] === ' ' || t[end] === '-') && /[\d(]/.test(t[end + 1] || '')) pos = end + 1; else break;
  }
  return { end, digits };
}

function blankPhones(t, skipped) {
  // 1) written with + or 00
  t = t.replace(/(?:\+|(?<![\d])00)[ ]?(?=[\d(])/g, (m, off) => '\u0000' + m); // mark the starts
  let out = '', i = 0;
  while (i < t.length) {
    if (t[i] === '\u0000') {
      const m = /^\u0000((?:\+|00)[ ]?)/.exec(t.slice(i));
      const { end, digits } = phoneEnd(t, i + 1 + m[1].length);
      if (digits >= 9) {
        skipped.push({ n: t.slice(i + 1, end).trim(), why: 'mobile number (written with + / 00)' });
        out += ' '; i = end; continue;
      }
      out += m[1]; i += 1 + m[1].length; continue;
    }
    out += t[i]; i++;
  }
  // 2) after a word like mobile / phone / tel
  t = out; out = ''; i = 0;
  PHONE_WORD.lastIndex = 0;
  let m;
  while ((m = PHONE_WORD.exec(t))) {
    const start = m.index + m[0].length;
    if (!/[+\d(]/.test(t[start] || '')) continue;
    const { end, digits } = phoneEnd(t, t[start] === '+' ? start + 1 : start);
    if (digits < 7) continue;
    skipped.push({ n: t.slice(start, end).trim(), why: 'written as a mobile / phone number' });
    out += t.slice(i, m.index) + ' ';
    i = end; PHONE_WORD.lastIndex = end;
  }
  return out + t.slice(i);
}

function pick(raw, opts) {
  opts = opts || {};
  const skipped = [];
  let t = withoutMobiles(raw); // UAE mobile numbers blanked
  t = blankPhones(t, skipped);
  t = t.replace(OTP_AFTER, (m, code) => { skipped.push({ n: code.replace(/\D/g, ''), why: 'OTP' }); return ' '; });

  const all = t.match(/(?<![\dA-Za-z])[1-9]\d{6,9}(?![\dA-Za-z])/g) || [];
  const strong = [], weak = [];
  for (const n of all.filter((x, k) => all.indexOf(x) === k)) {
    if (opts.avoid && num(n) === num(opts.avoid)) { skipped.push({ n, why: 'already the other number of this row' }); continue; }
    if (n.length === 10 && !LC_FIRST.includes(n[0])) { skipped.push({ n, why: 'looks like a mobile number (10 digits, LC starts with ' + LC_FIRST.split('').join(' / ') + ')' }); continue; }
    if (/^5[02-8]\d{7}$/.test(n)) { weak.push(n); continue; }
    strong.push(n);
  }
  // a UID has 7-9 digits: when the row waits for a UID, a 10-digit number goes behind the others
  if (opts.slot === 'uid') strong.sort((a, b) => (a.length === 10) - (b.length === 10));
  return { numbers: strong.concat(weak), skipped };
}

module.exports = { pick };
