// chrome-guard.js - makes sure the WhatsApp client never has MORE THAN ONE hidden Chrome.
//
// Why: whatsapp-web.js starts a Chrome for every client.initialize(). When a start fails (WhatsApp Web does not load, a stuck page, no internet / DNS),
// the library does not always close that Chrome: destroy() only closes a browser that is still registered and connected, and initialize() does not clean up
// after itself when it fails half-way. wa-listener.js then tries again every few minutes, so every failed try leaves one more Chrome behind (6-7 processes each),
// and so does every run that was stopped hard (VS Code "stop", closed window, crash, power cut). After a day there are dozens.
//
// How: every Chrome of the WhatsApp client is started with the same --user-data-dir (the login folder, WA_SESSION_DIR in config.js).
// So "kill every Chrome whose command line contains that folder" removes exactly those - and nothing else (your normal Chrome, the MOHRE / GDRFA Chrome stay).
// It works even when the library lost its handle on the browser, which a close() call cannot.
//
//   const guard = require('./chrome-guard');
//   guard.killProfileChrome(dir, 'why')     -> number of Chrome processes stopped (0 when none; never throws)

const { execFileSync } = require('child_process');

// PowerShell (Windows): the command line of a process is only available through CIM. The folder travels in an environment variable (no quoting problems with
// spaces or "!!!" in the path). Matching is case-insensitive.
const PS_KILL = [
  "$d = $env:WA_KILL_DIR;",
  "$k = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($d, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 });",
  "foreach ($p in $k) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }",
  "Write-Output $k.Count",
].join(' ');

function killProfileChrome(dir, why) {
  const d = String(dir || '').trim();
  if (!d) return 0; // never run without a folder: it would match every Chrome
  let n = 0;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_KILL], {
        env: Object.assign({}, process.env, { WA_KILL_DIR: d }), encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      });
      n = parseInt(String(out).trim().split(/\s+/).pop(), 10) || 0;
    } else {
      // macOS / Linux: only a process started WITH --user-data-dir=<folder> (an editor or a terminal that merely mentions the folder is left alone).
      // pgrep / pkill take a regular expression: the characters of the path that have a meaning in one are escaped. pkill exits 1 when there is none.
      const pat = '--user-data-dir=' + d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      try { n = String(execFileSync('pgrep', ['-f', '--', pat], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] })).split('\n').filter(Boolean).length; } catch (e) { n = 0; }
      if (n) { try { execFileSync('pkill', ['-9', '-f', '--', pat], { timeout: 10000, stdio: 'ignore' }); } catch (e) { /* already gone */ } }
    }
  } catch (e) {
    console.log('   (Chrome clean-up skipped' + (why ? ' [' + why + ']' : '') + ': ' + (e && e.message ? e.message.split('\n')[0] : e) + ')');
    return 0;
  }
  if (n) console.log('   Chrome clean-up' + (why ? ' [' + why + ']' : '') + ': ' + n + ' leftover Chrome process(es) of the WhatsApp client stopped.');
  return n;
}

module.exports = { killProfileChrome };
