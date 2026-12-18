// Keeps a pool of disposable emulators. Every phone boots read-only from the same clean snapshot,
// serves exactly one session, and is destroyed afterwards, so no visitor ever sees another visitor's data.
//
// Phones are started as independent processes and listed in data/devices.json, so they survive a server
// restart: on startup the server adopts the phones that are still running and their sessions continue.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const cfg = require('./config');
const { adb, shell } = require('./adb');
const { run, sleep, log, readJson, writeFileSafe, FORWARD_PORTS } = require('./util');
const a11y = require('./a11y');
const crashinfo = require('./crashinfo');
const winctl = require('./winctl');

const REGISTRY = path.join(cfg.DATA, 'devices.json');
const PREFERRED_FILE = path.join(cfg.DATA, 'preferred-phone.json');
const ABIS_FILE = path.join(cfg.DATA, 'phone-abis.json');
const MB = 1024 * 1024;
const MAX_CONCURRENT_BOOTS = os.cpus().length >= 12 ? 2 : 1;
// Android's own connectivity check (a 204, a few bytes): proves DNS and the connection out both work.
const INTERNET_PROBE = `printf 'GET /generate_204 HTTP/1.0\\r\\nHost: connectivitycheck.gstatic.com\\r\\n\\r\\n' | timeout 2 nc connectivitycheck.gstatic.com 80 2>/dev/null | head -1`;
// crashes.log: every phone crash with what is known about it.
const LOGS = path.join(cfg.DATA, 'logs');
// Windows writes crash dumps here once it is told to (see README, "When a phone crashes").
const DUMPS = path.join(cfg.DATA, 'crash-dumps');

// Google/AOSP extras visitors' apps don't need. Excluded intentionally: com.google.android.googlesdksetup,
// which owns the ATD AndroidWifi configuration (disabling it drops connectivity immediately).
const EXTRA_PACKAGES = [
  'com.google.android.youtube',
  'com.google.android.apps.youtube.music',
  'com.google.android.gm',
  'com.google.android.apps.docs',
  'com.google.android.apps.maps',
  'com.google.android.apps.photos',
  'com.google.android.apps.wellbeing',
  'com.google.android.calendar',
  'com.google.android.devicelockcontroller',
  'com.android.traceur',
  'com.android.printspooler',
  'com.android.music',
  'com.android.calendar',
  'com.android.camera2',
  'com.android.contacts',
  'com.android.deskclock',
];

// ATD leaves zram.ko/zsmalloc.ko unloaded so init's swapon_all fails at boot; load them and enable 75% zRAM swap.
const ZRAM_SETUP_CMD = [
  'if ! grep -q zram /proc/swaps 2>/dev/null && [ -f /system_dlkm/lib/modules/zram.ko ]; then',
  'insmod /system_dlkm/lib/modules/zsmalloc.ko >/dev/null 2>&1 || true;',
  'insmod /system_dlkm/lib/modules/zram.ko >/dev/null 2>&1 || true;',
  'if [ -b /dev/block/zram0 ]; then',
  'kb=$(awk \'/^MemTotal:/{printf "%d", $2 * 0.75}\' /proc/meminfo 2>/dev/null);',
  '[ -n "$kb" ] && [ "$kb" -gt 0 ] && echo "${kb}K" > /sys/block/zram0/disksize 2>/dev/null && mkswap /dev/block/zram0 >/dev/null 2>&1 && (swapon -p 32758 /dev/block/zram0 2>/dev/null || swapon /dev/block/zram0 2>/dev/null);',
  'fi;',
  'fi',
].join(' ');

function stripExtrasCmd({ killAll = false } = {}) {
  const disables = EXTRA_PACKAGES.map((p) => `pm disable-user --user 0 ${p} >/dev/null 2>&1`).join('; ');
  const tail = killAll ? '; am kill-all' : '';
  return `if [ "$(settings get global handset_stripped)" != "1" ]; then ${disables}; settings put global handset_stripped 1${tail}; fi`;
}

async function pushTestMedia(serial) {
  const dir = path.join(cfg.ROOT, 'vendor', 'test-media');
  const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png)$/i.test(f));
  if (!files.length) return;
  const marker = `/sdcard/DCIM/Camera/${files[files.length - 1]}`;
  const has = await shell(serial, `[ -f '${marker}' ] && echo yes`, { timeout: 5000 }).catch(() => '');
  if (has.trim() === 'yes') return;
  await shell(serial, 'mkdir -p /sdcard/DCIM/Camera', { timeout: 10000 });
  await Promise.all(files.map((f) => adb(serial, ['push', path.join(dir, f), `/sdcard/DCIM/Camera/${f}`], { timeout: 30000 })));
  await shell(serial, files.map((f) => `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d 'file:///sdcard/DCIM/Camera/${f}' >/dev/null`).join('; '), { timeout: 20000 });
}

class Device {
  constructor(slot, avd = cfg.AVD) {
    this.slot = slot;
    this.port = cfg.BASE_PORT + slot * 2;
    this.serial = `emulator-${this.port}`;
    this.state = 'booting'; // booting | ready | busy | stopping
    this.avd = avd; // emulator profile it was started from (its kind: see cfg.PHONES)
    this.pid = null; // emulator process
    this.startedAt = Date.now();
    this.missing = 0;
  }
}

const alive = (pid) => {
  if (!pid) return true; // unknown: rely on adb
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const pidAlive = (pid) => Boolean(pid) && alive(pid);

// What a phone's emulator printed while starting (saved per phone in data/logs/phones), so a failed start says why.
const PHONE_LOGS = path.join(LOGS, 'phones');
// The phone's saved start-up state (the snapshot) cannot run here. Typically after Windows switched how it runs
// virtual machines (Windows hypervisor or AEHD): a snapshot saved under one crashes at once under the other
// ("AEHD: entry failed, hardware error 0x80000021", seen 2026-12-18) and every start timed out after 2.5 minutes.
const SNAPSHOT_BROKEN = /entry failed, hardware error|invalid guest state|failed to load snapshot|snapshot\b.*\b(incompatible|could not be loaded|cannot be loaded)|loading snapshot\b.*\bfailed/i;
const DRIVER_CHANGED = /entry failed, hardware error|invalid guest state/i;
// A snapshot repair in progress (see rebuildOne): { avd, pid, log }. It runs as its own process, so it survives a
// server restart, and the next server waits for it (or starts it again when it was cut off).
const REBUILD_FILE = path.join(cfg.DATA, 'rebuild.json');
const BUILD_PORT = 5598; // setup's
const AVD_HOME = process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
const hasSnapshot = (avd) => fs.existsSync(path.join(AVD_HOME, `${avd}.avd`, 'snapshots', cfg.SNAPSHOT));
// Which virtual machine driver (WHPX, AEHD, KVM, HVF...) a profile's snapshot was made or last started with. A snapshot
// only runs under the driver it was made with, so after a switch it is made again as soon as the server starts.
const DRIVER_FILE = (avd) => path.join(AVD_HOME, `${avd}.avd`, 'handset-driver.txt');
const driverName = (accelCheck) => ((String(accelCheck).match(/^\s*([A-Za-z]+)\s*(?:\([^)]*\))?\s*is installed and usable/m) || [])[1] || '').toUpperCase();
function phoneOutput(device) {
  return (device.logFiles || [])
    .map((f) => {
      try {
        const b = fs.readFileSync(f);
        return b.subarray(Math.max(0, b.length - 65536)).toString('utf8');
      } catch {
        return '';
      }
    })
    .join('\n');
}
// The line that best says why a start failed.
function failureReason(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => SNAPSHOT_BROKEN.test(l)) || [...lines].reverse().find((l) => /\b(fatal|panic|error|failed)\b/i.test(l) && !/vulkan|SharedLibrary|qemu\.conf|android_fopen/i.test(l));
  return hit ? hit.replace(/^(ERROR|FATAL|WARNING|INFO|DEBUG|VERBOSE)\s*\|\s*/i, '').slice(0, 200) : '';
}

class DevicePool extends EventEmitter {
  constructor() {
    super();
    this.devices = [];
    this.waiters = [];
    this.failures = 0;
    this.pausedUntil = 0;
    this.closed = false;
    this.reserved = new Set(); // slots whose old emulator is still being closed: no new phone there yet
    this.lastOnline = new Set(); // phones adb listed at the last look
    this.spareAvd = this.loadPreferredAvd();
    this.abis = readJson(ABIS_FILE, null) || {}; // processor types each phone profile runs, learned from its phones
    this.rebuilding = new Set(); // profiles whose snapshot is being made again (no phone of them starts meanwhile)
    this.rebuildTried = new Set(); // made again once already since the server started: never in a loop
    this.rebuildQueue = Promise.resolve(); // one at a time: they share setup's build port
  }

  // The processor types a phone runs apps as, best first, e.g. ['x86_64', 'arm64-v8a'] on a Standard phone (it
  // translates ARM code) or ['x86_64'] on a Light phone (no ARM translation). Remembered per phone profile, so a
  // session can pick the right kind of phone before one is started.
  async deviceAbis(device) {
    if (!device.abis) {
      const out = (await shell(device.serial, 'getprop ro.product.cpu.abilist', { timeout: 8000 }).catch(() => '')).trim();
      if (!out) return this.abis[device.avd] || null;
      device.abis = out.split(',').map((a) => a.trim()).filter(Boolean);
      // A translated type only counts when the translation is loaded in Android's app starter (zygote): a Light phone
      // with ARM translation (scripts/light-arm.js) that started without its snapshot lists arm64-v8a but would not
      // run ARM apps; then such apps go to a Standard phone instead (sessions.chooseKind).
      if (device.abis.length > 1) {
        const bridge = (await shell(device.serial, 'getprop ro.dalvik.vm.native.bridge', { timeout: 8000 }).catch(() => '')).trim();
        if (/^[\w.-]+\.so$/.test(bridge)) {
          const n = (await shell(device.serial, `grep -c '${bridge}' /proc/$(pidof zygote64)/maps`, { timeout: 8000 }).catch(() => '')).trim();
          if (n === '0') device.abis = device.abis.slice(0, 1);
        }
      }
      if (String(this.abis[device.avd]) !== String(device.abis)) {
        this.abis[device.avd] = device.abis;
        try {
          writeFileSafe(ABIS_FILE, JSON.stringify(this.abis, null, 2));
        } catch {}
      }
    }
    return device.abis;
  }

  knownAbis(avd) {
    return Array.isArray(this.abis[avd]) ? this.abis[avd] : null;
  }

  loadPreferredAvd() {
    const valid = new Set(Object.values(cfg.PHONES));
    const saved = readJson(PREFERRED_FILE, null);
    if (saved && typeof saved.avd === 'string' && valid.has(saved.avd)) return saved.avd;
    return cfg.AVD;
  }

  setPreferredAvd(avd) {
    if (!avd || avd === this.spareAvd || !Object.values(cfg.PHONES).includes(avd)) return;
    this.spareAvd = avd;
    try {
      fs.mkdirSync(cfg.DATA, { recursive: true });
      writeFileSafe(PREFERRED_FILE, JSON.stringify({ avd }, null, 2));
    } catch {}
  }

  avdTag(avd) {
    this.tags = this.tags || {};
    if (!(avd in this.tags)) {
      let tag = '';
      try {
        const home = process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
        const m = /^tag\.id\s*=\s*(.+)$/m.exec(fs.readFileSync(path.join(home, `${avd}.avd`, 'config.ini'), 'utf8'));
        if (m) tag = m[1].trim();
      } catch {}
      this.tags[avd] = tag;
    }
    return this.tags[avd];
  }

  isAtd(avd) {
    return /atd/i.test(this.avdTag(avd) || avd);
  }

  async start() {
    winctl.warm(); // ready before the first wake-up
    this.resumeRebuild()
      .then(() => this.checkDriver())
      .catch((e) => log('pool', `checking the phones' saved start-up states failed: ${e.message}`));
    await adb(null, ['start-server'], { timeout: 30000 }).catch(() => {});
    const online = await this.onlineSerials();
    this.lastOnline = online;
    const saved = [].concat(readJson(REGISTRY, []));
    const running = await this.ourEmulators(); // this project's emulators still running, frozen ones included
    const leftovers = [];
    // Look at every slot, not only up to the current limit: after lowering it, phones still running in higher slots
    // are taken over (their sessions continue), not left running unseen. New phones respect the limit.
    const slots = Math.max(cfg.MAX_SLOTS, ...saved.map((s) => (Number.isInteger(s.slot) ? s.slot + 1 : 0)));
    for (let slot = 0; slot < slots; slot++) {
      const serial = `emulator-${cfg.BASE_PORT + slot * 2}`;
      const prev = saved.find((s) => s.serial === serial);
      if (cfg.KEEP_PHONES_ON_RESTART && prev && online.has(serial) && (prev.state === 'busy' || prev.state === 'ready')) {
        // A phone from before the restart is still running: take it over.
        const d = new Device(slot);
        Object.assign(d, { startedAt: prev.startedAt, state: prev.state, pid: prev.pid || null, qemuPid: prev.qemuPid || null, paused: Boolean(prev.paused), trimmed: Boolean(prev.trimmed), avd: prev.avd || cfg.AVD, adopted: true, installedApps: prev.installedApps && typeof prev.installedApps === 'object' ? { ...prev.installedApps } : undefined });
        // The saved process ids may be stale (the PC restarted, or the phone was started again by hand, and Windows
        // reuses ids): use the ones really running on this phone's port, and none (adb decides) when none match.
        const procs = running.get(d.port) || [];
        if (procs.length) {
          const em = procs.find((p) => /^emulator/i.test(p.name));
          const qe = procs.find((p) => /^qemu/i.test(p.name));
          d.pid = em ? em.pid : procs.some((p) => p.pid === d.pid) ? d.pid : null;
          d.qemuPid = qe ? qe.pid : procs.some((p) => p.pid === d.qemuPid) ? d.qemuPid : null;
        }
        if (this.isAtd(d.avd)) d.keepWifi = true;
        this.devices.push(d);
        log('pool', `${serial} adopted (${d.state})`);
      } else if (online.has(serial) || running.has(cfg.BASE_PORT + slot * 2)) {
        // Left behind by a run that did not shut down cleanly (a frozen one too): close it properly, and before
        // anything new starts on its port.
        const d = new Device(slot, prev && prev.avd);
        if (prev) Object.assign(d, { pid: prev.pid || null, qemuPid: prev.qemuPid || null, paused: Boolean(prev.paused) });
        log('pool', `${serial} was left running by an earlier run; closing it`);
        leftovers.push(this.kill(d));
      }
    }
    if (!readJson(PREFERRED_FILE, null)) {
      const busy = this.devices.find((d) => d.state === 'busy');
      if (busy) this.setPreferredAvd(busy.avd);
    }
    for (const d of [...this.devices]) {
      // A spare from an older or unused phone profile: replace it with the active profile.
      if (d.state === 'ready' && !this.spareAvds().includes(d.avd)) {
        log('pool', `${d.serial} is a spare from profile ${d.avd}; replacing it with one from ${this.spareAvd}`);
        this.destroy(d);
        continue;
      }
      if (!d.paused) {
        const helper = this.startHelper(d); // a paused phone restarts its helper when it is woken
        this.isolate(d).catch(() => {});
        this.pushScrcpy(d);
        // A spare left awake (Light spares were never frozen before 2026-12-10) is frozen now, like a new spare.
        if (d.state === 'ready') this.freezeWhenSettled(d, helper);
      }
      // A frozen spare without the recent apps installed stays as it is: waking spares to install them right after a
      // restart competed with the phone in use (its video failed to start twice, 2026-12-10). The next spare gets them.
    }
    await Promise.all(leftovers);
    this.cleanTempFiles();
    this.watch();
    const limit = cfg.MAX_DEVICES ? `up to ${cfg.MAX_DEVICES} phones` : `as many phones as memory allows (${(os.freemem() / 1024 ** 3).toFixed(1)} GB free now; ${cfg.MEMORY_RESERVE_MB} MB kept for Windows)`;
    log('pool', `ready: ${limit}, keeping spares: ${this.spareAvds().map((a) => `${this.sparesWanted(a)} ${this.kindOf(a)}`).join(', ')} (snapshot ${cfg.SNAPSHOT}, recent apps installed in advance: ${cfg.PREINSTALL_APPS})`);
    this.maintain();
  }

  adopted(serial) {
    return this.devices.find((d) => d.adopted && d.serial === serial && d.state === 'busy') || null;
  }

  // Busy phones from before a restart whose session could not be restored.
  releaseUnclaimed(claimed) {
    for (const d of [...this.devices]) if (d.adopted && d.state === 'busy' && !claimed.has(d)) this.destroy(d);
  }

  // strict: a failed look throws instead of reading as "no phones" (the watcher must not count that against phones).
  async onlineSerials(strict = false) {
    const { stdout } = await adb(null, ['devices'], { timeout: 10000 }).catch((e) => {
      if (strict) throw e;
      return { stdout: '' };
    });
    return new Set(stdout.split(/\r?\n/).filter((l) => /^emulator-\d+\s+device\b/.test(l)).map((l) => l.split(/\s+/)[0]));
  }

  // Phones run as independent processes, so notice a crashed phone by polling instead of a process exit event.
  // The next look is always scheduled, even if this one fails: otherwise crashes would go unnoticed until a restart.
  watch() {
    const tick = async () => {
      if (this.closed) return;
      try {
        // adb itself not answering (server restarting, slow) says nothing about the phones: only process checks then.
        const online = await this.onlineSerials(true).catch(() => null);
        if (online) this.lastOnline = online;
        for (const d of [...this.devices]) {
          if (d.state === 'booting' || d.state === 'stopping') continue;
          if (this.check(d)) continue;
          if (!online) continue;
          d.missing = online.has(d.serial) ? 0 : d.missing + 1;
          if (d.missing >= 3) this.onExit(d, 'stopped responding'); // ~7 s, so a brief adb hiccup is not fatal
        }
        if (online) await this.checkAndroid(online);
      } catch (e) {
        log('pool', `checking the phones failed (${e.message}); trying again shortly`);
      } finally {
        if (!this.closed) setTimeout(tick, 2500);
      }
    };
    setTimeout(tick, 2500);
  }

  // Android itself can stop inside a phone whose emulator keeps running (its system process dies or restarts):
  // nothing above notices, taps fail, and the visitor is left on a dead phone. So about every half-minute, look at
  // the system process of each phone in use. If it restarted, or is gone at two looks in a row, the phone counts as
  // crashed: its session moves to a fresh phone with the app.
  async checkAndroid(online) {
    const now = Date.now();
    for (const d of [...this.devices]) {
      if (d.state !== 'busy' || d.paused || !online.has(d.serial) || now - (d.androidAt || 0) < 30000) continue;
      d.androidAt = now;
      const out = await shell(d.serial, 'echo "s=$(pidof system_server) b=$(getprop sys.boot_completed)"', { timeout: 8000 }).catch(() => null);
      if (out === null || !this.devices.includes(d) || d.state !== 'busy') continue; // slow adb: the watcher handles a phone that is really gone
      const pid = (out.match(/s=(\d+)/) || [])[1];
      const ok = Boolean(pid) && /b=1\b/.test(out);
      if (ok && (!d.systemPid || d.systemPid === pid)) {
        d.systemPid = pid;
        d.androidBad = 0;
        continue;
      }
      const restarted = ok && d.systemPid && d.systemPid !== pid;
      d.androidBad = (d.androidBad || 0) + 1;
      if (restarted || d.androidBad >= 2) {
        log('pool', `${d.serial}: Android ${restarted ? 'restarted' : 'stopped working'} inside the phone`);
        this.onExit(d, 'Android stopped inside the phone');
      }
    }
  }

  // A phone whose process has ended is gone for certain: say so at once instead of after three missed checks
  // (that alone took ~7 s of a frozen screen per crash). Sessions call this the moment their stream breaks.
  check(device) {
    if (!device || !this.devices.includes(device) || device.state === 'booting' || device.state === 'stopping') return false;
    if (alive(device.pid) && alive(device.qemuPid)) return false;
    this.onExit(device, 'process ended');
    return true;
  }

  save() {
    const list = this.devices.filter((d) => d.state !== 'stopping').map((d) => ({ slot: d.slot, serial: d.serial, port: d.port, state: d.state, pid: d.pid, qemuPid: d.qemuPid, startedAt: d.startedAt, paused: Boolean(d.paused), trimmed: Boolean(d.trimmed), avd: d.avd, installedApps: d.installedApps || undefined }));
    try {
      fs.mkdirSync(cfg.DATA, { recursive: true });
      writeFileSafe(REGISTRY, JSON.stringify(list, null, 2)); // never half-written, even on a power cut
    } catch {}
  }

  // What closed phones leave behind, removed after every phone closes (once no phone is starting, see
  // cleanTempFilesSoon) and when the server starts (2026-12-11: clean up automatically after each phone):
  //  - their temporary disk images (TMP… in Temp\AndroidEmulator, a few hundred MB each). Files in use are locked
  //    and skipped, so a running phone's are never touched;
  //  - the small runCommand_ notes each emulator writes there at start, once that emulator has ended;
  //  - adb command files over 10 minutes old in this project's phone profiles (tmpAdbCmds);
  //  - port forwards adb still keeps for phones that are no longer running.
  // Never touched: accounts and saved sign-ins (data/), uploaded apps, the phone profiles themselves.
  async cleanTempFiles() {
    const dir = path.join(os.tmpdir(), 'AndroidEmulator');
    let freed = 0;
    let disks = 0;
    let notes = 0;
    let adbFiles = 0;
    let forwards = 0;
    try {
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        const owner = name.match(/^runCommand_[a-z](\d+)$/i);
        if (!/^TMP[\w]+\.tmp/i.test(name) && !(owner && !pidAlive(Number(owner[1])))) continue;
        try {
          const { size } = fs.statSync(file);
          fs.unlinkSync(file);
          freed += size;
          if (owner) notes++;
          else disks++;
        } catch {}
      }
    } catch {}
    const home = process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
    for (const avd of new Set(Object.values(cfg.PHONES))) {
      const cmds = path.join(home, `${avd}.avd`, 'tmpAdbCmds');
      let names = [];
      try {
        names = fs.readdirSync(cmds);
      } catch {}
      for (const name of names) {
        const file = path.join(cmds, name);
        try {
          if (Date.now() - fs.statSync(file).mtimeMs < 10 * 60000) continue; // a running phone's, maybe
          fs.unlinkSync(file);
          adbFiles++;
        } catch {}
      }
    }
    // Port forwards of phones adb no longer has, or that aren't this pool's running phones.
    const listed = await adb(null, ['forward', '--list'], { timeout: 10000 }).then((r) => r.stdout, () => '');
    const live = new Set(this.devices.filter((d) => d.state !== 'stopping').map((d) => d.serial));
    const ours = (serial) => {
      const port = Number(serial.slice('emulator-'.length));
      return port >= cfg.BASE_PORT && port <= 5682; // this project's phone ports, never another tool's emulators
    };
    for (const line of listed.split(/\r?\n/)) {
      const [serial, local] = line.trim().split(/\s+/);
      if (!/^emulator-\d+$/.test(serial || '') || live.has(serial) || !ours(serial)) continue;
      const ok = await adb(serial, ['forward', '--remove', local], { timeout: 5000 }).then(() => true, () => false);
      if (ok) forwards++;
    }
    const parts = [
      disks && `${disks} temporary disk file${disks > 1 ? 's' : ''}`,
      notes && `${notes} start note${notes > 1 ? 's' : ''}`,
      adbFiles && `${adbFiles} adb command file${adbFiles > 1 ? 's' : ''}`,
      forwards && `${forwards} port forward${forwards > 1 ? 's' : ''}`,
    ].filter(Boolean);
    if (parts.length) log('pool', `cleaned up after closed phones: ${parts.join(', ')} (${(freed / 1024 ** 3).toFixed(2)} GB freed)`);
  }

  stats() {
    const by = (s) => this.devices.filter((d) => d.state === s).length;
    // max: null when the limit is memory (MAX_DEVICES=0). full: someone is waiting because no other phone fits.
    return { max: cfg.MAX_DEVICES || null, ready: by('ready'), busy: by('busy'), booting: by('booting'), queued: this.waiters.length, full: Boolean(this.blocked) };
  }

  // Memory a phone of this profile uses: its RAM plus the emulator itself (measured: a 3 GB phone uses 3.9 GB, a
  // 2 GB phone 2.5 GB).
  phoneMemory(avd) {
    this.memory = this.memory || {};
    if (!(avd in this.memory)) {
      let ram = 3072;
      try {
        const home = process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
        const m = /^hw\.ramSize\s*=\s*(\d+)/m.exec(fs.readFileSync(path.join(home, `${avd}.avd`, 'config.ini'), 'utf8'));
        if (m) ram = Number(m[1]);
      } catch {}
      this.memory[avd] = (ram + 900) * MB;
    }
    return this.memory[avd];
  }

  // Can someone wanting this profile get a phone now, without waiting for another phone to end?
  canServe(avd) {
    return this.devices.some((d) => d.state === 'ready' && d.avd === avd) || this.roomFor(avd);
  }

  // May another phone of this profile start now? With MAX_DEVICES=0: if its memory fits and MEMORY_RESERVE_MB stays
  // free. Phones still booting, and frozen phones whose memory went back to Windows (they take it again when they
  // wake), count as using theirs already.
  roomFor(avd) {
    if (this.devices.length >= cfg.MAX_SLOTS) return false;
    if (cfg.MAX_DEVICES > 0) return this.devices.length < cfg.MAX_DEVICES;
    // The first phone may always start when this computer has the memory for one at all. On an 8 GB computer the free
    // memory alone (Windows and a browser hold most of it) never reached a phone plus the reserve, so no phone ever
    // started; Windows makes room by moving idle programs out of memory. The reserve applies to every further phone.
    if (!this.devices.length) return os.totalmem() >= this.phoneMemory(avd) + 2560 * MB;
    const promised = this.devices.filter((d) => d.state === 'booting' || d.trimmed).reduce((n, d) => n + this.phoneMemory(d.avd), 0);
    return os.freemem() - promised >= this.phoneMemory(avd) + cfg.MEMORY_RESERVE_MB * MB;
  }

  position(session) {
    const i = this.waiters.findIndex((w) => w.session === session);
    return i < 0 ? 0 : i + 1;
  }

  acquire(session) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('Server is shutting down')); // nobody would ever hand it a phone
      const avd = cfg.avdFor(session.phone);
      this.setPreferredAvd(avd);
      this.waiters.push({ session, resolve, reject, avd });
      this.maintain();
    });
  }

  cancel(session) {
    const i = this.waiters.findIndex((w) => w.session === session);
    if (i >= 0) {
      this.waiters.splice(i, 1);
      this.maintain();
    }
  }

  // The phone someone is using gets more CPU than phones that are only waiting for the next visitor.
  async findQemu(device) {
    const pid = device.pid;
    if (!pid) return null;
    try {
      if (process.platform === 'win32') {
        const { stdout } = await run('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | Where-Object Name -like 'qemu*' | Select-Object -First 1).ProcessId`], { timeout: 15000 });
        return Number(stdout.trim()) || null;
      }
      const { stdout } = await run('pgrep', ['-P', String(pid)], { timeout: 5000 });
      return Number(stdout.trim().split('\n')[0]) || pid;
    } catch {
      return process.platform === 'win32' ? null : pid;
    }
  }

  setPriority(device, level) {
    device.priority = level;
    if (!device.qemuPid) return;
    try {
      os.setPriority(device.qemuPid, os.constants.priority[level]);
    } catch {
      // Raising priority needs privileges on Linux/macOS; running at normal priority is fine.
    }
  }

  // Phones come in kinds (cfg.PHONES, e.g. standard and light), each its own emulator profile. A waiting visitor
  // gets a phone of the kind they chose; spares are always of the default kind.
  maintain() {
    if (this.closed) return;
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i];
      const device = this.devices.find((d) => d.state === 'ready' && d.avd === waiter.avd);
      if (!device) {
        i++;
        continue;
      }
      this.waiters.splice(i, 1);
      device.state = 'busy';
      device.settingUp = true; // hold off background spare boots until this session finishes installing/launching
      this.setPriority(device, 'PRIORITY_ABOVE_NORMAL');
      // A frozen spare wakes in ~1.5 s; hand it over once it answers.
      this.resume(device).then(() => waiter.resolve(device), () => waiter.resolve(device));
    }
    if (Date.now() >= this.pausedUntil) {
      // Phones the waiting visitors need, minus those already starting.
      const needed = this.waiters.map((w) => w.avd);
      for (const d of this.devices) {
        const k = d.state === 'booting' ? needed.indexOf(d.avd) : -1;
        if (k >= 0) {
          if (!d.forWaiter) {
            d.forWaiter = true;
            this.setPriority(d, 'PRIORITY_NORMAL');
          }
          needed.splice(k, 1);
        }
      }
      const wasBlocked = this.blocked;
      this.blocked = false;
      // Avoid booting multiple snapshot emulators simultaneously on 6-core PCs (parallel boots thrash CPU/disk
      // and can blow up 30s into 3+ minutes). Boot one at a time cleanly, highest demand first.
      let booting = this.devices.filter((d) => d.state === 'booting').length;
      for (const avd of needed) {
        if (this.rebuilding.has(avd)) continue; // starts once its snapshot is made again
        if (!hasSnapshot(avd) && fs.existsSync(path.join(AVD_HOME, `${avd}.avd`, 'config.ini'))) {
          if (!this.rebuildTried.has(avd)) {
            log('pool', `the ${this.kindOf(avd)} phone has no saved start-up state`);
            this.rebuildSnapshots([avd]);
          } else {
            this.failWaiters(avd, `The ${this.kindOf(avd)} phone could not be set up again on this PC. Run "npm run setup -- --force" in the project folder, then open the app again.`);
          }
          continue;
        }
        if (!this.roomFor(avd)) {
          // No room: an idle phone of another kind (a spare nobody asked for) makes way. When it is gone,
          // maintain() runs again and starts the one that is needed.
          const idle = this.devices.find((d) => d.state === 'ready' && d.avd !== avd);
          if (idle) {
            log('pool', `${idle.serial} makes room for a ${this.kindOf(avd)} phone`);
            this.destroy(idle);
          } else {
            this.blocked = true;
          }
          break;
        }
        if (booting >= MAX_CONCURRENT_BOOTS) {
          // A spare nobody asked for is still starting: it gives way and starts again later, so the phone someone is
          // waiting for starts now with the whole PC. (2026-12-11: a Light phone waited 66 s behind a Standard
          // spare, and the app opened 116 s after it was asked for.)
          const spare = this.devices.find((d) => d.state === 'booting' && !d.forWaiter && !needed.includes(d.avd));
          if (!spare) break;
          log('pool', `${spare.serial} (a ${this.kindOf(spare.avd)} spare still starting) stops, so the ${this.kindOf(avd)} phone someone is waiting for starts now`);
          this.destroy(spare);
          booting--;
        }
        booting++;
        this.boot(avd, { forWaiter: true });
      }
      if (this.blocked) {
        if (!wasBlocked) log('pool', `no room for another phone (${(os.freemem() / 1024 ** 3).toFixed(1)} GB free); ${this.waiters.length} waiting`);
        // Memory can free up without any phone changing (another program closes): look again shortly.
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.maintain(), 5000);
      }
      if (!this.waiters.length) {
        const missing = (avd) => this.sparesWanted(avd) - this.devices.filter((d) => (d.state === 'booting' || d.state === 'ready') && d.avd === avd).length;
        const appSettingUp = this.devices.some((d) => d.state === 'busy' && d.settingUp);
        if (appSettingUp && this.spareAvds().some((avd) => missing(avd) > 0)) {
          // Let an opening app finish its APK install and launch at full CPU/disk speed before warming the next spare.
          clearTimeout(this.spareTimer);
          this.spareTimer = setTimeout(() => this.maintain(), 1200);
        } else {
          // The kind used last first, then one of each other kind.
          for (const avd of this.spareAvds()) {
            if (this.rebuilding.has(avd)) continue;
            for (let need = missing(avd); need > 0 && booting < MAX_CONCURRENT_BOOTS && this.roomFor(avd); need--) {
              booting++;
              this.boot(avd);
            }
          }
        }
      }
    }
    // Phones still starting that nobody needs any more (the person waiting switched to the other kind, or left):
    // stopped at once, instead of finishing a start that only takes CPU from the phone that is needed (2026-12-11:
    // a Light phone waited 30 s for a Standard start abandoned 4 s after it began).
    const wanted = new Map();
    for (const w of this.waiters) wanted.set(w.avd, (wanted.get(w.avd) || 0) + 1);
    for (const avd of this.spareAvds()) {
      const readyNow = this.devices.filter((d) => d.state === 'ready' && d.avd === avd).length;
      wanted.set(avd, (wanted.get(avd) || 0) + Math.max(0, this.sparesWanted(avd) - readyNow));
    }
    for (const d of this.devices.filter((x) => x.state === 'booting')) {
      const left = wanted.get(d.avd) || 0;
      if (left > 0) {
        wanted.set(d.avd, left - 1);
        continue;
      }
      log('pool', `${d.serial} (${this.kindOf(d.avd)}) is no longer needed while starting; stopping it`);
      this.destroy(d);
    }
    // Idle phones nobody needs (too many spares, or a spare of a kind no longer kept): shut them down, they only
    // use memory and CPU.
    const keep = new Map(this.spareAvds().map((avd) => [avd, this.sparesWanted(avd)]));
    for (const d of this.devices.filter((x) => x.state === 'ready')) {
      if (this.waiters.some((w) => w.avd === d.avd)) continue;
      if ((keep.get(d.avd) || 0) > 0) {
        keep.set(d.avd, keep.get(d.avd) - 1);
        continue;
      }
      log('pool', `${d.serial} is a spare phone nobody needs; shutting it down`);
      this.destroy(d);
    }
    this.pinCores();
    this.save();
    this.emit('change');
  }

  // Makes these profiles' snapshots again with setup (scripts/setup.js --force on the same profile and settings), one
  // at a time, the one someone waits for first. Their phones do not start meanwhile; waiting visitors are told why.
  rebuildSnapshots(avds) {
    for (const avd of avds.filter((a, i, list) => a && list.indexOf(a) === i)) {
      if (this.rebuilding.has(avd) || this.rebuildTried.has(avd)) continue;
      this.rebuilding.add(avd);
      this.rebuildTried.add(avd);
      this.rebuildQueue = this.rebuildQueue.then(() =>
        this.rebuildOne(avd).catch((e) => log('pool', `making the ${this.kindOf(avd)} phone again failed: ${e.message}`)),
      );
    }
    this.emit('change');
  }

  async rebuildOne(avd, running = null) {
    const kind = this.kindOf(avd);
    try {
      let job = running;
      if (!job) {
        // Its phones still starting or closing hold its files.
        for (let i = 0; i < 120 && this.devices.some((d) => d.avd === avd); i++) {
          if (this.devices.some((d) => d.avd === avd && (d.state === 'ready' || d.state === 'busy'))) {
            return log('pool', `a ${kind} phone is running fine, so its snapshot is not made again`);
          }
          for (const d of this.devices.filter((x) => x.avd === avd && x.state === 'booting')) this.destroy(d);
          await sleep(500);
        }
        await sleep(2000);
        // Setup builds on port 5598: wait while another setup on this PC uses it.
        for (let i = 0; i < 240 && (await this.onlineSerials()).has(`emulator-${BUILD_PORT}`); i++) await sleep(5000);
        const ini = fs.readFileSync(path.join(AVD_HOME, `${avd}.avd`, 'config.ini'), 'utf8');
        const get = (k) => {
          const line = ini.split(/\r?\n/).find((l) => l.startsWith(`${k}=`));
          return line ? line.slice(k.length + 1).trim() : '';
        };
        const gpu = { swiftshader_indirect: 'swiftshader', host: 'host', swangle: 'swangle' }[get('hw.gpu.mode')] || 'swiftshader';
        const args = [path.join(cfg.ROOT, 'scripts', 'setup.js'), `--avd=${avd}`, '--force', '--no-switch', '--no-shortcut', '--no-light', `--gpu=${gpu}`];
        if (get('hw.ramSize')) args.push(`--ram=${get('hw.ramSize')}`);
        if (get('hw.cpu.ncore')) args.push(`--cores=${get('hw.cpu.ncore')}`);
        if (get('hw.lcd.width') && get('hw.lcd.height') && get('hw.lcd.density')) args.push(`--screen=${get('hw.lcd.width')}x${get('hw.lcd.height')}@${get('hw.lcd.density')}`);
        const logFile = path.join(LOGS, `rebuild-${avd}.log`);
        log('pool', `making the ${kind} phone's saved start-up state again, about 4 minutes. Details: ${path.relative(cfg.ROOT, logFile)}`);
        const fd = fs.openSync(logFile, 'w');
        // Its own process (detached), so a server restart in the middle does not cut it off.
        const child = spawn(process.execPath, args, { cwd: cfg.ROOT, detached: true, stdio: ['ignore', fd, fd], windowsHide: true, env: { ...process.env, HANDSET_SETUP_FETCHED: '1', ANDROID_HOME: cfg.SDK } });
        fs.closeSync(fd);
        child.on('error', () => {});
        child.unref();
        job = { avd, pid: child.pid, log: logFile, startedAt: Date.now() };
        writeFileSafe(REBUILD_FILE, JSON.stringify(job, null, 2));
      } else {
        log('pool', `the ${kind} phone is still being made again (started before the restart); waiting for it`);
      }
      while (pidAlive(job.pid)) await sleep(2000);
      fs.rmSync(REBUILD_FILE, { force: true });
      let said = '';
      try {
        said = fs.readFileSync(job.log, 'utf8');
      } catch {}
      if (hasSnapshot(avd) && /Built profile|Done \(/.test(said)) log('pool', `the ${kind} phone is ready again (made again in ${Math.round((Date.now() - job.startedAt) / 1000)}s)`);
      else log('pool', `making the ${kind} phone again failed (see ${path.relative(cfg.ROOT, job.log)}); run "npm run setup -- --force" to try by hand`);
    } finally {
      this.rebuilding.delete(avd);
      this.failures = 0;
      this.pausedUntil = 0;
      this.maintain();
    }
  }

  // At start: a repair still running from before the restart is waited for; one that was cut off (the server or PC
  // stopped in the middle) has its build phone closed and runs again.
  async resumeRebuild() {
    const job = readJson(REBUILD_FILE, null);
    if (!job || !job.avd) return;
    const name = job.pid && pidAlive(job.pid) ? await winctl.processName(job.pid).catch(() => null) : '';
    if (name === 'node' || (name === null && pidAlive(job.pid))) {
      this.rebuilding.add(job.avd);
      this.rebuildTried.add(job.avd);
      this.rebuildQueue = this.rebuildQueue.then(() => this.rebuildOne(job.avd, job).catch((e) => log('pool', `making the phone again failed: ${e.message}`)));
      this.emit('change');
      return;
    }
    log('pool', `making the ${this.kindOf(job.avd)} phone again was cut off; starting it over`);
    fs.rmSync(REBUILD_FILE, { force: true });
    await this.closeBuildPhone();
    this.rebuildSnapshots([job.avd]);
  }

  // Snapshots made under another driver than this PC uses now are made again right away (they would not start).
  async checkDriver() {
    if (!cfg.EMULATOR) return;
    const out = await run(cfg.EMULATOR, ['-accel-check'], { timeout: 30000 }).then((r) => r.stdout, (e) => e.stdout || '');
    this.driver = driverName(out);
    if (!this.driver) return;
    const stale = Object.values(cfg.PHONES).filter((avd) => {
      try {
        const was = fs.readFileSync(DRIVER_FILE(avd), 'utf8').trim();
        return was && was !== this.driver;
      } catch {
        return false;
      }
    });
    if (!stale.length) return;
    log('pool', `this PC now runs phones with ${this.driver}; saved start-up states made with another driver are made again first`);
    this.rebuildSnapshots(stale);
  }

  // The build phone a cut-off repair left running (it would block every phone of that profile).
  async closeBuildPhone() {
    await adb(`emulator-${BUILD_PORT}`, ['emu', 'kill'], { timeout: 10000 }).catch(() => {});
    if (process.platform !== 'win32') return;
    const ps = `Get-CimInstance Win32_Process -Filter "Name like 'emulator%' or Name like 'qemu-system%'" | Where-Object { $_.CommandLine -match '-port ${BUILD_PORT}\\b' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 20000 }).catch(() => {});
    await sleep(2000);
  }

  // Everyone waiting for a phone of this profile gets this message instead of a phone.
  failWaiters(avd, message) {
    const gone = this.waiters.filter((w) => w.avd === avd);
    if (!gone.length) return;
    this.waiters = this.waiters.filter((w) => w.avd !== avd);
    for (const w of gone) w.reject(new Error(message));
  }

  kindOf(avd) {
    return Object.keys(cfg.PHONES).find((k) => cfg.PHONES[k] === avd) || avd;
  }

  // Profiles that keep spares: the kind used last, then (SPARE_EVERY_KIND) every other kind.
  spareAvds() {
    const all = [this.spareAvd, ...Object.values(cfg.PHONES)].filter((a, i, list) => a && list.indexOf(a) === i);
    return cfg.SPARE_EVERY_KIND ? all : [this.spareAvd];
  }

  sparesWanted(avd) {
    const n = Math.max(0, cfg.WARM_DEVICES);
    return avd === this.spareAvd ? n : Math.min(1, n);
  }

  // Light phones get Wi-Fi from their own emulator rather than the shared netsimd (boot passes -WiFiPacketStream).
  ownWifi(device) {
    return this.kindOf(device.avd) === 'light';
  }

  // ---------- saving CPU and memory ----------

  // Freeze a phone: its CPU use drops to 0%. With `trim`, Windows also takes its memory back (measured: ~4.9 GB
  // -> 3 MB in use); it comes back gradually after resume. A wake-up waits for a freeze under way (device.pausing).
  pause(device, opts) {
    if (!device) return Promise.resolve();
    if (!device.pausing) device.pausing = this.pauseNow(device, opts).finally(() => (device.pausing = null));
    return device.pausing;
  }

  // `spare`: only freeze while it is still an idle spare. It can be handed to a visitor while this prepares (a few
  // seconds), and freezing a phone that was just taken only delays that visitor by a freeze and a wake-up.
  async pauseNow(device, { trim = false, spare = false } = {}) {
    if (!device) return;
    const unwanted = () => device.state === 'stopping' || (spare && device.state !== 'ready');
    if (device.paused || unwanted()) return;
    await this.mobileDataOnly(device); // phones from before this setting: Wi-Fi would drop after the wake-up
    if (unwanted()) return;
    // A Standard phone kept Wi-Fi because it found no mobile data right after starting, but on a slow start mobile
    // data comes up seconds later (2026-12-10: a spare that took 31 s to start had it, yet kept Wi-Fi and so was
    // never frozen, using 1.3 cores while idle). Look again; if it is there now, switch to it, so it can be frozen.
    if (device.keepWifi && !this.ownWifi(device) && !this.isAtd(device.avd) && !cfg.PHONE_WIFI) {
      const out = await shell(device.serial, "dumpsys connectivity | grep 'NetworkAgentInfo{' | grep -c 'Transports: CELLULAR'", { timeout: 10000 }).catch(() => '');
      if (Number(out.trim()) > 0 && device.state !== 'stopping') {
        await shell(device.serial, 'svc wifi disable; svc data enable', { timeout: 10000 }).catch(() => {});
        device.keepWifi = false;
        device.wifiOff = true;
        log('pool', `${device.serial} has mobile data now; switched to it from Wi-Fi`);
      }
    }
    // A phone online only through the shared Wi-Fi is never frozen: that Wi-Fi is run by a separate program,
    // netsimd, which shuts down while the phone is frozen; the copy started at wake-up re-attaches only the phone's
    // Bluetooth, so the Wi-Fi network is gone until the phone restarts (seen 2026-11-28: "No scan results", netsim
    // stats with Bluetooth only). Light phones have their own Wi-Fi inside their emulator (see boot), so they freeze
    // fine (tested 2026-12-10: 0 CPU for 2 minutes, online the moment it woke). Unfrozen, an idle spare used a
    // whole core of a 6-core PC, which made every other phone start slowly.
    if (device.keepWifi && !this.ownWifi(device)) return;
    if (unwanted()) return;
    const r = await adb(device.serial, ['emu', 'avd', 'pause'], { timeout: 10000 }).catch(() => null);
    if (!r || !/OK/.test(r.stdout)) return;
    // Closed while the pause command ran: don't suspend a process that is being ended, whose id Windows may soon
    // give to another program.
    if (device.state === 'stopping') return;
    device.paused = true;
    device.trimmed = trim; // its memory goes back to Windows, and is taken again on wake (see roomFor)
    // A paused emulator still spins one thread (~80% of a core); suspending the process stops it (measured 0%).
    await this.winProcess(device, trim ? ['suspend', 'trim'] : ['suspend']);
    log('pool', `${device.serial} paused${trim ? ' and memory released' : ''}`);
    this.pinCores();
    this.save();
  }

  // Wake a paused phone and wait until it answers (measured: ~0.2 s after the process resumes).
  resume(device) {
    // Two callers at once (the pool handing the phone over and the session waking it) share one wake-up.
    if (!device.resuming) device.resuming = this.resumeNow(device).finally(() => (device.resuming = null));
    return device.resuming;
  }

  async resumeNow(device) {
    // Only a freeze already under way is waited for (well under a second). Waiting for the whole wait-then-freeze
    // of a new spare (device.freezing: its helper, Wi-Fi and advance installs, up to minutes) would make whoever
    // takes it wait for that too; once taken it is no longer 'ready', so it is not frozen any more.
    if (device.pausing) await device.pausing.catch(() => {});
    if (!device.paused || device.state === 'stopping') return;
    // If the wake-up of the process failed, try once more: a phone left suspended never answers.
    if ((await this.winProcess(device, ['resume'])) === false && (await this.winProcess(device, ['resume'])) === false) log('pool', `${device.serial}: could not wake the emulator process`);
    await adb(device.serial, ['emu', 'avd', 'resume'], { timeout: 10000 }).catch(() => {});
    device.paused = false;
    device.trimmed = false;
    for (let i = 0; i < 30; i++) {
      if ((await shell(device.serial, 'echo ok', { timeout: 3000 }).catch(() => '')).includes('ok')) break;
      await sleep(150);
    }
    if (device.state === 'stopping') return; // closed while waking: nothing more to set up
    await this.isolate(device); // phones frozen before this protection existed get it now
    if (!device.a11y || !device.a11y.ready) this.startHelper(device, true); // its helper may have stopped while frozen
    await this.mobileDataOnly(device); // a phone frozen before this setting still has Wi-Fi, which is about to drop
    // A phone that lives on the shared Wi-Fi (no mobile data): its Wi-Fi drops ~10 s after a wake-up (measured), so
    // reconnect it right away and verify internet in parallel with app installation rather than blocking handover
    // for seconds. A Light phone's own Wi-Fi is still up after a wake-up, and reconnecting it took it offline for
    // ~8 s (measured 2026-12-10), so it is only reconnected if it really is offline (waitForInternet does that).
    if (device.keepWifi && !this.ownWifi(device)) await shell(device.serial, 'svc wifi disable; sleep 0.5; svc wifi enable', { timeout: 10000 }).catch(() => {});
    device.netReady = this.waitForInternet(device, 12000, { kickAfterMs: 4000 }).then((net) => log('pool', `${device.serial} resumed${net}`));
    device.netWaitMs = 1000; // a woken phone is normally online at once; an app starting doesn't wait long for it
    this.pinCores();
    this.save();
  }

  // Wi-Fi off, mobile data on. See PHONE_WIFI in config.js for why. Only when the phone really has a mobile data
  // network: Google's slim ATD image reports mobile data but never connects it, so Wi-Fi is its only way online
  // (switching it off there left apps saying "You're offline"); such phones keep Wi-Fi, switched on.
  async mobileDataOnly(device) {
    if (cfg.PHONE_WIFI || device.wifiOff || device.keepWifi) return;
    if (this.isAtd(device.avd)) {
      device.keepWifi = true;
      await shell(device.serial, 'svc wifi enable', { timeout: 10000 }).catch(() => {});
      return;
    }
    let cellular = 0;
    for (let i = 0; i < 4 && !cellular; i++) {
      if (i) await sleep(600);
      const out = await shell(device.serial, "dumpsys connectivity | grep 'NetworkAgentInfo{' | grep -c 'Transports: CELLULAR'", { timeout: 10000 }).catch(() => '');
      cellular = Number(out.trim()) || 0;
    }
    if (!cellular) {
      device.keepWifi = true;
      await shell(device.serial, 'svc wifi enable', { timeout: 10000 }).catch(() => {});
      return;
    }
    await shell(device.serial, 'svc wifi disable; svc data enable', { timeout: 10000 }).catch(() => {});
    device.wifiOff = true;
  }

  // The phone fetches Android's own connectivity check page (a 204, a few bytes): that proves DNS and the
  // connection out both work. Usually answers on the first try (~0.3 s). Gives up after ~5 s.
  // `kickAfterMs`: how long to let the connection come up on its own before reconnecting it (a fresh boot's Wi-Fi
  // needs ~5 s, and switching it off and on in the middle only starts that over).
  // Apps on a phone can reach this PC's own private address (the emulator maps 10.0.2.2 to it), and there listen
  // the tools that control every phone: adb (any app could take over all phones, and real phones on USB), this
  // website (it would count the app as the PC's owner), the phones' own control ports, the screen helpers' and
  // video's forwarded ports, and the emulator's radio service. A rule inside each phone blocks exactly those ports,
  // so apps can still reach a development server running on this PC. Needs root: every phone runs `adb root`.
  async isolate(device) {
    if (device.isolated) return;
    const ports = ['5037', String(cfg.PORT), '5554:5683', '6402', `${FORWARD_PORTS[0]}:${FORWARD_PORTS[1]}`, '49152:65535'];
    const rule = (tool, host, p) => `${tool} -w -C OUTPUT -d ${host} -p tcp --dport ${p} -j REJECT --reject-with tcp-reset 2>/dev/null || ${tool} -w -I OUTPUT -d ${host} -p tcp --dport ${p} -j REJECT --reject-with tcp-reset`;
    const cmd = [
      ...ports.map((p) => rule('iptables', '10.0.2.2', p)),
      ...ports.map((p) => `${rule('ip6tables', 'fec0::2', p)} 2>/dev/null`),
      // The marker is computed on the phone, so it can only appear in the output when the rule is really in place
      // (an error message repeats the command text, which holds the formula, not its result).
      `iptables -w -C OUTPUT -d 10.0.2.2 -p tcp --dport 5037 -j REJECT --reject-with tcp-reset && echo "isolated_$((6*7))"`,
    ].join('; ');
    const out = await shell(device.serial, cmd, { timeout: 20000 }).catch((e) => `failed: ${e.message.split('\n').pop()}`);
    device.isolated = /isolated_42/.test(out);
    if (!device.isolated) log('pool', `${device.serial}: could not block apps from this PC's private ports (${String(out).trim().split('\n').pop()})`);
  }

  // One look: can the phone reach the internet right now?
  async online(device) {
    return / 204\b/.test(await shell(device.serial, INTERNET_PROBE, { timeout: 4000 }).catch(() => ''));
  }

  async waitForInternet(device, budgetMs = 5000, { kickAfterMs = 0 } = {}) {
    if (device.keepWifi) budgetMs = Math.max(budgetMs, 12000); // Wi-Fi takes ~5 s to connect
    const t0 = Date.now();
    const probe = INTERNET_PROBE;
    let kicks = 0;
    for (let i = 0; Date.now() - t0 < budgetMs; i++) {
      const out = await shell(device.serial, probe, { timeout: 4000 }).catch(() => '');
      if (/ 204\b/.test(out)) return i ? `, internet back after ${((Date.now() - t0) / 1000).toFixed(1)}s` : '';
      // Still offline: reconnect. A phone that lives on Wi-Fi gets its Wi-Fi switched off and on again (re-kicking once later if boot was busy).
      const elapsed = Date.now() - t0;
      if (i >= 1 && ((kicks === 0 && elapsed >= kickAfterMs) || (kicks === 1 && elapsed >= Math.max(9000, kickAfterMs + 7500)))) {
        kicks++;
        await shell(device.serial, device.keepWifi ? 'svc wifi disable; sleep 0.5; svc wifi enable; cmd wifi list-networks | grep -q AndroidWifi || cmd wifi connect-network AndroidWifi open; cmd wifi start-scan' : cfg.PHONE_WIFI ? 'svc wifi enable; svc data enable' : 'svc data enable', { timeout: 8000 }).catch(() => {});
      }
      await sleep(300);
    }
    return ', but its internet is not working yet (is this PC online?)';
  }

  // Suspend / resume the emulator process and hand its memory back to Windows ('trim'), in one PowerShell call.
  async winProcess(device, actions) {
    if (!device.qemuPid) device.qemuPid = await this.findQemu(device);
    const pid = device.qemuPid;
    if (!pid) return null;
    if (process.platform !== 'win32') {
      try {
        if (actions.includes('suspend')) process.kill(pid, 'SIGSTOP');
        if (actions.includes('resume')) process.kill(pid, 'SIGCONT');
      } catch {}
      return true;
    }
    return winctl.processActions(pid, actions, 30000);
  }

  attachQemu(device) {
    if (!this.devices.includes(device) || device.qemuPid || device._findingQemu || device.state === 'stopping') return;
    device._findingQemu = true;
    this.findQemu(device)
      .then((qp) => {
        if (!qp || !this.devices.includes(device) || device.state === 'stopping') return;
        device.qemuPid = qp;
        this.setPriority(device, device.state === 'busy' ? 'PRIORITY_ABOVE_NORMAL' : device.forWaiter ? 'PRIORITY_NORMAL' : 'PRIORITY_BELOW_NORMAL');
        this.pinCores();
      })
      .catch(() => {})
      .finally(() => (device._findingQemu = false));
  }

  // With two or more phones active (including a waiter-backed phone still booting alongside an active busy phone),
  // give each its own share of the CPU cores so an already-busy phone does not starve a phone booting in Split Mode.
  pinCores() {
    if (process.platform !== 'win32') return;
    const n = Math.min(os.cpus().length, 30);
    const all = 2 ** n - 1;
    const active = this.devices.filter((d) => !d.paused && d.qemuPid && (d.state === 'busy' || (d.state === 'booting' && d.forWaiter)));
    for (const d of this.devices) {
      if (!d.qemuPid || d.state === 'stopping') continue;
      let mask = all;
      const i = active.indexOf(d);
      if (cfg.PIN_CORES && active.length >= 2 && i >= 0) {
        const per = Math.max(1, Math.floor(n / active.length));
        mask = (2 ** per - 1) * 2 ** (per * i);
        if (i === active.length - 1) mask = all - (2 ** (per * i) - 1); // last one takes the remainder
      }
      if (d.affinity === mask) continue;
      d.affinity = mask;
      winctl.setAffinity(d.qemuPid, mask).catch(() => {});
    }
  }

  // Apps visitors' apps don't need, switched off on every phone to cut background CPU and memory.
  async stripExtras(device) {
    if (!cfg.STRIP_EXTRAS) return;
    await shell(device.serial, stripExtrasCmd({ killAll: !this.isAtd(device.avd) }), { timeout: 30000 }).catch(() => {});
  }

  // Start the emulator as its own process (not a child of the server), so it keeps running across restarts.
  // What it prints goes to data/logs/phones/<serial>.txt (and .errors.txt), read when a start fails.
  async spawnEmulator(args, device) {
    let files = [];
    if (device) {
      files = [path.join(PHONE_LOGS, `${device.serial}.txt`), path.join(PHONE_LOGS, `${device.serial}.errors.txt`)];
      try {
        fs.mkdirSync(PHONE_LOGS, { recursive: true });
        for (const f of files) fs.rmSync(f, { force: true });
      } catch {
        files = []; // still held by an old emulator: start without saving its output
      }
      device.logFiles = files;
    }
    const q = (a) => `'${String(a).replace(/'/g, "''")}'`;
    if (process.platform === 'win32') {
      const quoted = args.map(q).join(',');
      const redirect = files.length ? ` -RedirectStandardOutput ${q(files[0])} -RedirectStandardError ${q(files[1])}` : '';
      // The process id comes back in a file, not on PowerShell's output: an emulator whose output is saved to a file
      // inherits PowerShell's handles, and the server would wait on that output until the phone closes.
      const idFile = path.join(os.tmpdir(), `handset-emulator-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
      const ps = `Set-Content -LiteralPath ${q(idFile)} -Value (Start-Process -FilePath ${q(cfg.EMULATOR)} -ArgumentList ${quoted} -WindowStyle Hidden${redirect} -PassThru).Id`;
      // 90 s: with every core busy, PowerShell alone took over 30 s to start (seen 2026-12-10), and the phone was lost.
      await new Promise((resolve, reject) => {
        const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true });
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('starting the emulator took over 90 s'));
        }, 90000);
        child.on('exit', () => (clearTimeout(timer), resolve()));
        child.on('error', (e) => (clearTimeout(timer), reject(e)));
      });
      try {
        return Number(fs.readFileSync(idFile, 'utf8').trim()) || null;
      } catch {
        return null; // adb still finds the phone by its port
      } finally {
        fs.rmSync(idFile, { force: true });
      }
    }
    const fd = files.length ? fs.openSync(files[0], 'w') : null;
    const proc = spawn(cfg.EMULATOR, args, { detached: true, stdio: fd === null ? 'ignore' : ['ignore', fd, fd] });
    if (fd !== null) fs.closeSync(fd);
    proc.unref();
    return proc.pid;
  }

  // The lowest slot whose port is free. Never one that is still taken: an old emulator being closed (reserved), or
  // any phone adb still lists there. A new phone on a taken port would fail, or worse, be mistaken for the old one
  // and handed someone's open session.
  freeSlot() {
    const used = new Set([...this.devices.map((d) => d.slot), ...this.reserved]);
    let slot = 0;
    while (used.has(slot) || this.lastOnline.has(`emulator-${cfg.BASE_PORT + slot * 2}`)) slot++;
    return slot;
  }

  // forWaiter: someone is waiting for this phone (it starts at normal priority and is never stopped for another);
  // otherwise it is a spare, started at low priority so the phone in use keeps the CPU.
  boot(avd = cfg.AVD, { forWaiter = false } = {}) {
    const slot = this.freeSlot();
    if (slot >= cfg.MAX_SLOTS) {
      log('pool', 'no free phone slot right now; trying again shortly');
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.maintain(), 5000);
      return;
    }
    const device = new Device(slot, avd);
    device.forWaiter = forWaiter;
    this.devices.push(device);
    const args = [
      '-avd', device.avd,
      '-port', String(device.port),
      '-read-only',
      '-snapshot', cfg.SNAPSHOT,
      '-no-snapshot-save',
      '-no-audio',
      '-no-boot-anim',
      // Every phone starts from the same snapshot, so they all have the Wi-Fi address 02:15:de:00:00:00 (Android
      // made it from vendor.net.wifi_mac_prefix when the snapshot was saved; -wifi-mac-address does not change it).
      // On the emulator's shared Wi-Fi (netsimd, one for all phones) two such phones knock each other off every few
      // seconds, and a Light phone, online only through Wi-Fi, never gets online (seen 2026-12-02). So Light phones
      // get Wi-Fi from their own emulator instead: a private network each, where the shared address does not matter.
      ...(this.kindOf(avd) === 'light' ? ['-feature', '-WiFiPacketStream'] : []),
      ...cfg.emulatorDisplayArgs(),
    ];
    log('pool', `booting ${device.serial} (${this.kindOf(device.avd)})`);
    this.spawnEmulator(args, device)
      .then(async (pid) => {
        device.pid = pid;
        device.spawnedAt = Date.now();
        if (device.state === 'stopping') {
          // Closed while its program was still being launched: that close found nothing to end yet. End it now.
          await this.kill(device);
          throw new Error('stopped on purpose');
        }
        setTimeout(() => this.attachQemu(device), 1500);
        return this.waitForBoot(device);
      })
      .catch((err) => {
        // A phone closed on purpose while starting (a spare giving way, no longer needed, the visitor switched kind)
        // is not a failed boot: counting it paused every start for a minute after a few quick kind switches.
        if (device.state === 'stopping') {
          log('pool', `${device.serial} stopped while starting`);
          return this.destroy(device);
        }
        log('pool', `${device.serial} failed to boot: ${err.message}`);
        if (err.snapshot) {
          // Not a failure to count: make the snapshot again (after a hypervisor switch, every kind of phone's).
          if (!this.rebuildTried.has(device.avd)) {
            this.rebuildSnapshots(err.driver ? [device.avd, ...Object.values(cfg.PHONES)] : [device.avd]);
            return this.destroy(device);
          }
          // Made again already and still broken: say so to whoever waits, instead of starting it over and over.
          this.failWaiters(device.avd, `The ${this.kindOf(device.avd)} phone can't start on this PC right now (${err.reason || err.message}). Run "npm run setup -- --force" in the project folder, then open the app again.`);
        }
        this.failures++;
        if (this.failures >= 3) {
          this.pausedUntil = Date.now() + 60000;
          this.failures = 0;
          log('pool', 'several boots failed in a row; pausing new boots for 60s. Did you run `npm run setup`?');
          setTimeout(() => this.maintain(), 61000);
        }
        this.destroy(device);
      });
  }

  async waitForBoot(device) {
    let deadline = Date.now() + cfg.BOOT_TIMEOUT_MS;
    let extended = false;
    const why = () => {
      const reason = failureReason(phoneOutput(device));
      return reason ? ` (the emulator said: ${reason})` : '';
    };
    for (let round = 0; ; round++) {
      if (!this.devices.includes(device)) throw new Error('emulator exited');
      if (!alive(device.pid)) throw new Error(`emulator exited${why()}`);
      if (round % 8 === 7) {
        // A snapshot that cannot run here fails at once: no need to wait out the time limit.
        const text = phoneOutput(device);
        if (SNAPSHOT_BROKEN.test(text)) {
          const reason = failureReason(text);
          throw Object.assign(new Error(`its saved start-up state does not load on this PC (${reason})`), { snapshot: true, driver: DRIVER_CHANGED.test(text), reason });
        }
      }
      const out = await shell(device.serial, 'getprop sys.boot_completed', { timeout: 5000 }).catch(() => '');
      if (out.trim() === '1') break;
      if (Date.now() >= deadline) {
        // On a busy PC a start can take minutes (seen 2026-12-10 on a 6-core PC: 84 s and 164 s, while another phone
        // ran an app). A phone adb already sees is getting there; killing it and starting over would only repeat the
        // slowest part.
        if (!extended && (await this.onlineSerials()).has(device.serial)) {
          extended = true;
          deadline = Date.now() + cfg.BOOT_TIMEOUT_MS;
          log('pool', `${device.serial} is slow to start; giving it more time`);
        } else {
          throw new Error(`timed out${why()}`);
        }
      }
      await sleep(250);
    }
    device.bootedAt = Date.now();
    // It started from its snapshot: note the driver it runs under (profiles made before this was noted learn it here).
    if (this.driver && !fs.existsSync(DRIVER_FILE(device.avd))) fs.writeFile(DRIVER_FILE(device.avd), this.driver, () => {});
    // Root lets Android Emulator Online save and restore app sign-ins. adbd restarts, so do it before anything connects.
    await adb(device.serial, ['root'], { timeout: 20000 }).catch(() => {});
    await adb(device.serial, ['wait-for-device'], { timeout: 30000 }).catch(() => {});
    for (let i = 0; i < 30; i++) {
      if ((await shell(device.serial, 'id -u', { timeout: 5000 }).catch(() => '')).trim()) break;
      await sleep(100);
    }
    this.deviceAbis(device).catch(() => {});
    const atd = this.isAtd(device.avd);
    if (atd) device.keepWifi = true;
    // The rest of the setup (screen on, unlocked and upright; Wi-Fi; walling apps off from this PC) runs while the
    // phone is already handed over: whoever waits for it starts installing their app at once, which doesn't run the
    // app. The app is opened only after this is done (sessions.setup waits for device.setupDone), so it never runs
    // before it is walled off.
    const setupStart = Date.now();
    device.setupDone = (async () => {
      // Make sure the screen is on, unlocked and upright before anyone sees it, and enable Wi-Fi right away on ATD.
      await shell(
        device.serial,
        [
          'input keyevent KEYCODE_WAKEUP',
          'wm dismiss-keyguard',
          'settings put system accelerometer_rotation 0',
          'settings put system user_rotation 0',
          // No window or transition animations: a rotation (and an app opening) switches at once instead of playing
          // a cross-fade drawn in software, which stuttered and made a rotation feel slow (2026-12-11). Apps' own
          // animations (animator scale) are left as they are.
          'settings put global window_animation_scale 0',
          'settings put global transition_animation_scale 0',
          // Android 15 blacks out screens with password and one-time-code boxes while the screen is being captured
          // ("screen share protection"). The phone's whole screen is always captured here, so sign-in and OTP screens
          // came out black. These are test phones: show them. (Screens an app itself marks as secure are not affected.)
          'settings put global disable_screen_share_protections_for_apps_and_notifications 1',
          // Switched on before any app starts; only force-stop the keyboard if drawing had been off so warm IME stays cached.
          'if [ "$(getprop debug.hwui.drawing_enabled)" != "1" ]; then setprop debug.hwui.drawing_enabled 1; am force-stop com.android.inputmethod.latin; fi',
          'stop goldfish-logcat >/dev/null 2>&1 || true',
          ZRAM_SETUP_CMD,
          'input keyevent KEYCODE_HOME',
          ...(atd && !cfg.PHONE_WIFI ? ['svc wifi enable'] : []),
        ].join('; '),
        { timeout: 15000 },
      ).catch(() => {});
      await Promise.all([
        this.mobileDataOnly(device),
        this.stripExtras(device),
        this.isolate(device),
      ]);
    })().catch(() => {}).finally(() => (device.setupSecs = (Date.now() - setupStart) / 1000));
    if (device.state !== 'booting') return;
    if (!device.qemuPid) this.attachQemu(device);
    // Start Wi-Fi check + toggle in the background so sessions can install the APK in parallel instead of waiting
    // 15-20 s for Wi-Fi first; sessions await netReady right before opening the app.
    // After the setup (it decides whether the phone keeps Wi-Fi), check its internet; sessions wait for this, briefly.
    device.netReady = device.setupDone.then(() => {
      if (!device.keepWifi) return null;
      const tw = Date.now();
      // A Light phone's own Wi-Fi comes up by itself about 2.6 s after a start (measured 2026-12-10). Switching it
      // off and on at 1.2 s restarted the connection and made it take 8.3 s (2026-12-11), which the app opening
      // then waited for; so it is only reconnected if it is still offline after 6 s.
      return this.waitForInternet(device, 20000, { kickAfterMs: this.ownWifi(device) ? 6000 : 1200 }).then((net) => {
        const secs = ((Date.now() - tw) / 1000).toFixed(1);
        log('pool', `${device.serial} Wi-Fi ${/not working/.test(net) ? `still not working after ${secs}s; handing it over anyway` : `online in ${secs}s`}`);
      });
    });
    device.state = 'ready';
    this.setPriority(device, 'PRIORITY_BELOW_NORMAL');
    this.failures = 0;
    const secs = (from, to = Date.now()) => ((to - from) / 1000).toFixed(1);
    // A slow start says which part was slow: launching the program, Android starting, or the setup after it.
    const parts = device.spawnedAt && device.bootedAt
      ? ` (launch ${secs(device.startedAt, device.spawnedAt)}s, Android ${secs(device.spawnedAt, device.bootedAt)}s, root ${secs(device.bootedAt)}s; the rest of its setup runs alongside)`
      : '';
    log('pool', `${device.serial} ready in ${secs(device.startedAt)}s${parts}`);
    this.maintain(); // hands it right away to anyone waiting, or keeps it as a spare
    // Idle spare: finish pushing media, scrcpy-server and the fast-login helper while nobody is waiting.
    // Phones grabbed immediately by a session run finishPostLaunch() after the app opens so APK install runs uncontested.
    if (device.state === 'ready') {
      this.pushScrcpy(device);
      device.mediaPush = this.addTestMedia(device).catch(() => {});
      const helper = this.startHelper(device);
      this.freezeWhenSettled(device, helper);
    }
  }

  // A spare is frozen once it has settled: its helper is up, its Wi-Fi works and the recent apps are installed
  // (prepareSpare, see sessions.preinstall). Taken by someone before that, it is not frozen at all.
  freezeWhenSettled(device, helper) {
    const prep = this.prepareSpare ? Promise.resolve(this.prepareSpare(device)).catch(() => {}) : Promise.resolve();
    if (!cfg.FREEZE_SPARE) return;
    const settled = Promise.all([helper, device.setupDone, device.netReady, device.scrcpyPushing, device.mediaPush].filter(Boolean).map((p) => Promise.resolve(p).catch(() => {})));
    // Never frozen in the middle of an install: the install then hangs until its time limit, and every later
    // install on that phone waits behind it (seen 2026-12-10). Advance installs have their own time limit.
    device.freezing = Promise.all([Promise.race([settled, sleep(40000)]), prep])
      .then(() => (device.state === 'ready' ? this.pause(device, { trim: true, spare: true }) : null))
      .finally(() => (device.freezing = null));
  }

  pushScrcpy(device) {
    if (device.scrcpyPushed || device.scrcpyPushing || !cfg.SCRCPY_SERVER) return null;
    device.scrcpyPushing = adb(device.serial, ['push', cfg.SCRCPY_SERVER, '/data/local/tmp/scrcpy-server.jar'], { timeout: 30000 })
      .then(() => {
        device.scrcpyPushed = true;
      })
      .catch(() => {})
      .finally(() => {
        device.scrcpyPushing = null;
      });
    return device.scrcpyPushing;
  }

  finishPostLaunch(device) {
    if (!device || device.state === 'stopping') return;
    if (!device.mediaAdded) {
      device.mediaAdded = true;
      this.addTestMedia(device).catch(() => {});
    }
    this.startHelper(device);
  }

  // Test photos (vendor/test-media) in the phone's camera roll, so apps that ask for a photo have something to pick.
  async addTestMedia(device) {
    device.mediaAdded = true;
    await pushTestMedia(device.serial);
  }

  // The accessibility helper (fast sign-in) installs and starts in the background; sign-ins type until it is ready.
  // Returns a promise that settles when the helper is up (or failed). `again`: replace a helper that is not running.
  startHelper(device, again = false) {
    if (!a11y.available() || device.state === 'stopping') return null;
    if (device.a11y && !(again && !device.a11y.ready)) return device.a11yStart || null;
    if (device.a11y) device.a11y.stop();
    device.a11y = new a11y.A11y(device.serial);
    device.a11yStarting = true; // see sessions.loginAs: a start under way is waited for, not restarted
    // Only the newest start may clear the flag: an older one that was replaced ends later and must not say "not
    // starting" while the newer one is still running (sign-in then restarted the helper again).
    const start = device.a11y.start()
      .catch((e) => log('a11y', `${device.serial} helper not available: ${e.message}`))
      .finally(() => {
        if (device.a11yStart === start) device.a11yStarting = false;
      });
    device.a11yStart = start;
    return start;
  }

  onExit(device, why) {
    if (!this.devices.includes(device)) return;
    const unexpected = device.state !== 'stopping';
    this.devices.splice(this.devices.indexOf(device), 1);
    if (device.a11y) device.a11y.stop();
    if (unexpected) {
      log('pool', `${device.serial} exited unexpectedly (${why})`);
      // A phone that stopped responding may still be running: close it for good, so it frees its memory and its
      // slot (until then no new phone starts there: see kill()).
      this.kill(device).catch(() => {});
      try {
        this.emit('died', device);
      } catch (e) {
        log('pool', `moving the session off ${device.serial} failed: ${e.message}`);
      }
      this.noteCrash(device).catch(() => {});
    }
    try {
      this.maintain();
    } catch (e) {
      log('pool', `could not reassign phones: ${e.message}`);
    }
  }

  // This project's emulator processes, by console port: { port: [{ pid, name }] }. Only processes started from
  // this project's phone profiles (cfg.PHONES) are listed, never the visitor's own emulators.
  async ourEmulators() {
    const avds = new Set(Object.values(cfg.PHONES));
    const found = new Map();
    try {
      let list = [];
      if (process.platform === 'win32') {
        const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', "@(Get-CimInstance Win32_Process -Filter \"Name like 'emulator%' or Name like 'qemu-system%'\" | Select-Object ProcessId, Name, CommandLine) | ConvertTo-Json -Compress"], { timeout: 20000 });
        list = [].concat(JSON.parse(stdout.trim() || '[]')).map((p) => ({ pid: p.ProcessId, name: p.Name, cmd: p.CommandLine || '' }));
      } else {
        const { stdout } = await run('ps', ['-eo', 'pid=,comm=,args='], { timeout: 10000 });
        list = stdout.split('\n').map((l) => l.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/)).filter(Boolean).map((m) => ({ pid: Number(m[1]), name: m[2], cmd: m[3] }));
      }
      for (const p of list) {
        const avd = (p.cmd.match(/-avd\s+"?([\w.-]+)/) || [])[1];
        const port = Number((p.cmd.match(/-port\s+"?(\d+)/) || [])[1]);
        if (!port || !avds.has(avd) || !/^(emulator|qemu-system)/i.test(p.name)) continue;
        if (!found.has(port)) found.set(port, []);
        found.get(port).push({ pid: p.pid, name: p.name });
      }
    } catch {}
    return found;
  }

  // What program a process id belongs to, lower case: '' when there is no such process, null when that can't be told.
  async imageName(pid) {
    try {
      if (process.platform === 'win32') {
        const quick = await winctl.processName(pid);
        if (quick !== null) return quick;
        const { stdout } = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 8000 });
        const m = /^"([^"]+)"/m.exec(stdout.trim());
        return m ? m[1].toLowerCase() : '';
      }
      const { stdout } = await run('ps', ['-p', String(pid), '-o', 'comm='], { timeout: 5000 });
      return path.basename(stdout.trim()).toLowerCase();
    } catch {
      return process.platform === 'win32' ? null : ''; // ps exits with an error when there is no such process
    }
  }

  // Close a phone's emulator for good, at once. Phones are disposable (read-only, nothing to save), so there is no
  // polite "quit" and no waiting: its programs are ended right away, which frees the CPU for the phone replacing it
  // (switching between Standard and Light, 2026-12-11; the polite quit took 2-10 s while the new phone was starting).
  // A frozen phone ends the same way. The temporary disk files a hard stop leaves behind are removed once no phone is
  // starting (cleanTempFilesSoon). Its slot stays reserved until it is gone, so no new phone starts on its port.
  async kill(device) {
    // Counted, so a phone closed twice at once keeps its slot reserved until the last close is done.
    this.reservedBy = this.reservedBy || new Map();
    this.reservedBy.set(device.slot, (this.reservedBy.get(device.slot) || 0) + 1);
    this.reserved.add(device.slot);
    try {
      // The launcher first, so it doesn't react to its emulator ending; then the emulator itself. A stored process id
      // may be old: once an emulator has died, Windows can give its number to an unrelated program, so an id is only
      // ended while it still belongs to an emulator (or qemu) program.
      // Both ids are checked at the same time, so closing stays instant.
      const known = [{ pid: device.pid, name: 'emulator.exe' }, { pid: device.qemuPid, name: 'qemu-system' }].filter((p) => pidAlive(p.pid));
      const images = await Promise.all(known.map((p) => this.imageName(p.pid)));
      // null: can't tell, so trust the stored id
      const procs = known.filter((p, i) => images[i] === null || /^(emulator|qemu)/i.test(images[i]));
      if (!device.qemuPid) {
        // Emulator not identified yet (stopped while starting): look it up, so it is not left running.
        for (const p of (await this.ourEmulators()).get(device.port) || []) if (!procs.some((x) => x.pid === p.pid)) procs.push(p);
      }
      if (!procs.length) {
        await adb(device.serial, ['emu', 'kill'], { timeout: 5000 }).catch(() => {}); // nothing known to end: ask it to quit
        this.cleanTempFilesSoon();
        return;
      }
      for (const p of procs) {
        try {
          process.kill(p.pid, 'SIGKILL'); // on Windows: ended at once (also when frozen)
        } catch {}
      }
      for (let i = 0; i < 20 && procs.some((p) => pidAlive(p.pid)); i++) await sleep(100);
      for (const p of procs.filter((x) => pidAlive(x.pid))) {
        log('pool', `${device.serial} did not close; forcing it (${p.name} ${p.pid})`);
        if (process.platform === 'win32') await run('taskkill', ['/PID', String(p.pid), '/T', '/F']).catch(() => {});
      }
      this.cleanTempFilesSoon();
    } finally {
      const left = (this.reservedBy.get(device.slot) || 1) - 1;
      if (left > 0) this.reservedBy.set(device.slot, left);
      else {
        this.reservedBy.delete(device.slot);
        this.reserved.delete(device.slot);
      }
    }
  }

  // Remove stopped phones' leftover temporary disk files, once no phone is starting: a starting phone's new files
  // may not be open yet, and so not protected by a lock. Files of running (or frozen) phones are locked and skipped.
  cleanTempFilesSoon() {
    clearTimeout(this.cleanTimer);
    this.cleanTimer = setTimeout(() => {
      if (this.closed) return;
      if (this.devices.some((d) => d.state === 'booting')) return this.cleanTempFilesSoon();
      this.cleanTempFiles();
    }, 5000);
  }

  // Write down what is known about a crash in data/logs/crashes.log: Windows' crash record and, when crash dumps
  // are on (scripts/enable-crash-dumps.ps1), where in the emulator it crashed. Runs after recovery has started.
  async noteCrash(device) {
    const pid = device.qemuPid;
    await sleep(1500); // Windows finishes its record and dump before the process is gone, but give it a moment
    const rec = await crashinfo.windowsRecord(pid);
    let dump = null;
    let file = pid && path.join(DUMPS, `qemu-system-x86_64-headless.exe.${pid}.dmp`);
    if (!file || !fs.existsSync(file)) {
      const recent = fs.existsSync(DUMPS) ? fs.readdirSync(DUMPS).filter((f) => /^qemu.*\.dmp$/i.test(f)).map((f) => path.join(DUMPS, f)).filter((f) => Date.now() - fs.statSync(f).mtimeMs < 120000) : [];
      file = recent[0] || null;
    }
    if (file) {
      try {
        dump = crashinfo.analyzeDump(file);
      } catch (e) {
        dump = { summary: `could not read ${path.basename(file)}: ${e.message}` };
      }
    }
    const up = Math.round((Date.now() - device.startedAt) / 1000);
    const generated = rec && rec.module === 'unknown' ? 'code generated while running (the software graphics renderer)' : rec && rec.module;
    const lines = [
      `${new Date().toISOString()}  ${device.serial}  ${device.state}${device.paused ? ' (frozen)' : ''}, up ${up}s, emulator process ${pid || '?'}`,
      rec ? `  windows: ${rec.what} (${rec.code}) in ${generated}, offset ${rec.offset}` : '  windows: no crash record (closed from outside, or out of memory?)',
      dump ? `  dump: ${dump.summary}${dump.stack && dump.stack.length ? '\n    ' + dump.stack.join('\n    ') : ''}` : `  dump: none${fs.existsSync(DUMPS) ? '' : ' (crash dumps are off: run scripts/enable-crash-dumps.ps1 once, as administrator)'}`,
    ];
    fs.mkdirSync(LOGS, { recursive: true });
    fs.appendFileSync(path.join(LOGS, 'crashes.log'), lines.join('\n') + '\n\n');
    log('pool', `${device.serial} crash: ${dump ? dump.summary : rec ? `${rec.what} in ${generated}` : 'no Windows crash record'} (data/logs/crashes.log)`);
  }

  async destroy(device) {
    if (device.state === 'stopping') return;
    device.state = 'stopping';
    if (device.a11y) device.a11y.stop();
    try {
      await this.kill(device);
    } catch (e) {
      log('pool', `closing ${device.serial} failed (${e.message})`);
    }
    // Always taken off the list, even when closing failed: a phone left as "stopping" would hold its slot forever.
    if (this.devices.includes(device)) this.devices.splice(this.devices.indexOf(device), 1);
    log('pool', `${device.serial} destroyed`);
    this.maintain();
  }

  release(device) {
    return this.destroy(device);
  }

  async stopAll() {
    this.closed = true;
    for (const t of ['retryTimer', 'spareTimer', 'cleanTimer']) clearTimeout(this[t]); // nothing may start a phone again
    for (const w of this.waiters) w.reject(new Error('Server is shutting down'));
    this.waiters = [];
    await Promise.all(this.devices.map((d) => this.destroy(d)));
    this.save();
    winctl.stop();
  }
}

module.exports = { DevicePool, Device, ZRAM_SETUP_CMD, stripExtrasCmd, pushTestMedia };
