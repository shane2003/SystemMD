// gdrfa.js - finds the UID (Unified Number) of a person on the GDRFA "Unified Number Inquiry" page, from
// Passport Number + Nationality + Date of Birth + Gender (used when the UID could not be read from the media file).
//
//   https://gdrfad.gov.ae/en/unified-number-inquiry-service
//
// HOW IT WORKS (semi-automatic, on purpose):
//   1. A Chrome window opens on the page and the script FILLS the form: passport, nationality, day / month / year, gender.
//   2. The page has a Google reCAPTCHA ("I'm not a robot"). That check exists to make sure a PERSON is there, so the script does NOT
//      try to pass it: it brings the window to the front, beeps, and WAITS for a person to tick the box (and pick the pictures if Google asks).
//   3. As soon as the box is ticked the script presses Submit, reads the Unified Number from the result and closes the page.
//   If a field could not be filled automatically (e.g. the gender was not on the document), the person simply fills it in the same window.
//   If nobody completes the check within GDRFA_HUMAN_WAIT_SECONDS, the lookup is given up and the row gets a note.
//
// Settings in config.js (all optional):
//   GDRFA_LOOKUP: false               -> switch this lookup off (default: on)
//   GDRFA_HUMAN_WAIT_SECONDS: 300     -> how long the script waits for a person to complete the security check
//   GDRFA_AUTO_SUBMIT: false          -> true (default) presses Submit after the check; false = the person presses Submit
//   GDRFA_RETRY_ON_NOTFOUND: true     -> default: when the site says "Not Found" to a Submit the SCRIPT pressed, the script goes "Back to form" and presses Submit again with the same details (the person ticks the box again if the page reset it)
//   GDRFA_MAX_ATTEMPTS: 2             -> how many times the script presses Submit in one lookup (default 2)
//   GDRFA_SETTLE_MS: 1500             -> pause between the person's tick and the script's Submit (default 1500)
//   GDRFA_URL: '...'                  -> another address (or the environment variable GDRFA_URL)
//   GDRFA_COUNTRY_MAP: { 'REPUBLIC OF KOREA': 'Korea, Republic of' }  -> only if a country is not found: nationality on the visa -> the name in the list
//
// When something does not work, a screenshot + the page text (+ what the page sent to the site) are saved in the "gdrfa-debug" folder next to this script.
// Submit is pressed with a REAL mouse click on the Submit button of the form (not the header "Search" button), and the log shows the form as it was at that moment.

const fs = require('fs');
const path = require('path');
const { parseDob, matchOption, bestCountry } = require('./mohre');

const URL = process.env.GDRFA_URL || 'https://gdrfad.gov.ae/en/unified-number-inquiry-service';
const DEBUG_DIR = path.join(__dirname, 'gdrfa-debug');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cfg = {};
try { cfg = require('./config'); } catch (e) { /* no config */ }

// ---- nothing may block the queue: a browser call that never answers is given up after a time limit ----
const withTimeout = (p, ms, fallback) => Promise.race([
  Promise.resolve(p).catch(() => fallback),
  new Promise((r) => { const t = setTimeout(() => r(fallback), ms); if (t.unref) t.unref(); }),
]);
let activePage = null; // the page of the lookup that is being worked on now (so a stuck one can be closed by force)
async function safeClose(page) { // page.close() that cannot hang: if the page will not close, the whole Chrome is dropped (the next lookup starts a clean one)
  let done = false;
  await Promise.race([page.close().then(() => { done = true; }, () => { done = true; }), sleep(10000)]);
  if (!done) closeBrowser();
}

// ---------------------------------------------------------------- pure helpers (tested on their own)

// "Male" / "M" / "F" / "ذكر" / "أنثى" -> 'Male' | 'Female' | ''
function normGender(g) {
  const t = String(g || '').trim();
  if (/^(?:female|f|انثى|أنثى)$/i.test(t)) return 'Female';
  if (/^(?:male|m|ذكر)$/i.test(t)) return 'Male';
  return '';
}

// The Unified Number on the result text: a 7-9 digit number that stands RIGHT AFTER its label ("Unified Number", "UID", الرقم الموحد).
// Returns { uid } or null. A number without that label is never taken (the page footer has phone numbers of 7-9 digits too).
function parseUid(text) {
  const t = String(text || '').replace(/[\u200e\u200f]/g, '');
  const label = /(?:unified\s*(?:number|no\b\.?|id)|\budb\b\s*(?:number|no\b\.?|id)?|\bu\.?\s?i\.?\s?d\b\s*(?:number|no\b\.?|is\b)?|الرقم\s*الموحد|رقم\s*موحد)[^0-9A-Za-z\u0600-\u06FF]{0,25}?(\d{7,9})(?!\d)/i;
  const m = t.match(label);
  return m ? { uid: m[1] } : null;
}

// month dropdown option for month number m (1-12): option text "3", "03", "March", "Mar"
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function optionFor(options, n, kind) {
  const up = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  for (const o of options || []) {
    const t = String(o.text || '').trim(), v = String(o.value || '').trim();
    const num = /^\d{1,4}$/.test(t) ? +t : /^\d{1,4}$/.test(v) ? +v : null;
    if (num !== null && num === n) return o;
    if (kind === 'month' && up(t).startsWith(MONTHS[n - 1])) return o;
  }
  return null;
}

// ---------------------------------------------------------------- what the page was sent (to see why a script Submit and a hand Submit can differ)

// a POST body -> { field: value } (JSON or form-encoded); anything else (multipart ...) -> {}
function parseBody(b) {
  const t = String(b || '').trim();
  const o = {};
  if (!t) return o;
  try {
    const j = JSON.parse(t);
    if (j && typeof j === 'object') {
      const walk = (v, p) => { if (v && typeof v === 'object') Object.keys(v).forEach((k) => walk(v[k], p ? p + '.' + k : k)); else if (p) o[p] = String(v); };
      walk(j, '');
      return o;
    }
  } catch (e) { /* not JSON */ }
  try { for (const [k, v] of new URLSearchParams(t)) o[k] = v; } catch (e) { /* ignore */ }
  return o;
}

// the fields that differ between two request bodies (a captcha / token value is only reported as filled / EMPTY, never printed)
function diffBodies(a, b) {
  const A = parseBody(a), B = parseBody(b), out = [];
  for (const k of new Set(Object.keys(A).concat(Object.keys(B)))) {
    if (/captcha|token/i.test(k)) { if (!!A[k] !== !!B[k]) out.push(k + ': ' + (A[k] ? 'filled' : 'EMPTY') + ' -> ' + (B[k] ? 'filled' : 'EMPTY')); continue; }
    if (A[k] !== B[k]) out.push(k + ': ' + (A[k] === undefined ? '(not sent)' : '"' + A[k] + '"') + ' -> ' + (B[k] === undefined ? '(not sent)' : '"' + B[k] + '"'));
  }
  return out;
}

// one line: what the form holds right now (and where that is not what the script filled in)
function describeForm(st, plan) {
  if (!st) return '(page not readable)';
  const parts = ['passport "' + st.passport + '"'];
  if (plan && plan.passport && st.passport.replace(/\s/g, '').toUpperCase() !== plan.passport) parts[0] += ' (the script typed "' + plan.passport + '")';
  for (const s of st.selects) {
    const p = plan && plan.selects.find((x) => x.id === s.id);
    if (!p && s.index <= 0) continue; // a dropdown the script does not use and nobody touched
    parts.push((p ? p.what.split(' ')[0] : s.id) + ' "' + s.text + '"' + (p && p.value !== s.value ? ' (the script chose "' + p.what + '")' : ''));
  }
  const g = st.radios.filter((r) => r.checked).map((r) => (plan && plan.kinds && plan.kinds[r.id]) || r.id);
  parts.push('gender ' + (g.length ? g.join('/') : 'NOT SET'));
  return parts.join(', ');
}

// ---------------------------------------------------------------- the browser
let browserP = null;
async function getBrowser() {
  if (browserP) { try { const b = await browserP; if (b.isConnected()) return b; } catch (e) { /* relaunch */ } browserP = null; }
  let puppeteer;
  try { puppeteer = require('puppeteer'); } catch (e) { throw new Error('puppeteer is not installed (it comes with whatsapp-web.js): npm install puppeteer'); }
  // a normal, VISIBLE window: a person has to complete the security check in it
  browserP = puppeteer.launch({ headless: false, defaultViewport: null, args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1100,1000'] });
  return browserP;
}
async function closeBrowser() {
  const bp = browserP; browserP = null; // (cleared first: the next lookup launches a clean Chrome even if this one is stuck)
  if (!bp) return;
  try {
    const b = await withTimeout(bp, 5000, null);
    if (!b) return;
    const proc = b.process && b.process();
    b.close().catch(() => {});
    if (proc) { const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ } }, 5000); if (t.unref) t.unref(); }
  } catch (e) { /* ignore */ }
}

async function dump(page, tag, extra) {
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const base = path.join(DEBUG_DIR, new Date().toISOString().replace(/[:.]/g, '-') + '-' + tag);
    await page.screenshot({ path: base + '.png', fullPage: true }).catch(() => {});
    fs.writeFileSync(base + '.html', await page.content());
    if (extra) fs.writeFileSync(base + '.txt', typeof extra === 'string' ? extra : JSON.stringify(extra, null, 2));
    return base;
  } catch (e) { return ''; }
}

// runs INSIDE the page: tags the controls it needs (data-gx="...") and describes them
function findFormInPage() {
  document.querySelectorAll('[data-gx]').forEach((e) => e.removeAttribute('data-gx')); // (a second look after "Back to form" tags everything afresh)
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const around = (el) => {
    let t = '';
    if (el.id) { const l = document.querySelector('label[for="' + el.id + '"]'); if (l) t += ' ' + l.innerText; }
    const w = el.closest('label'); if (w) t += ' ' + w.innerText;
    let n = el, hops = 0;
    while (n && hops < 4 && t.replace(/\s/g, '').length < 3) {
      let p = n.previousElementSibling;
      if (!p && n.parentElement) { p = n.parentElement.previousElementSibling; n = n.parentElement; } else n = p || n;
      if (p) t += ' ' + (p.innerText || '');
      hops++;
    }
    return t;
  };
  const out = { passport: null, selects: [], radios: [], submit: null, captcha: false };
  // text box for the passport number
  const inputs = [...document.querySelectorAll('input')].filter((e) => !['hidden', 'submit', 'button', 'image', 'checkbox', 'radio', 'file'].includes((e.type || '').toLowerCase()) && vis(e));
  const pass = inputs.find((e) => /passport/i.test([e.id, e.name, e.placeholder, e.getAttribute('aria-label') || '', around(e)].join(' '))) || (inputs.length === 1 ? inputs[0] : null);
  if (pass) { pass.setAttribute('data-gx', 'passport'); out.passport = { value: pass.value || '' }; }
  // dropdowns: country (many options), day, month, year
  [...document.querySelectorAll('select')].filter(vis).forEach((s, i) => {
    const opts = [...s.options].map((o) => ({ value: o.value, text: (o.text || '').trim() }));
    const first = (opts[0] && opts[0].text || '').toLowerCase();
    const meta = [s.id, s.name, s.getAttribute('aria-label') || '', first].join(' ').toLowerCase();
    let kind = '';
    if (/\bday\b/.test(first) || /\bday\b/.test(meta) && opts.length <= 33) kind = 'day';
    else if (/\bmonth\b/.test(meta) && opts.length <= 14) kind = 'month';
    else if (/\byear\b/.test(meta) && opts.length > 14) kind = 'year';
    else if (/countr|nationalit/.test(meta) || opts.length > 60) kind = 'country';
    s.setAttribute('data-gx', 'sel' + i);
    out.selects.push({ id: 'sel' + i, kind, selected: s.value, options: opts });
  });
  // gender radios
  [...document.querySelectorAll('input[type=radio]')].forEach((r, i) => {
    const lab = (around(r) + ' ' + (r.value || '')).toLowerCase();
    const kind = /\bfemale\b|انثى|أنثى/.test(lab) ? 'Female' : /\bmale\b|ذكر/.test(lab) ? 'Male' : '';
    r.setAttribute('data-gx', 'radio' + i);
    out.radios.push({ id: 'radio' + i, kind, checked: r.checked });
  });
  // submit
  const btn = [...document.querySelectorAll('button, input[type=submit], input[type=button], a.btn, a[class*="btn" i]')].filter(vis).find((b) => /submit|search|inquir|enquir|send/i.test((b.innerText || b.value || b.title || b.id || '')));
  if (btn) { btn.setAttribute('data-gx', 'submit'); out.submit = { text: (btn.innerText || btn.value || '').trim() }; }
  out.captcha = !!document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, textarea[name="g-recaptcha-response"]');
  return out;
}

// runs INSIDE the page: what is filled in now (the person may have changed things), and whether the security check was completed
function stateInPage() {
  const g = (s) => document.querySelector('[data-gx="' + s + '"]');
  const sel = [...document.querySelectorAll('select[data-gx]')].map((s) => ({ id: s.getAttribute('data-gx'), index: s.selectedIndex, value: s.value, text: s.selectedIndex >= 0 && s.options[s.selectedIndex] ? (s.options[s.selectedIndex].text || '').trim() : '' }));
  const radios = [...document.querySelectorAll('input[type=radio][data-gx]')].map((r) => ({ id: r.getAttribute('data-gx'), checked: r.checked }));
  const tok = document.querySelector('textarea[name="g-recaptcha-response"]');
  return {
    passport: g('passport') ? String(g('passport').value || '').trim() : '',
    selects: sel,
    radios,
    gender: radios.some((r) => r.checked),
    checkDone: !!(tok && String(tok.value || '').length > 20),
    body: (document.body.innerText || '').slice(0, 6000),
  };
}

// ---- small functions that run INSIDE the page (named, so they can be sent to the browser as they are) ----
function scrollToInPage(el) { el.scrollIntoView({ block: 'center', inline: 'center' }); }
function pointHitsInPage(el) { const r = el.getBoundingClientRect(); const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!t && (t === el || el.contains(t)); }
function jsClickInPage(s) { const el = document.querySelector(s); if (!el) return false; el.click(); return true; }
function isDisabledInPage(s) { const el = document.querySelector(s); return !!(el && el.disabled); }
function clickRadioInPage(s) { const el = document.querySelector(s); const lab = el.closest('label') || (el.id && document.querySelector('label[for="' + el.id + '"]')); (lab || el).click(); if (!el.checked) el.click(); }

// tags the "Back to form" control of the answer pop-up (data-gx="back")
function tagBackInPage() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  document.querySelectorAll('[data-gx="back"]').forEach((e) => e.removeAttribute('data-gx'));
  const hit = [...document.querySelectorAll('button, a, input[type=button], input[type=submit], [role="button"], span, div, p, li, label')].filter(vis)
    .filter((e) => /^\s*back\s*to\s*form\s*$/i.test(e.innerText || e.value || ''));
  const el = hit.find((e) => /^(?:BUTTON|A|INPUT)$/.test(e.tagName) || e.getAttribute('role') === 'button') || hit[hit.length - 1]; // (a parent holding only that text comes BEFORE the real control: take the last)
  if (!el) return false;
  el.setAttribute('data-gx', 'back');
  return true;
}

// tags the Submit button OF THE FORM (data-gx="submit"): the button inside the passport form / after the passport box whose text is Submit.
// The header "Search" button, the menu and the search pop-up are never taken (the old way took the FIRST button on the whole page with "search" or "submit" in its text).
function findSubmitInPage() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  document.querySelectorAll('[data-gx="submit"]').forEach((e) => e.removeAttribute('data-gx'));
  const pass = document.querySelector('[data-gx="passport"]');
  const form = pass && pass.closest('form');
  const txt = (b) => (b.innerText || b.value || b.title || '').trim();
  const cands = [...document.querySelectorAll('button, input[type=submit], input[type=button], a.btn, a[class*="btn" i], [role="button"]')].filter(vis);
  for (const strict of [true, false]) { // second round: the form may itself sit inside a dialog-like wrapper
    let best = null, bestScore = 0;
    for (const b of cands) {
      if (b.closest(strict ? 'header, nav, footer, [role="search"], [role="dialog"], .modal' : 'header, nav, footer, [role="search"]')) continue;
      const t = txt(b);
      let s = /^(?:submit|inquire|enquire|search|send)$/i.test(t) ? 4 : /submit|inquir|enquir/i.test(t) ? 2 : /search|send/i.test(t) ? 1 : 0;
      if (!s) continue;
      if ((b.type || '').toLowerCase() === 'submit') s += 1;
      if (form && form.contains(b)) s += 3;
      if (pass && (pass.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) s += 1;
      if (s > bestScore) { best = b; bestScore = s; }
    }
    if (best) { best.setAttribute('data-gx', 'submit'); return { text: txt(best), tag: best.tagName.toLowerCase(), inForm: !!(form && form.contains(best)), score: bestScore }; }
  }
  return null;
}

// ---------------------------------------------------------------- pressing buttons the way a person does

// Submit: a REAL mouse click (the pointer moves there, button down / up: the page sees a trusted click), after the button is scrolled into the middle.
// Only if something covers the button, or the mouse click fails, a script click is used. -> { how, meta }
async function pressSubmit(page) {
  const meta = await page.evaluate(findSubmitInPage).catch(() => null);
  if (!meta) return { how: 'none' };
  const S = '[data-gx="submit"]';
  for (let i = 0; i < 5 && await page.evaluate(isDisabledInPage, S).catch(() => false); i++) await sleep(1000); // a button that is still switched off after the tick
  let h = null;
  try {
    h = await page.$(S);
    if (h) {
      await h.evaluate(scrollToInPage).catch(() => {});
      await sleep(400);
      if (await h.evaluate(pointHitsInPage).catch(() => false)) { await h.click({ delay: 80 }); return { how: 'mouse click', meta }; }
    }
  } catch (e) { /* use the script click below */ } finally { if (h) await h.dispose().catch(() => {}); }
  const ok = await page.evaluate(jsClickInPage, S).catch(() => false);
  return { how: ok ? 'script click (the button was covered or the mouse click failed)' : 'none', meta };
}

// "Back to form" of the answer pop-up (real mouse click, script click as a fallback)
async function clickBackToForm(page) {
  if (!(await page.evaluate(tagBackInPage).catch(() => false))) return false;
  const S = '[data-gx="back"]';
  let h = null;
  try {
    h = await page.$(S);
    if (h) {
      await h.evaluate(scrollToInPage).catch(() => {});
      await sleep(300);
      if (await h.evaluate(pointHitsInPage).catch(() => false)) { await h.click({ delay: 60 }); return true; }
    }
  } catch (e) { /* use the script click below */ } finally { if (h) await h.dispose().catch(() => {}); }
  return page.evaluate(jsClickInPage, S).catch(() => false);
}

// ---------------------------------------------------------------- the lookup

// Fills the form from `want` and writes down in `plan` what each control is meant to hold.
// onlyEmpty = a second round (after "Back to form"): only what is empty or different is touched. -> { todo, natSel }
async function fillForm(page, info, want, plan, onlyEmpty) {
  const todo = [];
  const sel = (id) => '[data-gx="' + id + '"]';
  plan.passport = want.passport; plan.selects = []; plan.kinds = {}; plan.gender = '';

  // passport number
  if (info.passport) {
    const same = String(info.passport.value || '').replace(/\s/g, '').toUpperCase() === want.passport;
    if (!(onlyEmpty && same)) { await page.click(sel('passport'), { clickCount: 3 }).catch(() => {}); await page.type(sel('passport'), want.passport, { delay: 40 }); }
  } else todo.push('passport number');

  // nationality
  const natSel = info.selects.find((s) => s.kind === 'country');
  if (natSel) {
    let opt = null;
    const hit = bestCountry(natSel.options.map((o) => o.text), want.nationality, cfg.GDRFA_COUNTRY_MAP); // (the same matching as the MOHRE lookup, on the nationality as the visa prints it)
    if (hit) opt = natSel.options[hit.index];
    if (!opt) opt = matchOption(natSel.options, want.nationality);
    if (opt) {
      plan.selects.push({ id: natSel.id, value: opt.value, what: 'nationality ' + opt.text });
      if (!(onlyEmpty && natSel.selected === opt.value)) await page.select(sel(natSel.id), opt.value);
    } else todo.push('nationality (' + want.nationality + ' not found in the list)');
  } else todo.push('nationality');

  // date of birth
  for (const [kind, n] of [['day', want.dob.d], ['month', want.dob.m], ['year', want.dob.y]]) {
    const s = info.selects.find((x) => x.kind === kind);
    const o = s && optionFor(s.options, n, kind);
    if (o) {
      plan.selects.push({ id: s.id, value: o.value, what: kind + ' ' + o.text });
      if (!(onlyEmpty && s.selected === o.value)) await page.select(sel(s.id), o.value);
    } else todo.push('date of birth ' + kind);
  }

  // gender
  info.radios.forEach((r) => { plan.kinds[r.id] = r.kind || r.id; });
  if (want.gender) {
    const r = info.radios.find((x) => x.kind === want.gender);
    if (r) { plan.gender = r.id; if (!(onlyEmpty && r.checked)) await page.evaluate(clickRadioInPage, sel(r.id)); }
    else todo.push('gender');
  } else todo.push('gender (not on the document)');
  return { todo, natSel };
}

// the Not Found request and the request that DID find the UID: which fields differ (this is what shows why a hand Submit works and the script's did not)
async function reportCompare(page, posts, log, tag) {
  const last = posts[posts.length - 1];
  const base = (u) => String(u).split('?')[0];
  const prev = last && posts.slice(0, -1).reverse().find((p) => base(p.url) === base(last.url));
  if (!prev) return;
  const d = diffBodies(prev.body, last.body);
  const readable = Object.keys(parseBody(prev.body)).length > 0;
  const line = 'the request that got "Not Found" (sent by ' + prev.how + ') and the one that found the UID (sent by ' + last.how + ') ' +
    (!readable ? 'could not be compared field by field (see the gdrfa-debug file)' : d.length ? 'DIFFER in: ' + d.join('; ') : 'carry the SAME data: the form fields are not the difference');
  log('   [GDRFA ' + tag + '] compare: ' + line);
  await dump(page, 'uid-found-after-notfound', { compare: line, requests: posts });
}

async function lookup(rec, hooks) {
  const out = { uid: '', error: '', timedOut: false, genderAssumed: false };
  hooks = hooks || {};
  const log = hooks.log || ((s) => console.log(s));
  const passport = String(rec.passport || '').replace(/\s/g, '').toUpperCase();
  const dob = parseDob(rec.dob);
  // the gender is rarely printed (a contract / a visa photo does not always show it). GDRFA_DEFAULT_GENDER in config.js ('Male') is used then: the applications are for men
  const read = normGender(rec.gender);
  const gender = read || normGender(cfg.GDRFA_DEFAULT_GENDER);
  out.genderAssumed = !read && !!gender;
  if (!passport || !rec.nationality || !dob) { out.error = 'passport / nationality / date of birth missing or unreadable'; return out; }
  const waitMs = (cfg.GDRFA_HUMAN_WAIT_SECONDS > 0 ? cfg.GDRFA_HUMAN_WAIT_SECONDS : 300) * 1000;
  const autoSubmit = cfg.GDRFA_AUTO_SUBMIT !== false;
  const retryOn = cfg.GDRFA_RETRY_ON_NOTFOUND !== false;
  const maxAttempts = cfg.GDRFA_MAX_ATTEMPTS >= 1 ? Math.floor(cfg.GDRFA_MAX_ATTEMPTS) : 2;
  const settleMs = Number.isFinite(cfg.GDRFA_SETTLE_MS) && cfg.GDRFA_SETTLE_MS >= 0 ? cfg.GDRFA_SETTLE_MS : 1500;
  const want = { passport, nationality: rec.nationality, dob, gender };
  const plan = { passport, selects: [], kinds: {}, gender: '' };
  const sel = (id) => '[data-gx="' + id + '"]';
  const BY_HAND = 'a person (by hand)';
  let pressedHow = BY_HAND;
  const posts = [];

  let page;
  try {
    const browser = await getBrowser();
    page = await browser.newPage();
    activePage = page;
    page.setDefaultTimeout(30000);
    // every POST the page sends to the site (Google / statistics left out): kept, to compare a script Submit with a hand Submit
    page.on('request', (r) => {
      try {
        if (r.method() !== 'POST' || /recaptcha|google|gstatic|doubleclick|analytics|clarity|hotjar|facebook/i.test(r.url())) return;
        posts.push({ at: new Date().toISOString(), url: r.url(), how: pressedHow, body: String(r.postData() || '').slice(0, 4000) });
        if (posts.length > 20) posts.shift();
      } catch (e) { /* ignore */ }
    });
    await page.goto(URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(1500);
    let info = await page.evaluate(findFormInPage);
    let { todo, natSel } = await fillForm(page, info, want, plan, false); // todo = what the script could not fill: the person does it in the window

    if (!info.captcha) { const where = await dump(page, 'no-captcha-seen', info); log('   [GDRFA] note: no security check was found on the page (the page may have changed) [see ' + where + '.*]'); }

    // ---- hand over to the PERSON: security check (+ anything that could not be filled) ----
    await page.bringToFront().catch(() => {});
    log('   [GDRFA ' + passport + '] form filled' + (todo.length ? ' EXCEPT: ' + todo.join(', ') : '') + '.  >>> A PERSON must now tick "I\'m not a robot" in the Chrome window' + (todo.length ? ' (and fill the missing field(s))' : '') + ' - waiting up to ' + Math.round(waitMs / 1000) + ' s');
    try { process.stdout.write('\u0007'); } catch (e) { /* ignore */ }
    if (hooks.onNeedHuman) { try { hooks.onNeedHuman({ passport, missing: todo }); } catch (e) { /* ignore */ } }

    const t0 = Date.now();
    let submitted = false, text = '', beeped = Date.now(); // (the page text is checked every second)
    let attempt = 0, hadNotFound = false, noButton = false, unparsedSeen = false;
    const graceMs = (cfg.GDRFA_NOTFOUND_WAIT_SECONDS >= 0 && cfg.GDRFA_NOTFOUND_WAIT_SECONDS !== undefined ? cfg.GDRFA_NOTFOUND_WAIT_SECONDS : 90) * 1000;
    let baseLines = null, notFoundAt = 0, notFoundMsg = '';   // baseLines = the text that was on the page BEFORE the answer (never taken as an answer)
    while (Date.now() - t0 < waitMs) {
      await sleep(1000);
      const st = await withTimeout(page.evaluate(stateInPage), 15000, null); // (a page that does not answer = "reloading": the loop goes on, the time limits below still apply)
      if (!st) continue; // the page is reloading
      text = st.body;
      if (baseLines === null) baseLines = new Set(text.split('\n').map((x) => x.trim()).filter(Boolean));
      const fresh = text.split('\n').map((x) => x.trim()).filter((x) => x && !baseLines.has(x)).join('\n');
      const found = parseUid(text);
      if (found) { // the result is on the page (also when the person pressed Submit by hand)
        out.uid = found.uid;
        if (hadNotFound) await reportCompare(page, posts, log, passport).catch(() => {});
        break;
      }
      const natPicked = st.selects.some((s) => s.id === (natSel && natSel.id) && s.index > 0);
      const ready = st.checkDone && st.passport && natPicked && st.selects.filter((s) => /^sel/.test(s.id) && s.index > 0).length >= 4 && st.gender;
      if (!submitted && !noButton && ready && autoSubmit) {
        submitted = true; attempt++;
        log('   [GDRFA ' + passport + '] security check done by the person: pressing Submit' + (maxAttempts > 1 ? ' (attempt ' + attempt + ' of ' + maxAttempts + ')' : ''));
        if (settleMs) await sleep(settleMs); // the page is given a moment to finish reacting to the tick, as it has with a person
        log('   [GDRFA ' + passport + '] the form at this moment: ' + describeForm(await withTimeout(page.evaluate(stateInPage), 15000, null), plan));
        pressedHow = 'the script';
        const pr = await pressSubmit(page);
        if (pr.how === 'none') {
          submitted = false; attempt--; noButton = true; pressedHow = BY_HAND;
          log('   [GDRFA ' + passport + '] the Submit button could not be found on the page: please press Submit yourself (the answer is still read automatically)');
        } else log('   [GDRFA ' + passport + '] Submit pressed: ' + pr.how + ', button "' + pr.meta.text + '"' + (pr.meta.inForm ? '' : ' (NOT inside the passport form - check the debug files if the answer is wrong)'));
        await sleep(2500);
        continue;
      }
      if (submitted || st.checkDone) {
        const bad = fresh.match(/(no (?:data|record|result)s?[^\n]{0,80}|not found[^\n]{0,80}|invalid[^\n]{0,80}|incorrect[^\n]{0,80}|does not match[^\n]{0,80}|no unified[^\n]{0,80})/i);
        if (bad && !notFoundAt) {
          // the site said "Not Found". A screenshot + the page text + what was sent are saved to see what really happened.
          notFoundAt = Date.now(); notFoundMsg = bad[1].trim(); hadNotFound = true;
          const sentBy = pressedHow; pressedHow = BY_HAND; // anything sent from now on is a person's
          const where = await dump(page, 'site-answered', { text, formAtAnswer: describeForm(st, plan), submitPressedBy: sentBy, attempt, requests: posts });
          // a Not Found for a Submit that THE SCRIPT pressed: go "Back to form" and press Submit once more with the same details (a person's second Submit with the same details found the UID)
          const willRetry = submitted && retryOn && attempt < maxAttempts;
          const back = willRetry ? await clickBackToForm(page) : false;
          if (back) {
            log('   [GDRFA ' + passport + '] the site answered: "' + notFoundMsg + '" - going "Back to form" and pressing Submit again with the same details (attempt ' + (attempt + 1) + ' of ' + maxAttempts + '). If the security check was reset, tick it again.' + (where ? ' [see ' + where + '.*]' : ''));
            await sleep(1500);
            info = await page.evaluate(findFormInPage).catch(() => info);
            const again = await fillForm(page, info, want, plan, true).catch(() => null); // only what is empty / different is filled again
            if (again) natSel = again.natSel;
            submitted = false; notFoundAt = 0; baseLines = null;
            continue;
          }
          // the window stays open for a while: the person can correct a field (gender / date of birth / passport) and press Submit again;
          // if the number then appears on the page it is taken.
          log('   [GDRFA ' + passport + '] the site answered: "' + notFoundMsg + '" - the window stays open ' + Math.round(graceMs / 1000) + ' s: check the details (gender, date of birth, passport) and press Submit again if needed' + (where ? ' [see ' + where + '.*]' : ''));
        } else if (!bad && notFoundAt) notFoundAt = 0;   // the message went away: a new attempt is running
        if (notFoundAt && Date.now() - notFoundAt >= graceMs) { out.error = 'the site answered: "' + notFoundMsg + '"'; break; }
        // a 7-9 digit number appeared that is not labelled like a Unified Number: NOT taken (a wrong UID is worse than none), but saved so the label can be added
        if (!bad && !unparsedSeen) {
          const nums = (fresh.match(/(?<!\d)\d{7,9}(?!\d)/g) || []).filter((n) => n !== '8005111'); // 8005111 = the GDRFA phone number in the Not Found message
          if (nums.length) { unparsedSeen = true; const where = await dump(page, 'result-unparsed', { fresh }); log('   [GDRFA ' + passport + '] a number appeared on the page without a "Unified Number" label - NOT taken' + (where ? ' [see ' + where + '.*]' : '')); }
        }
      }
      if (Date.now() - beeped > 60000) { beeped = Date.now(); try { process.stdout.write('\u0007'); } catch (e) { /* ignore */ } log('   [GDRFA ' + passport + '] still waiting for a person to complete the security check in the Chrome window ...'); }
    }
    if (!out.uid && !out.error) {
      if (submitted) { const where = await dump(page, 'no-uid-on-result', text); out.error = 'no Unified Number found on the result page' + (where ? ' [see ' + where + '.*]' : ''); }
      else { out.timedOut = true; out.error = noButton ? 'the Submit button was not found on the page and nobody pressed it within ' + Math.round(waitMs / 1000) + ' s' : 'nobody completed the security check within ' + Math.round(waitMs / 1000) + ' s'; }
    }
    return out;
  } catch (e) {
    out.error = e.message;
    if (page) { const where = await dump(page, 'error', e.stack || e.message); if (where) out.error += ' [see ' + where + '.*]'; }
    return out;
  } finally {
    if (page) { if (activePage === page) activePage = null; await safeClose(page); }
  }
}

// one lookup at a time (one window, one person), and the same person is not looked up twice
let chain = Promise.resolve();
const cache = new Map();
let waiting = 0;   // lookups in the queue (the one being worked on included)
let nowOn = '';    // the passport being worked on now

// A lookup may never hold back the ones behind it. If one is still running after the limit (a page that stopped answering, a window that
// will not close) its page is closed by force, it is reported as failed and the NEXT lookup starts.
// Limit = GDRFA_HARD_TIMEOUT_SECONDS, default: the wait for the person + 180 s (page load, filling the form, the "Not Found" retry).
function hardLimitMs() {
  if (cfg.GDRFA_HARD_TIMEOUT_SECONDS > 0) return cfg.GDRFA_HARD_TIMEOUT_SECONDS * 1000;
  return (cfg.GDRFA_HUMAN_WAIT_SECONDS > 0 ? cfg.GDRFA_HUMAN_WAIT_SECONDS : 300) * 1000 + 180000;
}
function lookupWithLimit(rec, hooks) {
  const ms = hardLimitMs();
  let timer;
  const work = lookup(rec, hooks);
  work.catch(() => {}); // (a late failure after the limit is not an unhandled rejection)
  const stuck = new Promise((resolve) => {
    timer = setTimeout(() => {
      const p = activePage; activePage = null;
      if (p) safeClose(p).catch(() => {});
      resolve({ uid: '', stuck: true, genderAssumed: false, error: 'the GDRFA lookup did not finish within ' + Math.round(ms / 1000) + ' s (the page stopped answering) - given up so the next lookup can start' });
    }, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([work, stuck]).then((r) => { clearTimeout(timer); return r; }, (e) => { clearTimeout(timer); throw e; });
}

function lookupUID(rec, hooks) {
  if (cfg.GDRFA_LOOKUP === false) return Promise.resolve({ uid: '', error: 'lookup switched off in config.js', off: true });
  const key = [rec.passport, rec.nationality, rec.dob].join('|').toUpperCase();
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  const log = (hooks && hooks.log) || ((s) => console.log(s));
  const pp = String(rec.passport || '').replace(/\s/g, '').toUpperCase();
  const tag = '   [GDRFA ' + pp + ']';
  waiting++;
  if (waiting > 1) log(tag + ' queued: ' + (waiting - 1) + ' lookup(s) ahead of it' + (nowOn ? ' (now: ' + nowOn + ')' : ''));
  // (a lookup that waited in the queue is skipped when the UID has arrived meanwhile, e.g. from another picture of the same visa: nobody is asked to tick the box for nothing)
  const run = chain.then(async () => {
    try {
      if (hooks && hooks.skip && hooks.skip()) return { uid: '', error: '', skipped: true };
      nowOn = pp;
      if (waiting > 1) log(tag + ' its turn now (' + (waiting - 1) + ' more waiting behind it)');
      const r = await lookupWithLimit(rec, hooks);
      // a stuck lookup, or GDRFA_FRESH_BROWSER: true in config.js, = the next lookup starts in a brand-new Chrome
      if (r.stuck || cfg.GDRFA_FRESH_BROWSER === true) await closeBrowser();
      return r;
    } finally {
      waiting--; nowOn = '';
      if (waiting > 0) log(tag + ' done - the next of ' + waiting + ' waiting lookup(s) starts now');
    }
  }).then((r) => { if (r.uid) cache.set(key, r); return r; });
  chain = run.catch(() => {});
  return run;
}

function queueState() { return { waiting, nowOn }; }

module.exports = { lookupUID, queueState, hardLimitMs, closeBrowser, normGender, parseUid, optionFor, findFormInPage, findSubmitInPage, stateInPage, parseBody, diffBodies, describeForm };