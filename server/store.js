// Uploaded apps live in data/apps/<id>/ with a meta.json next to the APK files.
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { APPS_DIR, MAX_UPLOAD_MB } = require('./config');
const { newId, sha256, log, readJson, writeFileSafe } = require('./util');
const apk = require('./apk');

fs.mkdirSync(APPS_DIR, { recursive: true });

// An upload cut off by a crash or power loss leaves a folder with no meta.json (up to the upload's full size) that
// nothing would ever remove. At start-up no upload of this run exists yet, so such old folders are leftovers.
try {
  for (const ent of fs.readdirSync(APPS_DIR, { withFileTypes: true })) {
    if (!ent.isDirectory() || !/^[\w-]{6,40}$/.test(ent.name)) continue;
    const dir = path.join(APPS_DIR, ent.name);
    if (fs.existsSync(path.join(dir, 'meta.json')) || fs.existsSync(path.join(dir, 'meta.json.bak'))) continue;
    if (Date.now() - fs.statSync(dir).mtimeMs > 10 * 60 * 1000) fs.rmSync(dir, { recursive: true, force: true });
  }
} catch {}

const ACCEPTED = ['.apk', '.apks', '.xapk', '.apkm'];
const cache = new Map();

const dirOf = (id) => path.join(APPS_DIR, id);
const validId = (id) => typeof id === 'string' && /^[\w-]{6,40}$/.test(id);

function get(id) {
  if (!validId(id)) return null;
  if (cache.has(id)) return cache.get(id);
  // Falls back to the previous copy (meta.json.bak) if the file is missing or damaged, so a power cut while saving
  // can never lose the app with its owner key and saved accounts.
  const meta = readJson(path.join(dirOf(id), 'meta.json'), null);
  if (meta) cache.set(id, meta);
  return meta;
}

function save(meta) {
  cache.set(meta.id, meta);
  writeFileSafe(path.join(dirOf(meta.id), 'meta.json'), JSON.stringify(meta, null, 2));
}

// Every app, most recently used first (opened, which refreshes its screenshot, or uploaded).
function byRecentUse() {
  let entries = [];
  try {
    entries = fs.readdirSync(APPS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const metas = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !validId(ent.name)) continue;
    const m = get(ent.name);
    if (m) metas.push(m);
  }
  return metas.sort((a, b) => Math.max(b.shotAt || 0, b.createdAt || 0) - Math.max(a.shotAt || 0, a.createdAt || 0));
}

function listLocal(limit = 200) {
  return byRecentUse().slice(0, limit).map(publicView);
}

// The apps most likely to be opened next, for spare phones to install in advance: the most recently used apps, one
// upload per package (two uploads of one package can't both be installed on a phone).
function recent(limit = 3) {
  const seen = new Set();
  const out = [];
  for (const m of byRecentUse()) {
    if (out.length >= limit) break;
    if (!m.package || m.removedAt || seen.has(m.package)) continue;
    seen.add(m.package);
    out.push(m);
  }
  return out;
}

// Taken off the app list with Remove: kept (it can be put back), but never listed again, nor installed in advance
// on spare phones (2026-12-10: "removed once, it won't be shown again"). Remembered here, not only in one
// browser, so every browser and window on this PC agrees.
function setRemoved(id, removed) {
  const meta = get(id);
  if (!meta) return null;
  if (removed && !meta.removedAt) meta.removedAt = Date.now();
  else if (!removed && meta.removedAt) delete meta.removedAt;
  else return meta;
  save(meta);
  return meta;
}

function publicView(meta) {
  if (!meta) return null;
  const { ownerHash, files, accounts: _accounts, loginTexts: _loginTexts, fillMode: _fillMode, ...rest } = meta;
  const base = `/api/apps/${meta.id}/files/`;
  let icon = null;
  if (meta.icon && meta.icon.kind === 'image') icon = { kind: 'image', url: base + meta.icon.file };
  if (meta.icon && meta.icon.kind === 'adaptive') {
    icon = {
      kind: 'adaptive',
      fg: { url: base + meta.icon.fg.file, inset: meta.icon.fg.inset },
      bg: meta.icon.bg.file ? { url: base + meta.icon.bg.file } : { color: meta.icon.bg.color },
    };
  }
  // Accounts are listed without passwords: anyone with the link can sign in as a role, but only the person
  // who uploaded the app can see or change the passwords.
  const accounts = (meta.accounts || []).map(normalizeAccount).map((a) => ({
    id: a.id,
    name: a.label || a.username || 'Account',
    username: a.username,
    hasPassword: Boolean(a.password),
    extras: a.extras.map((e) => e.label || 'Extra step'),
  }));
  return { ...rest, accounts, icon, screenshot: meta.shotAt ? `${base}screenshot.png?v=${meta.shotAt}` : null };
}

// An account is: a name, a username, a password, and optional extra values the app asks for before the
// username (like an organisation code). Older saves stored a generic list of fields; convert those.
function normalizeAccount(a) {
  if (Array.isArray(a.fields) && a.username === undefined) {
    const plain = a.fields.filter((f) => !f.secret && f.value);
    const secret = a.fields.find((f) => f.secret && f.value);
    let ui = plain.findIndex((f) => /e-?mail|user|login|phone|mobile/i.test(f.label) || f.value.includes('@'));
    if (ui < 0) ui = plain.length - 1;
    return {
      id: a.id,
      label: a.label || '',
      username: ui >= 0 ? plain[ui].value : '',
      password: secret ? secret.value : '',
      extras: plain.filter((_, i) => i !== ui).map((f) => ({ label: f.label, value: f.value })),
    };
  }
  return {
    id: a.id,
    label: a.label || '',
    username: a.username || '',
    password: a.password || '',
    extras: (a.extras || []).map((e) => ({ label: e.label || '', value: e.value || '' })),
  };
}

// What the sign-in automation types, in order.
function signInFields(a) {
  return [
    ...a.extras.filter((e) => e.value).map((e) => ({ label: e.label || 'code', value: e.value, secret: false })),
    ...(a.username ? [{ label: 'Username', value: a.username, secret: false }] : []),
    ...(a.password ? [{ label: 'Password', value: a.password, secret: true }] : []),
  ];
}

const isOwner = (meta, ownerKey) => Boolean(meta && ownerKey && sha256(ownerKey) === meta.ownerHash);

// `admin`: the request comes from the PC Android Emulator Online runs on (see localAdmin in index.js), which may manage every app.
function requireOwner(meta, ownerKey, admin = false) {
  if (meta && admin) return;
  if (!isOwner(meta, ownerKey)) throw Object.assign(new Error('Only the person who uploaded this app can change its accounts.'), { status: 403 });
}

function ownerAccounts(id, ownerKey, { admin = false } = {}) {
  const meta = get(id);
  requireOwner(meta, ownerKey, admin);
  return (meta.accounts || []).map(normalizeAccount);
}

function setAccounts(id, ownerKey, input, { admin = false } = {}) {
  const meta = get(id);
  requireOwner(meta, ownerKey, admin);
  if (!Array.isArray(input) || input.length > 30) throw Object.assign(new Error('Send up to 30 accounts.'), { status: 400 });
  const str = (v, max) => String(v === undefined || v === null ? '' : v).slice(0, max);
  const usedIds = new Set();
  const accounts = input.map((a, i) => {
    // Two accounts must never share an id (a copied row would make both sign in as the same saved login).
    let id = a && typeof a.id === 'string' && /^[\w-]{4,40}$/.test(a.id) ? a.id : newId(6);
    while (usedIds.has(id)) id = newId(6);
    usedIds.add(id);
    const acc = {
      id,
      label: str(a && a.label, 40).trim(),
      username: str(a && a.username, 200).trim(),
      password: str(a && a.password, 200),
      extras: (Array.isArray(a && a.extras) ? a.extras : [])
        .slice(0, 4)
        .map((e) => ({ label: str(e && e.label, 40).trim(), value: str(e && e.value, 200).trim() }))
        .filter((e) => e.label || e.value),
    };
    if (!acc.username && !acc.password) throw Object.assign(new Error(`Account ${i + 1}${acc.label ? ` (${acc.label})` : ''} needs a username or a password.`), { status: 400 });
    return acc;
  });
  meta.accounts = accounts;
  save(meta);
  removeStalestates(meta);
  log('apps', `${id}: saved ${accounts.length} account(s)`);
  return publicView(meta).accounts;
}

// Saved sign-ins (app data snapshots) live next to the app: data/apps/<id>/states/<account id>.tgz
function stateFile(appId, name) {
  return path.join(dirOf(appId), 'states', `${String(name).replace(/[^\w-]/g, '')}.tgz`);
}

function removeStalestates(meta) {
  const dir = path.join(dirOf(meta.id), 'states');
  const keep = new Set((meta.accounts || []).map((a) => `${a.id}.tgz`).concat('_baseline.tgz'));
  try {
    for (const f of fs.readdirSync(dir)) if (!keep.has(f)) fs.rmSync(path.join(dir, f), { force: true });
  } catch {}
}

// Labels seen on the app's sign-in screens, used to tell whether a restored sign-in was accepted.
function rememberLoginTexts(appId, labels) {
  const meta = get(appId);
  if (!meta) return;
  const set = new Set(meta.loginTexts || []);
  for (const l of labels) if (l && l.length < 80) set.add(l);
  const next = [...set].slice(-60);
  if (next.length === (meta.loginTexts || []).length) return;
  meta.loginTexts = next;
  save(meta);
}

function rememberFillMode(appId, mode) {
  const meta = get(appId);
  if (!meta || meta.fillMode === mode) return;
  meta.fillMode = mode;
  save(meta);
}

function account(meta, accountId) {
  const a = (meta.accounts || []).find((x) => x.id === accountId);
  if (!a) return null;
  const acc = normalizeAccount(a);
  return { ...acc, name: acc.label || acc.username || 'Account', fields: signInFields(acc) };
}

function sizeLimiter(max) {
  let seen = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > max) return cb(Object.assign(new Error(`File is larger than ${MAX_UPLOAD_MB} MB`), { status: 413 }));
      cb(null, chunk);
    },
  });
}

async function createFromUpload(req, fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.aab') {
    throw Object.assign(new Error('.aab files cannot be installed directly. Build an APK (or a universal .apks with bundletool) and upload that.'), { status: 400 });
  }
  if (!ACCEPTED.includes(ext)) throw Object.assign(new Error('Upload an .apk, .apks or .xapk file.'), { status: 400 });
  const max = MAX_UPLOAD_MB * 1024 * 1024;
  if (Number(req.headers['content-length']) > max) throw Object.assign(new Error(`File is larger than ${MAX_UPLOAD_MB} MB`), { status: 413 });

  const id = newId(8);
  const dir = dirOf(id);
  fs.mkdirSync(dir, { recursive: true });
  const upload = path.join(dir, `upload${ext}`);
  try {
    await pipeline(req, sizeLimiter(max), fs.createWriteStream(upload));
    const head = Buffer.alloc(4);
    const fh = await fs.promises.open(upload, 'r');
    await fh.read(head, 0, 4, 0);
    await fh.close();
    if (head.readUInt32LE(0) !== 0x04034b50) throw Object.assign(new Error('This file is not a valid Android package.'), { status: 400 });

    let info;
    let files;
    let baseFile;
    if (ext === '.apk') {
      baseFile = 'base.apk';
      await fs.promises.rename(upload, path.join(dir, baseFile));
      info = await apk.badging(path.join(dir, baseFile));
      if (info.split) throw Object.assign(new Error('This APK is only one piece of a split app. Upload the full .apks or .xapk bundle instead.'), { status: 400 });
      files = [baseFile];
    } else {
      const bundle = await apk.unpackBundle(upload, dir);
      await fs.promises.unlink(upload);
      ({ info, files } = bundle);
      baseFile = bundle.base;
    }

    const icon = await apk.extractIcon(path.join(dir, baseFile), info, dir).catch((e) => {
      log('apk', `icon extraction failed for ${info.package}: ${e.message}`);
      return null;
    });
    let size = 0;
    for (const f of files) size += fs.statSync(path.join(dir, f)).size;

    const ownerKey = newId(18);
    const meta = {
      id,
      ownerHash: sha256(ownerKey),
      fileName: path.basename(fileName),
      name: info.name,
      package: info.package,
      versionName: info.versionName,
      versionCode: info.versionCode,
      minSdk: info.minSdk || null,
      targetSdk: info.targetSdk || null,
      abis: info.abis,
      activity: info.activity || null,
      files,
      size,
      icon,
      createdAt: Date.now(),
      shotAt: null,
    };
    save(meta);
    log('apps', `uploaded ${meta.name} (${meta.package} ${meta.versionName}) as ${id}`);
    return { app: publicView(meta), ownerKey };
  } catch (e) {
    // Windows may still hold the half-written file for a moment: retry, and never hide the real error behind this one.
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
    throw e;
  }
}

function remove(id, ownerKey) {
  const meta = get(id);
  if (!meta) return false;
  if (!ownerKey || sha256(ownerKey) !== meta.ownerHash) throw Object.assign(new Error('Only the person who uploaded this app can delete it.'), { status: 403 });
  cache.delete(id);
  fs.rmSync(dirOf(id), { recursive: true, force: true });
  log('apps', `deleted ${id}`);
  return true;
}

function filePath(id, file) {
  const meta = get(id);
  if (!meta) return null;
  const allowed = new Set(['screenshot.png']);
  if (meta.icon) {
    if (meta.icon.file) allowed.add(meta.icon.file);
    if (meta.icon.fg && meta.icon.fg.file) allowed.add(meta.icon.fg.file);
    if (meta.icon.bg && meta.icon.bg.file) allowed.add(meta.icon.bg.file);
  }
  return allowed.has(file) ? path.join(dirOf(id), file) : null;
}

function saveScreenshot(id, png) {
  const meta = get(id);
  if (!meta || !png || png.length < 1000) return;
  fs.writeFileSync(path.join(dirOf(id), 'screenshot.png'), png);
  meta.shotAt = Date.now();
  save(meta);
}

const installFiles = (meta) => meta.files.map((f) => path.join(dirOf(meta.id), f));

module.exports = { get, listLocal, recent, setRemoved, publicView, createFromUpload, remove, filePath, saveScreenshot, installFiles, validId, ownerAccounts, setAccounts, account, stateFile, rememberLoginTexts, rememberFillMode };
