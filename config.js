// config.js - your settings. Nothing personal is written in this file any more (it goes to GitHub): the group ID and the WhatsApp login folder
// come from the .env file on your PC / the environment variables of the cloud server. Everything else below is a plain setting and is safe to publish.
const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '.env') }); } catch (e) { /* dotenv missing: database.js says so */ }
const env = process.env;

module.exports = {
  // TARGET_GROUP_ID in .env, e.g. 120363012345678901@g.us   (leave empty to see the IDs of groups that post)
  // WA_SESSION_DIR in .env: the folder that holds the WhatsApp LOGIN (keep it OUT of Git; in the cloud it is on the persistent volume, e.g. /data/wa-session)
  WA_SESSION_DIR: env.WA_SESSION_DIR || '',
  TARGET_GROUP_ID: env.TARGET_GROUP_ID || '',
  
  // ---- UID or LC? (only used when a picture / PDF / text does not say which number is which) ----
  // Rule 1: an LC starts with 1.            Rule 2: a UID starts with 2-9.
  // Rule 3: rarely a UID starts with 1 too - then the SECOND digit decides: an LC's second digit is always 1-5.
  LC_FIRST_DIGITS: '1',
  LC_SECOND_DIGITS: '12345',

  // Tie-breaker for the rare case that BOTH numbers start with 1 and both have a second digit 1-5
  // (e.g. a UID like 128552361 next to the LC 118309470): the number that STARTS with one of these is the LC.
  //   3-digit entries match numbers of 9-10 digits   (e.g. '118' matches 118309187)
  //   4-digit entries match numbers of 8-10 digits   (e.g. '1154' matches 1154XXXXXX)
  // Add the prefixes you meet; remove one if some of your UIDs start with it. Delete the list to use the built-in one.
  LC_PREFIXES: [
    '113', '114', '115', '116', '117', '118', '119', '120',
    '132', '133', '134', '137',
    '148', '153', '154',
  ],

  // ---- PDFs with several pages ----
  PDF_MAX_PAGES: 60,        // how many pages of one PDF are looked at (the visa copies among them are kept, other pages ignored)
  PDF_PAGE_TIMEOUT_SECONDS: 300, // one PDF page whose reading takes longer is given up (the other pages go on; a card says which page was not read). Was 120: the clock also runs while a page WAITS for a free reader, so in a bulk load good pages were given up
  PDF_TIME_BUDGET_SECONDS: 840,  // one whole PDF: after this the remaining pages are left unread and reported on a card (what was read is kept and saved)
  PDF_OCR_MIN_CHARS: 150,   // a page with less text than this (and no UID / LC) is a scan: it is read as a picture

  // ---- LOOKUPS ON THE WEBSITES: the SAVED FILES come first ----
  // A missing UID / LC is first searched in the other saved files (media folder: photo / PDF / .txt) of the SAME person (exactly the same passport number).
  // Only what is still missing goes to GDRFA (UID, a person ticks the security check) / MOHRE (LC); both need Passport No + Nationality + DOB, which are
  // also taken from the saved files when this file lacks them. Unclear cases (two files that disagree, a PDF with many people) are never used.
  GDRFA_DEFAULT_GENDER: 'Male', // the gender is often NOT on the document (e.g. an employment contract). This one is chosen in the GDRFA form then ('Male' / 'Female'; '' = the person picks it in the window)
  GDRFA_LOOKUP: false,      // false = the listener NEVER opens GDRFA by itself. The UID is looked up from the Desk: the "Lookup UID" button opens the GDRFA website with the form filled in (gdrfa-autofill.user.js). true = the old automatic lookup (a Chrome window opens by itself when a visa has no UID)
  MEDIA_SEARCH: true,       // false = no search in the saved files: the websites are asked straight away (as before)

  // ---- UID / LC arriving separately ----
  PAIR_WAIT_SECONDS: 400,   // a UID (or LC) with no partner WAITS UNTIL ONE ARRIVES; after this many seconds the row is only marked "needs review" (it keeps waiting)

  // ---- OTPs shown under a mobile number in the UID and LC Desk ----
  OTP_MAX: 6,              // most OTPs kept / shown per mobile number (a newer one pushes the oldest out)

  // ---- SPEED of reading photos / PDFs ----
  OCR_WORKERS: 0,                  // how many pages / readings are read AT THE SAME TIME. 0 = automatic (your CPU cores - 1, at most 4). Try 2 or 3 if the PC gets too busy, 4 for a strong PC
  ARABIC_ONLY_IF_NEEDED: true,     // true = the slow Arabic reading is skipped when the English reading already found everything (UID + LC / a complete visa). false = always read Arabic too (as before)
  PDF_RENDER_SCALE: 3,             // size of the page pictures of scanned PDFs (3 = as before). 2.5 is faster but can lose accuracy on small print: change only if you test it
  OCR_LANG_PATH: '',               // optional: folder holding eng.traineddata.gz / ara.traineddata.gz (works without internet). Leave '' normally

  // ---- PAUSES: messages that arrived while the script was NOT running ----
  // The script saves the time it was last active. When you run it again it measures the pause (last active time -> now), prints it
  // (listener-activity.json keeps the last 50 pauses) and works on the group messages of that time, oldest first, like live messages.
  // Nothing is worked on twice. An old "!reset" from the pause is never executed.
  // ---- WHAT THE SCRIPT WRITES IN THE GROUP ----
  MSG_TAG_SENDER: true,          // "Completed" is a reply that TAGS the person who sent the file: "@Name Completed"
  MSG_PAIR_ONLY_IF_MANY: true,   // "Already completed" / Incorrect: only the word when the file holds ONE UID + LC pair; with several pairs (or pages) the UID and LC are named
  MSG_INCORRECT_WORD: 'Mismatching', // the word sent for an Incorrect card (change to 'Incorrect' if you prefer)

  CATCHUP: true,                 // false = only note the pause, do not read the missed messages
  CATCHUP_MAX_HOURS: 72,         // a pause longer than this: only the last 72 hours are read
  CATCHUP_MAX_MESSAGES: 1500,    // at most this many group messages are looked at
  HEARTBEAT_SECONDS: 15,         // how often the "last active" time is saved (a crash / power cut loses at most this much)
  CATCHUP_DELAY_SECONDS: 8,      // wait after WhatsApp is connected, so it can first receive what came while it was closed
  CATCHUP_FILE_TRIES: 3,         // a missed photo / PDF / txt that cannot be downloaded yet is tried this many more times ...
  CATCHUP_FILE_WAIT_SECONDS: 20, // ... with this many seconds between the tries (then once more at the next start; files expired on the phone cannot be downloaded)

  // ====================== BULK LOADS (pipeline.js) ======================
  // Photos / PDFs are READ at the same time (a few at once) but SAVED strictly in the order they were sent, so the UID <-> LC pairing is
  // exactly as before - only much faster when 20-30 files (or a PDF with 30 pairs) arrive together.
  PIPELINE: true,               // false = one message at a time, exactly the old way
  MSG_CONCURRENCY: 3,           // files read at the same time (2 for a weak PC, 4 for a strong one; OCR_WORKERS above is the number of OCR engines they share)
  MSG_WINDOW: 12,               // at most this many messages are read ahead of the one being saved (keeps memory small)
  PREP_TIMEOUT_SECONDS: 1200,   // safety net for a reading that hangs completely (a PDF has its own, shorter limits above)
  DOWNLOAD_RETRY_SECONDS: [2, 6, 15], // a failed download is tried again right away after these waits (the order of the bulk load is kept); then LIVE_RETRY_SECONDS below
  LIVE_RETRY_SECONDS: [20, 60, 180, 600], // a photo / PDF that could not be downloaded is tried again after these waits while the script is running (then given up)
  SWEEP_MINUTES: 3,             // every 3 minutes the newest group messages are checked once more: one that the live feed did not deliver is worked on (0 = off)
  SWEEP_LOOKBACK: 40,           // the sweep looks at least at this many of the newest group messages ...
  SWEEP_WINDOW_MINUTES: 15,     // ... and goes back this many minutes (a big bulk load is more than 40 messages)
  SWEEP_MIN_AGE_SECONDS: 25,    // a message younger than this is left to the live feed
  EXPRESS_NUMBERS: true,        // a typed mobile number / OTP is saved at once, even while a long PDF in front of it is still being read (false = strictly in order)
  MOHRE_BACKGROUND: true,       // the MOHRE lookup runs in the background (one at a time): it no longer holds back the next messages. false = wait for it (old way)
  OCR_CACHE: 150,               // the same photo / PDF sent twice is read once (0 = off)
  PAIR_STATE_MAX: 1500,         // rows remembered by pairing-state.json (was 300: too few for a big bulk load; waiting rows are never dropped)
  PAIR_STATE_SAVE_MS: 200,      // pairing-state.json is written this long after the LAST change (0 = at every change, as before)

  // ====================== HANDWRITTEN UID / LC + CARDS FOR FILES THAT COULD NOT BE READ ======================
  // A photo / PDF in which NO UID, LC or passport could be read (handwriting, a blurred photo, scans ...) is not thrown away any more:
  // it becomes a card on the website (Waiting for pair) with the FILE attached and "needs review". Open the file, type the UID and the LC, press Completed.
  MANUAL_CARDS: true,           // false = such files are only noted in the log (the old way)

  // The normal reading (OCR) is made for PRINTED text and reads handwriting wrongly. This reader looks at the photo with a vision model instead
  // (see handwriting.js). It is OFF: switching it on SENDS THE WHOLE PHOTO to Anthropic's servers (contracts / visas carry a face and a passport number).
  HANDWRITING_AI: false,        // true = handwritten "UID ..." / "LC ..." lines are read (only for photos where the printed text gave no clean UID + LC pair)
  ANTHROPIC_API_KEY: '',        // your API key (sk-ant-...). Safer: leave '' and set the environment variable ANTHROPIC_API_KEY
  HANDWRITING_MODEL: 'claude-sonnet-5-5',  // the model that reads the handwriting
  HANDWRITING_MAX_PER_DAY: 300, // at most this many photos are sent per day (a flood of photos can not run up a bill). 0 = never ask
  HANDWRITING_REVIEW: true,     // numbers read from handwriting are marked "needs review" (you compare them with the photo, then press Completed)

};