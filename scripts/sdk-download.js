// Gets the Android parts the phones need straight from Google's Android SDK repository (the same files Android
// Studio's SDK Manager downloads), so setup needs no Android Studio, no Java and no sdkmanager: adb, the emulator,
// aapt2 (build-tools) and the Android images of the Standard and Light phones.
// Faster than sdkmanager: the files come in back to back at full speed (large ones over a few connections at once,
// which helps on connections that are slow per connection), each is unpacked by the system's own unzip the moment it
// is in, and the Light phone's image keeps downloading while setup builds the Standard phone. An interrupted
// download continues where it stopped the next time. Every file is checked against Google's SHA-1 before use.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = 'https://dl.google.com/android/repository/';
const API = 'android-35';
const ABI = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
const HOST_OS = { win32: 'windows', darwin: 'macosx', linux: 'linux' }[process.platform];
const HOST_ARCH = process.arch === 'arm64' ? 'aarch64' : 'x64';
const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);
const has = (...p) => fs.existsSync(path.join(...p));

// Where the SDK is, or where a new one goes: the folder Android Studio uses, so both share it.
function sdkDir() {
  const env = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(Boolean);
  const usual =
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Android', 'Sdk')
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Android', 'sdk')
        : path.join(os.homedir(), 'Android', 'Sdk');
  const all = [...env, usual, path.join(os.homedir(), 'Library', 'Android', 'sdk'), path.join(os.homedir(), 'Android', 'Sdk')];
  return all.find((p) => has(p, 'platform-tools', exe('adb'))) || env[0] || usual;
}

const hasAapt2 = (sdk) => has(sdk, 'build-tools') && fs.readdirSync(path.join(sdk, 'build-tools')).some((v) => has(sdk, 'build-tools', v, exe('aapt2')));
// Any image setup can build the Standard phone from (as setup's pickSystemImage: Android 11+, Google APIs or plain).
function hasStandardImage(sdk) {
  const root = path.join(sdk, 'system-images');
  if (!fs.existsSync(root)) return false;
  return fs.readdirSync(root).some((api) => Number((api.match(/android-(\d+)/) || [])[1]) >= 30 && ['google_apis', 'google_apis_playstore', 'default'].some((tag) => has(root, api, tag, ABI, 'system.img')));
}
// The Light phone's image, or the one setup already made from it with ARM translation (scripts/light-arm.js).
const hasLightImage = (sdk) => has(sdk, 'system-images', API, 'google_atd', ABI, 'system.img') || has(sdk, 'system-images', API, 'google_atd_arm', ABI, 'handset-arm.json');

// What this SDK folder still needs. group "standard" is needed before anything can be built; "light" can come later.
// standardImage: false for a Light-only setup (computers under 12 GB), which needs only the tools and the Light image.
function missing(sdk, { light = true, standardImage = true } = {}) {
  const want = [];
  if (!has(sdk, 'platform-tools', exe('adb'))) want.push({ name: 'adb (platform-tools)', group: 'standard', pkg: 'platform-tools', xml: 'repository2-3.xml', dest: 'platform-tools' });
  if (!has(sdk, 'emulator', exe('emulator'))) want.push({ name: 'the Android emulator', group: 'standard', pkg: 'emulator', xml: 'repository2-3.xml', dest: 'emulator' });
  if (!hasAapt2(sdk)) want.push({ name: 'aapt2 (build-tools)', group: 'standard', pkg: 'build-tools', xml: 'repository2-3.xml' });
  if (standardImage && !hasStandardImage(sdk)) want.push({ name: 'the Standard phone (Android 15)', group: 'standard', pkg: `system-images;${API};google_apis;${ABI}`, xml: 'sys-img/google_apis/sys-img2-3.xml', dest: path.join('system-images', API, 'google_apis', ABI) });
  if (light && !hasLightImage(sdk)) want.push({ name: 'the Light phone (Android 15)', group: 'light', pkg: `system-images;${API};google_atd;${ABI}`, xml: 'sys-img/google_atd/sys-img2-3.xml', dest: path.join('system-images', API, 'google_atd', ABI) });
  return want;
}

// ---------- the repository's package lists ----------

function get(url, headers = {}, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'android-emulator-online-setup', ...headers } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), headers, redirects - 1));
      }
      resolve(res);
    });
    // A connection that stalls for 15 s is dropped and asked again from where it stopped.
    req.setTimeout(15000, () => req.destroy(new Error('the download server stopped answering')));
    req.on('error', reject);
  });
}

async function getText(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await get(url);
      if (res.statusCode !== 200) {
        res.resume();
        throw new Error(`${url} answered ${res.statusCode}`);
      }
      const chunks = [];
      for await (const c of res) chunks.push(c);
      return Buffer.concat(chunks).toString('utf8');
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

const tag = (xml, name) => (xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)) || [])[1];
const num = (s) => Number(s) || 0;

// The stable package matching `pkg` ("build-tools": the newest stable version), with its download for this computer.
function choose(xml, pkg) {
  const blocks = xml.split('<remotePackage').slice(1).map((b) => b.slice(0, b.indexOf('</remotePackage>')));
  const found = [];
  for (const b of blocks) {
    const p = (b.match(/^\s*path="([^"]+)"/) || [])[1];
    if (!p || (pkg === 'build-tools' ? !/^build-tools;[\d.]+$/.test(p) : p !== pkg)) continue;
    if (!/<channelRef ref="channel-0"\s*\/>/.test(b) || /<obsolete>true/.test(b)) continue; // stable only
    const rev = tag(b, 'revision') || '';
    if (/<preview>/.test(rev)) continue;
    const version = [num(tag(rev, 'major')), num(tag(rev, 'minor')), num(tag(rev, 'micro'))];
    const archives = [...b.matchAll(/<archive>([\s\S]*?)<\/archive>/g)].map((m) => m[1]);
    const archive = archives.find((a) => {
      const os_ = tag(a, 'host-os');
      const arch = tag(a, 'host-arch');
      return (!os_ || os_ === HOST_OS) && (!arch || arch === HOST_ARCH);
    });
    if (!archive) continue;
    const complete = tag(archive, 'complete');
    found.push({ path: p, version, size: num(tag(complete, 'size')), sha1: (complete.match(/<checksum type="sha1">([0-9a-f]{40})</) || complete.match(/<checksum>([0-9a-f]{40})</) || [])[1], url: tag(complete, 'url').trim() });
  }
  found.sort((a, b) => b.version[0] - a.version[0] || b.version[1] - a.version[1] || b.version[2] - a.version[2]);
  return found[0] || null;
}

async function resolve(items) {
  const lists = {};
  for (const xml of new Set(items.map((i) => i.xml))) lists[xml] = getText(REPO + xml);
  for (const item of items) {
    const found = choose(await lists[item.xml], item.pkg);
    if (!found) throw new Error(`Google's repository has no ${item.pkg} for this computer (${HOST_OS}, ${HOST_ARCH})`);
    item.url = new URL(found.url, REPO + item.xml).toString();
    item.size = found.size;
    item.sha1 = found.sha1;
    if (item.pkg === 'build-tools') item.dest = path.join('build-tools', found.path.split(';')[1]);
  }
  return items;
}

// ---------- downloading ----------

// Downloads item.url to `file`. Large files come in a few parts at once; finished bytes are noted in file.json, so
// a download that was interrupted continues from there.
async function download(item, file, onBytes) {
  const note = `${file}.json`;
  let parts = null;
  try {
    const saved = JSON.parse(fs.readFileSync(note, 'utf8'));
    if (saved.url === item.url && saved.size === item.size && fs.existsSync(file) && fs.statSync(file).size === item.size) parts = saved.parts;
  } catch {}
  if (!parts) {
    const count = item.size > 256e6 ? 4 : item.size > 32e6 ? 2 : 1;
    const step = Math.ceil(item.size / count);
    parts = Array.from({ length: count }, (_, i) => ({ start: i * step, end: Math.min(item.size, (i + 1) * step) - 1, done: 0 }));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, 'w');
    fs.ftruncateSync(fd, item.size);
    fs.closeSync(fd);
  }
  const save = () => fs.writeFileSync(note, JSON.stringify({ url: item.url, size: item.size, parts }));
  save();
  onBytes(parts.reduce((n, p) => n + p.done, 0));
  const fd = fs.openSync(file, 'r+');
  const saver = setInterval(save, 2000);
  try {
    await Promise.all(
      parts.map(async (part) => {
        for (let attempt = 1; part.start + part.done <= part.end; attempt++) {
          try {
            const res = await get(item.url, { Range: `bytes=${part.start + part.done}-${part.end}` });
            if (res.statusCode !== 206) {
              res.resume();
              throw new Error(`the download server answered ${res.statusCode}`);
            }
            for await (const chunk of res) {
              fs.writeSync(fd, chunk, 0, chunk.length, part.start + part.done);
              part.done += chunk.length;
              onBytes(chunk.length);
              attempt = 1; // progress: a later drop starts its retries from scratch
            }
          } catch (e) {
            if (attempt >= 8) throw new Error(`downloading ${item.name} failed: ${e.message}`);
            await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * attempt)));
          }
        }
      }),
    );
  } finally {
    clearInterval(saver);
    fs.closeSync(fd);
    save();
  }
}

function sha1Of(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function runQuiet(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || `${cmd} exited with ${code}`))));
  });
}

// Unpacks with the system's own tool (much faster than sdkmanager): Windows' built-in tar reads zip files.
async function unzip(file, into) {
  if (process.platform === 'win32') return runQuiet(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', into]);
  if (process.platform === 'darwin') return runQuiet('ditto', ['-x', '-k', file, into]);
  try {
    return await runQuiet('unzip', ['-q', '-o', file, '-d', into]);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return runQuiet('bsdtar', ['-xf', file, '-C', into]).catch(() => {
      throw new Error('no unzip tool found: install unzip (for example: sudo apt install unzip) and run setup again');
    });
  }
}

async function install(item, file, sdk) {
  const tmp = path.join(sdk, `.unpack-${path.basename(file)}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    await unzip(file, tmp);
    const top = fs.readdirSync(tmp);
    if (top.length !== 1) throw new Error(`unexpected contents in ${path.basename(file)}`);
    const dest = path.join(sdk, item.dest);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(path.join(tmp, top[0]), dest);
        break;
      } catch (e) {
        if (i >= 10) throw e; // a virus scanner can hold new files for a moment
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- progress ----------

function progress(total, log) {
  let got = 0;
  let last = 0;
  const t0 = Date.now();
  const samples = [];
  let tty = process.stdout.isTTY;
  let every = 15000;
  let prefix = '';
  const gb = (n) => (n / 1e9).toFixed(2);
  const line = () => {
    const now = Date.now();
    samples.push([now, got]);
    while (samples.length > 2 && now - samples[0][0] > 8000) samples.shift();
    const [t1, b1] = samples[0];
    const speed = now > t1 ? ((got - b1) / (now - t1)) * 1000 : 0;
    const left = speed > 0 ? Math.round((total - got) / speed) : 0;
    const eta = speed < 50e3 ? 'waiting for the download server…' : left > 90 ? `about ${Math.round(left / 60)} min left` : left > 0 ? `about ${left} s left` : '';
    return `${prefix}Downloading ${gb(got)} of ${gb(total)} GB   ${(speed / 1e6).toFixed(1)} MB/s   ${eta}`;
  };
  const timer = setInterval(() => {
    if (tty) process.stdout.write(`\r${line()}      `);
    else if (Date.now() - last > every) {
      last = Date.now();
      log(line());
    }
  }, 1000);
  return {
    add: (n) => (got += n),
    done() {
      clearInterval(timer);
      if (tty) process.stdout.write(`\r${line()}      \n`);
      log(`Downloaded ${gb(total)} GB in ${Math.round((Date.now() - t0) / 1000)} s.`);
    },
    // Setup is building a phone and printing its own lines: a plain line now and then instead of a live one.
    background() {
      if (tty) process.stdout.write('\n');
      tty = false;
      every = 45000;
      last = Date.now();
      prefix = '(Light phone, in the background) ';
    },
  };
}

// ---------- everything together ----------

// Starts getting everything `items` lists. The "standard" group downloads first (all of it at once), the "light"
// group right after. Returns { standard, light }: promises that settle when that group is downloaded, checked and
// unpacked, so setup can build the Standard phone while the Light phone's image is still coming in.
async function fetchAll(sdk, items, { log = console.log, background = false } = {}) {
  await resolve(items);
  fs.mkdirSync(sdk, { recursive: true });
  const cache = path.join(sdk, '.downloads');
  const total = items.reduce((n, i) => n + i.size, 0);
  log(`Getting ${items.map((i) => i.name).join(', ')} from Google (${(total / 1e9).toFixed(1)} GB, once) into ${sdk}`);
  log("These are Google's Android SDK packages; downloading them means you accept the Android SDK License Agreement (https://developer.android.com/studio/terms).");
  const bar = progress(total, log);
  const one = async (item) => {
    const file = path.join(cache, path.basename(new URL(item.url).pathname));
    const already = fs.existsSync(file) && !fs.existsSync(`${file}.json`) && fs.statSync(file).size === item.size;
    if (already) bar.add(item.size);
    else await download(item, file, bar.add);
    const sum = await sha1Of(file);
    if (item.sha1 && sum !== item.sha1) {
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}.json`, { force: true });
      throw new Error(`${item.name} arrived damaged (checksum does not match). Run setup again to download it again.`);
    }
    fs.rmSync(`${file}.json`, { force: true });
    await install(item, file, sdk);
    fs.rmSync(file, { force: true });
  };
  const group = (g) => items.filter((i) => i.group === g);
  const standard = Promise.all(group('standard').map(one));
  const light = standard.catch(() => {}).then(() => Promise.all(group('light').map(one)));
  Promise.allSettled([standard, light]).then(() => {
    bar.done();
    try {
      fs.rmdirSync(cache); // only when empty
    } catch {}
  });
  if (background && group('light').length) standard.then(() => bar.background(), () => {});
  return { standard, light: group('light').length ? light : null };
}

module.exports = { sdkDir, missing, fetchAll, hasLightImage, ABI, API };
