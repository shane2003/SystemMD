// handwriting.js - reads HANDWRITTEN UID / LC numbers on a photo of a document (the kind of photo where someone wrote
//     UID - 221394170
//     LC  - 119791296
// by hand on the top of a contract / visa page).
//
// WHY: the normal OCR (Tesseract, reader.js) is made for PRINTED text. On handwriting it reads wrong digits
// (65396249 came back as 65206249 / 6524249 / 16520249) - and a wrong UID that looks real is worse than no UID.
// So the handwriting is read by a vision model instead (the Anthropic API). Printed text is still read by reader.js as before.
//
// IT IS OFF BY DEFAULT. Switching it on SENDS THE PHOTO (the whole picture, e.g. a contract with the worker's photo and passport number)
// to Anthropic's servers. Decide that for yourself. To switch it on, in config.js:
//     HANDWRITING_AI: true,
//     ANTHROPIC_API_KEY: 'sk-ant-...',        // or set the environment variable ANTHROPIC_API_KEY (better: the key is not in a file)
//
// WHEN IT IS ASKED: only for a PHOTO where the normal reading did NOT find a clean UID + LC pair (a complete visa / establishment paper /
// sheet is never sent), at most HANDWRITING_MAX_PER_DAY times a day. The same photo is never sent twice (reader cache in wa-listener.js).
// If the AI fails or finds nothing, the photo goes on exactly as before (and, with MANUAL_CARDS, becomes a card you fill by hand).
//
//   const hw = require('./handwriting');
//   text = await hw.augment(imageBuffer, ocrText, extractFields)   -> ocrText, with "UID: ..." / "LC: ..." lines added when handwriting was read
//   hw.read(imageBuffer)                                           -> { uid, lc, unsure, raw }   (never throws)
//   hw.parse(answerText)                                           -> { uid, lc, unsure }        (pure, tested on its own)

let cfg = {};
try { cfg = require('./config'); } catch (e) { /* no config */ }
let sharp = null;
try { sharp = require('sharp'); } catch (e) { /* the picture is sent as it is */ }

const MARK = '[handwriting-ai]'; // a line added to the text: wa-listener.js turns it into a "please check" note
const apiKey = () => String(cfg.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || '').trim();
const enabled = () => cfg.HANDWRITING_AI === true && !!apiKey();
const URL = () => cfg.HANDWRITING_API_URL || 'https://api.anthropic.com/v1/messages';
const MODEL = () => cfg.HANDWRITING_MODEL || 'claude-sonnet-5-5';
const TIMEOUT_MS = () => (cfg.HANDWRITING_TIMEOUT_SECONDS > 0 ? cfg.HANDWRITING_TIMEOUT_SECONDS : 60) * 1000;
const MAX_PER_DAY = () => (cfg.HANDWRITING_MAX_PER_DAY >= 0 ? cfg.HANDWRITING_MAX_PER_DAY : 300);

const PROMPT = [
  'This is a phone photo of a UAE government / labour document (employment contract, visa page, work permit ...).',
  'The photo may be turned sideways or upside down.',
  'Somebody has written two numbers on it BY HAND (pen), labelled "UID" and "LC" (the labels may be written U.I.D, UID:, UID-, UID_, LC:, LC-, L.C ...).',
  '',
  'Read ONLY those handwritten numbers, digit by digit. Do NOT use any printed number (passport numbers, dates, file numbers, phone numbers, printed UID / card numbers).',
  'A UID has 7 to 9 digits. An LC has 9 or 10 digits (7 at the very least).',
  'Do not guess: if a number is not there, or you cannot tell a digit, say so with null / "unsure".',
  '',
  'Answer with ONE line of JSON and nothing else:',
  '{"uid": "<digits or null>", "lc": "<digits or null>", "unsure": <true if ANY digit of either number is unclear, else false>}',
].join('\n');

// the answer text -> { uid, lc, unsure }. Wrong lengths are dropped (never "fixed"); the same number twice is not trusted.
function parse(answer) {
  const out = { uid: '', lc: '', unsure: false };
  const s = String(answer || '');
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return out;
  let j;
  try { j = JSON.parse(m[0]); } catch (e) { return out; }
  const digits = (v) => (v == null ? '' : String(v).replace(/\D/g, ''));
  const uid = digits(j.uid), lc = digits(j.lc);
  if (/^\d{7,9}$/.test(uid)) out.uid = uid;
  if (/^\d{7,10}$/.test(lc)) out.lc = lc;
  if (out.uid && out.uid === out.lc) { out.uid = ''; out.lc = ''; }
  out.unsure = j.unsure === true || (!!j.uid && !out.uid) || (!!j.lc && !out.lc);
  return out;
}

// a day counter, so a flood of photos can not run up a bill
const day = { d: '', n: 0 };
function allowed() {
  const d = new Date().toISOString().slice(0, 10);
  if (day.d !== d) { day.d = d; day.n = 0; }
  if (day.n >= MAX_PER_DAY()) return false;
  day.n++;
  return true;
}

async function prepareImage(buffer) {
  if (sharp) {
    try {
      const data = await sharp(buffer).rotate().resize({ width: 1568, height: 1568, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer();
      return { data, type: 'image/jpeg' };
    } catch (e) { /* send the original */ }
  }
  const b = buffer;
  const type = b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0x52 && b[1] === 0x49 ? 'image/webp' : 'image/jpeg';
  return { data: b, type };
}

async function read(buffer) {
  const none = { uid: '', lc: '', unsure: false, raw: '' };
  if (!enabled()) return none;
  if (typeof fetch !== 'function') { console.log('   handwriting reader: needs Node.js 18 or newer (fetch is missing)'); return none; }
  if (!allowed()) { console.log('   handwriting reader: the daily limit (HANDWRITING_MAX_PER_DAY = ' + MAX_PER_DAY() + ') is reached - not asked'); return none; }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS());
  try {
    const img = await prepareImage(buffer);
    const res = await fetch(URL(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey(), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODEL(), max_tokens: 200, temperature: 0,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: img.type, data: Buffer.from(img.data).toString('base64') } },
          { type: 'text', text: PROMPT },
        ] }],
      }),
      signal: ctl.signal,
    });
    const body = await res.text();
    if (!res.ok) {
      let why = body.slice(0, 160);
      try { const j = JSON.parse(body); if (j && j.error && j.error.message) why = j.error.message; } catch (e) { /* plain text */ }
      console.log('   handwriting reader: the API answered HTTP ' + res.status + ' (' + why + ')' + (res.status === 401 ? ' - check ANTHROPIC_API_KEY' : ''));
      return none;
    }
    let text = '';
    try { text = (JSON.parse(body).content || []).filter((c) => c && c.type === 'text').map((c) => c.text).join('\n'); } catch (e) { /* unreadable answer */ }
    return Object.assign(parse(text), { raw: text });
  } catch (e) {
    console.log('   handwriting reader: ' + (e && e.name === 'AbortError' ? 'no answer within ' + Math.round(TIMEOUT_MS() / 1000) + ' s' : (e && e.message) || e));
    return none;
  } finally { clearTimeout(timer); }
}

// Does the normal reading still need help? (a clean UID + LC pair, a complete visa, an establishment paper or a table does not)
function needsLook(f) {
  if (!f) return true;
  if (f.isEstab) return false;
  if (f.isVisa && f.uids && f.uids.length) return false;
  if (f.pairs && f.pairs.length && !f.guessed) return false;
  if (f.uids && f.uids.length && f.lcs && f.lcs.length && !f.guessed) return false;
  return true;
}

async function augment(buffer, text, extractFields) {
  if (!enabled()) return text;
  let f0;
  try { f0 = extractFields(text); } catch (e) { return text; }
  if (!needsLook(f0)) return text;
  console.log('   no clean UID / LC pair in the printed text: asking the handwriting reader ...');
  const r = await read(buffer);
  if (!r.uid && !r.lc) { console.log('   handwriting reader: no handwritten UID / LC found'); return text; }
  console.log('   handwriting reader: ' + [r.uid && 'UID ' + r.uid, r.lc && 'LC ' + r.lc].filter(Boolean).join('  ') + (r.unsure ? '  (some digits unsure)' : ''));

  const lines = [r.uid && 'UID: ' + r.uid, r.lc && 'LC: ' + r.lc].filter(Boolean).join('\n');
  const tail = MARK + (r.unsure ? ' unsure' : '');
  // the OCR of a handwriting photo is full of junk numbers (and the OTP scan may have turned pieces of them into "OTP: ..." lines):
  // the handwritten numbers must be the only UID / LC. Try with the printed text (passport / date of birth ...) first, then without long number runs.
  const attempts = [
    text.replace(/^[ \t]*OTP[ \t]*:.*$/gim, ' '),
    text.replace(/^[ \t]*OTP[ \t]*:.*$/gim, ' ').replace(/(?<![A-Za-z0-9])\d{6,}(?![A-Za-z0-9])/g, ' '),
  ];
  for (const t of attempts) {
    const combined = lines + '\n' + t + '\n' + tail;
    let f;
    try { f = extractFields(combined); } catch (e) { continue; }
    const uidOk = !r.uid || (f.uids.length === 1 && f.uids[0] === r.uid);
    const lcOk = !r.lc || (f.lcs.length === 1 && f.lcs[0] === r.lc);
    if (uidOk && lcOk && !f.guessed && !f.otps.length) return combined;
  }
  return lines + '\n' + tail; // the printed text confuses the reading: only the handwritten numbers are used
}

module.exports = { augment, read, parse, needsLook, enabled, MARK };
