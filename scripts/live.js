// One command to run Android Emulator Online: starts it in its own window (so it keeps running when this terminal
// closes), waits until it answers and opens it in the browser. The desktop shortcut runs this.
//   npm run live              start it, or just open it if it is already running
//   npm run live -- status    is it running, and how many phones are on?
//   npm run live -- stop      stop it and every phone
//   add --no-open to skip opening the browser, --pause-on-error to keep the window open if it fails to start
// The port: the configured one (PORT, 3000 by default) when it is free. If another program already uses it, the next
// free port is taken instead, and remembered in data/live.json so status, stop and the next start find it.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const { spawn, spawnSync, execFileSync } = require('child_process');
process.env.HANDSET_ALLOW_NO_SDK = '1';
const cfg = require('../server/config');
const { adb } = require('../server/adb');

const ROOT = path.join(__dirname, '..');
const LIVE_FILE = path.join(cfg.DATA, 'live.json');
// Where to check that it answers: the address the server listens on (127.0.0.1 unless HOST opens it wider).
const CHECK_HOST = cfg.HOST === '0.0.0.0' || cfg.HOST === '::' ? '127.0.0.1' : cfg.HOST;
const urlFor = (port) => `http://localhost:${port}/`; // what the browser opens
const WIN = process.platform === 'win32';
const args = process.argv.slice(2);
const action = args.find((a) => !a.startsWith('--')) || 'start';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function savedPort() {
  try {
    const { port } = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8'));
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}
function rememberPort(port) {
  try {
    fs.mkdirSync(cfg.DATA, { recursive: true });
    fs.writeFileSync(LIVE_FILE, `${JSON.stringify({ port }, null, 2)}\n`);
  } catch {}
}
// The ports it may be on: the configured one first, then the one it moved to last time.
const knownPorts = () => [...new Set([cfg.PORT, savedPort()].filter(Boolean))];

// Is Android Emulator Online answering on this port? (Not just anything: another program may use the port.)
const ours = (port) =>
  new Promise((resolve) => {
    const req = http.get({ host: CHECK_HOST, port, path: '/api/status', timeout: 2000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        if (body.length < 8192) body += c;
      });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          resolve(j.app === 'android-emulator-online' || Boolean(j.pool && typeof j.pool.busy === 'number') || (res.statusCode === 503 && j.starting === true));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });

// Does anything accept connections on this port? Checked on both loopback addresses, because "localhost" in the
// browser may mean either, and another program may hold just one of them.
const answers = (port, host) =>
  new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(800, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
async function portFree(port) {
  if ((await answers(port, '127.0.0.1')) || (await answers(port, '::1'))) return false;
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, cfg.HOST, () => srv.close(() => resolve(true)));
  });
}

// The port it is running on now, or null.
async function runningPort() {
  for (const p of knownPorts()) if (await ours(p)) return p;
  return null;
}
// A free port to start on: the configured one, else last time's, else the next free one after the configured one.
async function pickPort() {
  const known = knownPorts();
  for (const p of known) if (await portFree(p)) return p;
  for (let p = cfg.PORT + 1; p < Math.min(cfg.PORT + 100, 65536); p++) if (!known.includes(p) && (await portFree(p))) return p;
  return null;
}

// Is this project's server process running (even if it is too busy to answer right now)? Then it must not be started
// a second time: a second copy on another port would take over the phones and stop the running ones.
function serverProcessRunning() {
  const target = path.join(ROOT, 'server', 'index.js').toLowerCase();
  try {
    if (WIN) {
      const ps = `@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($env:AEO_TARGET) }).Count`;
      return Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 20000, env: { ...process.env, AEO_TARGET: target } }).trim()) > 0;
    }
    execFileSync('pgrep', ['-f', path.join(ROOT, 'server', 'index.js')], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function phones() {
  if (!cfg.ADB || !fs.existsSync(cfg.ADB)) return 0;
  const out = (await adb(null, ['devices'], { timeout: 5000 }).catch(() => ({ stdout: '' }))).stdout || '';
  const last = cfg.BASE_PORT + 2 * cfg.MAX_SLOTS;
  return out.split('\n').filter((l) => {
    const m = /^emulator-(\d+)\s+device/.exec(l.trim());
    return m && +m[1] >= cfg.BASE_PORT && +m[1] < last;
  }).length;
}

function hasSetup() {
  if (!cfg.SDK || !cfg.ADB || !fs.existsSync(cfg.ADB) || !cfg.EMULATOR || !fs.existsSync(cfg.EMULATOR) || !cfg.AAPT2 || !fs.existsSync(cfg.AAPT2)) return false;
  if (!fs.existsSync(cfg.EMULATOR_FILE)) return false;
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(cfg.EMULATOR_FILE, 'utf8'));
  } catch {
    return false;
  }
  const avds = [...new Set([meta.avd, ...Object.values(meta.phones || {})].filter(Boolean))];
  if (!avds.length) return false;
  const avdHome = process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
  return avds.every((avd) => fs.existsSync(path.join(avdHome, `${avd}.avd`, 'snapshots', cfg.SNAPSHOT)));
}

function openBrowser(port) {
  if (args.includes('--no-open')) return;
  const url = urlFor(port);
  const cmd = WIN ? ['cmd.exe', ['/d', '/c', 'start', '""', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function failed(message) {
  console.log(message);
  process.exitCode = 1;
  if (args.includes('--pause-on-error')) { // the desktop shortcut's window would otherwise close before this can be read
    console.log('Press Enter to close.');
    process.stdin.once('data', () => process.exit(1));
  }
}

async function start() {
  const live = await runningPort();
  if (live) {
    console.log(`Already running at ${urlFor(live)}`);
    return openBrowser(live);
  }
  if (serverProcessRunning()) {
    // Running but not answering yet (still starting, or very busy): wait for it instead of starting another copy.
    process.stdout.write('It is already starting, waiting for it');
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const p = await runningPort();
      if (p) {
        console.log(`\nRunning at ${urlFor(p)}`);
        return openBrowser(p);
      }
      if (i % 4 === 3) process.stdout.write('.');
    }
    return failed('\nIt is running but does not answer. Open its window to see why, or run "npm run live -- stop" and start it again.');
  }
  if (!hasSetup()) {
    console.log('First-time setup has not finished yet. Running setup now (once)...');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'setup.js'), '--no-shortcut'], { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) return failed('\nSetup did not finish. Fix the issue above and open Android Emulator Online again.');
    cfg.refreshSdk(cfg.findSdk());
  }
  if (!cfg.SDK) {
    return failed('Android SDK not found. Install Android Studio (with platform-tools, emulator, build-tools and an Android 15 system image) or set ANDROID_HOME, then open this again.');
  }
  const port = await pickPort();
  if (!port) return failed(`Ports ${cfg.PORT} to ${cfg.PORT + 99} are all in use by other programs. Close one, or set another PORT.`);
  if (port !== cfg.PORT) {
    console.log(`Port ${cfg.PORT} is used by another program, so Android Emulator Online starts on port ${port} instead.`);
    console.log('(The browser keeps "Your apps" and your colours per address, so this address starts with its own list.)');
  }
  rememberPort(port);
  const env = { ...process.env, PORT: String(port) };
  const runJs = path.join(ROOT, 'scripts', 'run.js');
  if (WIN) {
    // A minimized window of its own: open it to see the log, close it to stop the server.
    spawn('cmd.exe', ['/d', '/c', `start "Android Emulator Online" /min "${process.execPath}" "${runJs}"`],
      { cwd: ROOT, env, detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  } else {
    spawn(process.execPath, [runJs], { cwd: ROOT, env, detached: true, stdio: 'ignore' }).unref(); // run.js writes the log
  }
  process.stdout.write('Starting');
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await ours(port)) {
      console.log(`\nRunning at ${urlFor(port)}`);
      console.log(WIN ? 'It runs in the minimized "Android Emulator Online" window. Close that window, or run "npm run live -- stop", to stop it.'
        : 'Run "npm run live -- stop" to stop it.');
      console.log(`Log: ${path.join(cfg.DATA, 'logs', 'server.log')}`);
      return openBrowser(port);
    }
    if (i % 4 === 3) process.stdout.write('.');
  }
  failed(`\nIt did not answer at ${urlFor(port)} within 30 seconds. Run "npm start" to see why.`);
}

function stopServer(port) {
  if (WIN) {
    // The server is whatever listens on the port; its parent is the watcher (run.js), which is stopped first so it
    // doesn't start the server again.
    const ps = `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $c) { 'none'; exit }
$s = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)"
$w = Get-CimInstance Win32_Process -Filter "ProcessId=$($s.ParentProcessId)"
if ($s.CommandLine -and $s.CommandLine.ToLower().Contains($env:AEO_TARGET)) {
  if ($w -and $w.CommandLine -match 'run\\.js') { Stop-Process -Id $w.ProcessId -Force }
  Stop-Process -Id $s.ProcessId -Force; 'stopped'
} else { 'other' }`;
    // Only this project's server counts: another program's index.js or run.js on that port is left alone.
    const target = path.join(ROOT, 'server', 'index.js').toLowerCase();
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', env: { ...process.env, AEO_TARGET: target } }).trim();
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
  const port = (await runningPort()) || savedPort() || cfg.PORT;
  const r = stopServer(port);
  if (r === 'other') console.log(`Something else is using port ${port}; it is not Android Emulator Online, so it was left alone.`);
  else console.log(r === 'stopped' ? 'Server stopped.' : 'The server was not running.');
  await sleep(500);
  require('./stop-phones'); // prints what it stopped
}

async function status() {
  const port = await runningPort();
  const n = await phones();
  console.log(port ? `Running at ${urlFor(port)}` : 'Not running. Start it with "npm run live".');
  console.log(n ? `${n} phone(s) on.` : 'No phones on.');
}

module.exports = { ours, portFree, runningPort, pickPort, serverProcessRunning, hasSetup }; // for checks; running it does the work below

if (require.main === module) {
  ({ start, stop, status }[action] || (() => {
    console.log('Use: npm run live [-- status | stop] [--no-open]');
    process.exitCode = 1;
  }))();
}
