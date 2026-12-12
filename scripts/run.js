// Runs the Android Emulator Online server and starts it again within a second if it ever stops unexpectedly. Phones and sessions
// survive server restarts, so visitors only see a brief "Reconnecting".   npm start
// Its output also goes to data/logs/server.log (the previous run's is kept as server.old.log).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DATA } = require('../server/config');

const server = path.join(__dirname, '..', 'server', 'index.js');
const LOG = path.join(DATA, 'logs', 'server.log');
let child = null;
let stopping = false;
let restarts = [];

fs.mkdirSync(path.dirname(LOG), { recursive: true });
try {
  fs.renameSync(LOG, LOG.replace(/\.log$/, '.old.log'));
} catch {}
const logFile = fs.createWriteStream(LOG, { flags: 'a' });
const tee = (out) => (chunk) => {
  out.write(chunk);
  logFile.write(chunk);
};

function start() {
  child = spawn(process.execPath, [server, ...process.argv.slice(2)], { stdio: ['inherit', 'pipe', 'pipe'] });
  child.stdout.on('data', tee(process.stdout));
  child.stderr.on('data', tee(process.stderr));
  child.on('exit', (code, signal) => {
    if (stopping) return process.exit(code || 0);
    // Code 98: the server found its port taken by another program. Starting it again would only fail again every
    // few seconds forever, so the watcher gives up and says why (scripts/live.js picks a free port on its own).
    if (code === 98) {
      tee(process.stdout)(`${new Date().toISOString().slice(11, 19)} [watcher] the port is already in use by another program; not starting again\n`);
      return process.exit(1);
    }
    const now = Date.now();
    restarts = restarts.filter((t) => now - t < 60000).concat(now);
    const wait = restarts.length > 5 ? 10000 : 1000; // back off if it keeps failing
    tee(process.stdout)(`${new Date().toISOString().slice(11, 19)} [watcher] server stopped (${signal || `code ${code}`}); starting it again in ${wait / 1000}s\n`);
    setTimeout(start, wait);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopping = true;
    if (child) child.kill(sig);
    else process.exit(0);
  });
}

start();
