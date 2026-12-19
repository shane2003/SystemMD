// catchup.js - remembers WHEN the listener was last active, measures every PAUSE, and after the next start works on the group messages
// that arrived during that pause.
//
//   * every HEARTBEAT_SECONDS (15) the time is saved in  listener-activity.json  - but ONLY while the script is connected to WhatsApp and
//     has finished its catch-up. So the file always holds "the last moment messages were really being read".
//   * a normal stop (Ctrl+C / closing the window) saves the time at once; a crash / power cut / sleeping PC leaves the last heartbeat (max 15 s old).
//   * at the next start, when WhatsApp is connected, the pause is measured:  pause = now - last active time.  It is printed
//       == PAUSE: the script was not active from 10.11.2026 14:32 to 12.11.2026 09:05  (18 h 33 min) - ...
//     and written to listener-activity.json ("pauses": the last 50, with how many messages were found / worked on).
//   * the group messages of the pause (oldest first) go through the SAME queue and the SAME handler as live messages, so rows, pairing,
//     the database, the website - everything works as if the messages had arrived live. Their original date / time is kept.
//   * every handled message id is remembered (processed-messages.json): a message is never worked on twice (live + catch-up, or
//     before + after the pause). A message whose handling failed or was cut by a crash is NOT remembered, so the next catch-up does it again.
//   * an old "!reset" from the pause is NEVER executed.
//   * the PC going to sleep / the program freezing is a pause too (the heartbeat notices the jump) and is caught up the same way.
//
//   * SWEEP: every SWEEP_MINUTES (3) the last SWEEP_LOOKBACK (40) group messages are looked at once more; a message the live feed
//     missed (WhatsApp Web can drop events during a heavy bulk load) is worked on now - not only after a restart.
//   * messages are read in PARALLEL but saved strictly in arrival order (pipeline.js).
//
// config.js (all optional):  CATCHUP (true), CATCHUP_MAX_HOURS (72), CATCHUP_MAX_MESSAGES (1500), HEARTBEAT_SECONDS (15),
//                            CATCHUP_DELAY_SECONDS (8: WhatsApp Web first receives what came while it was closed),
//                            SWEEP_MINUTES (3, 0 = off), SWEEP_LOOKBACK (40), SWEEP_WINDOW_MINUTES (15), SWEEP_MIN_AGE_SECONDS (25)

const fs = require('fs');
const path = require('path');
const { createPipeline } = require('./pipeline');

const z = (n) => String(n).padStart(2, '0');
const dmyHm = (t) => { const d = new Date(t); return z(d.getDate()) + '.' + z(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + z(d.getHours()) + ':' + z(d.getMinutes()); };
function span(ms) {
  if (ms < 90e3) return Math.max(0, Math.round(ms / 1000)) + ' s';
  const m = Math.round(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mi = m % 60;
  return (d ? d + ' d ' : '') + (d || h ? h + ' h ' : '') + mi + ' min';
}
function readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dflt; } }
function writeJson(f, o) {
  const tmp = f + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(o, null, 1)); fs.renameSync(tmp, f); }
  catch (e) { try { fs.writeFileSync(f, JSON.stringify(o, null, 1)); } catch (e2) { /* the next beat tries again */ } }
}

// o: { client, groupId, prepare(msg), commit(msg, prepared, opts), isHeavy(msg), isBarrier(msg), isReset(msg), fixId(msg), cfg, dir, startupDone (promise), now, sleep, log }
//    (old style  handle(msg)  still works: it is used as the commit step with no parallel stage)
function createCatchup(o) {
  const cfg = o.cfg || {};
  const now = o.now || Date.now;
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const out = o.log || console.log;
  const ON = cfg.CATCHUP !== false;
  const MAX_MS = (cfg.CATCHUP_MAX_HOURS > 0 ? cfg.CATCHUP_MAX_HOURS : 72) * 3600e3;
  const MAX_MSGS = cfg.CATCHUP_MAX_MESSAGES > 0 ? cfg.CATCHUP_MAX_MESSAGES : 1500;
  const BEAT_MS = (cfg.HEARTBEAT_SECONDS > 0 ? cfg.HEARTBEAT_SECONDS : 15) * 1000;
  const DELAY_MS = (cfg.CATCHUP_DELAY_SECONDS >= 0 && cfg.CATCHUP_DELAY_SECONDS !== undefined ? cfg.CATCHUP_DELAY_SECONDS : 8) * 1000;
  const SECOND_MS = (cfg.CATCHUP_SECOND_PASS_SECONDS >= 0 && cfg.CATCHUP_SECOND_PASS_SECONDS !== undefined ? cfg.CATCHUP_SECOND_PASS_SECONDS : 45) * 1000;
  const RETRY_MS = (cfg.CATCHUP_RETRY_SECONDS > 0 ? cfg.CATCHUP_RETRY_SECONDS : 120) * 1000;
  const FILE_TRIES = cfg.CATCHUP_FILE_TRIES >= 0 && cfg.CATCHUP_FILE_TRIES !== undefined ? cfg.CATCHUP_FILE_TRIES : 3;           // extra tries for a file (photo / PDF / txt) that could not be downloaded yet
  const FILE_WAIT_MS = (cfg.CATCHUP_FILE_WAIT_SECONDS >= 0 && cfg.CATCHUP_FILE_WAIT_SECONDS !== undefined ? cfg.CATCHUP_FILE_WAIT_SECONDS : 20) * 1000;
  const SWEEP_MS = (cfg.SWEEP_MINUTES >= 0 && cfg.SWEEP_MINUTES !== undefined ? cfg.SWEEP_MINUTES : 3) * 60e3;
  const SWEEP_LOOK = cfg.SWEEP_LOOKBACK > 0 ? cfg.SWEEP_LOOKBACK : 40;
  const SWEEP_SPAN = (cfg.SWEEP_WINDOW_MINUTES > 0 ? cfg.SWEEP_WINDOW_MINUTES : 15) * 60e3;
  const SWEEP_AGE = (cfg.SWEEP_MIN_AGE_SECONDS >= 0 && cfg.SWEEP_MIN_AGE_SECONDS !== undefined ? cfg.SWEEP_MIN_AGE_SECONDS : 25) * 1000;
  const OVERLAP_MS = 120e3; // a message sent just before the last heartbeat may have been cut in the middle: it is looked at again (the id list stops doubles)

  const actFile = path.join(o.dir, 'listener-activity.json');
  const doneFile = path.join(o.dir, 'processed-messages.json');
  const act = readJson(actFile, {});
  if (!Array.isArray(act.pauses)) act.pauses = [];
  const doneIds = new Set(readJson(doneFile, []));
  let doneDirty = false, connected = false, catching = false, caught = false, wasLost = false;
  let lastBeatAt = 0, timer = null, queue = Promise.resolve();

  const save = () => writeJson(actFile, act);
  function saveDone(force) { if (!doneDirty && !force) return; doneDirty = false; writeJson(doneFile, [...doneIds]); }
  const keyOf = (m) => { try { if (o.fixId) o.fixId(m); } catch (e) { /* ignore */ } return (m && m.id && (m.id._serialized || m.id.id)) || ''; };
  function markDone(id) {
    if (!id) return;
    doneIds.add(id); doneDirty = true;
    if (doneIds.size > 4000) { const keep = [...doneIds].slice(-3000); doneIds.clear(); keep.forEach((x) => doneIds.add(x)); } // newest 3000 stay
  }

  // Live, sweep and catch-up messages all go through the SAME pipeline: read in parallel, saved one at a time in arrival order (pipeline.js)
  const prepare = o.prepare || (async () => null);
  const commit = o.commit || ((m) => o.handle(m));
  const pipe = createPipeline({
    keyOf, isDone: (id) => doneIds.has(id), markDone,
    prepare, commit,
    isHeavy: o.isHeavy, isBarrier: o.isBarrier, isExpress: o.isExpress,
    concurrency: o.handle && !o.prepare ? 1 : (cfg.MSG_CONCURRENCY > 0 ? cfg.MSG_CONCURRENCY : 3),
    window: o.handle && !o.prepare ? 1 : (cfg.MSG_WINDOW > 0 ? cfg.MSG_WINDOW : 12),
    timeoutMs: (cfg.PREP_TIMEOUT_SECONDS > 0 ? cfg.PREP_TIMEOUT_SECONDS : 420) * 1000,
    retryDelaysMs: Array.isArray(cfg.LIVE_RETRY_SECONDS) ? cfg.LIVE_RETRY_SECONDS.map((s) => s * 1000) : undefined,
    log: out,
  });
  function enqueue(msg, opts) { return pipe.enqueue(msg, opts); }

  async function fetchSince(startMs) {
    const chat = await o.client.getChatById(o.groupId);
    let limit = 100;
    for (;;) {
      const list = (await chat.fetchMessages({ limit })) || [];
      list.sort((a, b) => a.timestamp - b.timestamp);
      const oldest = list.length ? list[0].timestamp * 1000 : Infinity;
      const reached = list.length < limit || oldest <= startMs - OVERLAP_MS;
      if (reached || limit >= MAX_MSGS) {
        return { list: list.filter((m) => m.timestamp * 1000 >= startMs - OVERLAP_MS), capped: !reached };
      }
      limit = Math.min(limit * 3, MAX_MSGS);
    }
  }

  async function scan(startMs, rec, seen) {
    const { list, capped } = await fetchSince(startMs);
    if (capped) rec.capped = true;
    const jobs = [], noFile = [];
    const fail = (m) => { rec.errors++; if (!rec.firstError || m.timestamp * 1000 < rec.firstError) rec.firstError = m.timestamp * 1000; };
    for (const m of list) {
      const id = keyOf(m) || String(m.timestamp) + ':' + String(m.body || '').slice(0, 20);
      if (seen.has(id)) continue;
      seen.add(id);
      if (doneIds.has(id)) { rec.already++; continue; }
      if (o.isReset && o.isReset(m)) { rec.resets++; markDone(id); out('   (an old "!reset" from ' + dmyHm(m.timestamp * 1000) + ' was NOT executed)'); continue; }
      jobs.push(enqueue(m, { noAutoRetry: true }).then((r) => {
        if (r === 'done') rec.worked++;
        else if (r === 'retry') noFile.push(m);
        else if (r === 'error') fail(m);
      }));
    }
    await Promise.all(jobs);
    // a photo / PDF / txt that could not be downloaded right now (WhatsApp Web may not have fetched it yet): a few more tries, then the next start
    for (let k = 1; k <= FILE_TRIES && noFile.length; k++) {
      out('   ' + noFile.length + ' file(s) could not be downloaded yet - trying again in ' + Math.round(FILE_WAIT_MS / 1000) + ' s (' + k + '/' + FILE_TRIES + ') ...');
      await sleep(FILE_WAIT_MS);
      const again = noFile.splice(0);
      await Promise.all(again.map((m) => enqueue(m, { noAutoRetry: true }).then((r) => {
        if (r === 'done') rec.worked++;
        else if (r === 'retry') noFile.push(m);
        else if (r === 'error') fail(m);
      })));
    }
    for (const m of noFile) { rec.noFile++; fail(m); }
  }

  async function catchUp(fromMs, why, retrying) {
    if (catching) return;
    catching = true; caught = false;
    const t0 = now(), gap = t0 - fromMs;
    const rec = { from: new Date(fromMs).toISOString(), to: new Date(t0).toISOString(), minutes: Math.round(gap / 60000), why, found: 0, already: 0, worked: 0, resets: 0, errors: 0, noFile: 0, capped: false };
    const retryFrom = Number(act.retryFrom) || 0; // a message that failed in the LAST catch-up gets one more try now
    if (!retrying) out('== PAUSE: the script was not active from ' + dmyHm(fromMs) + ' to ' + dmyHm(t0) + '  (' + span(gap) + ')  - ' + why);
    let startMs = retryFrom && retryFrom < fromMs ? retryFrom : fromMs;
    if (startMs < t0 - MAX_MS) {
      startMs = t0 - MAX_MS; rec.limitedTo = new Date(startMs).toISOString();
      if (!retrying) out('   the pause is longer than CATCHUP_MAX_HOURS (' + Math.round(MAX_MS / 3600e3) + ' h): only the messages since ' + dmyHm(startMs) + ' are read.');
    }
    try {
      if (!ON) out('   catch-up is OFF (CATCHUP: false in config.js): the messages of the pause are not read.');
      else if (!o.groupId) out('   catch-up needs TARGET_GROUP_ID in config.js: the messages of the pause are not read.');
      else {
        await Promise.race([o.startupDone || Promise.resolve(), sleep(60000)]); // the start-up restore (database) first
        await sleep(DELAY_MS);
        out('   reading the group messages of the pause ...');
        const seen = new Set();
        await scan(startMs, rec, seen);
        if (gap > 5 * 60000) { await sleep(SECOND_MS); await scan(startMs, rec, seen); } // late messages that WhatsApp Web delivered after the first look
        rec.found = seen.size;
        out('== CATCH-UP done: ' + rec.found + ' message(s) in the group during the pause: ' + rec.worked + ' worked on now' +
          (rec.already ? ', ' + rec.already + ' already done before' : '') + (rec.resets ? ', ' + rec.resets + ' old !reset skipped' : '') + (rec.noFile ? ', ' + rec.noFile + ' file(s) could NOT be downloaded (expired on the phone? tried once more at the next start)' : '') + (rec.errors - rec.noFile > 0 ? ', ' + (rec.errors - rec.noFile) + ' FAILED (tried once more at the next start)' : '') +
          (rec.capped ? '.  !! more messages than CATCHUP_MAX_MESSAGES (' + MAX_MSGS + '): the oldest were not read' : '') + '.  Live again.');
      }
      act.pauses.unshift(rec); act.pauses = act.pauses.slice(0, 50);
      wasLost = false;
      act.retryFrom = rec.errors && !retryFrom ? rec.firstError - 1000 : 0; // failed messages: looked at once more at the next start (never forever)
      lastBeatAt = now(); act.lastAlive = lastBeatAt; act.clean = false; caught = true;
      save(); saveDone(true);
    } catch (e) {
      out('   !! the group messages of the pause could not be read (' + e.message + '). The start of the pause stays saved; trying again in ' + Math.round(RETRY_MS / 1000) + ' s.');
      const t = setTimeout(() => { catching = false; catchUp(fromMs, why, true); }, RETRY_MS);
      if (t.unref) t.unref();
      return; // `catching` stays true until the retry starts
    }
    catching = false;
  }

  // Messages the live feed missed: look at the newest group messages again and work on the ones that were never handled.
  let sweeping = false, sweepTimer = null;
  async function sweep() {
    if (sweeping || !connected || !caught || catching || !o.groupId) return;
    sweeping = true;
    try {
      const chat = await o.client.getChatById(o.groupId);
      let limit = SWEEP_LOOK, list = [];
      for (;;) { // look back SWEEP_WINDOW_MINUTES in time (at least SWEEP_LOOKBACK messages): a bulk load can be much bigger than 40 messages
        list = (await chat.fetchMessages({ limit })) || [];
        list.sort((a, b) => a.timestamp - b.timestamp);
        const oldest = list[0];
        if (list.length < limit || limit >= 400 || !oldest || now() - oldest.timestamp * 1000 > SWEEP_SPAN) break; // reached back far enough in time
        limit = Math.min(limit * 3, 400);
      }
      const t = now();
      let n = 0;
      const jobs = [];
      for (const m of list) {
        if (t - m.timestamp * 1000 < SWEEP_AGE) continue;           // very new: the live event is probably still on its way
        const id = keyOf(m);
        if (!id || doneIds.has(id)) continue;
        if (o.isReset && o.isReset(m)) { markDone(id); continue; }    // an old !reset is never executed
        n++;
        jobs.push(enqueue(m, { late: true }));
      }
      if (n) {
        out('== SWEEP: ' + n + ' group message(s) the live feed had not delivered were found and are being worked on.');
        await Promise.all(jobs);
      }
    } catch (e) { /* the next sweep tries again */ }
    sweeping = false;
  }

  function beat() {
    saveDone();
    if (!connected || !caught) return;
    const t = now();
    if (lastBeatAt && t - lastBeatAt > Math.max(60000, BEAT_MS * 4)) { // the clock jumped: the PC slept or the program froze
      const from = lastBeatAt; lastBeatAt = t;
      catchUp(from, 'the PC was asleep or the program was frozen');
      return;
    }
    lastBeatAt = t; act.lastAlive = t; act.clean = false; save();
  }

  return {
    enqueue,
    start() {
      const last = Number(act.lastAlive) || 0;
      if (!last) out('== PAUSE TRACKER: first start with the tracker. From now on the time the script is active is saved; after a pause the missed group messages are read.');
      else out('== PAUSE TRACKER: the script was last active on ' + dmyHm(last) + '  (' + span(now() - last) + ' ago; ' +
        (act.clean ? 'it was stopped normally' : 'it was NOT stopped normally: window closed, crash, PC off or asleep') + ').');
      timer = setInterval(beat, BEAT_MS);
      if (timer.unref) timer.unref();
      if (ON && SWEEP_MS > 0) { sweepTimer = setInterval(sweep, SWEEP_MS); if (sweepTimer.unref) sweepTimer.unref(); }
    },
    onReady() {
      connected = true;
      const last = Number(act.lastAlive) || 0;
      if (!last) { act.lastAlive = lastBeatAt = now(); act.clean = false; caught = true; save(); return; }
      catchUp(last, wasLost ? 'the WhatsApp connection was lost' : act.clean ? 'the script was stopped' : 'the script was closed without a clean stop (window closed, crash, PC off or asleep)');
    },
    onDisconnect() { connected = false; caught = false; wasLost = true; },
    stop() { // synchronous: runs when the program exits
      if (connected && caught) act.lastAlive = now();
      act.clean = true;
      save(); saveDone(true);
    },
    beat, sweep, // for tests
    pipeline: pipe,
    info: () => ({ lastAlive: act.lastAlive, clean: act.clean, pauses: act.pauses.slice(), done: doneIds.size }),
  };
}

module.exports = { createCatchup, span, dmyHm };