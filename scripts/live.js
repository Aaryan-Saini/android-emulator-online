// One command to run Android Emulator Online: starts it in its own window (so it keeps running when this terminal
// closes), waits until it answers and opens it in the browser.
//   npm run live              start it, or just open it if it is already running
//   npm run live -- status    is it running, and how many phones are on?
//   npm run live -- stop      stop it and every phone
//   add --no-open to skip opening the browser, --pause-on-error to keep the window open if it fails to start
//   (npm run shortcut makes a desktop shortcut that runs this)
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const cfg = require('../server/config');
const { adb } = require('../server/adb');

const ROOT = path.join(__dirname, '..');
const URL = `http://localhost:${cfg.PORT}/`; // what the browser opens
// Where to check that it answers: the address the server listens on (127.0.0.1 unless HOST opens it wider).
const CHECK = `http://${cfg.HOST === '0.0.0.0' || cfg.HOST === '::' ? '127.0.0.1' : cfg.HOST}:${cfg.PORT}/`;
const WIN = process.platform === 'win32';
const args = process.argv.slice(2);
const action = args.find((a) => !a.startsWith('--')) || 'start';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const up = () => new Promise((resolve) => {
  const req = http.get(CHECK, { timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode < 500); });
  req.on('timeout', () => req.destroy());
  req.on('error', () => resolve(false));
});

async function phones() {
  const out = (await adb(null, ['devices'], { timeout: 5000 }).catch(() => ({ stdout: '' }))).stdout || '';
  const last = cfg.BASE_PORT + 2 * cfg.MAX_SLOTS;
  return out.split('\n').filter((l) => {
    const m = /^emulator-(\d+)\s+device/.exec(l.trim());
    return m && +m[1] >= cfg.BASE_PORT && +m[1] < last;
  }).length;
}

function openBrowser() {
  if (args.includes('--no-open')) return;
  const cmd = WIN ? ['cmd.exe', ['/d', '/c', 'start', '""', URL]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [URL]];
  spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

async function start() {
  if (await up()) {
    console.log(`Already running at ${URL}`);
    return openBrowser();
  }
  const runJs = path.join(ROOT, 'scripts', 'run.js');
  if (WIN) {
    // A minimized window of its own: open it to see the log, close it to stop the server.
    spawn('cmd.exe', ['/d', '/c', `start "Android Emulator Online" /min "${process.execPath}" "${runJs}"`],
      { cwd: ROOT, detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  } else {
    spawn(process.execPath, [runJs], { cwd: ROOT, detached: true, stdio: 'ignore' }).unref(); // run.js writes the log
  }
  process.stdout.write('Starting');
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await up()) {
      console.log(`\nRunning at ${URL}`);
      console.log(WIN ? 'It runs in the minimized "Android Emulator Online" window. Close that window, or run "npm run live -- stop", to stop it.'
        : 'Run "npm run live -- stop" to stop it.');
      console.log(`Log: ${path.join(cfg.DATA, 'logs', 'server.log')}`);
      return openBrowser();
    }
    if (i % 4 === 3) process.stdout.write('.');
  }
  console.log(`\nIt did not answer at ${URL} within 30 seconds. Run "npm start" to see why.`);
  process.exitCode = 1;
  if (args.includes('--pause-on-error')) { // the desktop shortcut's window would otherwise close before this can be read
    console.log('Press Enter to close.');
    process.stdin.once('data', () => process.exit(1));
  }
}

function stopServer() {
  if (WIN) {
    // The server is whatever listens on the port; its parent is the watcher (run.js), which is stopped first so it
    // doesn't start the server again.
    const ps = `$c = Get-NetTCPConnection -LocalPort ${cfg.PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $c) { 'none'; exit }
$s = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)"
$w = Get-CimInstance Win32_Process -Filter "ProcessId=$($s.ParentProcessId)"
if ($w -and $w.CommandLine -match 'run\\.js') { Stop-Process -Id $w.ProcessId -Force }
if ($s.CommandLine -match 'index\\.js') { Stop-Process -Id $s.ProcessId -Force; 'stopped' } else { 'other' }`;
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' }).trim();
  }
  try {
    execFileSync('pkill', ['-f', path.join(ROOT, 'scripts', 'run.js')]);
  } catch {}
  try {
    execFileSync('pkill', ['-f', path.join(ROOT, 'server', 'index.js')]);
    return 'stopped';
  } catch {
    return 'none';
  }
}

async function stop() {
  const r = stopServer();
  if (r === 'other') console.log(`Something else is using port ${cfg.PORT}; it is not Android Emulator Online, so it was left alone.`);
  else console.log(r === 'stopped' ? 'Server stopped.' : 'The server was not running.');
  await sleep(500);
  require('./stop-phones'); // prints what it stopped
}

async function status() {
  const running = await up();
  const n = await phones();
  console.log(running ? `Running at ${URL}` : 'Not running. Start it with "npm run live".');
  console.log(n ? `${n} phone(s) on.` : 'No phones on.');
}

({ start, stop, status }[action] || (() => {
  console.log('Use: npm run live [-- status | stop] [--no-open]');
  process.exitCode = 1;
}))();
