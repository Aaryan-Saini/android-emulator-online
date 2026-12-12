const crypto = require('crypto');
const net = require('net');
const { execFile } = require('child_process');

function run(file, args, { timeout = 60000, encoding = 'utf8', maxBuffer = 256 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, encoding, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

const newId = (bytes = 9) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ports on this PC that are forwarded into phones (screen helper, video) come from this fixed range, so each phone
// can block its apps from reaching them (see pool.isolate).
const FORWARD_PORTS = [27100, 27999];
let nextForward = FORWARD_PORTS[0];

const portFree = (port) =>
  new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });

async function freePort() {
  const [lo, hi] = FORWARD_PORTS;
  for (let i = 0; i <= hi - lo; i++) {
    const port = nextForward;
    nextForward = port >= hi ? lo : port + 1;
    if (await portFree(port)) return port;
  }
  throw new Error(`no free port between ${lo} and ${hi}`);
}

// Saving a file so a crash or power cut can never leave it half-written: write a temporary copy, keep the previous
// version as .bak, then swap the new one in. readJson() falls back to the .bak when the file is missing or damaged.
function writeFileSafe(file, text) {
  const fs = require('fs');
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    // An empty or unreadable current file must not replace a good .bak
    if (fs.existsSync(file) && fs.statSync(file).size > 0) fs.copyFileSync(file, `${file}.bak`);
  } catch {}
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      // Windows: an antivirus scan or a reader can hold the file for a moment.
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      const until = Date.now() + 50 * (i + 1);
      while (Date.now() < until); // tiny synchronous wait; callers are synchronous
    }
  }
}

function readJson(file, fallback) {
  const fs = require('fs');
  for (const f of [file, `${file}.bak`]) {
    try {
      const text = fs.readFileSync(f, 'utf8');
      if (text.trim()) return JSON.parse(text);
    } catch {}
  }
  return fallback;
}

function log(scope, ...args) {
  const t = new Date().toISOString().slice(11, 19);
  console.log(`${t} [${scope}]`, ...args);
}

module.exports = { run, newId, sha256, sleep, freePort, FORWARD_PORTS, writeFileSafe, readJson, log };
