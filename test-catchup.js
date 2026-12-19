// test-catchup.js - checks the pause tracker / catch-up (catchup.js) with a fake WhatsApp group.   node test-catchup.js
const fs = require('fs'), os = require('os'), path = require('path');
const { createCatchup, span } = require('./catchup');
let fails = 0; const ok = (c, m) => { console.log((c ? '  OK    ' : '  FAIL  ') + m); if (!c) fails++; };
const H = 3600e3, MIN = 60e3;
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cu-'));
const msg = (n, tsMs, body, extra) => Object.assign({ id: { id: 'M' + n, _serialized: 'false_G@g.us_M' + n }, timestamp: Math.floor(tsMs / 1000), body: body || 'UID ' + (200000000 + n), hasMedia: false, fromMe: false }, extra || {});
function fake(chatMsgs) { return { getChatById: async () => ({ fetchMessages: async ({ limit }) => chatMsgs.slice(-limit) }) }; }
const T0 = 1_800_000_000_000; // fixed "now" base
function build(dir, o) {
  const handled = [], logs = [];
  let clock = o.clock || T0;
  const c = createCatchup(Object.assign({
    client: fake(o.msgs || []), groupId: 'G@g.us', handle: async (m) => { handled.push(m.id.id); }, fixId() {}, dir, startupDone: Promise.resolve(),
    cfg: Object.assign({ CATCHUP_DELAY_SECONDS: 0, CATCHUP_SECOND_PASS_SECONDS: 0, HEARTBEAT_SECONDS: 15 }, o.cfg || {}),
    isReset: (m) => /^!reset$/i.test(m.body || ''), now: () => clock, sleep: () => Promise.resolve(), log: (s) => logs.push(s),
  }, o.extra || {}));
  return { c, handled, logs, setClock: (t) => { clock = t; } };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (d, f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));

(async () => {
  console.log('1) first start ever: nothing to catch up, the tracker starts');
  let d = mkdir(); let b = build(d, { msgs: [msg(1, T0 - 5 * H)] });
  b.c.start(); b.c.onReady(); await wait(20);
  ok(b.handled.length === 0, 'no old message is worked on');
  ok(read(d, 'listener-activity.json').lastAlive === T0, 'last active time saved');

  console.log('2) the script is run again 18 h 33 min later');
  const lastAlive = T0 - 1; // saved above (T0), now moves
  b = build(d, { clock: T0 + 18 * H + 33 * MIN, msgs: [msg(1, T0 - 5 * H), msg(2, T0 + 1 * H), msg(3, T0 + 2 * H), msg(4, T0 + 10 * H, '!reset', { fromMe: true }), msg(5, T0 + 17 * H)] });
  b.c.start(); b.c.onReady(); await wait(50);
  ok(JSON.stringify(b.handled) === '["M2","M3","M5"]', 'only the messages of the pause, oldest first: ' + b.handled.join(','));
  ok(b.logs.some((l) => /PAUSE: the script was not active from .* to .* {2}\(18 h 33 min\)/.test(l)), 'pause printed with dates and length: ' + (b.logs.find((l) => /PAUSE:/.test(l)) || '').trim());
  ok(b.logs.some((l) => /old "!reset".*NOT executed/.test(l)), 'the old !reset was NOT executed');
  const a = read(d, 'listener-activity.json');
  ok(a.pauses.length === 1 && a.pauses[0].minutes === 18 * 60 + 33 && a.pauses[0].worked === 3 && a.pauses[0].resets === 1, 'pause saved: ' + JSON.stringify(a.pauses[0]));
  ok(a.lastAlive === T0 + 18 * H + 33 * MIN, 'last active time moved to now only AFTER the catch-up');
  ok(read(d, 'processed-messages.json').includes('false_G@g.us_M5'), 'handled ids are remembered');

  console.log('3) the same messages come again live / in the next catch-up: never twice');
  const before = b.handled.length;
  await b.c.enqueue(msg(2, T0 + 1 * H)); await b.c.enqueue(msg(5, T0 + 17 * H));
  ok(b.handled.length === before, 'live duplicates are ignored');

  console.log('4) a message fails during the catch-up: it gets ONE more try at the next start, finished ones are not redone');
  d = mkdir(); fs.writeFileSync(path.join(d, 'listener-activity.json'), JSON.stringify({ lastAlive: T0, clean: false, pauses: [] }));
  let boom = true; const handled4 = [];
  const h4 = async (m) => { if (m.id.id === 'M12' && boom) throw new Error('crash'); handled4.push(m.id.id); };
  const msgs4 = [msg(11, T0 + 1 * H), msg(12, T0 + 2 * H), msg(13, T0 + 2.5 * H)];
  b = build(d, { clock: T0 + 3 * H, msgs: msgs4, extra: { handle: h4 } });
  b.c.start(); b.c.onReady(); await wait(50);
  ok(handled4.join() === 'M11,M13', 'M11 and M13 done, M12 failed');
  ok(b.logs.some((l) => /1 FAILED/.test(l)), 'the failure is reported');
  b.c.stop(); boom = false;
  b = build(d, { clock: T0 + 5 * H, msgs: msgs4, extra: { handle: h4 } });
  b.c.start(); b.c.onReady(); await wait(50);
  ok(handled4.join() === 'M11,M13,M12', 'next start: only the failed M12 is done again: ' + handled4.join());
  b.c.stop();
  b = build(d, { clock: T0 + 6 * H, msgs: msgs4, extra: { handle: h4 } });
  b.c.start(); b.c.onReady(); await wait(50);
  ok(handled4.length === 3, 'and nothing is repeated after that');

  console.log('5) the pause is longer than CATCHUP_MAX_HOURS: capped');
  d = mkdir(); fs.writeFileSync(path.join(d, 'listener-activity.json'), JSON.stringify({ lastAlive: T0, clean: true, pauses: [] }));
  b = build(d, { clock: T0 + 10 * 24 * H, cfg: { CATCHUP_MAX_HOURS: 72 }, msgs: [msg(21, T0 + 1 * H), msg(22, T0 + 10 * 24 * H - 10 * H)] });
  b.c.start(); b.c.onReady(); await wait(50);
  ok(JSON.stringify(b.handled) === '["M22"]', 'only the last 72 h are read: ' + b.handled.join());
  ok(b.logs.some((l) => /longer than CATCHUP_MAX_HOURS/.test(l)), 'cap announced');
  ok(/10 d 0 h 0 min/.test(b.logs.find((l) => /PAUSE:/.test(l))), 'pause length: ' + span(10 * 24 * H));

  console.log('6) WhatsApp cannot be read at that moment: the pause start is KEPT, it tries again');
  d = mkdir(); fs.writeFileSync(path.join(d, 'listener-activity.json'), JSON.stringify({ lastAlive: T0, clean: true, pauses: [] }));
  let fail = true; const cl = { getChatById: async () => { if (fail) throw new Error('chat not loaded'); return { fetchMessages: async () => [msg(31, T0 + H)] }; } };
  b = build(d, { clock: T0 + 2 * H, extra: { client: cl, cfg: { CATCHUP_DELAY_SECONDS: 0, CATCHUP_SECOND_PASS_SECONDS: 0, CATCHUP_RETRY_SECONDS: 0.05 } } });
  b.c.start(); b.c.onReady(); await wait(30);
  ok(read(d, 'listener-activity.json').lastAlive === T0, 'lastAlive NOT moved while the group could not be read');
  fail = false; await wait(200);
  ok(b.handled.join() === 'M31', 'the retry worked on the message');
  ok(read(d, 'listener-activity.json').lastAlive === T0 + 2 * H, 'now moved on');

  console.log('7) the PC went to sleep for 40 min while the script was running');
  d = mkdir(); b = build(d, { msgs: [msg(41, T0 + 20 * MIN)] });
  b.c.start(); b.c.onReady(); await wait(10);
  b.setClock(T0 + 10 * 1000); b.c.beat();
  b.setClock(T0 + 40 * MIN); b.c.beat(); await wait(50);
  ok(b.logs.some((l) => /PAUSE:.*asleep or the program was frozen/.test(l)), 'the clock jump is a pause: ' + (b.logs.find((l) => /asleep/.test(l)) || '').trim());
  ok(b.handled.join() === 'M41', 'the message of that time was worked on');

  console.log('8) WhatsApp connection lost in the middle of a run, then back');
  d = mkdir(); b = build(d, { msgs: [msg(51, T0 + 30 * MIN)] });
  b.c.start(); b.c.onReady(); await wait(10);
  b.setClock(T0 + 15e3); b.c.beat(); b.setClock(T0 + 30e3); b.c.beat();
  b.c.onDisconnect(); b.setClock(T0 + 50 * MIN); b.c.beat(); // the heartbeat does not move while disconnected
  ok(read(d, 'listener-activity.json').lastAlive === T0 + 30e3, 'while disconnected the last active time stays');
  b.c.onReady(); await wait(50);
  ok(b.logs.some((l) => /connection was lost/.test(l)) && b.handled.join() === 'M51', 'reconnect catches up from the disconnection');

  console.log('9) CATCHUP: false');
  d = mkdir(); fs.writeFileSync(path.join(d, 'listener-activity.json'), JSON.stringify({ lastAlive: T0, clean: true, pauses: [] }));
  b = build(d, { clock: T0 + 2 * H, cfg: { CATCHUP: false }, msgs: [msg(61, T0 + H)] });
  b.c.start(); b.c.onReady(); await wait(30);
  ok(b.handled.length === 0 && b.logs.some((l) => /catch-up is OFF/.test(l)), 'pause is still noted, messages are not read');
  ok(read(d, 'listener-activity.json').pauses.length === 1, 'pause recorded');

  console.log(fails ? '\n' + fails + ' CHECK(S) FAILED' : '\nAll checks passed.');
  process.exit(fails ? 1 : 0);
})();
