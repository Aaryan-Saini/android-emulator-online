// One-time setup: creates the emulator profile Android Emulator Online uses and saves the clean snapshot every session boots from.
// Phones draw in software (no graphics card needed); --gpu=host tries the computer's graphics card instead.
//   npm run setup                        create if missing
//   npm run setup -- --force             rebuild from scratch
//   npm run setup -- --force --gpu=host  force a graphics mode (host | swiftshader | swangle)
//   --avd=<name>                         build into a separate profile (switch while phones are running)
//   --screen=464x1024@180                screen size and density
//   --no-shortcut                        do not put a shortcut on the desktop (made when setup finishes)
//   --no-light                           do not add the Light phone (built after the Standard one when possible)
//   --no-arm                             build the Light phone without ARM translation (see npm run light-arm)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
process.env.HANDSET_ALLOW_NO_SDK = '1';
const cfg = require('../server/config');
const { adb, shell } = require('../server/adb');
const { run, sleep } = require('../server/util');
const { Zip } = require('../server/zip');
const a11y = require('../server/a11y');
const { ZRAM_SETUP_CMD, stripExtrasCmd, pushTestMedia } = require('../server/pool');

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
// one, so the Phone menu offers both, as on a full setup. Its image is downloaded with sdkmanager if missing. Never
// fails the setup: without it, the Standard phone works as before.
const LIGHT_AVD = 'handset-light';
const CMDLINE_URLS = {
  win32: 'https://dl.google.com/android/repository/commandlinetools-win_latest.zip',
  darwin_arm64: 'https://dl.google.com/android/repository/commandlinetools-mac_arm64_latest.zip',
  darwin_x64: 'https://dl.google.com/android/repository/commandlinetools-mac_x86_64_latest.zip',
  linux: 'https://dl.google.com/android/repository/commandlinetools-linux_latest.zip',
};
const explicitSdk = process.env.ANDROID_SDK || process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
let sdkRoot = explicitSdk || cfg.SDK || cfg.findSdk({ allowPartial: true }) || cfg.defaultSdkDir();

function withSdkJavaEnv(baseEnv = process.env) {
  const env = { ...baseEnv, ANDROID_HOME: sdkRoot, ANDROID_SDK_ROOT: sdkRoot };
  if (env.JAVA_HOME && fs.existsSync(env.JAVA_HOME)) return env;
  const javaBin = process.platform === 'win32' ? 'java.exe' : 'java';
  const onPath = (env.PATH || '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, javaBin)));
  if (onPath) return env;
  const jbrs = [
    process.platform === 'win32' && path.join(env.ProgramFiles || 'C:\\Program Files', 'Android', 'Android Studio', 'jbr'),
    process.platform === 'darwin' && '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
    process.platform === 'linux' && '/opt/android-studio/jbr',
    process.platform === 'linux' && path.join(os.homedir(), 'android-studio', 'jbr'),
  ].filter(Boolean);
  const found = jbrs.find((p) => fs.existsSync(path.join(p, 'bin', javaBin)));
  if (found) env.JAVA_HOME = found;
  return env;
}

function findSdkManager(root = sdkRoot) {
  const name = process.platform === 'win32' ? 'sdkmanager.bat' : 'sdkmanager';
  const tools = path.join(root || '', 'cmdline-tools');
  const dirs = fs.existsSync(tools) ? ['latest', ...fs.readdirSync(tools).filter((d) => d !== 'latest' && !d.startsWith('.tmp-'))] : [];
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const found = [
    ...dirs.map((d) => path.join(tools, d, 'bin', name)),
    path.join(root || '', 'tools', 'bin', name),
    ...pathDirs.map((d) => path.join(d, name)),
  ].find((p) => fs.existsSync(p));
  return found || null;
}

async function extractZip(zipFile, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  try {
    if (process.platform === 'win32') await run('tar.exe', ['-xf', zipFile, '-C', destDir], { timeout: 10 * 60000 });
    else await run('unzip', ['-oq', zipFile, '-d', destDir], { timeout: 10 * 60000 });
    return;
  } catch {}
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  const zip = await Zip.open(zipFile);
  try {
    for (const [entryName] of zip.entries) {
      if (entryName.endsWith('/')) continue;
      const target = path.resolve(destDir, entryName);
      if (!target.startsWith(destDir + path.sep)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await zip.extract(entryName, target);
    }
  } finally {
    await zip.close();
  }
}

async function downloadCmdlineTools(root = sdkRoot) {
  const key = process.platform === 'darwin' ? `darwin_${process.arch === 'arm64' ? 'arm64' : 'x64'}` : process.platform;
  const url = CMDLINE_URLS[key] || CMDLINE_URLS.linux;
  const tmpZip = path.join(os.tmpdir(), `handset-cmdline-tools-${process.pid}.zip`);
  const cmdlineParent = path.join(root, 'cmdline-tools');
  const tmpExtract = path.join(cmdlineParent, `.tmp-${process.pid}`);
  const latestDir = path.join(cmdlineParent, 'latest');
  console.log('Downloading Android SDK command-line tools (once)...');
  try {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} while downloading ${url}`);
    const total = Number(res.headers.get('content-length')) || 0;
    let downloaded = 0;
    let lastReport = 0;
    const body = Readable.fromWeb(res.body);
    body.on('data', (chunk) => {
      downloaded += chunk.length;
      if (downloaded - lastReport >= 25 * 1024 * 1024) {
        lastReport = downloaded;
        const mb = (downloaded / (1024 * 1024)).toFixed(0);
        console.log(`  downloaded ${mb} MB${total ? ` / ${(total / (1024 * 1024)).toFixed(0)} MB` : ''}...`);
      }
    });
    await pipeline(body, fs.createWriteStream(tmpZip));
    fs.rmSync(tmpExtract, { recursive: true, force: true });
    await extractZip(tmpZip, tmpExtract);
    const extracted = fs.existsSync(path.join(tmpExtract, 'cmdline-tools', 'bin'))
      ? path.join(tmpExtract, 'cmdline-tools')
      : tmpExtract;
    fs.rmSync(latestDir, { recursive: true, force: true });
    fs.renameSync(extracted, latestDir);
    if (process.platform !== 'win32') {
      const binDir = path.join(latestDir, 'bin');
      if (fs.existsSync(binDir)) {
        for (const f of fs.readdirSync(binDir)) {
          try { fs.chmodSync(path.join(binDir, f), 0o755); } catch {}
        }
      }
    }
  } finally {
    fs.rmSync(tmpZip, { force: true });
    fs.rmSync(tmpExtract, { recursive: true, force: true });
  }
}

async function ensureSdkManager(root = sdkRoot) {
  let tool = findSdkManager(root);
  if (tool) return tool;
  fs.mkdirSync(root, { recursive: true });
  await downloadCmdlineTools(root);
  tool = findSdkManager(root);
  if (!tool) throw new Error(`sdkmanager was not found after installing command-line tools into ${root}.`);
  return tool;
}

function sdkInstall(tool, pkg) {
  return new Promise((resolve) => {
    const env = withSdkJavaEnv(process.env);
    const p = tool.toLowerCase().endsWith('.bat')
      ? spawn('cmd.exe', ['/d', '/s', '/c', `""${tool}" --sdk_root="${sdkRoot}" "${pkg}""`], { stdio: ['pipe', 'inherit', 'inherit'], windowsVerbatimArguments: true, env })
      : spawn(tool, [`--sdk_root=${sdkRoot}`, pkg], { stdio: ['pipe', 'inherit', 'inherit'], env });
    p.stdin.on('error', () => {}); // the tool may exit before the next answer is written
    const accept = () => {
      try {
        p.stdin.write('y' + String.fromCharCode(10)); // accept the SDK licence if it asks
      } catch {}
    };
    accept();
    const yes = setInterval(accept, 500);
    p.on('exit', (code) => (clearInterval(yes), resolve(code === 0)));
    p.on('error', () => (clearInterval(yes), resolve(false)));
  });
}

async function addLightPhone() {
  if (args.includes('--no-light') || noSwitch || AS_KIND || process.env.CI) return;
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(cfg.EMULATOR_FILE, 'utf8'));
  } catch {}
  if (current.phones && current.phones.light && fs.existsSync(path.join(AVD_HOME, `${current.phones.light}.avd`, 'snapshots', cfg.SNAPSHOT))) return; // already there
  const abi = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
  const pkg = `system-images;android-35;google_atd;${abi}`;
  const how = `To add it later: sdkmanager "${pkg}", then npm run setup`;
  if (!fs.existsSync(path.join(cfg.SDK || sdkRoot, 'system-images', 'android-35', 'google_atd', abi, 'system.img'))) {
    let tool = null;
    try {
      tool = await ensureSdkManager(sdkRoot);
    } catch (e) {
      return console.log(`\nLight phone skipped: ${e.message}. ${how}`);
    }
    console.log("\nDownloading the Light phone's Android image (about 1 GB, once)...");
    if (!(await sdkInstall(tool, pkg))) return console.log(`Light phone skipped: the download did not finish. ${how}`);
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
    const p = spawn(process.execPath, [__filename, `--tag=${tag}`, '--ram=2048', `--avd=${LIGHT_AVD}`, '--as=light', '--no-switch', '--no-shortcut', '--no-light', '--force'], {
      stdio: 'inherit',
      env: withSdkJavaEnv(process.env),
    });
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
      tag: ini['tag.id'] || '',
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
  const std = ['handset-base', 'handset-3g3c'].map(readAvdMeta).find((m) => m && m.tag === 'google_apis');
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

function pickSystemImage({ exact = false } = {}) {
  const abi = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
  const sdk = cfg.SDK || sdkRoot;
  if (!sdk) return null;
  const root = path.join(sdk, 'system-images');
  if (!fs.existsSync(root)) return null;
  const found = [];
  for (const api of fs.readdirSync(root)) {
    const level = Number((api.match(/android-(\d+)/) || [])[1]);
    if (!level) continue;
    for (const tag of fs.readdirSync(path.join(root, api))) {
      if (fs.existsSync(path.join(root, api, tag, abi, 'system.img'))) found.push({ api, level, tag, abi });
    }
  }
  // Standard builds require google_apis (rootable userdebug, matches Light phone API 35 for ARM translation);
  // non-rootable Play Store or default images are never picked automatically unless asked via --tag=.
  const apiPref = (level) => (level === 35 ? 1000 : level);
  found.sort((a, b) => apiPref(b.level) - apiPref(a.level) || b.level - a.level);
  return found.find((f) => {
    if (f.level < 30) return false;
    if (IMAGE_TAG) return f.tag === IMAGE_TAG && (!API_LEVEL || f.level === API_LEVEL);
    if (f.tag !== 'google_apis') return false;
    if (exact) return f.level === (API_LEVEL || 35);
    return !API_LEVEL || f.level === API_LEVEL;
  }) || null;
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
    const img = { api: parts[1], tag: parts[2], abi: parts[3] };
    if (!img.api || !img.tag || !img.abi || !cfg.SDK) return null;
    if (!fs.existsSync(path.join(cfg.SDK, 'system-images', img.api, img.tag, img.abi, 'system.img'))) return null;
    return img;
  } catch {
    return null;
  }
}

// Images made by scripts/light-arm.js: the Light phone with ARM translation (see armFromData).
let armImage = false;
let activeResult = null;

async function stopPortEmulator(port = PORT) {
  if (cfg.ADB && fs.existsSync(cfg.ADB)) await adb(`emulator-${port}`, ['emu', 'kill'], { timeout: 10000 }).catch(() => {});
  if (process.platform === 'win32') {
    const ps = `Get-CimInstance Win32_Process -Filter "Name like 'emulator%' or Name like 'qemu-system%'" | Where-Object { $_.CommandLine -match '-port\\s+"?${port}(\\D|$)' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 20000 }).catch(() => {});
  } else {
    await run('pkill', ['-f', `-port ${port}`], { timeout: 5000 }).catch(() => {});
  }
}

async function bootOnce(mode) {
  await stopPortEmulator(PORT);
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
  activeResult = { proc, state };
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
  if (result === activeResult) activeResult = null;
  await adb(serial, ['emu', 'kill'], { timeout: 15000 }).catch(() => {});
  for (let i = 0; i < 30 && result && result.state && !result.state.exited; i++) await sleep(1000);
  if (result && result.proc && result.state && !result.state.exited) {
    if (process.platform === 'win32') await run('taskkill', ['/PID', String(result.proc.pid), '/T', '/F']).catch(() => {});
    else result.proc.kill('SIGKILL');
  }
  await stopPortEmulator(PORT);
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
  if (AS_KIND !== 'standard' && !phones.standard && current.avd) phones.standard = current.avd;
  phones[AS_KIND] = AVD;
  fs.mkdirSync(path.dirname(cfg.EMULATOR_FILE), { recursive: true });
  fs.writeFileSync(cfg.EMULATOR_FILE, JSON.stringify({ ...current, phones }, null, 2));
  console.log(`Listed "${AVD}" as the "${AS_KIND}" phone.`);
}

async function ensureSdkTools() {
  fs.mkdirSync(sdkRoot, { recursive: true });
  process.env.ANDROID_HOME = process.env.ANDROID_HOME || sdkRoot;
  process.env.ANDROID_SDK_ROOT = process.env.ANDROID_SDK_ROOT || sdkRoot;
  cfg.refreshSdk(sdkRoot);
  const qemuExe = process.platform === 'win32' ? 'qemu-img.exe' : 'qemu-img';
  const missing = [];
  if (!cfg.ADB || !fs.existsSync(cfg.ADB)) missing.push('platform-tools');
  if (!cfg.EMULATOR || !fs.existsSync(cfg.EMULATOR) || !fs.existsSync(path.join(path.dirname(cfg.EMULATOR), qemuExe))) missing.push('emulator');
  if (!cfg.AAPT2 || !fs.existsSync(cfg.AAPT2)) missing.push('build-tools;35.0.0');
  if (missing.length) {
    const tool = await ensureSdkManager(sdkRoot);
    console.log(`Downloading missing Android SDK tools (${missing.join(', ')})...`);
    for (const pkg of missing) {
      if (!(await sdkInstall(tool, pkg))) {
        throw new Error(`Could not install required Android SDK package "${pkg}".`);
      }
    }
    cfg.refreshSdk(sdkRoot);
  }
}

async function main() {
  await ensureSdkTools();
  console.log(`Android SDK: ${cfg.SDK}`);
  for (const [name, p] of [['adb', cfg.ADB], ['emulator', cfg.EMULATOR], ['aapt2', cfg.AAPT2], ['scrcpy-server', cfg.SCRCPY_SERVER]]) {
    if (!p || !fs.existsSync(p)) throw new Error(`${name} not found${p ? ` at ${p}` : ''}. Install it with the Android SDK Manager.`);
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
  const existingImg = imageFromConfig();
  const badDefaultImage = !AS_KIND && !IMAGE_TAG && !API_LEVEL && existingImg && existingImg.tag !== 'google_apis';
  if (hasSnapshot && fs.existsSync(cfg.EMULATOR_FILE) && !force && !badDefaultImage) {
    console.log(`Emulator profile "${AVD}" with snapshot "${cfg.SNAPSHOT}" already exists. Use --force to rebuild it.`);
    if (AS_KIND) registerKind(); // built earlier but not listed yet
    else if (!noSwitch) {
      await addLightPhone();
      addShortcut();
    }
    return;
  }
  if (badDefaultImage && hasSnapshot) {
    console.log(`Existing profile "${AVD}" uses "${existingImg.api}/${existingImg.tag}" (cannot run adb root). Rebuilding on Android 15 Google APIs...`);
  }
  const reuseConfig = !force && !badDefaultImage && existingImg
    && (!IMAGE_TAG || existingImg.tag === IMAGE_TAG)
    && (!API_LEVEL || existingImg.api === `android-${API_LEVEL}`);
  let img = (reuseConfig ? existingImg : null) || pickSystemImage({ exact: !API_LEVEL && !IMAGE_TAG });
  if (!img) {
    const abi = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
    const pkg = `system-images;android-${API_LEVEL || 35};${IMAGE_TAG || 'google_apis'};${abi}`;
    let tool = null;
    try {
      tool = await ensureSdkManager(sdkRoot);
    } catch (e) {
      console.warn(`Could not get sdkmanager (${e.message}).`);
    }
    if (tool) {
      console.log(`Downloading the Android ${API_LEVEL ? `API ${API_LEVEL}` : '15'} system image (${IMAGE_TAG || 'google_apis'}) (once)…`);
      if (await sdkInstall(tool, pkg)) img = pickSystemImage({ exact: !API_LEVEL && !IMAGE_TAG }) || pickSystemImage();
    }
    if (!img && !API_LEVEL && !IMAGE_TAG) img = pickSystemImage();
    if (!img) throw new Error(`No suitable system image found (API 30+, Google APIs). Install one, e.g.:\n  sdkmanager "${pkg}"`);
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
    if (AS_KIND !== 'standard' && !phones.standard && current.avd) phones.standard = current.avd;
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

let cleaning = false;
if (require.main === module) {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (cleaning) return;
      cleaning = true;
      kill(activeResult).catch(() => {}).finally(() => process.exit(1));
    });
  }

  main().catch((e) => {
    console.error(`\nSetup failed: ${e.message}`);
    kill(activeResult).catch(() => {}).finally(() => process.exit(1));
  });
}

module.exports = { pickSystemImage, findSdkManager, extractZip, ensureSdkTools };
