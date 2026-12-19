// pipeline.js - handles WhatsApp messages in TWO STAGES so a bulk load is fast AND stays correct.
//
//   stage 1  PREPARE  (parallel, a few messages at the same time): download, save the file, OCR / read the PDF, run extractFields.
//                     Touches NO shared state (no rows, no pairing, no csv), so any number can run together.
//   stage 2  COMMIT   (strictly ONE at a time, in the order the messages ARRIVED): rows, pairing (first-in-first-out), csv, database.
//                     Cheap (milliseconds), so it never becomes the bottleneck.
//
// Why: pairing a lone UID with a lone LC depends on ORDER. Reading in parallel but committing in arrival order gives exactly the
// same result as the old one-message-at-a-time queue, in a fraction of the time (a slow 40-page PDF no longer holds back the OCR of
// the 29 photos behind it; they are read meanwhile and committed right after it).
//
// Also here:
//   * WINDOW      at most N messages are prepared ahead of the one being committed (memory stays small, even for a 1500-message catch-up)
//   * BARRIER     a "!reset" is a barrier: nothing behind it is prepared (= saved into the media folder) until the reset has been committed
//   * TIMEOUT     a reading that hangs (corrupt PDF, stuck worker) is given up after PREP_TIMEOUT_SECONDS instead of blocking everything for ever
//   * IN-FLIGHT   the same message arriving twice at the same time (live event + sweep + catch-up) is worked on once
//   * RETRY       a file that could not be downloaded is tried again (20 s, 1 min, 3 min, 10 min) while the script runs - before, a missed
//                 download was only ever looked at again after a restart
//   * EXPRESS     a plain mobile number / OTP typed as text (o.isExpress) does not take part in the UID <-> LC order: it is saved AS SOON AS IT IS READ,
//                 even while a long PDF in front of it is still being read (before it waited behind the whole PDF). Express messages keep their order
//                 among themselves (the OTP still comes after its number), and every commit - express or not - runs under one lock, one at a time.
//   * LOG BLOCKS  the console lines of one message are collected and printed together when it is committed, so the log reads message by message
//
// createPipeline(o):
//   o.keyOf(msg)               -> id string
//   o.isDone(id) / o.markDone(id)
//   o.prepare(msg)             -> Promise<prepared>           (stage 1)
//   o.commit(msg, prepared, opts) -> Promise<'retry' | anything> (stage 2; 'retry' = not finished, may be tried again; opts.late = a retry round)
//   o.isHeavy(msg)             -> true when stage 1 is slow (a file): only those use one of the CONCURRENCY slots
//   o.isBarrier(msg)           -> true for "!reset"
//   o.isExpress(msg, prepared) -> true for a message that may be saved ahead of earlier slow files (text with only a mobile number / OTP)
//   o.concurrency, o.window, o.timeoutMs, o.retryDelaysMs, o.maxAttempts, o.sleep, o.log
// returns { enqueue(msg, opts) -> Promise<'done' | 'retry' | 'error' | 'dup'>, stats() }

const { AsyncLocalStorage } = require('async_hooks');

// ---- console lines of a message in stage 1 are kept back and printed together at its commit ----
const als = new AsyncLocalStorage();
const realLog = console.log.bind(console);
if (!console.log.__pipelinePatched) {
  const patched = (...a) => { const s = als.getStore(); if (s && s.buf) s.buf.push(a); else realLog(...a); };
  patched.__pipelinePatched = true;
  console.log = patched;
}

function createPipeline(o) {
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const out = o.log || ((...a) => realLog(...a));
  const CONC = Math.max(1, o.concurrency || 1);
  const WINDOW = Math.max(1, o.window || CONC * 4);
  const TIMEOUT = o.timeoutMs > 0 ? o.timeoutMs : 420e3;
  const RETRY = Array.isArray(o.retryDelaysMs) ? o.retryDelaysMs : [20e3, 60e3, 180e3, 600e3];
  const MAX_TRIES = o.maxAttempts > 0 ? o.maxAttempts : RETRY.length + 1;
  const isHeavy = o.isHeavy || (() => true);
  const isBarrier = o.isBarrier || (() => false);

  let seq = 0, committed = 0;                // committed = highest sequence number whose commit has finished
  let barrierSeq = 0, barrierDone = 0;       // the last barrier enqueued / the last barrier committed
  let active = 0;                            // heavy prepares running now
  const slotWaiters = [], commitWaiters = [];
  const inflight = new Map();                // id -> promise
  const tries = new Map();                   // id -> number of attempts that ended in 'retry'
  const st = { prepared: 0, committed: 0, timeouts: 0, retries: 0, gaveUp: 0, maxAhead: 0 };

  const wakeCommit = () => { for (const w of commitWaiters.splice(0)) w(); };
  const untilCommitted = (cond) => new Promise((res) => { const chk = () => (cond() ? res() : commitWaiters.push(chk)); chk(); });
  const takeSlot = () => new Promise((res) => { if (active < CONC) { active++; res(); } else slotWaiters.push(res); });
  const freeSlot = () => { const n = slotWaiters.shift(); if (n) n(); else active--; };

  async function runPrepare(msg, ctx, mySeq, barrierBefore, heavy) {
    // not too far ahead of the message being committed, and never past a "!reset" that is not committed yet
    await untilCommitted(() => (!heavy || mySeq <= committed + WINDOW) && barrierDone >= barrierBefore); // text is cheap: only a "!reset" in front of it holds it back
    if (heavy) await takeSlot();
    try {
      st.maxAhead = Math.max(st.maxAhead, mySeq - committed);
      const work = als.run(ctx, () => Promise.resolve().then(() => o.prepare(msg)));
      let timer;
      const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('reading took longer than ' + Math.round(TIMEOUT / 1000) + ' s - given up')), TIMEOUT); if (timer.unref) timer.unref(); });
      work.catch(() => {}); // a late failure after the time limit is not an unhandled rejection
      try { const r = await Promise.race([work, limit]); st.prepared++; return { ok: true, value: r }; }
      catch (e) { if (/given up$/.test(e.message)) st.timeouts++; return { ok: false, error: e }; }
      finally { clearTimeout(timer); }
    } finally { if (heavy) freeSlot(); }
  }

  let commitChain = Promise.resolve();
  let lockChain = Promise.resolve(), lightPrev = Promise.resolve();
  const withLock = (fn) => { const r = lockChain.then(fn, fn); lockChain = r.catch(() => {}); return r; }; // commits never overlap (they share the listener's "current message")

  function enqueue(msg, opts) {
    opts = opts || {};
    const id = o.keyOf(msg);
    if (id) {
      if (o.isDone(id)) return Promise.resolve('dup');
      if (inflight.has(id)) return Promise.resolve('dup');
    }
    const mySeq = ++seq;
    const barrier = isBarrier(msg);
    const barrierBefore = barrierSeq;      // this message waits for the last barrier before it
    if (barrier) barrierSeq = mySeq;
    const ctx = { buf: [] };
    const prep = runPrepare(msg, ctx, mySeq, barrierBefore, !barrier && isHeavy(msg));

    // a text message may be an EXPRESS one: saved at once, ahead of slower files in front of it (but in order among the express ones)
    const light = !barrier && !isHeavy(msg) && typeof o.isExpress === 'function';
    let express = null;
    if (light) {
      const before = lightPrev;
      express = (async () => {
        await before;                                   // earlier text messages were looked at first
        const pr = await prep;
        if (!pr.ok || !o.isExpress(msg, pr.value)) return null;
        await untilCommitted(() => barrierDone >= barrierBefore);
        const lines = ctx.buf || []; ctx.buf = null;
        for (const a of lines) realLog(...a);
        let result = 'error';
        try { const r = await withLock(() => o.commit(msg, pr.value, opts)); result = r === 'retry' ? 'retry' : 'done'; }
        catch (e) { out('   Error: ' + e.message); }
        return result;
      })();
      express.catch(() => {});
      lightPrev = express.then(() => {}, () => {});
    }

    const p = new Promise((resolve) => {
      commitChain = commitChain.then(async () => {
        let result = 'error';
        try {
          const ex = express ? await express : null;
          if (ex) { result = ex; }                          // already saved by the express lane
          else {
          const pr = await prep;
          const lines = ctx.buf || []; ctx.buf = null;
          for (const a of lines) realLog(...a);           // what stage 1 said about this message, in one block
          if (!pr.ok) {
            out('   Error: ' + pr.error.message);
            result = /given up$/.test(pr.error.message) ? 'retry' : 'error';
            if (o.onFailed) { try { await o.onFailed(msg, pr.error); } catch (e) { /* ignore */ } }
          } else {
            const r = await withLock(() => o.commit(msg, pr.value, opts));
            result = r === 'retry' ? 'retry' : 'done';
          }
          }
        } catch (e) { out('   Error: ' + e.message); result = 'error'; }
        if (result === 'done' && id) o.markDone(id);
        committed = mySeq; if (barrier) barrierDone = mySeq; st.committed++;
        wakeCommit();
        resolve(result);
      });
    });
    if (id) inflight.set(id, p);
    p.then((result) => {
      if (id) inflight.delete(id);
      if (!id || (result !== 'retry' && result !== 'error')) { tries.delete(id); return; }
      const n = (tries.get(id) || 0) + 1; tries.set(id, n);
      if (result === 'error' && n < MAX_TRIES) return;   // the sweep / next catch-up looks at it again
      if (opts.noAutoRetry && n < MAX_TRIES) return;     // catch-up has its own retry rounds
      if (n >= MAX_TRIES) {
        st.gaveUp++; tries.delete(id); o.markDone(id);
        out('   !! giving up on a message that could not be worked on after ' + n + ' tries (message ' + String(id).slice(-12) + '). It may have expired on the phone: if it is a file, ask for it to be sent again.');
        return;
      }
      st.retries++;
      const wait = RETRY[Math.min(n - 1, RETRY.length - 1)];
      const t = setTimeout(() => { enqueue(msg, Object.assign({}, opts, { late: true })); }, wait);
      if (t.unref) t.unref();
    });
    return p;
  }

  return { enqueue, stats: () => Object.assign({ inflight: inflight.size, ahead: seq - committed, active }, st), _sleep: sleep };
}

module.exports = { createPipeline, als, realLog };