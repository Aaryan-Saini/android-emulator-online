// One-time setup: downloads the Android parts that are missing (scripts/sdk-download.js: no Android Studio needed),
// creates the emulator profiles Android Emulator Online uses and saves the clean snapshot every session boots from.
// Phones draw in software (no graphics card needed); --gpu=host tries the computer's graphics card instead.
//   npm run setup                        create if missing
//   npm run setup -- --force             rebuild from scratch
//   npm run setup -- --force --gpu=host  force a graphics mode (host | swiftshader | swangle)
//   --avd=<name>                         build into a separate profile (switch while phones are running)
//   --screen=464x1024@180                screen size and density
//   --no-shortcut                        do not put a shortcut on the desktop (made when setup finishes)
//   --no-light                           do not add the Light phone (built after the Standard one when possible)
//   --no-arm                             build the Light phone without ARM translation (see npm run light-arm)
//   --full                               computers under 12 GB: also the Standard phone (their first setup is Light only)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
process.env.HANDSET_ALLOW_NO_SDK = '1';
const cfg = require('../server/config');
const { adb, shell } = require('../server/adb');
const { run, sleep } = require('../server/util');
const a11y = require('../server/a11y');
const { ZRAM_SETUP_CMD, stripExtrasCmd, pushTestMedia } = require('../server/pool');
const sdkDownload = require('./sdk-download');

const args = process.argv.slice(2);
const force = args.includes('--force');
const gpuArg = (args.find((a) => a.startsWith('--gpu=')) || '').slice(6);
// --avd=<name>: build into another emulator profile, e.g. to switch graphics mode while phones are running from
// the current one (a snapshot must not be replaced under running phones). The server uses it after a restart.
const AVD = (args.find((a) => a.startsWith('--avd=')) || '').slice(6) || cfg.AVD;
const AVD_HOME = process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
const avdDir = path.join(AVD_HOME, `${AVD}.avd`);
const PORT = 5598;
const serial = `emulator-${PORT}`;

// Apps see the same layout in every mode (about 412 x 910 dp, a Pixel 7). With software drawing (the CPU draws
// every pixel) the screen is 464 x 1024: the video sent to browsers is at most 1024 tall (VIDEO_MAX_SIZE), so
// drawing more pixels than that only costs CPU (720 x 1600 drew 2.4x as many). --screen=WxH@dpi picks another size.
const SOFTWARE_SCREEN = { w: 464, h: 1024, dpi: 180 };
const MODES = {
  host: { gpu: 'host', window: 'hidden', features: '-Vulkan', lcd: { w: 1080, h: 2400, dpi: 420 } },
  swiftshader: { gpu: 'swiftshader_indirect', window: 'none', features: '', lcd: SOFTWARE_SCREEN },
  // ANGLE on SwiftShader's Vulkan engine (what Chrome uses for software graphics), instead of SwiftShader's older
  // OpenGL ES library, whose generated code crashed phones while apps were drawing.
  // (Plain "swangle": unlike swiftshader_indirect, "swangle_indirect" is not understood and silently falls back.)
  swangle: { gpu: 'swangle', window: 'none', features: '', lcd: SOFTWARE_SCREEN },
};
// --ram=<MB> and --cores=<n>: the phone's memory and CPU cores. Default 3 GB and 3 cores: measured against 4 GB and
// 4 cores (6-core PC, software drawing), app start was the same, scrolling slightly smoother, ~0.9 GB less RAM.
const RAM_MB = Number((args.find((a) => a.startsWith('--ram=')) || '').slice(6)) || 3072;
const CORES = Number((args.find((a) => a.startsWith('--cores=')) || '').slice(8)) || 3;
const API_LEVEL = Number((args.find((a) => a.startsWith('--api=')) || '').slice(6)) || 0;
const IMAGE_TAG = (args.find((a) => a.startsWith('--tag=')) || '').slice(6);
// --as=<kind>: offer this profile as a kind of phone visitors can choose, e.g. --as=light (data/emulator.json "phones").
const AS_KIND = ((args.find((a) => a.startsWith('--as=')) || '').slice(5).match(/^[a-z][\w-]{0,20}$/) || [])[0] || '';
// --no-switch: build only; keep the default phone as it is.
const noSwitch = args.includes('--no-switch');
// The Light phone (Google's slim ATD test image, about 2.5 GB instead of 4 GB per phone) is built after the Standard
// one, so the Phone menu offers both, as on a full setup. Its image is downloaded if missing (sdk-download.js). Never
// fails the setup: without it, the Standard phone works as before.
const LIGHT_AVD = 'handset-light';
async function addLightPhone() {
  if (args.includes('--no-light') || noSwitch || AS_KIND || process.env.CI) return;
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(cfg.EMULATOR_FILE, 'utf8'));
  } catch {}
  if (current.phones && current.phones.light) return; // already there
  const abi = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
  if (!sdkDownload.hasLightImage(cfg.SDK)) {
    try {
      const { light } = await sdkDownload.fetchAll(cfg.SDK, sdkDownload.missing(cfg.SDK, { light: true }).filter((i) => i.group === 'light'));
      await light;
    } catch (e) {
      return console.log(`\nLight phone skipped: its Android image could not be downloaded (${e.message}). To add it later: npm run setup`);
    }
  }
  // Google's ATD image has no ARM translation, so apps built only for ARM phones would not start on the Light phone.
  // Its image gets the Standard phone's translation first (scripts/light-arm.js); without it, Light works as before.
  let tag = 'google_atd';
  if (abi === 'x86_64' && !args.includes('--no-arm')) {
    console.log('\nGiving the Light phone ARM translation, so apps built only for ARM phones run on it too...');
    try {
      const arm = require('./light-arm');
      await arm.buildArmImage({ donor: current.avd, donorMode: current });
      tag = arm.ARM_TAG;
    } catch (e) {
      console.log(`The Light phone gets no ARM translation (${e.message}). To add it later: npm run light-arm`);
    }
  }
  console.log('\nBuilding the Light phone (less memory, opens apps faster)...');
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, [__filename, `--tag=${tag}`, '--ram=2048', `--avd=${LIGHT_AVD}`, '--as=light', '--no-switch', '--no-shortcut', '--no-light'], { stdio: 'inherit' });
    p.on('exit', resolve);
    p.on('error', () => resolve(1));
  });
  console.log(code === 0 ? 'The Phone menu now offers a Standard and a Light phone.' : 'The Light phone could not be built (details above); the Standard phone works as before.');
}

// When setup finishes (or right after SDK checks pass), put a desktop shortcut in place unless --no-shortcut or CI.
let shortcutDone = false;
function addShortcut() {
  if (shortcutDone || args.includes('--no-shortcut') || process.env.CI) return;
  shortcutDone = true;
  try {
    const where = require('./shortcut').makeShortcut();
    console.log(`Desktop shortcut: ${where}. Open it to start Android Emulator Online.`);
  } catch (e) {
    console.log(`(No desktop shortcut: ${e.message}. You can still start it with: npm run live)`);
  }
}

function readAvdMeta(name) {
  const dir = path.join(AVD_HOME, `${name}.avd`);
  if (!fs.existsSync(path.join(dir, 'snapshots', cfg.SNAPSHOT))) return null;
  try {
    const ini = Object.fromEntries(
      fs.readFileSync(path.join(dir, 'config.ini'), 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    const gpu = ini['hw.gpu.mode'] || 'swiftshader_indirect';
    return {
      name,
      gpu,
      window: gpu === 'host' ? 'hidden' : 'none',
      features: gpu === 'host' ? '-Vulkan' : '',
      lcd: {
        w: Number(ini['hw.lcd.width']) || SOFTWARE_SCREEN.w,
        h: Number(ini['hw.lcd.height']) || SOFTWARE_SCREEN.h,
        dpi: Number(ini['hw.lcd.density']) || SOFTWARE_SCREEN.dpi,
      },
    };
  } catch {
    return null;
  }
}

function adoptExistingAvds() {
  if (force || gpuArg || AS_KIND || args.some((a) => a.startsWith('--avd=')) || fs.existsSync(cfg.EMULATOR_FILE)) return null;
  const std = ['handset-base', 'handset-3g3c'].map(readAvdMeta).find(Boolean);
  if (!std) return null;
  const light = [LIGHT_AVD, 'handset-atd'].map(readAvdMeta).find(Boolean);
  const next = { avd: std.name, gpu: std.gpu, window: std.window, features: std.features, lcd: std.lcd };
  if (light) next.phones = { standard: std.name, light: light.name };
  fs.mkdirSync(path.dirname(cfg.EMULATOR_FILE), { recursive: true });
  fs.writeFileSync(cfg.EMULATOR_FILE, JSON.stringify(next, null, 2));
  console.log(`Reusing existing emulator profile "${std.name}"${light ? ` and "${light.name}"` : ''} (with snapshot "${cfg.SNAPSHOT}"). Use --force to rebuild.`);
  return { std, light };
}
const screenArg = (args.find((a) => a.startsWith('--screen=')) || '').slice(9).match(/^(\d+)x(\d+)@(\d+)$/);
if (screenArg) for (const m of Object.values(MODES)) m.lcd = { w: Number(screenArg[1]), h: Number(screenArg[2]), dpi: Number(screenArg[3]) };

function pickSystemImage() {
  const abi = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
  const root = path.join(cfg.SDK, 'system-images');
  if (!fs.existsSync(root)) return null;
  const found = [];
  for (const api of fs.readdirSync(root)) {
    const level = Number((api.match(/android-(\d+)/) || [])[1]);
    if (!level) continue;
    for (const tag of fs.readdirSync(path.join(root, api))) {
      if (fs.existsSync(path.join(root, api, tag, abi, 'system.img'))) found.push({ api, level, tag, abi });
    }
  }
  const rank = (t) => (t === 'google_apis' ? 3 : t === 'google_apis_playstore' ? 2 : t === 'default' ? 1 : 0);
  found.sort((a, b) => b.level - a.level || rank(b.tag) - rank(a.tag));
  // --api=<level>: a specific Android version (e.g. 34 for Android 14); default: the newest.
  // --tag=<image type>: e.g. google_atd, Google's slim test image (no status bar, navigation bar or bundled apps).
  return found.find((f) => f.level >= 30 && (IMAGE_TAG ? f.tag === IMAGE_TAG : rank(f.tag) > 0) && (!API_LEVEL || f.level === API_LEVEL)) || null;
}

function writeAvd(img, mode) {
  fs.mkdirSync(avdDir, { recursive: true });
  const tagName = { google_apis: 'Google APIs', google_apis_playstore: 'Google Play', default: 'Default Android System Image', google_atd: 'Google APIs ATD', aosp_atd: 'AOSP ATD' }[img.tag] || img.tag;
  const config = {
    'PlayStore.enabled': img.tag === 'google_apis_playstore' ? 'yes' : 'no',
    'abi.type': img.abi,
    'avd.id': AVD,
    'avd.name': AVD,
    'avd.ini.encoding': 'UTF-8',
    'disk.dataPartition.size': '8G',
    'fastboot.forceColdBoot': 'no',
    'fastboot.forceFastBoot': 'yes',
    'hw.accelerometer': 'yes',
    'hw.audioInput': 'no',
    'hw.audioOutput': 'yes',
    'hw.battery': 'yes',
    'hw.camera.back': 'none',
    'hw.camera.front': 'none',
    'hw.cpu.arch': img.abi === 'x86_64' ? 'x86_64' : 'arm64',
    'hw.cpu.ncore': String(CORES),
    'hw.dPad': 'no',
    'hw.device.manufacturer': 'Google',
    'hw.device.name': 'pixel_7',
    'hw.gps': 'yes',
    'hw.gpu.enabled': 'yes',
    'hw.gpu.mode': mode.gpu,
    'hw.gyroscope': 'yes',
    'hw.initialOrientation': 'portrait',
    'hw.keyboard': 'yes',
    'hw.lcd.density': String(mode.lcd.dpi),
    'hw.lcd.depth': '32',
    'hw.lcd.height': String(mode.lcd.h),
    'hw.lcd.width': String(mode.lcd.w),
    'hw.lcd.vsync': '60',
    'hw.mainKeys': 'no',
    'hw.ramSize': String(RAM_MB),
    'hw.screen': 'multi-touch',
    'hw.sdCard': 'yes',
    'hw.sensors.orientation': 'yes',
    'hw.sensors.proximity': 'yes',
    'hw.trackBall': 'no',
    'image.sysdir.1': path.join('system-images', img.api, img.tag, img.abi) + path.sep,
    'sdcard.size': '512 MB',
    'showDeviceFrame': 'no',
    'tag.display': tagName,
    'tag.id': img.tag,
    'target': img.api,
    'vm.heapSize': '228M',
  };
  fs.writeFileSync(path.join(avdDir, 'config.ini'), Object.entries(config).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  fs.writeFileSync(
    path.join(AVD_HOME, `${AVD}.ini`),
    [`avd.ini.encoding=UTF-8`, `path=${avdDir}`, `path.rel=avd${path.sep}${AVD}.avd`, `target=${img.api}`].join('\n') + '\n',
  );
}

function imageFromConfig() {
  try {
    const ini = Object.fromEntries(
      fs.readFileSync(path.join(avdDir, 'config.ini'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    const parts = ini['image.sysdir.1'].split(/[\\/]/).filter(Boolean);
    return { api: parts[1], tag: parts[2], abi: parts[3] };
  } catch {
    return null;
  }
}

// Images made by scripts/light-arm.js: the Light phone with ARM translation (see armFromData).
let armImage = false;

async function bootOnce(mode) {
  const display = cfg.emulatorDisplayArgs(mode);
  console.log(`Cold-booting with ${mode.gpu} graphics. The first boot takes a few minutes…`);
  const proc = spawn(cfg.EMULATOR, ['-avd', AVD, '-port', String(PORT), '-no-snapshot-load', '-no-audio', '-no-boot-anim', ...display], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', (d) => (output += d));
  proc.stderr.on('data', (d) => (output += d));
  const state = { exited: false };
  proc.on('exit', () => (state.exited = true));
  const t0 = Date.now();
  for (;;) {
    if (state.exited) return { ok: false, why: `the emulator crashed (${output.split('\n').filter((l) => /ERROR|FATAL/.test(l)).slice(-2).join(' ') || 'no message'})` };
    if (Date.now() - t0 > 5 * 60000) return { ok: false, why: 'it did not finish booting within 5 minutes', proc, state };
    const v = await shell(serial, 'getprop sys.boot_completed', { timeout: 5000 }).catch(() => '');
    if (v.trim() === '1') break;
    await sleep(1000);
  }
  console.log(`Booted in ${Math.round((Date.now() - t0) / 1000)}s. Checking renderer…`);
  // Software graphics (swiftshader) needs no long stress loop; --gpu=host and swangle get a brief check under load.
  const checks = mode.gpu === 'swiftshader_indirect' ? 0 : 3;
  for (let i = 0; i < checks && !state.exited; i++) {
    await shell(serial, 'am start -a android.settings.SETTINGS >/dev/null; input swipe 230 800 230 220 120; input keyevent KEYCODE_HOME', { timeout: 20000 }).catch(() => {});
    await sleep(3000);
  }
  if (state.exited) return { ok: false, why: 'the emulator crashed under load' };
  const gles = await shell(serial, "dumpsys SurfaceFlinger | grep -m1 'GLES:'", { timeout: 10000 }).catch(() => '');
  console.log(`Renderer: ${gles.replace(/^\s*GLES:\s*/, '').trim()}`);
  if (mode.gpu === 'host' && /SwiftShader/i.test(gles)) return { ok: false, why: 'host GPU was not used', proc, state };
  if (mode.gpu === 'swangle' && !/ANGLE/i.test(gles)) return { ok: false, why: 'ANGLE was not used (the emulator fell back to another renderer)', proc, state };
  return { ok: true, proc, state };
}

async function kill(result) {
  await adb(serial, ['emu', 'kill'], { timeout: 15000 }).catch(() => {});
  for (let i = 0; i < 30 && result && result.state && !result.state.exited; i++) await sleep(1000);
  if (result && result.proc && result.state && !result.state.exited) {
    if (process.platform === 'win32') await run('taskkill', ['/PID', String(result.proc.pid), '/T', '/F']).catch(() => {});
    else result.proc.kill('SIGKILL');
  }
}

// The Light phone with ARM translation (scripts/light-arm.js) keeps the translation in an overlay on the system disk's
// small "scratch" partition. The emulator attaches that disk read-only, so the overlay's first write fails and that
// partition stops: its files can still be read, not memory-mapped, and Android's app starter (zygote) fails to load
// the translation ("Failed to load native bridge implementation: ... phdr mmap failed: I/O error"). So the libraries
// and programs are copied to /data and mounted over their places (scripts/light-arm-mount.sh), then Android's
// framework restarts and loads it. The snapshot saved next keeps this running state, so every phone from it has it.
async function armFromData() {
  console.log('Loading the ARM translation…');
  const asRoot = async () => {
    await adb(serial, ['root'], { timeout: 30000 }).catch(() => {});
    await adb(serial, ['wait-for-device'], { timeout: 60000 }).catch(() => {});
    for (let i = 0; i < 60; i++) {
      if ((await shell(serial, 'id -u', { timeout: 5000 }).catch(() => '')).trim() === '0') return;
      await sleep(500);
    }
    throw new Error('could not get root on the phone');
  };
  await asRoot();
  const local = path.join(os.tmpdir(), `handset-arm-mount-${process.pid}.sh`);
  fs.writeFileSync(local, fs.readFileSync(path.join(__dirname, 'light-arm-mount.sh'), 'utf8').replace(/\r\n/g, '\n'));
  try {
    await adb(serial, ['push', local, '/data/local/tmp/arm-mount.sh'], { timeout: 30000 });
  } finally {
    fs.rmSync(local, { force: true });
  }
  const out = await shell(serial, 'sh /data/local/tmp/arm-mount.sh 2>&1; rm -f /data/local/tmp/arm-mount.sh', { timeout: 180000 }).catch((e) => `${e.stdout || ''}${e.message}`);
  if (!/MOUNTED/.test(out)) throw new Error(`could not set up the ARM translation: ${out.trim().split('\n').pop()}`);
  // Enable hwui drawing before framework restart so system_server and the keyboard start with drawing enabled.
  await shell(serial, 'setprop debug.hwui.drawing_enabled 1', { timeout: 10000 }).catch(() => {});
  await shell(serial, 'stop; start', { timeout: 30000 }).catch(() => {});
  await sleep(8000);
  const t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > 4 * 60000) throw new Error('Android did not come back after loading the ARM translation');
    const up = await shell(serial, 'service check activity; getprop sys.boot_completed', { timeout: 8000 }).catch(() => '');
    if (/: found/.test(up) && /^1\s*$/m.test(up)) break;
    await sleep(1000);
  }
  await asRoot(); // the restart restarts adb's root shell too
  const loaded = await shell(serial, 'grep -c ndk_translation /proc/$(pidof zygote64)/maps', { timeout: 10000 }).catch(() => '0');
  if (!(Number(loaded.trim()) > 0)) throw new Error('the ARM translation did not load');
  console.log('ARM translation loaded.');
}

// Wait until post-boot/GMS tasks finish (first-boot GCM registration, Chimera compilation, package broadcasts)
// so every session resuming this snapshot wakes into a quiet idle phone instead of a CPU storm.
async function settleSnapshot(isLight) {
  console.log('Warming helper apps and letting background startup settle…');
  await adb(serial, ['root'], { timeout: 20000 }).catch(() => {});
  await adb(serial, ['wait-for-device'], { timeout: 30000 }).catch(() => {});
  await shell(
    serial,
    [
      'if [ "$(getprop debug.hwui.drawing_enabled)" != "1" ]; then setprop debug.hwui.drawing_enabled 1; am force-stop com.android.inputmethod.latin; fi',
      'stop goldfish-logcat >/dev/null 2>&1 || true',
      ZRAM_SETUP_CMD,
      stripExtrasCmd({ killAll: false }),
      ...(isLight ? ['svc wifi enable'] : []),
    ].join('; '),
    { timeout: 60000 },
  ).catch(() => {});
  if (a11y.available()) await a11y.ensureInstalled(serial).catch(() => {});
  await pushTestMedia(serial).catch(() => {});
  if (isLight) {
    await shell(serial, 'cmd wifi list-networks | grep -q AndroidWifi || cmd wifi connect-network AndroidWifi open; cmd wifi start-scan', { timeout: 10000 }).catch(() => {});
    const probe = "printf 'GET /generate_204 HTTP/1.0\\r\\nHost: connectivitycheck.gstatic.com\\r\\n\\r\\n' | timeout 2 nc connectivitycheck.gstatic.com 80 2>/dev/null | head -1";
    let online = false;
    for (let i = 0; i < 24; i++) {
      const ok = await shell(serial, probe, { timeout: 5000 }).catch(() => '');
      if (/ 204\b/.test(ok)) {
        online = true;
        break;
      }
      if (i === 10) await shell(serial, 'svc wifi disable; sleep 0.5; svc wifi enable; cmd wifi connect-network AndroidWifi open; cmd wifi start-scan', { timeout: 10000 }).catch(() => {});
      await sleep(500);
    }
    console.log(online ? 'Light Wi-Fi online (AndroidWifi).' : 'Light Wi-Fi did not answer yet; continuing settle.');
  }
  const t0 = Date.now();
  let calm = 0;
  while (Date.now() - t0 < 50000) {
    const info = await shell(serial, "cat /proc/loadavg; ps -A -o %CPU,ARGS | grep -E 'gms\\.persistent|system_server' | head -n 4", { timeout: 10000 }).catch(() => '');
    const load1 = Number((info.match(/^([\d.]+)/) || [])[1]) || 99;
    const elapsed = Date.now() - t0;
    if (elapsed >= 15000 && load1 < 2.2) {
      if (++calm >= 2) {
        console.log(`Settled in ${Math.round(elapsed / 1000)}s (load ${load1}).`);
        break;
      }
    } else {
      calm = 0;
    }
    await sleep(2500);
  }
  const snapStats = await shell(serial, "free -m | tr '\n' ' '; echo; cat /proc/swaps | tail -n +2", { timeout: 10000 }).catch(() => '');
  if (snapStats.trim()) console.log(`Pre-snapshot state: ${snapStats.trim()}`);
}

// Lists this profile as a kind of phone (data/emulator.json "phones"), keeping the default phone listed as "standard".
// For a profile built earlier but never listed (for example when that setup was interrupted).
function registerKind() {
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(cfg.EMULATOR_FILE, 'utf8'));
  } catch {}
  const phones = { ...(current.phones || {}) };
  if (AS_KIND !== 'standard' && !phones.standard && current.avd && current.avd !== AVD && current.avd !== phones.light) phones.standard = current.avd;
  phones[AS_KIND] = AVD;
  fs.mkdirSync(path.dirname(cfg.EMULATOR_FILE), { recursive: true });
  fs.writeFileSync(cfg.EMULATOR_FILE, JSON.stringify({ ...current, phones }, null, 2));
  console.log(`Listed "${AVD}" as the "${AS_KIND}" phone.`);
}

async function main() {
  if (!cfg.SDK) throw new Error('Android SDK not found, and it could not be downloaded. Run npm run setup again.');
  console.log(`Android SDK: ${cfg.SDK}`);
  for (const [name, p] of [['adb', cfg.ADB], ['emulator', cfg.EMULATOR], ['aapt2', cfg.AAPT2], ['scrcpy-server', cfg.SCRCPY_SERVER]]) {
    if (!p || !fs.existsSync(p)) throw new Error(`${name} not found${p ? ` at ${p}` : ''}. Run npm run setup again to download it.`);
  }
  if (!noSwitch && !AS_KIND) addShortcut(); // create shortcut early so an interrupted setup still leaves one on desktop
  const accel = await run(cfg.EMULATOR, ['-accel-check'], { timeout: 30000 }).then((r) => r.stdout, (e) => e.stdout || '');
  if (!/is installed and usable|accel:\s*0/i.test(accel)) console.warn('Warning: hardware acceleration may be unavailable. Phones will be very slow.\n', accel.trim());

  const reused = adoptExistingAvds();
  if (reused) {
    if (!reused.light) await addLightPhone();
    return;
  }

  const hasSnapshot = fs.existsSync(path.join(avdDir, 'snapshots', cfg.SNAPSHOT));
  if (hasSnapshot && fs.existsSync(cfg.EMULATOR_FILE) && !force) {
    console.log(`Emulator profile "${AVD}" with snapshot "${cfg.SNAPSHOT}" already exists. Use --force to rebuild it.`);
    if (AS_KIND) registerKind(); // built earlier but not listed yet
    else if (!noSwitch) {
      await addLightPhone();
      addShortcut();
    }
    return;
  }
  let img = imageFromConfig() || pickSystemImage();
  if (!img) {
    const { standard } = await sdkDownload.fetchAll(cfg.SDK, sdkDownload.missing(cfg.SDK, { light: false }));
    await standard;
    img = pickSystemImage();
    if (!img) throw new Error('No suitable Android image found (Android 11 or newer, Google APIs). Run npm run setup again.');
  }
  console.log(`System image: ${img.api}/${img.tag}/${img.abi}`);
  if (fs.existsSync(path.join(cfg.SDK, 'system-images', img.api, img.tag, img.abi, 'handset-arm.json'))) {
    armImage = true;
    // Start from the image itself: no changes left over from an earlier build of this profile.
    for (const f of ['system.img.qcow2', 'vendor.img.qcow2']) fs.rmSync(path.join(avdDir, f), { force: true });
  }

  // Software graphics unless asked: the mode every measurement and fix here was made with, and it needs no graphics
  // card. --gpu=host tries the computer's graphics card (faster on some PCs, but untested here).
  const order = gpuArg ? [gpuArg] : ['swiftshader'];
  let chosen = null;
  let result = null;
  for (const name of order) {
    const mode = MODES[name];
    if (!mode) throw new Error(`Unknown --gpu mode "${name}". Use host, swiftshader or swangle.`);
    fs.rmSync(path.join(avdDir, 'snapshots'), { recursive: true, force: true });
    writeAvd(img, mode);
    result = await bootOnce(mode);
    if (result.ok) {
      chosen = { name, ...mode };
      break;
    }
    console.log(`${name} graphics did not work here: ${result.why}.`);
    await kill(result);
  }
  if (!chosen) throw new Error('No graphics mode worked.');
  if (armImage) await armFromData();
  await settleSnapshot(AS_KIND === 'light' || /atd/i.test(img.tag));

  await shell(serial, [
    'settings put system accelerometer_rotation 0',
    'settings put system user_rotation 0',
    'settings put global stay_on_while_plugged_in 7',
    'settings put system screen_off_timeout 2147483647',
    'settings put secure show_ime_with_hard_keyboard 1',
    'settings put global package_verifier_enable 0',
    'settings put global verifier_verify_adb_installs 0',
    'settings put global window_animation_scale 0',
    'settings put global transition_animation_scale 0',
    'settings put global disable_screen_share_protections_for_apps_and_notifications 1',
    'locksettings set-disabled true',
    'input keyevent KEYCODE_WAKEUP',
    'wm dismiss-keyguard',
    'input keyevent KEYCODE_HOME',
    'sync',
  ].join('; '), { timeout: 30000 }).catch(() => {});
  await sleep(2000);

  console.log(`Saving snapshot "${cfg.SNAPSHOT}"…`);
  const saved = await adb(serial, ['emu', 'avd', 'snapshot', 'save', cfg.SNAPSHOT], { timeout: 180000 });
  if (!/OK/.test(saved.stdout)) throw new Error(`Snapshot failed: ${saved.stdout}`);
  // The driver it was made under (server/pool.js makes it again after the PC switches to another one).
  const driver = ((accel.match(/^\s*([A-Za-z]+)\s*(?:\([^)]*\))?\s*is installed and usable/m) || [])[1] || '').toUpperCase();
  if (driver) fs.writeFileSync(path.join(avdDir, 'handset-driver.txt'), driver);
  await kill(result);
  const summary = `${chosen.name} graphics, ${chosen.lcd.w}x${chosen.lcd.h}, ${RAM_MB} MB, ${CORES} cores`;
  // data/emulator.json: the default profile ("avd") and the kinds of phone visitors can choose ("phones").
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(cfg.EMULATOR_FILE, 'utf8'));
  } catch {}
  const phones = { ...(current.phones || {}) };
  if (AS_KIND) {
    // The first extra kind: keep the default phone in the list as "standard" (or it would be the only one left).
    if (AS_KIND !== 'standard' && !phones.standard && current.avd && current.avd !== AVD && current.avd !== phones.light) phones.standard = current.avd;
    phones[AS_KIND] = AVD;
  }
  else if (!noSwitch && Object.keys(phones).length) phones.standard = AVD;
  const next = noSwitch ? { ...current } : { ...current, avd: AVD, gpu: chosen.gpu, window: chosen.window, features: chosen.features, lcd: chosen.lcd };
  if (Object.keys(phones).length) next.phones = phones;
  fs.mkdirSync(path.dirname(cfg.EMULATOR_FILE), { recursive: true });
  fs.writeFileSync(cfg.EMULATOR_FILE, JSON.stringify(next, null, 2));
  if (noSwitch) return console.log(`Built profile "${AVD}" (${summary})${AS_KIND ? ` as the "${AS_KIND}" phone` : ''}. The default phone is unchanged.`);
  console.log(`Done (${summary}).`);
  await addLightPhone();
  addShortcut();
  console.log('Start it any time with the desktop shortcut, or: npm run live');
}

// Gets what is missing first (scripts/sdk-download.js), then builds. When anything had to be downloaded, the
// building runs in a fresh copy of this script, so it finds the new files; the Light phone's image keeps downloading
// while the Standard phone is built, and the Light phone is built as soon as both are done.
// Computers under 12 GB run one phone at a time, and a Standard phone (about 4 GB) is too big to be quick there: their
// first setup builds only the Light phone, about 1.3 GB to download and a few minutes in all. --full adds the Standard
// phone later (and with it ARM translation for the Light phone).
const SMALL_PC = os.totalmem() < 12 * 1024 ** 3;
const runSetup = (sdk, list, script = __filename) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [script, ...list], { stdio: 'inherit', env: { ...process.env, ANDROID_HOME: sdk, HANDSET_SETUP_FETCHED: '1' } });
    p.on('exit', (code) => resolve(code === null ? 1 : code));
    p.on('error', () => resolve(1));
  });

async function getAll(sdk, items) {
  if (!items.length) return;
  const { standard, light } = await sdkDownload.fetchAll(sdk, items);
  if (light) light.catch(() => {});
  await standard;
  if (light) await light;
}

async function start() {
  if (process.env.HANDSET_SETUP_FETCHED) return main();
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(cfg.EMULATOR_FILE, 'utf8'));
  } catch {}
  const listed = current.phones || {};
  const custom = AS_KIND || noSwitch || args.some((a) => /^--(avd|tag|api)=/.test(a));
  const full = args.includes('--full');
  const lightSetup = Boolean(listed.light && !listed.standard); // set up as Light only before
  const sdk = sdkDownload.sdkDir();
  const rest = args.filter((a) => a !== '--full' && a !== '--no-light');

  if (!custom && full && lightSetup) {
    // Add the Standard phone to a Light-only setup, then give the Light phone ARM translation from it.
    console.log('Adding the Standard phone (about 1.7 GB to download).');
    await getAll(sdk, sdkDownload.missing(sdk, { light: false }));
    const code = await runSetup(sdk, ['--avd=handset-base', '--as=standard', '--no-switch', '--no-light', '--no-shortcut']);
    if (code !== 0 || process.arch === 'arm64' || args.includes('--no-arm')) process.exit(code);
    process.exit(await runSetup(sdk, [], path.join(__dirname, 'light-arm.js')));
  }

  if (!custom && !full && !args.includes('--no-light') && (lightSetup || (SMALL_PC && !current.avd))) {
    if (!lightSetup) {
      console.log(`This computer has ${(os.totalmem() / 1024 ** 3).toFixed(0)} GB of memory, so setup builds the Light phone only: about 1.3 GB to download and a few minutes.`);
      console.log('(For the Standard phone too, and apps built only for ARM phones: npm run setup -- --full)');
    }
    await getAll(sdk, sdkDownload.missing(sdk, { light: true, standardImage: false }));
    process.exit(await runSetup(sdk, [...rest, '--tag=google_atd', '--ram=2048', `--avd=${listed.light || LIGHT_AVD}`, '--as=light', '--no-light']));
  }

  const wantLight = !args.includes('--no-light') && !noSwitch && !AS_KIND && !process.env.CI && !listed.light;
  const items = sdkDownload.missing(sdk, { light: wantLight });
  if (!items.length) return main();
  const { standard, light } = await sdkDownload.fetchAll(sdk, items, { background: true }); // the Standard phone builds meanwhile
  if (light) light.catch(() => {}); // looked at once the Standard phone is built
  await standard;
  const code = await runSetup(sdk, light ? [...args, '--no-light'] : args);
  if (code !== 0 || !light) process.exit(code);
  console.log("\nFinishing the Light phone's download...");
  try {
    await light;
  } catch (e) {
    console.log(`Light phone skipped: ${e.message} To add it later: npm run setup`);
    process.exit(0);
  }
  process.exit(await runSetup(sdk, args.filter((a) => a !== '--force' && a !== '--no-light')));
}

start().catch((e) => {
  console.error(`\nSetup failed: ${e.message}`);
  Promise.resolve()
    .then(() => cfg.ADB && adb(serial, ['emu', 'kill'], { timeout: 5000 }))
    .catch(() => {})
    .finally(() => process.exit(1));
});
