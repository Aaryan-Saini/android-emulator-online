// Lets the Light phone run apps built only for ARM phones (for example Flutter apps built with
// --target-platform android-arm64), as the Standard phone does.
//   npm run light-arm              build it (about 6 minutes) and make it the Light phone
//   npm run light-arm -- --force   build the image again even if it exists
// Why it is needed: the Light phone's Android image (Google's slim ATD test image) has no ARM translation; the
// Standard phone's image (Google APIs) has it (libndk_translation). How: a temporary copy of the Light phone starts with
// its system writable, the translation files are copied into it from a Standard phone and switched on, and the result
// is saved as a new image in the Android SDK (system-images/android-35/google_atd_arm/x86_64). The Light phone is then
// built from that image. The old Light phone profile is kept. Takes effect when the server restarts.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
process.env.HANDSET_ALLOW_NO_SDK = '1';
const cfg = require('../server/config');
const { adb, shell } = require('../server/adb');
const { run, sleep } = require('../server/util');

const API = 'android-35';
const ABI = 'x86_64';
const SRC_TAG = 'google_atd';
const ARM_TAG = 'google_atd_arm';
const MARK = 'handset-arm.json'; // written into the finished image
const BUILD_AVD = 'handset-armbuild';
const BUILD_PORT = 5596; // outside the phones' ports (5620 and up) and setup's (5598)
const DONOR_PORT = 5594;
const AVD_HOME = process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
const imageDir = (tag) => path.join(cfg.SDK || '', 'system-images', API, tag, ABI);
const QEMU_IMG = path.join(path.dirname(cfg.EMULATOR || ''), process.platform === 'win32' ? 'qemu-img.exe' : 'qemu-img');

const hasArmImage = () => fs.existsSync(path.join(imageDir(ARM_TAG), MARK)) && fs.existsSync(path.join(imageDir(ARM_TAG), 'system.img'));

// ---------- emulators ----------

function start(avd, port, extra) {
  const proc = spawn(cfg.EMULATOR, ['-avd', avd, '-port', String(port), '-no-audio', '-no-boot-anim', '-no-window', ...extra], { windowsHide: true, stdio: 'ignore' });
  const phone = { serial: `emulator-${port}`, proc, exited: false };
  proc.on('exit', () => (phone.exited = true));
  proc.on('error', () => (phone.exited = true));
  return phone;
}

async function waitBoot(phone, what, ms = 6 * 60000) {
  const t0 = Date.now();
  for (;;) {
    if (phone.exited) throw new Error(`${what} stopped while starting`);
    if (Date.now() - t0 > ms) throw new Error(`${what} did not finish starting within ${Math.round(ms / 60000)} minutes`);
    const v = await shell(phone.serial, 'getprop sys.boot_completed', { timeout: 5000 }).catch(() => '');
    if (v.trim() === '1') return Math.round((Date.now() - t0) / 1000);
    await sleep(1000);
  }
}

async function root(phone) {
  // A Play Store image has no adb root: say so instead of waiting for root that never comes.
  const debuggable = (await shell(phone.serial, 'getprop ro.debuggable', { timeout: 8000 }).catch(() => '')).trim();
  if (debuggable === '0') throw new Error('the Standard phone is a Play Store build without adb root (rebuild it with: npm run setup -- --force)');
  await adb(phone.serial, ['root'], { timeout: 30000 }).catch(() => {});
  await adb(phone.serial, ['wait-for-device'], { timeout: 60000 }).catch(() => {});
  for (let i = 0; i < 30; i++) {
    if ((await shell(phone.serial, 'id -u', { timeout: 5000 }).catch(() => '')).trim() === '0') return;
    await sleep(500);
  }
  throw new Error(`could not get root on ${phone.serial}`);
}

async function stop(phone) {
  if (!phone || phone.exited) return;
  await adb(phone.serial, ['emu', 'kill'], { timeout: 15000 }).catch(() => {});
  for (let i = 0; i < 40 && !phone.exited; i++) await sleep(500);
  if (!phone.exited) {
    if (process.platform === 'win32') await run('taskkill', ['/PID', String(phone.proc.pid), '/T', '/F']).catch(() => {});
    else phone.proc.kill('SIGKILL');
    for (let i = 0; i < 20 && !phone.exited; i++) await sleep(500);
  }
}

async function restart(phone, what) {
  await adb(phone.serial, ['reboot'], { timeout: 30000 }).catch(() => {});
  await sleep(8000);
  await waitBoot(phone, what);
  await root(phone);
}

// What a command printed; for a failed one with no output (for example cut off at its time limit), why it failed.
const out = (r) => `${r.stdout || ''}${r.stderr || ''}` || (r instanceof Error ? (r.killed ? 'it did not finish in time' : r.message) : '');

// ---------- steps ----------

// The temporary copy of the Light phone: its own profile on the Light image, so the real Light phone is untouched.
function writeBuildAvd() {
  const dir = path.join(AVD_HOME, `${BUILD_AVD}.avd`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const config = {
    'avd.ini.encoding': 'UTF-8',
    'avd.id': BUILD_AVD,
    'avd.name': BUILD_AVD,
    'abi.type': ABI,
    'hw.cpu.arch': ABI,
    'hw.cpu.ncore': '2',
    'hw.ramSize': '2048',
    'hw.gpu.enabled': 'yes',
    'hw.gpu.mode': 'swiftshader_indirect',
    'hw.lcd.width': '464',
    'hw.lcd.height': '1024',
    'hw.lcd.density': '180',
    'disk.dataPartition.size': '2G',
    'image.sysdir.1': path.join('system-images', API, SRC_TAG, ABI) + path.sep,
    'tag.id': SRC_TAG,
    'target': API,
    'PlayStore.enabled': 'no',
    'fastboot.forceColdBoot': 'yes',
  };
  fs.writeFileSync(path.join(dir, 'config.ini'), Object.entries(config).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  fs.writeFileSync(path.join(AVD_HOME, `${BUILD_AVD}.ini`), [`avd.ini.encoding=UTF-8`, `path=${dir}`, `path.rel=avd${path.sep}${BUILD_AVD}.avd`, `target=${API}`].join('\n') + '\n');
  return dir;
}

// At every start the emulator runs housekeeping commands through `cmd /C adb -e shell ... > <profile>\tmpAdbCmds\...`.
// With several emulators running, `adb -e` never finishes, and after the emulator stops these adb processes keep the
// profile's files open, so it could not be deleted (seen 2026-12-10). They do nothing useful: stop them first.
async function stopLeftoverHelpers() {
  if (process.platform !== 'win32') return;
  const script = [
    "$all = Get-CimInstance Win32_Process -Filter \"Name='adb.exe' OR Name='cmd.exe'\"",
    "$ids = $all | ForEach-Object { $_.ProcessId }",
    "$all | Where-Object { ($_.Name -eq 'cmd.exe' -and $_.CommandLine -like '*" + BUILD_AVD + ".avd*tmpAdbCmds*') -or ($_.Name -eq 'adb.exe' -and $_.CommandLine -match ' -e shell (settings put |logcat -G)' -and -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue)) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
  ].join('; ');
  await run('powershell', ['-NoProfile', '-Command', script], { timeout: 30000 }).catch(() => {});
}

async function removeBuildAvd(log = console.log) {
  await stopLeftoverHelpers();
  const dir = path.join(AVD_HOME, `${BUILD_AVD}.avd`);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    fs.rmSync(path.join(AVD_HOME, `${BUILD_AVD}.ini`), { force: true });
  } catch (e) {
    log(`(The temporary profile ${dir} could not be deleted yet: ${e.code || e.message}. It is safe to delete it later.)`);
  }
}

// Copies the translation files out of a Standard phone (started read-only from its snapshot, like the server does).
async function copyFromStandard(dest, log, donorAvd, donorMode) {
  const avd = donorAvd || (cfg.PHONES && cfg.PHONES.standard) || cfg.AVD;
  if (!avd || !fs.existsSync(path.join(AVD_HOME, `${avd}.avd`))) throw new Error('the Standard phone is not set up yet (run npm run setup first)');
  const mode = { ...cfg.emulatorMode, ...(donorMode || {}) };
  const features = [mode.features, '-WiFiPacketStream'].filter(Boolean).join(','); // own Wi-Fi: never disturbs running phones
  const hasSnap = fs.existsSync(path.join(AVD_HOME, `${avd}.avd`, 'snapshots', cfg.SNAPSHOT));
  log(`Starting a Standard phone (${avd}) to copy the ARM translation from...`);
  const donor = start(avd, DONOR_PORT, ['-read-only', '-no-snapshot-save', ...(hasSnap ? ['-snapshot', cfg.SNAPSHOT] : ['-no-snapshot-load']), '-gpu', mode.gpu, '-feature', features]);
  try {
    await waitBoot(donor, 'The Standard phone');
    await root(donor);
    const prop = async (k) => (await shell(donor.serial, `getprop ${k}`, { timeout: 8000 })).trim();
    const info = {
      bridge: await prop('ro.dalvik.vm.native.bridge'),
      abis: await prop('ro.product.cpu.abilist'),
      isa: await prop('ro.dalvik.vm.isa.arm64'),
      version: await prop('ro.ndk_translation.version'),
      sdk: await prop('ro.build.version.sdk'),
      fingerprint: await prop('ro.build.fingerprint'),
    };
    if (!/\.so$/.test(info.bridge) || !/arm64-v8a/.test(info.abis)) throw new Error(`the Standard phone (${avd}) has no ARM translation to copy`);
    if (info.sdk !== API.split('-')[1]) throw new Error(`the Standard phone runs Android API ${info.sdk}, the Light phone API ${API.split('-')[1]}; the translation must come from the same Android version`);
    const list = async (cmd) => (await shell(donor.serial, cmd, { timeout: 10000 })).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const libs = await list(`ls /system/lib64 | grep -E '^(${info.bridge.replace(/\.so$/, '')}|libberberis).*\\.so$'`);
    const bins = await list("ls /system/bin | grep -E '^ndk_translation'");
    const texts = await list("ls /system/etc | grep -E '\\.arm(64)?\\.txt$'");
    const inits = await list("ls /system/etc/init | grep -iE 'ndk_translation|berberis|native_bridge'");
    if (!libs.length || !(await list('ls /system/bin/arm64')).length) throw new Error('the translation files were not found on the Standard phone');
    for (const d of ['lib64', 'bin', 'etc/init']) fs.mkdirSync(path.join(dest, d), { recursive: true });
    const pull = (from, to) => adb(donor.serial, ['pull', from, to], { timeout: 120000 });
    for (const f of libs) await pull(`/system/lib64/${f}`, path.join(dest, 'lib64', f));
    await pull('/system/lib64/arm64', path.join(dest, 'lib64'));
    await pull('/system/bin/arm64', path.join(dest, 'bin'));
    for (const f of bins) await pull(`/system/bin/${f}`, path.join(dest, 'bin', f));
    for (const f of texts) await pull(`/system/etc/${f}`, path.join(dest, 'etc', f));
    for (const f of inits) await pull(`/system/etc/init/${f}`, path.join(dest, 'etc', 'init', f));
    await pull('/system/etc/binfmt_misc', path.join(dest, 'etc'));
    log(`Copied the ARM translation (${info.bridge}, version ${info.version || 'unknown'}).`);
    return info;
  } finally {
    await stop(donor);
  }
}

// Builds system-images/android-35/google_atd_arm/x86_64: the Light image with ARM translation. Returns true when it
// exists (already built, or built now). Throws with the reason when it cannot be built.
// donor / donorMode: the Standard phone profile to copy from and its graphics mode (default: data/emulator.json).
async function buildArmImage({ force = false, log = console.log, donor, donorMode } = {}) {
  if (process.arch === 'arm64') throw new Error('not needed on this computer: its phones run ARM apps without translation');
  if (!cfg.SDK || !fs.existsSync(cfg.EMULATOR || '')) throw new Error('Android SDK emulator not found');
  if (!force && hasArmImage()) return true;
  const src = imageDir(SRC_TAG);
  if (!fs.existsSync(path.join(src, 'system.img'))) throw new Error(`the Light phone's Android image is not installed (${path.join('system-images', API, SRC_TAG, ABI)})`);
  if (!fs.existsSync(QEMU_IMG)) throw new Error(`qemu-img not found next to the emulator (${QEMU_IMG})`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-arm-'));
  const files = path.join(work, 'arm');
  let builder = null;
  try {
    const info = await copyFromStandard(files, log, donor, donorMode);
    const installer = fs.readFileSync(path.join(__dirname, 'light-arm-install.sh'), 'utf8').replace(/\r\n/g, '\n');
    fs.writeFileSync(path.join(work, 'arm-install.sh'), installer);

    log('Starting a temporary copy of the Light phone with its system writable (first start takes 1-2 minutes)...');
    await removeBuildAvd(() => {}); // left over from an interrupted run
    const dir = writeBuildAvd();
    builder = start(BUILD_AVD, BUILD_PORT, ['-writable-system', '-no-snapshot', '-gpu', 'swiftshader_indirect', '-feature', '-WiFiPacketStream']);
    await waitBoot(builder, 'The Light phone copy');
    await root(builder);
    let remount = out(await adb(builder.serial, ['remount'], { timeout: 180000 }).catch((e) => e));
    if (!/succeeded/i.test(remount)) {
      if (!/reboot/i.test(remount)) throw new Error(`could not make the system writable: ${remount.trim().split('\n').pop()}`);
      log('Restarting it once so its system can be written...');
      await restart(builder, 'The Light phone copy');
      remount = out(await adb(builder.serial, ['remount'], { timeout: 180000 }).catch((e) => e));
      if (!/succeeded/i.test(remount)) throw new Error(`could not make the system writable: ${remount.trim().split('\n').pop()}`);
    }

    log('Installing the ARM translation into it...');
    await shell(builder.serial, 'rm -rf /data/local/tmp/arm /data/local/tmp/arm-install.sh', { timeout: 15000 });
    await adb(builder.serial, ['push', files, '/data/local/tmp/'], { timeout: 300000 });
    await adb(builder.serial, ['push', path.join(work, 'arm-install.sh'), '/data/local/tmp/arm-install.sh'], { timeout: 30000 });
    const q = (s) => `'${String(s).replace(/'/g, '')}'`;
    const result = out(await adb(builder.serial, ['shell', `sh /data/local/tmp/arm-install.sh ${q(info.abis)} ${q(info.bridge)} ${q(info.isa || 'x86_64')} ${q(info.version)}`], { timeout: 600000 }).catch((e) => e)); // copying into the system can take minutes on a busy PC
    if (!/INSTALLED/.test(result)) throw new Error(`installing the translation failed: ${result.trim().split('\n').slice(-2).join(' ')}`);
    await shell(builder.serial, 'rm -rf /data/local/tmp/arm /data/local/tmp/arm-install.sh; sync', { timeout: 30000 }).catch(() => {});

    log('Restarting it to check the translation is on...');
    await restart(builder, 'The Light phone copy');
    const abis = (await shell(builder.serial, 'getprop ro.product.cpu.abilist', { timeout: 8000 })).trim();
    const bridge = (await shell(builder.serial, 'getprop ro.dalvik.vm.native.bridge', { timeout: 8000 })).trim();
    const runner = (await shell(builder.serial, 'ls /system/bin/arm64/app_process64 /system/lib64/arm64/libc.so 2>&1', { timeout: 8000 })).trim();
    if (!/arm64-v8a/.test(abis) || bridge !== info.bridge || /No such file/.test(runner)) throw new Error(`the translation is not on after the restart (processor types: ${abis}, translation: ${bridge})`);
    await shell(builder.serial, 'sync', { timeout: 30000 }).catch(() => {});
    await stop(builder);
    builder = null;

    // The changes are in the copy's system disk (system.img.qcow2, on top of the original image): merge them into a
    // complete disk, and put it next to the original image's other files as a new image.
    log('Saving it as a new Android image (about 2 GB)...');
    const dest = imageDir(ARM_TAG);
    const partial = `${dest}.partial`;
    fs.rmSync(partial, { recursive: true, force: true });
    fs.mkdirSync(partial, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (name === 'system.img') continue;
      fs.cpSync(path.join(src, name), path.join(partial, name), { recursive: true });
    }
    await run(QEMU_IMG, ['convert', '-O', 'raw', path.join(dir, 'system.img.qcow2'), path.join(partial, 'system.img')], { timeout: 20 * 60000 });
    // Its boot verification data changed (verification is off, so the system could be written): give the emulator
    // the new digest, or the phone never finishes starting.
    require('./vbmeta-digest').fixBootParams(src, partial);
    fs.writeFileSync(path.join(partial, MARK), JSON.stringify({ from: path.join('system-images', API, SRC_TAG, ABI), translation: info.bridge, version: info.version, copiedFrom: info.fingerprint, builtAt: new Date().toISOString() }, null, 2));
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(partial, dest);
    log(`New image: ${dest}`);
    return true;
  } finally {
    if (builder) await stop(builder);
    await removeBuildAvd(log);
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    } catch {}
  }
}

// ---------- npm run light-arm ----------

async function main() {
  const force = process.argv.includes('--force');
  if (!cfg.SDK) throw new Error('Android SDK not found.');
  console.log('Giving the Light phone ARM translation, so apps built only for ARM phones run on it.');
  await buildArmImage({ force });
  // A new profile, so phones running from the current Light phone keep their snapshot.
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(cfg.EMULATOR_FILE, 'utf8'));
  } catch {}
  const now = current.phones && current.phones.light;
  const avd = now === 'handset-light-arm' ? 'handset-light' : 'handset-light-arm';
  // A fresh profile (never the one in use): nothing left over from an earlier attempt.
  if (avd !== now) {
    await stopLeftoverHelpers();
    try {
      fs.rmSync(path.join(AVD_HOME, `${avd}.avd`), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      fs.rmSync(path.join(AVD_HOME, `${avd}.ini`), { force: true });
    } catch (e) {
      throw new Error(`the old profile "${avd}" could not be removed (${e.code || e.message}); is a phone from it still running?`);
    }
  }
  console.log(`\nBuilding the Light phone from the new image (profile "${avd}")...`);
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, 'setup.js'), `--tag=${ARM_TAG}`, '--ram=2048', `--avd=${avd}`, '--as=light', '--no-switch', '--no-shortcut', '--no-light', '--force'], { stdio: 'inherit' });
    p.on('exit', resolve);
    p.on('error', () => resolve(1));
  });
  if (code !== 0) throw new Error('building the Light phone failed (details above); the current Light phone is unchanged');
  console.log(`\nDone. The Light phone now runs ARM apps too${now ? ` (the previous profile "${now}" is kept, unused)` : ''}.`);
  console.log('Restart Android Emulator Online for it to take effect: npm run live -- stop, then open the desktop shortcut.');
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`\nCould not give the Light phone ARM translation: ${e.message}. The Light phone works as before; to try again: npm run light-arm`);
    process.exit(1);
  });
}

module.exports = { buildArmImage, hasArmImage, ARM_TAG, stopLeftoverHelpers };
