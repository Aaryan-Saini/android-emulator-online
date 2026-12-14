const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream');
const { WebSocketServer } = require('ws');
const cfg = require('./config');
const store = require('./store');
const { DevicePool } = require('./pool');
const { SessionManager } = require('./sessions');
const { screencap } = require('./adb');
const { log, readJson: readJsonFile, writeFileSafe } = require('./util');

const pool = new DevicePool();
const sessions = new SessionManager(pool);
let ready = false; // true once the phones and sessions from before a restart are taken back (see route())

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};
const FONT = path.join(cfg.ROOT, 'node_modules', '@fontsource-variable', 'geist', 'files', 'geist-latin-wght-normal.woff2');

function clientIp(req) {
  if (process.env.TRUST_PROXY && req.headers['x-forwarded-for']) return req.headers['x-forwarded-for'].split(',')[0].trim();
  return req.socket.remoteAddress;
}

// Someone using Android Emulator Online on the PC it runs on (http://localhost:PORT) may manage every app's accounts, from any
// browser. Visitors through a tunnel or reverse proxy also connect from this PC, so they are told apart by the
// address they typed (Host) and the forwarding headers those add; they still need the uploader's key.
function localAdmin(req) {
  if (!cfg.LOCAL_ADMIN) return false;
  if (!/^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress || '')) return false;
  const h = req.headers;
  if (h['x-forwarded-for'] || h.forwarded || h['x-real-ip'] || h['cf-connecting-ip'] || h['x-forwarded-host'] || h['x-forwarded-proto'] || h.via || h['cf-ray']) return false;
  const isLocalName = (v) => v === 'localhost' || v === '127.0.0.1' || v === '[::1]';
  if (!isLocalName(String(h.host || '').toLowerCase().replace(/:\d+$/, ''))) return false;
  // A request sent by a page of another website (or of a tunnel's public address) carries that page's address in
  // Origin: it is not someone using this PC directly.
  if (h.origin) {
    try {
      if (!isLocalName(new URL(h.origin).host.toLowerCase().replace(/:\d+$/, ''))) return false;
    } catch {
      return false; // Origin "null" or unreadable
    }
  }
  return true;
}

// This PC's remembered phone settings (Phone menu, "Make default").
const DEFAULTS_FILE = path.join(cfg.DATA, 'defaults.json');
function readDefaults() {
  const v = readJsonFile(DEFAULTS_FILE, {});
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(data);
}

function readJson(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request is too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        // A body like "null" or "5" would crash the routes that read fields from it (a 500 instead of a clear 400).
        if (!value || typeof value !== 'object') throw new Error('not an object');
        resolve(value);
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendFile(res, file, { cache = 'no-cache', download } = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: 'Not found' });
    const headers = { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache };
    if (download) headers['Content-Disposition'] = `attachment; filename="${download}"`;
    res.writeHead(200, headers);
    if (res.req && res.req.method === 'HEAD') return res.end();
    // If the file disappears while it is being sent (for example the app is deleted), end the response quietly
    // instead of leaving the browser waiting on a half-sent file.
    pipeline(fs.createReadStream(file), res, () => {});
  });
}

function serveStatic(res, rel) {
  const file = path.resolve(cfg.PUBLIC_DIR, `.${rel}`);
  if (!file.startsWith(cfg.PUBLIC_DIR + path.sep)) return json(res, 404, { error: 'Not found' });
  sendFile(res, file);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  const m = (re) => p.match(re);
  let r;

  // Another website open in the same browser must not be able to change anything here (start phones, upload apps,
  // change accounts) by sending requests to this PC. Browsers label such requests "cross-site".
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: 'Not allowed from another website.' });

  // ---------- pages ----------
  // HEAD (sent by link checkers and some browsers) is answered like GET, without the body.
  const read = req.method === 'GET' || req.method === 'HEAD';
  if (read && p === '/') return serveStatic(res, '/index.html');
  if (read && m(/^\/app\/[\w-]+\/?$/)) return serveStatic(res, '/app.html');
  if (read && m(/^\/duo\/[\w-]+\/?$/)) return serveStatic(res, '/duo.html'); // two phones side by side
  if (read && p === '/favicon.ico') return serveStatic(res, '/assets/favicon.svg');
  if (read && p === '/assets/fonts/geist.woff2') return sendFile(res, FONT, { cache: 'public, max-age=31536000, immutable' });
  if (read && p.startsWith('/assets/')) return serveStatic(res, p);

  // Right after a (re)start, until the phones and sessions still running are taken back, nothing may ask for a
  // phone: the pool would believe there are none and could start one on a port that is still taken, or a page
  // could lose its session. The pages wait a moment and ask again.
  if (!ready && p.startsWith('/api/')) return json(res, 503, { error: 'Starting up, one moment', starting: true, app: 'android-emulator-online' });

  // ---------- apps ----------
  if (p === '/api/apps' && req.method === 'POST') {
    let name;
    try {
      name = decodeURIComponent(req.headers['x-file-name'] || 'app.apk');
    } catch {
      return json(res, 400, { error: 'The file name could not be read.' }); // a broken % code used to end in a 500
    }
    const result = await store.createFromUpload(req, name);
    // It is opened right away: start installing it on a spare phone now, while the browser moves to its page.
    const meta = result && result.app && store.get(result.app.id);
    if (meta) sessions.prepareFor(meta);
    return json(res, 201, result);
  }
  // The phone settings last chosen on this PC (kind of phone, phone or tablet screen, orientation), so every
  // browser and window here, the desktop shortcut's included, opens phones the same way (2026-12-11).
  if (p === '/api/defaults') {
    if (req.method === 'GET') return json(res, 200, { defaults: localAdmin(req) ? readDefaults() : {} });
    if (req.method === 'PUT') {
      const site = req.headers['sec-fetch-site'];
      if (!localAdmin(req) || (site && site !== 'same-origin')) return json(res, 403, { error: 'Only from this computer.' });
      const body = await readJson(req);
      const next = readDefaults();
      if (Object.keys(cfg.PHONES).includes(body.phone)) next.phone = body.phone;
      if (['phone', 'tablet'].includes(body.size)) next.size = body.size;
      if (['portrait', 'landscape'].includes(body.orient)) next.orient = body.orient;
      fs.mkdirSync(cfg.DATA, { recursive: true });
      writeFileSafe(DEFAULTS_FILE, `${JSON.stringify(next, null, 2)}\n`); // never left half-written if the PC loses power
      log('defaults', `new phones now open as: ${[next.phone, next.size, next.orient].filter(Boolean).join(', ')}`);
      return json(res, 200, { defaults: next });
    }
  }
  if (p === '/api/apps' && req.method === 'GET') {
    const raw = url.searchParams.get('ids');
    const ids = (raw || '').split(',').filter(store.validId).slice(0, 200);
    if (localAdmin(req) && (raw === null || url.searchParams.get('local') === '1')) {
      const seen = new Set();
      const merged = [];
      for (const id of ids) {
        const v = store.publicView(store.get(id));
        if (v && !seen.has(v.id)) {
          seen.add(v.id);
          merged.push(v);
        }
      }
      for (const v of store.listLocal()) {
        if (!seen.has(v.id)) {
          seen.add(v.id);
          merged.push(v);
        }
        if (merged.length >= 200) break;
      }
      return json(res, 200, { apps: merged, local: true });
    }
    return json(res, 200, { apps: ids.map((id) => store.publicView(store.get(id))).filter(Boolean) });
  }
  if ((r = m(/^\/api\/apps\/([\w-]+)$/))) {
    const app = store.get(r[1]);
    if (!app) return json(res, 404, { error: 'This app does not exist or was deleted.' });
    if (req.method === 'GET') return json(res, 200, { app: { ...store.publicView(app), canManage: localAdmin(req) } });
    if (req.method === 'DELETE') {
      store.remove(r[1], req.headers['x-owner-key']);
      return json(res, 200, { ok: true });
    }
  }
  if (req.method === 'POST' && (r = m(/^\/api\/apps\/([\w-]+)\/accounts\/backup$/))) {
    // A phone tab closed with unsaved accounts in its Accounts dialog: written to a file in Downloads, the same file
    // Export makes (it can be loaded again with Import). Browsers can't download or ask anything while a tab closes,
    // so this PC's server writes it. Only from this PC.
    if (!localAdmin(req)) return json(res, 403, { error: 'Only the computer this runs on can do this.' });
    // Only from this site's own pages, never from another website open in the browser (it writes a file).
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin') return json(res, 403, { error: 'Only from Android Emulator Online itself.' });
    const meta = store.get(r[1]);
    if (!meta) return json(res, 404, { error: 'This app does not exist or was deleted.' });
    const body = await readJson(req);
    const str = (v, max) => String(v === undefined || v === null ? '' : v).slice(0, max);
    const accounts = (Array.isArray(body.accounts) ? body.accounts : [])
      .slice(0, 30)
      .filter((a) => a && typeof a === 'object' && (a.username || a.password))
      .map((a) => ({
        label: str(a.label, 80),
        username: str(a.username, 200),
        password: str(a.password, 200),
        extras: (Array.isArray(a.extras) ? a.extras : []).slice(0, 5).filter((x) => x && typeof x === 'object').map((x) => ({ label: str(x.label, 80), value: str(x.value, 200) })),
      }));
    if (!accounts.length) return json(res, 200, { ok: true, saved: 0 });
    let dir = path.join(os.homedir(), 'Downloads');
    if (!fs.existsSync(dir)) dir = path.join(cfg.DATA, 'exports');
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date(); // this PC's local time in the name, e.g. "2026-12-11 13.35.08"
    const two = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}`;
    const file = path.join(dir, `${(meta.name || 'app').replace(/[^\w.-]+/g, '-')}-accounts-unsaved ${stamp}.json`);
    const out = { handset: 'accounts', version: 1, app: { name: meta.name, package: meta.package }, exportedAt: new Date().toISOString(), unsaved: true, accounts };
    fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
    log('apps', `${meta.id}: ${accounts.length} unsaved account(s) written to ${file}`);
    return json(res, 200, { ok: true, saved: accounts.length });
  }
  if (req.method === 'PUT' && (r = m(/^\/api\/apps\/([\w-]+)\/removed$/))) {
    // Only this PC's own list: visitors from a shared link keep their Remove in their browser.
    if (!localAdmin(req)) return json(res, 403, { error: 'Only the computer this runs on can change its app list.' });
    const body = await readJson(req);
    if (!store.setRemoved(r[1], Boolean(body.removed))) return json(res, 404, { error: 'This app does not exist or was deleted.' });
    return json(res, 200, { ok: true });
  }
  if ((r = m(/^\/api\/apps\/([\w-]+)\/accounts$/))) {
    if (!store.get(r[1])) return json(res, 404, { error: 'This app does not exist or was deleted.' });
    const key = req.headers['x-owner-key'];
    const admin = localAdmin(req);
    if (req.method === 'GET') return json(res, 200, { accounts: store.ownerAccounts(r[1], key, { admin }) });
    if (req.method === 'PUT') {
      const body = await readJson(req);
      return json(res, 200, { accounts: store.setAccounts(r[1], key, body.accounts, { admin }) });
    }
  }
  if (req.method === 'GET' && (r = m(/^\/api\/apps\/([\w-]+)\/files\/([\w.-]+)$/))) {
    const file = store.filePath(r[1], r[2]);
    if (!file) return json(res, 404, { error: 'Not found' });
    return sendFile(res, file, { cache: 'public, max-age=86400' });
  }

  // ---------- sessions ----------
  if (req.method === 'POST' && (r = m(/^\/api\/apps\/([\w-]+)\/sessions$/))) {
    const app = store.get(r[1]);
    if (!app) return json(res, 404, { error: 'This app does not exist or was deleted.' });
    // The kind picked on the page wins: picked in this tab (phone), else the last one picked in this browser (pref);
    // only a browser that never picked one gets the kind marked Default on this PC (2026-12-12: what is selected wins).
    const local = localAdmin(req);
    const kind = url.searchParams.get('phone') || url.searchParams.get('pref') || (local && readDefaults().phone) || null;
    const q = (k, ok) => (ok.includes(url.searchParams.get(k)) ? url.searchParams.get(k) : undefined);
    const display = { size: q('size', ['phone', 'tablet']), orient: q('orient', ['portrait', 'landscape']) };
    const session = sessions.create(app, clientIp(req), kind, { local, fresh: url.searchParams.get('new') === '1', display });
    return json(res, 201, { session: session.status() });
  }
  // Every phone in use on this PC, for the home page's "phones in use" list, each with a way to end it for good.
  // Only from this PC (it lists every session id). A phone kept busy with no session left (should not happen) is
  // listed too, so it can be shut down from here as well.
  if (p === '/api/phones') {
    if (!localAdmin(req)) return json(res, 403, { error: 'Only from this computer.' });
    if (req.method !== 'GET') return json(res, 405, { error: 'GET only' });
    const active = sessions.active();
    const list = active.map((s) => ({
      id: s.id,
      app: { id: s.app.id, name: s.app.name, icon: store.publicView(s.app).icon },
      state: s.state,
      phone: s.phone,
      display: s.display || null,
      open: Boolean(s.client), // a tab is showing it now
      createdAt: s.createdAt,
    }));
    const orphans = pool.devices
      .filter((d) => d.state === 'busy' && !active.some((s) => s.device === d))
      .map((d) => ({ serial: d.serial, avd: d.avd, startedAt: d.startedAt || null }));
    return json(res, 200, { sessions: list, orphans });
  }
  if (req.method === 'DELETE' && (r = m(/^\/api\/phones\/(emulator-\d+)$/))) {
    const site = req.headers['sec-fetch-site'];
    if (!localAdmin(req) || (site && site !== 'same-origin')) return json(res, 403, { error: 'Only from this computer.' });
    const device = pool.devices.find((d) => d.serial === r[1]);
    if (!device) return json(res, 404, { error: 'That phone is not running.' });
    const owner = sessions.active().find((s) => s.device === device);
    if (owner) sessions.end(owner, 'Ended from the phones in use list.', false, { close: true });
    else pool.release(device);
    log('session', `${r[1]} ended from the home page`);
    return json(res, 200, { ok: true });
  }
  if ((r = m(/^\/api\/sessions\/([\w-]+)$/))) {
    const session = sessions.get(r[1]);
    if (!session) return json(res, 404, { error: 'Session not found' });
    if (req.method === 'GET') return json(res, 200, { session: session.status() });
    if (req.method === 'DELETE') {
      if (url.searchParams.get('close') === '1') sessions.end(session, 'Ended from the phones in use list.', false, { close: true });
      else sessions.end(session, 'You ended the session.');
      return json(res, 200, { ok: true });
    }
  }
  if (req.method === 'GET' && (r = m(/^\/api\/sessions\/([\w-]+)\/screenshot$/))) {
    const session = sessions.get(r[1]);
    if (!session || !session.device) return json(res, 404, { error: 'No phone is running for this session' });
    await sessions.wake(session);
    const png = await screencap(session.device.serial);
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': png.length,
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${session.app.name.replace(/[^\w.-]+/g, '-')}-${stamp}.png"`,
    });
    return res.end(png);
  }
  if (req.method === 'GET' && p === '/api/status') return json(res, 200, { app: 'android-emulator-online', pool: pool.stats() });

  json(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    const status = err.status || 500;
    if (status >= 500) log('http', `${req.method} ${req.url}: ${err.stack || err.message}`);
    if (!res.headersSent) json(res, status, { error: err.message || 'Something went wrong' });
    else res.end();
  });
});
server.requestTimeout = 0; // large uploads
// The port is taken by something else: say so and stop. (The handler below that keeps the server alive after bugs
// would otherwise leave a server that listens on nothing and never exits.) Code 98 tells scripts/run.js not to retry.
server.on('error', (err) => {
  log('server', `cannot listen on ${cfg.HOST}:${cfg.PORT}: ${err.message}`);
  process.exit(err && err.code === 'EADDRINUSE' ? 98 : 1);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });
server.on('upgrade', (req, socket, head) => {
  if (!ready) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); // starting up: the page reconnects in a moment
    return socket.destroy();
  }
  socket.on('error', () => {}); // a connection reset must not raise an unhandled error
  // Browsers always say which page opens a WebSocket: only our own pages (at whatever address they were opened,
  // a tunnel's included) may attach to a phone. Another website open in the same browser may not.
  if (req.headers.origin) {
    let from = '';
    try {
      from = new URL(req.headers.origin).host.toLowerCase();
    } catch {}
    const hosts = [req.headers.host, ...String(req.headers['x-forwarded-host'] || '').split(',')].map((h) => String(h || '').trim().toLowerCase()).filter(Boolean);
    if (!from || !hosts.includes(from)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
  }
  const wsUrl = new URL(req.url, 'http://local');
  const match = wsUrl.pathname.match(/^\/ws\/sessions\/([\w-]+)$/);
  const session = match && sessions.get(match[1]);
  if (!session) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    sessions.attach(session, ws, { max: wsUrl.searchParams.get('max') });
  });
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) ws.terminate();
    else {
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 20000).unref();

// A bug somewhere must not take every session down with it: log it and keep serving.
process.on('uncaughtException', (err) => log('server', `unexpected error (still running): ${err && err.stack ? err.stack : err}`));
process.on('unhandledRejection', (err) => log('server', `unexpected error (still running): ${err && err.stack ? err.stack : err}`));

// Stopping the server keeps phones and sessions alive (they are picked up again on the next start), unless
// KEEP_PHONES_ON_RESTART=false or the server is started with --stop-phones-on-exit. `npm run stop-phones` stops them.
let stopping = false;
async function shutdown() {
  if (stopping) return process.exit(1);
  stopping = true;
  if (cfg.KEEP_PHONES_ON_RESTART && !process.argv.includes('--stop-phones-on-exit')) {
    sessions.persist();
    log('server', 'stopping; phones and sessions keep running and are picked up on the next start');
    return process.exit(0);
  }
  log('server', 'shutting down phones…');
  await sessions.endAll();
  await pool.stopAll();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(cfg.PORT, cfg.HOST, async () => {
  log('server', `Android Emulator Online running at http://localhost:${cfg.PORT}`);
  try {
    await pool.start();
  } catch (e) {
    log('server', `taking back the running phones failed: ${e.message}`);
  }
  try {
    sessions.restore();
  } catch (e) {
    log('server', `taking back the open sessions failed: ${e.message}`);
  }
  ready = true;
});
