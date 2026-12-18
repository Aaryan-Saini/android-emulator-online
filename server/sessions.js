// A session is one visitor using one app on one fresh phone.
const cfg = require('./config');
const store = require('./store');
const { adb, shell, screencap } = require('./adb');
const { ScrcpyStream, MSG } = require('./scrcpy');
const fs = require('fs');
const path = require('path');
const { signIn, typeText, looksSignedOut, onSignInScreen, grantEverything, keyboardShown } = require('./autologin');
const appstate = require('./appstate');
const apk = require('./apk');
const { newId, log, sleep, readJson, writeFileSafe } = require('./util');

const KEYCODE = { back: 4, home: 3, recents: 187, power: 26, volup: 24, voldown: 25 };
const SESSIONS_FILE = path.join(cfg.DATA, 'sessions.json');
const SAFE_NAME = /^[\w.$]+$/;
// The tablet screen (see setDisplay): a common 10-inch tablet, 800 x 1280 dp (like the Pixel Tablet; iPad Mini is
// 768 x 1024). Drawn as 640 x 1024 pixels at density 128, the same number of pixels as before, so no extra work for
// the PC's software graphics; the video is at most 720 px tall anyway.
const TABLET = { size: '640x1024', density: 128 };

const INSTALL_ERRORS = [
  [/NO_MATCHING_ABIS/, 'This app only contains native code for processors this phone cannot run.'],
  [/OLDER_SDK/, 'This app needs a newer version of Android than the phone runs (Android 15).'],
  [/NO_CERTIFICATES|INVALID_APK|NOT_APK/, 'The APK is not signed or is damaged. Upload a signed build.'],
  [/MISSING_SPLIT/, 'This APK is only part of a split app. Upload the full .apks or .xapk bundle.'],
  [/INSUFFICIENT_STORAGE/, 'The app is too large for the phone storage.'],
  [/DEPRECATED_SDK_VERSION/, 'This app targets a very old Android version that Android 15 refuses to install.'],
];

function friendlyInstallError(text) {
  for (const [re, msg] of INSTALL_ERRORS) if (re.test(text)) return msg;
  const code = (text.match(/INSTALL_[A-Z_]+/) || [])[0];
  return code ? `Android refused to install the app (${code}).` : 'Android could not install this app.';
}

class Session {
  constructor(app, ip, phone) {
    this.id = newId(18);
    this.app = app;
    this.ip = ip;
    this.phone = cfg.phoneKind(phone); // kind of phone chosen (cfg.PHONES), e.g. standard or light
    this.state = 'queued';
    this.message = '';
    this.device = null;
    this.client = null;
    this.stream = null;
    this.createdAt = Date.now();
    this.expiresAt = null;
    this.timers = {};
    this.streamRetries = 0;
  }

  status() {
    return {
      type: 'status',
      id: this.id,
      state: this.state,
      message: this.message,
      position: this.local ? 0 : this.position || 0, // no place in line on this PC: the only other phones are the owner's
      expiresAt: this.expiresAt,
      account: this.signedInAs || null,
      device: this.device ? { name: 'Pixel 7', android: '15' } : null,
      phone: this.phone,
      phones: Object.keys(cfg.PHONES),
      screen: screenDp(this.display && this.display.size), // upright size, in the units a browser's device view uses
      display: this.display || null, // the screen the phone was last told to take (the page waits briefly for the video to match)
      ...(this.closeTab ? { close: true } : null), // ended from the "phones in use" list: the page closes its tab
    };
  }
}

// A screen's size in dp (what a browser's device view calls its width and height): the phone's own screen from its
// profile (464 x 1024 at density 180 is 412 x 910, a Pixel 7), or the tablet screen setDisplay gives it.
const LCD = (cfg.emulatorMode && cfg.emulatorMode.lcd) || { w: 464, h: 1024, dpi: 180 };
function screenDp(size) {
  const dp = (px, dpi) => Math.round((px * 160) / dpi);
  if (size === 'tablet') {
    const [w, h] = TABLET.size.split('x').map(Number);
    return { w: dp(w, TABLET.density), h: dp(h, TABLET.density) };
  }
  return { w: dp(LCD.w, LCD.dpi), h: dp(LCD.h, LCD.dpi) };
}

class SessionManager {
  constructor(pool) {
    this.pool = pool;
    this.sessions = new Map();
    this.libs = new Map(); // app id -> its native libraries per processor type (see apk.nativeLibs)
    pool.prepareSpare = (device) => this.preinstall(device);    pool.on('change', () => {
      const { booting, full } = pool.stats();
      for (const s of this.sessions.values()) {
        if (s.state !== 'queued') continue;
        const p = pool.position(s);
        // On this PC every phone ahead in the line is the owner's own (the two-phone page asks for two at once, and
        // phones start one at a time), so it never says "in line" there.
        const message = pool.rebuilding && pool.rebuilding.has(cfg.avdFor(s.phone)) ? 'Preparing this kind of phone again'
          : p > 0 && p <= booting ? 'Starting a fresh phone'
          : full && s.local ? 'Not enough memory for another phone'
          : s.local ? 'Starting your other phone first'
          : 'Waiting for a free phone';
        if (p !== s.position || message !== s.message) {
          s.position = p;
          s.message = message;
          this.broadcast(s);
        }
      }
    });
    pool.on('died', (device) => {
      for (const s of this.sessions.values()) if (s.device === device) this.recover(s);
    });
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  active() {
    return [...this.sessions.values()].filter((s) => s.state !== 'ended');
  }

  create(app, ip, phone, { local = false, fresh = false, display = null } = {}) {
    if (local) {
      // On the PC it runs on there is no limit per person: every phone the computer can hold. Opening an app whose tab
      // was closed in the last IDLE_SECONDS continues that phone; a second tab while the first is still open, another
      // app, or the "New phone" button (fresh) gets a phone of its own. Other visitors' sessions are never touched.
      const kind = cfg.phoneKind(phone);
      const own = this.active().filter((s) => s.local);
      const left = own.find((s) => s.seen && !s.client && s.app.id === app.id && (s.phone === kind || s.movedFrom === kind));
      if (left && !fresh) {
        log('session', `${left.id.slice(0, 6)} opened again`);
        return left;
      }
      // No phone free and no room for another: their phones whose tabs are closed make room now, instead of after
      // IDLE_SECONDS.
      if (!this.pool.canServe(cfg.avdFor(kind))) {
        for (const s of own) if (s.seen && !s.client) this.end(s, "This phone's tab was closed, and its memory was needed for a new phone.");
      }
    } else {
      const mine = this.active().filter((s) => s.ip === ip);
      if (mine.length >= cfg.MAX_SESSIONS_PER_IP) {
        const err = new Error(`You already have ${mine.length} phone${mine.length > 1 ? 's' : ''} running. End one before starting another.`);
        err.status = 429;
        throw err;
      }
    }
    const session = new Session(app, ip, phone);
    session.local = local;
    // The screen chosen on the page, applied before the app opens (see setup).
    if (display && (display.size === 'tablet' || display.orient === 'landscape')) session.wantDisplay = display;
    this.sessions.set(session.id, session);
    log('session', `${session.id.slice(0, 6)} created for ${app.package} (${session.phone} phone${local ? ', on this PC' : ''})`);
    this.persistSoon();
    this.armIdle(session);
    this.run(session).catch((err) => {
      log('session', `${session.id.slice(0, 6)} failed: ${err.message}`);
      this.end(session, err.message, true);
    });
    return session;
  }

  setState(session, state, message = '') {
    if (session.state === 'ended') return;
    session.state = state;
    session.message = message;
    this.broadcast(session);
    this.persistSoon();
  }

  // ---------- surviving server restarts ----------
  // Open sessions are written to data/sessions.json; after a restart they are rebuilt on the phones the pool
  // adopted, and visitors' pages reconnect to them.

  persistSoon() {
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.persist(), 200);
  }

  persist() {
    // Every open session, including ones still waiting for a phone or being set up: after a restart they resume.
    const list = this.active().map((s) => ({
      id: s.id,
      appId: s.app.id,
      ip: s.ip,
      state: s.state,
      serial: s.device ? s.device.serial : null,
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
      signedInAs: s.signedInAs || null,
      maxSize: s.maxSize || null,
      phone: s.phone,
      movedFrom: s.movedFrom || null,
      local: !!s.local,
      display: s.display || null, // phone or tablet, portrait or landscape: the phone keeps it across a server restart
    }));
    try {
      fs.mkdirSync(cfg.DATA, { recursive: true });
      writeFileSafe(SESSIONS_FILE, JSON.stringify(list, null, 2)); // never half-written, even on a power cut
    } catch {}
  }

  restore() {
    let list = [];
    if (cfg.KEEP_PHONES_ON_RESTART) list = [].concat(readJson(SESSIONS_FILE, [])); // or its backup copy if damaged
    const claimed = new Set();
    const resume = [];
    for (const x of list) {
      const app = store.get(x.appId);
      if (!app) continue;
      const device = x.serial ? this.pool.adopted(x.serial) : null;
      const s = new Session(app, x.ip, x.phone);
      Object.assign(s, { id: x.id, createdAt: x.createdAt, expiresAt: x.expiresAt, maxSize: x.maxSize || undefined, local: !!x.local, seen: true, movedFrom: x.movedFrom || undefined });
      this.sessions.set(s.id, s);
      if (s.expiresAt) s.timers.expire = setTimeout(() => this.end(s, 'Your session reached its time limit.'), Math.max(1000, s.expiresAt - Date.now()));
      this.armIdle(s); // its page reconnects within IDLE_SECONDS, or the phone is freed
      if (device && !claimed.has(device)) {
        claimed.add(device);
        s.device = device;
        // Its kind of phone is whatever it actually runs on (sessions saved before kinds existed have none).
        const kind = Object.keys(cfg.PHONES).find((k) => cfg.PHONES[k] === device.avd);
        if (kind) s.phone = kind;
        if (x.state === 'running') {
          Object.assign(s, { state: 'running', signedInAs: x.signedInAs, display: x.display || undefined });
          log('session', `${s.id.slice(0, 6)} restored on ${device.serial} after a restart`);
          if (!device.paused) this.useAngle(s); // phones from before GUEST_ANGLE: from the app's next start
          if (!device.paused) this.warmSignIn(s, device); // a sign-in right after a restart starts at once too
        } else {
          s.state = 'installing';
          resume.push([s, () => this.setup(s)]); // was still installing or opening the app: finish that
          log('session', `${s.id.slice(0, 6)} restored on ${device.serial}; finishing setup`);
        }
      } else {
        // Its phone is gone (or it was still waiting for one): get a fresh phone.
        s.state = 'queued';
        resume.push([s, () => this.run(s)]);
        log('session', `${s.id.slice(0, 6)} restored after a restart; getting a fresh phone`);
      }
    }
    this.pool.releaseUnclaimed(claimed);
    for (const [s, go] of resume) go().catch((err) => this.end(s, err.message, true));
    // Saved sign-ins of phones that no longer exist.
    const keep = new Set(this.pool.devices.map((d) => `${d.serial}-${d.startedAt}`));
    try {
      for (const dir of fs.readdirSync(path.join(cfg.DATA, 'phone-states'))) {
        if (!keep.has(dir)) fs.rmSync(path.join(cfg.DATA, 'phone-states', dir), { recursive: true, force: true });
      }
    } catch {}
    this.persist();
  }

  broadcast(session, msg = session.status()) {
    const ws = session.client;
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  // The app's native libraries per processor type, read once per app (see apk.nativeLibs).
  appLibs(app) {
    if (!this.libs.has(app.id)) this.libs.set(app.id, apk.nativeLibs(store.installFiles(app)).catch(() => ({})));
    return this.libs.get(app.id);
  }

  // ---------- installing apps, ahead of time when possible ----------
  // Opening an app used to mean installing it first: 13-16 s for an 80 MB app on a busy 6-core PC (2026-12-10).
  // Spare phones now install the most recently used apps while they wait (preinstall), and a new upload starts
  // installing on a spare while the browser is still moving to the phone page (prepareFor). Opening such an app is
  // then only waking the phone and starting the app.

  // Install an app on a phone, once: the same upload on the same phone again finds it there, or joins the install
  // already under way. A different upload of the same package replaces it. Resolves to { already, joined }.
  installOn(device, app, plan, { timeout = 10 * 60000 } = {}) {
    device.installing = device.installing || new Map(); // package -> { appId, promise }
    device.installedApps = device.installedApps || {}; // package -> app id, finished installs (kept across restarts)
    if (device.installedApps[app.package] === app.id) return Promise.resolve({ already: true });
    const current = device.installing.get(app.package);
    if (current && current.appId === app.id) return current.promise.then((r) => ({ ...r, joined: true }));
    delete device.installedApps[app.package]; // being replaced: no longer the one this upload installed
    const before = current ? current.promise.catch(() => {}) : Promise.resolve();
    const promise = before
      .then(() => this.installNow(device, app, plan, timeout))
      .then(() => {
        device.installedApps[app.package] = app.id;
        this.pool.save();
        return { already: false };
      })
      .finally(() => {
        if (device.installing.get(app.package) && device.installing.get(app.package).promise === promise) device.installing.delete(app.package);
      });
    device.installing.set(app.package, { appId: app.id, promise });
    return promise;
  }

  async installNow(device, app, plan, timeout = 10 * 60000) {
    const files = store.installFiles(app);
    const flags = ['-r', '-t', ...(cfg.GRANT_PERMISSIONS ? ['-g'] : []), ...(plan && plan.force ? ['--abi', plan.abi] : [])];
    const args = files.length > 1 ? ['install-multiple', ...flags, ...files] : ['install', ...flags, files[0]];
    const { stdout } = await adb(device.serial, args, { timeout });
    if (!/Success/.test(stdout)) throw Object.assign(new Error(stdout), { stdout });
  }

  // Which processor type the app installs as on this phone, or null when this kind of phone can't run it.
  async planFor(device, app) {
    const abis = await this.pool.deviceAbis(device).catch(() => null);
    const plan = apk.abiPlan(await this.appLibs(app), abis);
    return plan.runs ? plan : null;
  }

  // A spare phone, before it is frozen: install the most recently used apps (PREINSTALL_APPS), newest first. Stops
  // as soon as someone takes the phone: their own app comes first.
  async preinstall(device) {
    if (!(cfg.PREINSTALL_APPS > 0)) return;
    // While someone waits for a phone or an app is opening, this waits: that gets the whole PC (2026-12-11: advance
    // installs on a spare slowed a Light phone's start, install and app start by about 30 s together).
    const opening = () => this.pool.waiters.length > 0 || this.pool.devices.some((d) => d.state === 'busy' && d.settingUp);
    for (const app of store.recent(cfg.PREINSTALL_APPS)) {
      while (opening() && device.state === 'ready') await sleep(1000);
      if (device.state !== 'ready') return;
      const plan = await this.planFor(device, app).catch(() => null);
      if (!plan || device.state !== 'ready') continue;
      const t0 = Date.now();
      await this.installOn(device, app, plan, { timeout: 4 * 60000 })
        .then((r) => !r.already && log('pool', `${device.serial} installed ${app.name} in advance (${((Date.now() - t0) / 1000).toFixed(1)}s)`))
        .catch((e) => {
          // adb puts the reason (Failure [INSTALL_FAILED_...]) in its output, not in the error's message.
          const text = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message}`;
          const reason = (text.match(/Failure \[[^\]]+\]|INSTALL_[A-Z_]+[^\n]*/) || [text.trim().split('\n').filter(Boolean).pop()])[0];
          log('pool', `${device.serial} could not install ${app.name} in advance: ${reason}`);
        });
    }
  }

  // A new upload is opened right after it arrives: wake the spare it will most likely get (the kind used last) and
  // start installing, while the browser moves to the phone page and asks for a phone.
  prepareFor(app) {
    const device = this.pool.devices.find((d) => d.state === 'ready' && d.avd === this.pool.spareAvd);
    if (!device) return;
    (async () => {
      await this.pool.resume(device);
      const plan = await this.planFor(device, app);
      if (!plan || !this.pool.devices.includes(device)) return;
      await this.installOn(device, app, plan);
      log('pool', `${device.serial} has ${app.name} installed for its first opening`);
    })()
      .catch(() => {})
      .finally(() => {
        // Not taken after all (the page was closed): freeze it again.
        setTimeout(() => device.state === 'ready' && this.pool.pause(device, { trim: true }), 60000);
      });
  }

  // Apps installed in advance that this session doesn't use are removed once its app is running, so the phone holds
  // only that app (as before). Later, so it doesn't slow the app's first seconds.
  removeOtherApps(session, device) {
    clearTimeout(session.timers.tidy);
    session.timers.tidy = setTimeout(async () => {
      const others = Object.keys(device.installedApps || {}).filter((pkg) => pkg !== session.app.package && SAFE_NAME.test(pkg));
      if (!others.length || session.device !== device || session.state === 'ended') return;
      for (const pkg of others) delete device.installedApps[pkg];
      this.pool.save();
      await shell(device.serial, others.map((pkg) => `pm uninstall '${pkg}' >/dev/null 2>&1`).join('; '), { timeout: 60000 }).catch(() => {});
    }, 20000);
  }

  // Light phones run x86_64 code only: unlike Standard phones they cannot translate ARM code. An app whose main code
  // exists only for ARM phones dies at start there and leaves a black screen (seen 2026-12-10), so it opens on the
  // default kind of phone instead, and the person is told why. `abis` = what the session's kind of phone runs, when
  // known. Returns true when the session's kind of phone changed.
  async chooseKind(session, abis) {
    const fallback = cfg.phoneKind();
    if (!abis || session.phone === fallback || session.movedFrom) return false;
    const libs = await this.appLibs(session.app);
    const plan = apk.abiPlan(libs, abis);
    if (plan.runs) return false;
    const there = this.pool.knownAbis(cfg.avdFor(fallback));
    if (there && !apk.abiPlan(libs, there).runs) return false; // it can't run there either
    const name = (k) => k[0].toUpperCase() + k.slice(1);
    const code = plan.needs.every((a) => a.startsWith('arm')) ? 'ARM' : plan.needs.join(' and ');
    log('session', `${session.id.slice(0, 6)} ${session.app.package} has its main code only for ${plan.needs.join(', ')}; a ${session.phone} phone runs ${abis.join(', ')}, so it gets a ${fallback} phone`);
    session.info = `${session.app.name} is built for ${code} phones only, which the ${name(session.phone)} phone can't run, so it opens on a ${name(fallback)} phone.`;
    session.movedFrom = session.phone;
    session.phone = fallback;
    this.broadcast(session);
    if (session.client) {
      this.broadcast(session, { type: 'info', text: session.info });
      session.info = null;
    }
    this.persistSoon();
    return true;
  }

  async run(session) {
    await this.chooseKind(session, this.pool.knownAbis(cfg.avdFor(session.phone)));
    if (session.state === 'ended') return;
    let device = await this.pool.acquire(session);
    if (session.state === 'ended') return void this.pool.release(device);
    // A phone that stopped while it was being handed over is no longer in the pool: get another.
    for (let tries = 0; !this.pool.devices.includes(device) && tries < 2; tries++) {
      log('session', `${session.id.slice(0, 6)} ${device.serial} stopped while being handed over; getting another phone`);
      device = await this.pool.acquire(session);
      if (session.state === 'ended') return void this.pool.release(device);
    }
    session.device = device;
    session.gotPhoneAt = Date.now();
    log('session', `${session.id.slice(0, 6)} is on ${device.serial}`);
    // The time limit starts once, with the first phone. A session moved to another phone (a crash, or a kind
    // switch) keeps its original end time: starting a second timer here left the first one running unseen, which
    // ended the session earlier than the time the page showed.
    if (cfg.SESSION_MINUTES > 0 && !session.expiresAt) {
      session.expiresAt = Date.now() + cfg.SESSION_MINUTES * 60000;
      session.timers.expire = setTimeout(() => this.end(session, 'Your session reached its time limit.'), cfg.SESSION_MINUTES * 60000);
    }
    await this.setup(session);
  }

  // Install the app on the session's phone and open it (also used to resume a session after a restart).
  async setup(session) {
    const { app, device } = session;
    // If the phone crashes meanwhile, the session moves to a fresh phone (recover) and runs setup again there.
    // From then on this run has nothing left to do: it must not end or change the session.
    const gone = () => session.state === 'ended' || session.device !== device;
    if (!device) return;
    session.displayReady = false; // a new phone: its own setup turns it upright first
    device.settingUp = true;
    try {
      this.setState(session, 'installing', `Installing ${app.name}`);
      // Which processor type the app runs as on this phone (see apk.abiPlan). This kind of phone may not run its main
      // code at all: then, before anything is installed, the session moves to a phone that can.
      const abis = await this.pool.deviceAbis(device).catch(() => null);
      const plan = apk.abiPlan(await this.appLibs(app), abis);
      if (gone()) return;
      if (!plan.runs && (await this.chooseKind(session, abis))) {
        if (gone()) return;
        session.device = null;
        this.pool.release(device);
        this.setState(session, 'queued', 'Starting a fresh phone');
        this.run(session).catch((err) => this.end(session, err.message, true));
        return;
      }
      if (!plan.runs && plan.needs.length) {
        log('session', `${session.id.slice(0, 6)} ${app.package} has its main code only for ${plan.needs.join(', ')} but this phone runs ${(abis || []).join(', ')}; it may not start`);
        // A Light-only setup (computers under 12 GB) has no phone that translates ARM code: say how to add one.
        if (plan.needs.every((a) => a.startsWith('arm')) && !cfg.PHONES.standard) {
          session.info = `${app.name} is built for ARM phones only, which this Light phone can't run, so it may not start. To run such apps, run "npm run setup -- --full" once (about 2 GB more to download).`;
          if (session.client) {
            this.broadcast(session, { type: 'info', text: session.info });
            session.info = null;
          }
        }
      }
      const t0 = Date.now();
      let result;
      try {
        result = await this.installOn(device, app, plan);
      } catch (e) {
        if (gone()) return;
        const text = `${e.stdout || ''} ${e.stderr || ''} ${e.message}`;
        log('session', `${session.id.slice(0, 6)} install failed: ${text.trim().split('\n').pop()}`);
        throw new Error(friendlyInstallError(text));
      }
      if (gone()) return;
      session.installedAt = Date.now();
      // The sign-in helper (reads screens in ~0.15 s instead of ~2 s) installs and starts now, while the app opens,
      // instead of after: it took 5-8 s, and a sign-in pressed right after the app opened went without it (2026-12-11).
      if (this.pool.startHelper) this.pool.startHelper(device);
      const waited = ((Date.now() - t0) / 1000).toFixed(1);
      log('session', `${session.id.slice(0, 6)} ${result.already ? `${app.package} was already installed (in advance)` : `installed ${app.package} in ${waited}s${result.joined ? ' (install started in advance)' : ''}`}${plan.force ? ` (as ${plan.abi})` : ''}`);

      this.setState(session, 'launching', `Opening ${app.name}`);
      // A new phone finishes its own setup alongside the install (pool.waitForBoot); the app runs only after it,
      // once the phone is walled off from this PC.
      if (device.setupDone) await device.setupDone.catch(() => {});
      if (gone()) return;
      // The screen chosen on the page (phone or tablet, portrait or landscape) before the app opens, so it does not
      // open upright and then turn. From here on a new choice is applied at once.
      session.displayReady = true;
      if (session.wantDisplay && (session.wantDisplay.size === 'tablet' || session.wantDisplay.orient === 'landscape')) {
        await this.setDisplay(session, session.wantDisplay.size, session.wantDisplay.orient).catch(() => {});
        if (gone()) return;
      }
      // If Wi-Fi was coming up in parallel during APK install on a fresh phone, give it at most a short beat now
      // (1 s on a phone woken from a freeze: it is normally online already, the check itself takes 0.2-0.8 s).
      if (device.netReady) await Promise.race([device.netReady, sleep(device.netWaitMs || 5000)]).catch(() => {});
      if (gone()) return;
      if (session.client) this.startStream(session);
      await this.launch(session, device, { applyAngle: true });
      if (gone()) return;
      session.freshApp = true; // just installed and opened: signed out, on its first screen (see loginAs)
      this.setState(session, 'running');
      this.warmSignIn(session, device);
      // How long opening the app took, from the moment it was asked for (the goal: under 5 s).
      if (!session.openedAt && session.gotPhoneAt) { // not for sessions carried over a restart
        session.openedAt = Date.now();
        const secs = (t) => ((t - session.createdAt) / 1000).toFixed(1);
        log('session', `${session.id.slice(0, 6)} ${app.name} is open, ${secs(session.openedAt)}s after it was asked for (phone after ${secs(session.gotPhoneAt || session.createdAt)}s, installed after ${secs(session.installedAt || session.createdAt)}s)`);
      }
      this.pool.finishPostLaunch(device);
      this.removeOtherApps(session, device);
      // The visitor's tab closed while the app was opening (its freeze was skipped, see armPause): freeze it now.
      if (!session.client) this.armPause(session);
    } finally {
      device.settingUp = false;
      this.pool.maintain();
    }

    // Keep a fresh screenshot of the app for the library.
    session.timers.shot = setTimeout(async () => {
      if (session.state !== 'running' || session.device !== device) return;
      const png = await screencap(device.serial).catch(() => null);
      store.saveScreenshot(app.id, png);
    }, 9000);
  }

  anglePrefix(session, device = session.device) {
    const { app } = session;
    if (!cfg.GUEST_ANGLE || !device || !SAFE_NAME.test(app.package) || device.anglePkg === app.package) return '';
    const mode = cfg.emulatorMode;
    if (mode.gpu === 'host' || String(mode.features || '').split(',').some((f) => f.trim() === '-Vulkan')) return '';
    device.anglePkg = app.package;
    return `settings put global angle_gl_driver_selection_pkgs '${app.package}'; settings put global angle_gl_driver_selection_values angle; `;
  }

  // The app draws through ANGLE inside the phone (OpenGL ES turned into Vulkan) instead of through the emulator's
  // SwiftShader OpenGL ES library, whose generated code kept crashing phones while apps were drawing. Android's own
  // per-app setting; it applies from the app's next start. Measured: same start time, same picture.
  async useAngle(session) {
    const cmd = this.anglePrefix(session);
    if (cmd && session.device) await shell(session.device.serial, cmd, { timeout: 10000 }).catch(() => {});
  }

  // Slim phones (Google's ATD image) have no home screen, only a black placeholder (EmptyHomeActivity). Home, or
  // Back out of the app, would leave visitors on a black screen, so there Home reopens the app, and after a Back
  // that lands on the placeholder the app is brought back, like a person tapping its icon again.
  async hasEmptyHome(device) {
    if (device.emptyHome === undefined) {
      const out = await shell(device.serial, 'cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME', { timeout: 8000 }).catch(() => '');
      if (/EmptyHomeActivity|fakesystemapp|No activity found/i.test(out)) device.emptyHome = true;
      else if (/\//.test(out)) device.emptyHome = false;
    }
    return Boolean(device.emptyHome);
  }

  // After Back or Home on such a phone, the app is brought back at once with the home screen's own "open app" signal.
  // If the app is still in front (Back went to its previous screen), Android ignores it, like tapping the icon of an
  // open app; if Back closed it, it returns where it was instead of starting over. Before (2026-12-11): a 0.9 s wait
  // and a check showed the black placeholder for about a second, and reopening could restart the app's screen.
  keepAppInFront(session) {
    const device = session.device;
    if (!device || session.state !== 'running') return;
    clearTimeout(session.timers.front);
    session.timers.front = setTimeout(async () => {
      if (session.device !== device || session.state !== 'running' || session.login) return;
      if (!(await this.hasEmptyHome(device))) return;
      this.bringToFront(session).catch(() => {});
    }, 250);
  }

  async bringToFront(session) {
    const { app, device } = session;
    if (!device || !SAFE_NAME.test(app.package)) return;
    if (!(app.activity && SAFE_NAME.test(app.activity))) return this.launch(session);
    // NEW_TASK | RESET_TASK_IF_NEEDED with MAIN/LAUNCHER: exactly what tapping the app's icon sends.
    await shell(device.serial, `am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -f 0x10200000 -n '${app.package}/${app.activity}' >/dev/null 2>&1`, { timeout: 15000 });
  }

  async launch(session, device = session.device, { applyAngle = false } = {}) {
    const { app } = session;
    if (!device) return;
    if (!SAFE_NAME.test(app.package)) throw new Error('Invalid package name');
    const prefix = applyAngle ? this.anglePrefix(session, device) : '';
    if (app.activity && SAFE_NAME.test(app.activity)) {
      const out = await shell(device.serial, `${prefix}am start -W -n '${app.package}/${app.activity}'`, { timeout: 60000 }).catch((e) => e.stdout || '');
      if (!/Error|Exception/.test(out)) return;
    }
    const out = await shell(device.serial, `${prefix}monkey -p '${app.package}' -c android.intent.category.LAUNCHER 1`, { timeout: 60000 }).catch((e) => e.stdout || '');
    if (/No activities found|monkey aborted/i.test(out)) throw new Error('This app has no screen that can be opened from the home screen.');
  }

  // The emulator crashed (it happens occasionally with software graphics): move the visitor to a fresh
  // phone with the app installed, instead of ending their session.
  recover(session) {
    if (session.state === 'ended') return;
    session.recoveries = (session.recoveries || 0) + 1;
    if (session.recoveries > 2) return this.end(session, 'The phone stopped unexpectedly, several times.', true);
    log('session', `${session.id.slice(0, 6)} phone crashed; moving to a fresh phone`);
    this.stopStream(session);
    clearTimeout(session.timers.shot);
    this.dropStates(session.device);
    session.device = null;
    session.streamRetries = 0;
    session.login = null;
    session.signedInAs = null;
    // The fresh phone starts with the normal phone screen; the screen the visitor had chosen is applied to it again
    // before the app opens (see setup).
    if (session.display) session.wantDisplay = { ...session.display };
    session.display = undefined;
    session.displayReady = false;
    session.touched = false; // the app on the fresh phone has not been used yet
    clearTimeout(session.timers.displayWarn);
    session.loginEpoch = (session.loginEpoch || 0) + 1;
    this.broadcast(session, { type: 'notice', text: 'The phone crashed. Starting a fresh one with your app.' });
    this.setState(session, 'queued', 'Starting a fresh phone');
    this.run(session).catch((err) => this.end(session, err.message, true));
  }

  // ---------- test accounts ----------

  // Saved sign-ins only work on the phone that made them (apps often encrypt logins with keys held in that
  // phone's keystore), so they are kept per phone and deleted when the phone is destroyed.
  stateFile(session, name) {
    const d = session.device;
    return path.join(cfg.DATA, 'phone-states', `${d.serial}-${d.startedAt}`, session.app.id, `${String(name).replace(/[^\w-]/g, '')}.tgz`);
  }

  // Never throws: Windows can briefly lock a file (an antivirus scan, a save still finishing), and an error here
  // used to stop crash detection for good and leave the phone "in use" forever. A locked folder is tried again
  // later; anything left over is removed at the next start.
  dropStates(device, later = true) {
    if (!device) return;
    const dir = path.join(cfg.DATA, 'phone-states', `${device.serial}-${device.startedAt}`);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (e) {
      log('session', `could not remove saved sign-ins of ${device.serial} yet (${e.code || e.message}); trying again shortly`);
      if (later) setTimeout(() => this.dropStates(device, false), 30000).unref();
    }
  }

  // Fast input for the sign-in automation: through the open scrcpy control channel when there is one.
  async fastIo(session) {
    const serial = session.device.serial;
    if (!session.device.display) {
      const out = await shell(serial, 'wm size', { timeout: 10000 }).catch(() => '');
      const sizes = out.match(/\d+x\d+/g) || ['720x1600'];
      const [w, h] = sizes[sizes.length - 1].split('x').map(Number);
      session.device.display = { w, h };
    }
    const { w: W, h: H } = session.device.display;
    const s = () => (session.stream && session.stream.size ? session.stream : null);
    // The accessibility helper fills fields and clicks buttons directly (instant, no keyboard). Typing is the fallback.
    const a11y = session.device.a11y && session.device.a11y.ready ? session.device.a11y : null;
    return {
      a11y,
      setText: a11y ? (n, v) => a11y.setText(n, v) : undefined,
      click: a11y ? (n) => a11y.click(n) : undefined,
      focus: a11y ? (n) => a11y.click(n) : undefined, // clicking a text field focuses it
      fieldState: a11y ? (n) => a11y.fieldState(n) : undefined,
      async tap(n, ui) {
        const stream = s();
        if (!stream) return void (await shell(serial, `input tap ${n.x} ${n.y}`, { timeout: 10000 }));
        const [w, h] = ui && ui.rotation % 2 ? [H, W] : [W, H];
        stream.touch(0, 0, n.x / w, n.y / h);
        await sleep(55);
        stream.touch(1, 0, n.x / w, n.y / h);
        await sleep(90);
      },
      async text(v) {
        const stream = s();
        if (!stream) return void (await typeText(serial, v, a11y));
        // Small paced bursts: a single blast can lose keystrokes while the app is busy.
        const chars = Array.from(v); // by character, so an emoji is never split in half
        for (let i = 0; i < chars.length; i += 2) {
          stream.text(chars.slice(i, i + 2).join(''));
          await sleep(22);
        }
        await sleep(60);
      },
      async del(n) {
        const stream = s();
        if (!stream) return void (await shell(serial, `input keyevent ${Array(Math.max(1, n)).fill(67).join(' ')}`, { timeout: 20000 }));
        for (let i = 0; i < n; i++) {
          stream.press(67);
          await sleep(12);
        }
        await sleep(60);
      },
      async clear() {
        const stream = s();
        if (!stream) return void (await shell(serial, 'input keycombination 113 29; input keyevent 67', { timeout: 10000 }).catch(() => {}));
        stream.press(29, 0x3000); // Ctrl+A
        stream.press(67); // Delete
        await sleep(30);
      },
      async key(code) {
        const stream = s();
        if (!stream) return void (await shell(serial, `input keyevent ${code}`, { timeout: 10000 }));
        stream.press(code);
        await sleep(60);
      },
      // Close the on-screen keyboard if it is open (Back only closes the keyboard; it does not leave the app).
      async hideKeyboard() {
        if (!(await keyboardShown(serial))) return;
        const stream = s();
        if (stream) stream.press(4);
        else await shell(serial, 'input keyevent 4', { timeout: 10000 });
        const t0 = Date.now();
        await sleep(150);
        while (Date.now() - t0 < 1500 && (await keyboardShown(serial))) await sleep(80);
        await sleep(180); // let the form slide back down
      },
      // Wait until the screen stops changing: at least `min` ms, at most `max` ms.
      async settle(min = 250, max = 2000) {
        const t0 = Date.now();
        await sleep(min);
        if (!s()) return void (await sleep(Math.max(0, Math.min(max, 900) - min)));
        while (Date.now() - t0 < max) {
          if (Date.now() - (session.lastFrameAt || 0) >= 160) return;
          await sleep(40);
        }
      },
    };
  }

  // What a sign-in needs from the phone, fetched in the background once the app is open, so pressing "Sign in as"
  // starts at once (it took about 2 s before the first step): the app's permission list, root, the screen size.
  warmSignIn(session, device) {
    const pkg = session.app.package;
    if (!SAFE_NAME.test(pkg) || !device) return;
    const serial = device.serial;
    grantEverything(serial, pkg).catch(() => {}); // reads the permission list once; granting waits for a sign-in
    // A phone that did not answer in time (null) is asked again at the first sign-in; only a real answer is kept.
    if (device.root === undefined) appstate.hasRoot(serial).then((r) => r !== null && device.root === undefined && (device.root = r)).catch(() => {});
    if (!device.display) {
      shell(serial, 'wm size', { timeout: 10000 })
        .then((out) => {
          const sizes = out.match(/\d+x\d+/g);
          if (!sizes || device.display) return;
          const [w, h] = sizes[sizes.length - 1].split('x').map(Number);
          device.display = { w, h };
        })
        .catch(() => {});
    }
  }

  // Stop pressed while signing in: the sign-in stops at its next step (it checks `current()`), and the app stays as it
  // is so the visitor can carry on by hand.
  cancelLogin(session) {
    const login = session.login;
    if (!login) return;
    session.loginEpoch = (session.loginEpoch || 0) + 1;
    session.login = null;
    log('session', `${session.id.slice(0, 6)} sign-in as "${login.label}" stopped by the visitor`);
    this.broadcast(session, { type: 'login', state: 'cancelled', id: login.id, label: login.label });
  }

  async loginAs(session, accountId) {
    if (session.state !== 'running' || session.login) return;
    await this.wake(session);
    // Waking can take a moment: a second press, or the end of the session, may have happened meanwhile.
    if (session.state !== 'running' || session.login || !session.device) return;
    const account = store.account(session.app, accountId);
    if (!account) return this.broadcast(session, { type: 'login', state: 'failed', label: '', message: 'That account no longer exists.' });
    const { app } = session;
    const serial = session.device.serial;
    const pkg = app.package;
    if (!SAFE_NAME.test(pkg)) return;
    const login = { id: account.id, label: account.name, step: '' };
    session.login = login;
    // A sign-in that was just stopped may still be finishing its current step: let it, so two never drive the phone.
    const stopping = session.loginRun;
    let finished;
    session.loginRun = new Promise((resolve) => (finished = resolve));
    session.signedInAs = null;
    const epoch = session.loginEpoch || 0;
    const current = () => epoch === (session.loginEpoch || 0) && session.state !== 'ended';
    // If the phone was replaced meanwhile, this sign-in no longer matters: stay quiet.
    const report = (state, extra = {}) => current() && this.broadcast(session, { type: 'login', state, id: account.id, label: account.name, step: login.step, ...extra });
    const step = (text) => {
      login.step = text;
      report('working');
    };
    log('session', `${session.id.slice(0, 6)} signing in as "${account.name}"`);
    const t0 = Date.now();
    const secs = () => ((Date.now() - t0) / 1000).toFixed(1);
    let release = null; // lets the screen turn again (holdRotation), once the sign-in is over
    try {
      if (stopping) await stopping;
      await session.stateBusy; // a background save of the previous account may still be running
      // The helper reads the screen in ~0.15 s instead of ~2 s. A sign-in pressed while it is still starting waits for it
      // (up to 15 s) instead of crawling along without it; one that failed to start is tried again.
      const dev = session.device;
      if (!(dev.a11y && dev.a11y.ready)) {
        const starting = dev.a11yStarting ? dev.a11yStart : this.pool.startHelper(dev, true);
        if (starting) {
          step('Getting the fast sign-in ready');
          const th = Date.now();
          await Promise.race([starting, sleep(15000)]).catch(() => {});
          if (!current()) return;
          log('session', `${session.id.slice(0, 6)}   waited ${((Date.now() - th) / 1000).toFixed(1)}s for the sign-in helper (${dev.a11y && dev.a11y.ready ? 'ready' : 'not ready; signing in without it'})`);
        }
      }
      // Root decides whether saved sign-ins and the wipe can be used. An answer that failed (null: a timeout on a busy
      // PC) is asked once more and, if still unknown, only treated as "no root" for this sign-in, never remembered.
      let root = dev.root;
      if (root === undefined) {
        let r = await appstate.hasRoot(serial);
        if (r === null && current()) r = await appstate.hasRoot(serial);
        if (!current()) return;
        if (r !== null) dev.root = r;
        else log('session', `${session.id.slice(0, 6)}   could not tell whether the phone has root; signing in without saved sign-ins this time`);
        root = r === true;
      }
      const startCmd = app.activity && SAFE_NAME.test(app.activity) ? `am start -W -n '${pkg}/${app.activity}' >/dev/null 2>&1` : `monkey -p '${pkg}' -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`;
      // Permissions survive logging out (they are not app data), so grant them once per phone.
      const device = session.device;
      device.granted = device.granted || new Set();
      const grants = device.granted.has(pkg) ? ':' : await grantEverything(serial, pkg);
      device.savedAt = device.savedAt || {};
      const phase = (name, since) => log('session', `${session.id.slice(0, 6)}   ${name} ${((Date.now() - since) / 1000).toFixed(1)}s`);
      // Press Home through the video connection (instant) so the app stops drawing before it is closed. The screen
      // is held the way it is first (holdRotation), and let go once the sign-in is over (finally, below).
      const homeNow = async () => {
        if (!release) release = await this.holdRotation(session);
        if (session.stream) session.stream.press(3);
        return Boolean(session.stream);
      };

      // (The account being left is not saved here: if it was changed by hand inside the app, its data would be
      // stored under the wrong name, and a later switch back would open the wrong account.)

      // 1) Fast path: put back this account's saved sign-in and reopen the app. It is checked before the phone is
      // handed back, never in the background while it is in use (resetting the app then would lose the visitor's work).
      const saved = this.stateFile(session, account.id);
      if (root && fs.existsSync(saved)) {
        step('Restoring saved sign-in');
        const tp = Date.now();
        await appstate.restore(serial, pkg, saved, { homeSent: await homeNow() });
        phase('restored files in', tp);
        const ts = Date.now();
        await shell(serial, `${grants}; ${startCmd}`, { timeout: 60000 });
        device.granted.add(pkg);
        phase('app opened in', ts);
        if (!current()) return;
        step('Checking the saved sign-in');
        const signedOut = await looksSignedOut(serial, pkg, app.loginTexts || [], device.a11y && device.a11y.ready ? device.a11y : null).catch(() => null);
        if (!current()) return;
        if (!signedOut) {
          device.savedAt[account.id] = fs.statSync(saved).mtimeMs; // the restored copy is this recent
          session.signedInAs = account.id;
          this.persistSoon();
          if (session.login === login) session.login = null;
          log('session', `${session.id.slice(0, 6)} restored "${account.name}" in ${secs()}s`);
          report('done', { seconds: Number(secs()), restored: true });
          return;
        }
        log('session', `${session.id.slice(0, 6)} saved sign-in for "${account.name}" was not accepted; signing in again`);
        fs.rmSync(saved, { force: true });
        step('The saved sign-in had expired. Signing in again');
      }

      // 2) Sign in by filling the form, as fast as the screen allows.
      const baseline = this.stateFile(session, '_baseline');
      let baselineTaken = false;
      let prepared = 0;
      const io = await this.fastIo(session);
      // Apps where instant filling did not work before are filled by typing (screen reads stay fast). 'typed' and
      // not the older 'type': that was recorded before instant filling waited for focus, so it is retried once.
      if (app.fillMode === 'typed') io.setText = undefined; // still focus fields and click buttons through the helper
      const attempt = (withIo) => signIn({
        serial,
        pkg,
        fields: account.fields,
        io: withIo,
        prepare: async () => {
          const tp = Date.now();
          // Just installed and opened, and not touched since: it is already signed out and on its first screen, so it
          // isn't cleared and reopened (about 3 s). Only once: a retry starts from a clean app.
          const fresh = session.freshApp && !session.touched && !(root && fs.existsSync(baseline));
          session.freshApp = false;
          // Or it already shows its sign-in screen (one quick read with the helper): nobody is signed in, so there is
          // nothing to clear either. Saves about 2.3 s (clearing 0.7 s, reopening 1.6 s, measured 2026-12-11).
          const onLogin = !fresh && (await onSignInScreen(serial, pkg, app.loginTexts || [], withIo.a11y).catch(() => false));
          if (fresh || onLogin) {
            await shell(serial, `settings put secure show_ime_with_hard_keyboard 0; ${grants}`, { timeout: 30000 }).catch(() => {});
            device.granted.add(pkg);
            phase(fresh ? 'app was freshly opened; signing in on it at once' : 'app is already on its sign-in screen; signing in on it at once', tp);
            prepared = Date.now();
            return;
          }
          const homeSent = await homeNow();
          if (root && fs.existsSync(baseline)) await appstate.restore(serial, pkg, baseline, { homeSent }); // skips intro screens
          else if (root) await appstate.wipe(serial, pkg, { homeSent });
          else await shell(serial, `${homeSent ? 'sleep 0.25' : 'input keyevent 3; sleep 0.4'}; am force-stop '${pkg}'; pm clear '${pkg}'`, { timeout: 30000 }); // background first: see appstate.js
          phase('signed out in', tp);
          const ts = Date.now();
          await shell(serial, `settings put secure show_ime_with_hard_keyboard 0; ${grants}; ${startCmd}`, { timeout: 60000 });
          device.granted.add(pkg);
          phase('app opened in', ts);
          prepared = Date.now();
        },
        launch: () => this.launch(session),
        onStep: step,
        onLoginScreen: async (labels) => {
          if (prepared) {
            phase('sign-in screen appeared', prepared);
            prepared = 0;
          }
          store.rememberLoginTexts(app.id, labels);
          // Remember the app as it looks on its first sign-in screen, so later sign-ins skip the intro screens.
          // Awaited: with instant filling the sign-in would otherwise finish first and the "signed-out" snapshot
          // would contain this account's login.
          if (root && !baselineTaken && !fs.existsSync(baseline)) {
            baselineTaken = true;
            await appstate.save(serial, pkg, baseline).catch(() => {});
          }
        },
        cancelled: () => !current(),
      });
      let result = await attempt(io);
      // Still on the sign-in screen because the phone is offline: the app could not reach its server. Say so (not
      // "check the saved details"), and don't retry by typing, which cannot help.
      const offline = !result.ok && current() && /^(Still on the sign-in screen|The app did not move past)/.test(result.message) && !(await this.pool.online(device).catch(() => true));
      if (offline) result = { ok: false, message: 'The phone has no internet, so the app could not reach its server. Your saved details are not the problem.' };
      // Safety net: if instant filling could not put the details in (so nothing was sent to the app's server), sign
      // in again by typing, and use typing for this app from now on. Never after something was sent: each send is
      // a real sign-in attempt, and apps lock accounts after a few failures.
      if (!offline && !result.ok && result.unsent && current() && io.setText) {
        log('session', `${session.id.slice(0, 6)} instant fill did not work for ${pkg} (${result.message}); signing in by typing`);
        step('Trying again by typing');
        result = await attempt({ ...io, setText: undefined });
        if (result.ok) {
          app.fillMode = 'typed';
          store.rememberFillMode(app.id, 'typed');
        }
      }
      log('session', `${session.id.slice(0, 6)} sign-in as "${account.name}" ${result.ok ? 'done' : result.handOver ? 'handed over' : 'failed'} in ${secs()}s${result.message ? `: ${result.message}` : ''}`);
      if (session.login === login) session.login = null;
      if (result.ok && current()) session.signedInAs = account.id;
      this.persistSoon();
      report(result.ok ? 'done' : result.handOver ? 'handover' : 'failed', { message: result.message, seconds: Number(secs()) }); // handover: the person types the next step (an OTP, a password not saved)
      // Save this sign-in so the next switch back takes seconds.
      if (result.ok && root && current()) {
        session.stateBusy = sleep(1500)
          .then(() => appstate.save(serial, pkg, saved))
          .then((bytes) => {
            device.savedAt[account.id] = Date.now();
            return bytes;
          })
          .then((bytes) => log('session', `${session.id.slice(0, 6)} saved sign-in for "${account.name}" (${Math.round(bytes / 1024)} KB)`))
          .catch((e) => log('session', `${session.id.slice(0, 6)} could not save sign-in: ${e.message}`));
      }
    } catch (e) {
      if (session.login === login) session.login = null;
      if (!e.cancelled) report('failed', { message: `Signing in stopped: ${e.message}` });
    } finally {
      finished();
      if (release) release();
      if (session.device) shell(serial, 'settings put secure show_ime_with_hard_keyboard 1', { timeout: 10000 }).catch(() => {});
    }
  }

  // Phone or tablet screen, portrait or landscape, switched on the running phone through Android's own display
  // settings: a tablet is the same phone told its screen is 800 x 1280 dp (TABLET), well past Android's 600 dp line
  // between phone and tablet, so apps show their tablet layouts. The video follows the new
  // shape by itself. The phone is thrown away after the session, so nothing has to be put back.
  async setDisplay(session, size, orient) {
    const want = {
      size: size === 'tablet' || size === 'phone' ? size : (session.wantDisplay && session.wantDisplay.size) || undefined,
      orient: orient === 'portrait' || orient === 'landscape' ? orient : (session.wantDisplay && session.wantDisplay.orient) || undefined,
    };
    // Chosen while the phone is still starting or the app is being installed: remembered, and applied once the
    // phone's own setup is done, before the app opens (see setup), so the app opens in that shape. A choice made
    // while loading used to be dropped (2026-12-12).
    session.wantDisplay = want;
    const device = session.device;
    if (!device || !(session.state === 'running' || session.displayReady)) return;
    // Already like this: nothing to do (the page asks again when the phone is ready).
    const now = session.display || { size: 'phone', orient: 'portrait' };
    if ((!size || size === now.size) && (!orient || orient === now.orient)) return this.broadcast(session); // the page stops waiting for a turn (player.js expectApplied)
    // The screen change goes first, so the phone starts turning at once (2026-12-14: the picked screen comes
    // first); the window/transition animation settings (for phones started before pool.waitForBoot set them) after.
    const cmds = [];
    if (size === 'tablet') cmds.push(`wm size ${TABLET.size}`, `wm density ${TABLET.density}`);
    else if (size === 'phone') cmds.push('wm size reset', 'wm density reset');
    if (orient === 'portrait' || orient === 'landscape') {
      cmds.push('settings put system accelerometer_rotation 0', `settings put system user_rotation ${orient === 'landscape' ? 1 : 0}`);
      if (session.rotationHold) {
        session.rotationHold = null; // picked during a sign-in or restart: this choice wins, the hold must not put the old one back
        cmds.push('wm fixed-to-user-rotation default');
      }
    }
    if (!cmds.length) return; // nothing asked
    cmds.push('settings put global window_animation_scale 0', 'settings put global transition_animation_scale 0');
    const t0 = Date.now();
    await this.wake(session);
    if (session.device !== device) return;
    await shell(device.serial, cmds.join('; '), { timeout: 15000 });
    if (size) device.display = undefined; // the screen size changed: the sign-in's cached size (fastIo, warmSignIn) is stale
    if (session.device !== device || session.state === 'ended') return; // the phone was replaced or the session ended meanwhile
    session.display = { size: size || (session.display && session.display.size) || 'phone', orient: orient || (session.display && session.display.orient) || 'portrait' };
    log('session', `${session.id.slice(0, 6)} screen: ${session.display.size}, ${session.display.orient} (applied in ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    session.displayAt = t0; // the video's next new size says when it showed (see startStream)
    // Some apps lock the screen's orientation (seen 2026-12-11: an app allowing only landscape on tablets). Then nothing turns,
    // which looked like a hang: say so instead.
    // On a busy PC the new shape can take well over 2.5 s to reach the video, so this does not judge early: it looks
    // every half second for up to WARN_AFTER ms and only speaks if the video never changed shape in all that time.
    // The video's size handler (startStream) clears session.displayAt when a new size arrives, so a changed size never warns.
    clearTimeout(session.timers.displayWarn);
    if (orient === 'portrait' || orient === 'landscape') {
      const WARN_AFTER = 12000;
      const look = () => {
        if (session.device !== device || session.state !== 'running' || session.displayAt !== t0) return; // moved on, or the size changed
        const sz = session.stream && session.stream.size;
        const shown = sz && (sz.w > sz.h ? 'landscape' : 'portrait');
        if (shown === orient) return;
        if (Date.now() - t0 < WARN_AFTER || !sz) {
          if (Date.now() - t0 < WARN_AFTER + 10000) session.timers.displayWarn = setTimeout(look, 500); // no video yet: keep waiting
          return;
        }
        session.displayAt = 0;
        log('session', `${session.id.slice(0, 6)}   ${session.app.package} keeps the screen in ${shown}`);
        this.broadcast(session, { type: 'info', kept: shown, text: `${session.app.name} keeps the screen in ${shown}, so it can't turn to ${orient}.` });
      };
      session.timers.displayWarn = setTimeout(look, 2500);
    }
    this.broadcast(session); // the page's rulers show the new size
  }

  // Types one saved value into whatever field is focused on the phone (for signing in by hand).
  // which: 'username' | 'password' | 'extra:<n>'
  async typeField(session, accountId, which) {
    if (!session.device) return;
    await this.wake(session);
    const account = store.account(session.app, accountId);
    if (!account) return;
    const extra = /^extra:(\d)$/.exec(which);
    const value = which === 'username' ? account.username : which === 'password' ? account.password : extra && account.extras[Number(extra[1])] ? account.extras[Number(extra[1])].value : '';
    if (!value) return;
    if (session.stream) session.stream.text(value);
    else await typeText(session.device.serial, value, session.device.a11y).catch(() => {});
  }

  async appAction(session, kind) {
    if (session.state !== 'running' || session.login) return;
    await this.wake(session);
    if (session.state !== 'running' || session.login) return; // a sign-in, a second press or the end came in while waking
    const pkg = session.app.package;
    if (!SAFE_NAME.test(pkg)) return;
    const device = session.device;
    if (!device) return;
    const gone = () => session.state === 'ended' || session.device !== device; // crashed meanwhile: see setup()
    if (kind === 'clear') session.signedInAs = null;
    const release = await this.holdRotation(session); // the screen stays as it is while the app goes Home and reopens
    this.setState(session, 'launching', kind === 'clear' ? `Clearing data and reopening ${session.app.name}` : `Restarting ${session.app.name}`);
    if (kind === 'clear' && device.root) await appstate.wipe(device.serial, pkg).catch(() => {}); // keeps keystore keys, so saved sign-ins stay usable
    else await shell(device.serial, `input keyevent 3; sleep 0.4; ${kind === 'clear' ? `pm clear '${pkg}'` : `am force-stop '${pkg}'`}`, { timeout: 30000 }).catch(() => {});
    if (gone()) return;
    await this.launch(session, device).catch(() => {});
    setTimeout(release, 1500); // the app has set its own orientation by then
    if (gone()) return;
    this.setState(session, 'running');
  }

  // Holds the screen turned the way the video shows it now while the app is sent Home and reopened (switching
  // accounts, Restart app, Clear data). Home shows the launcher, which takes the screen's own orientation, so an app
  // that keeps itself in landscape on a portrait screen (or the other way) turned for a few seconds and back
  // (2026-12-14). Android's fixed-to-user-rotation makes the screen ignore what apps ask for until it is let go.
  // Returns the function that lets go: the screen follows the app and the Phone menu's choice again.
  async holdRotation(session) {
    const device = session.device;
    const sz = session.stream && session.stream.size;
    if (!device || !sz) return () => {};
    const rot = sz.w > sz.h ? 1 : 0;
    const out = await shell(device.serial, `settings get system user_rotation; settings put system user_rotation ${rot}; wm fixed-to-user-rotation enabled`, { timeout: 10000 }).catch(() => null);
    if (out === null) return () => {};
    const before = (/^\s*([0-3])/.exec(String(out)) || [])[1] || '0';
    const hold = {};
    session.rotationHold = hold;
    return () => {
      if (session.rotationHold !== hold) return; // a new screen was picked meanwhile (setDisplay took over)
      session.rotationHold = null;
      if (session.device !== device || session.state === 'ended') return;
      shell(device.serial, `wm fixed-to-user-rotation default; settings put system user_rotation ${before}`, { timeout: 10000 }).catch(() => {});
    };
  }

  // ---------- browser connection ----------

  // Clamp the long edge the viewer asked for. Encoding only the pixels the browser shows keeps the phone's
  // (software) video encoder cheap, which is most of what makes the stream smooth.
  streamSize(requested) {
    const n = Number(requested);
    if (!Number.isFinite(n) || n <= 0) return cfg.MAX_SIZE;
    return Math.max(cfg.MIN_SIZE, Math.min(cfg.MAX_SIZE, Math.ceil(n / 16) * 16));
  }

  attach(session, ws, opts = {}) {
    // A connection that already closed before it got here never fires 'close' again: attaching it would leave the
    // session believing someone is watching, so its idle timer would never run and the phone stay in use.
    if (ws.readyState > 1) return this.armIdle(session);
    session.maxSize = this.streamSize(opts.max);
    if (session.client && session.client !== ws) {
      const old = session.client;
      session.client = null;
      this.stopStream(session);
      old.send(JSON.stringify({ type: 'replaced' }));
      old.close(4000, 'replaced');
    }
    if (session.state === 'ended') {
      ws.send(JSON.stringify(session.status()));
      ws.close(4001, 'ended');
      return;
    }
    session.client = ws;
    session.seen = true; // a tab has shown it (see create: only such sessions are continued by a new tab)
    clearTimeout(session.timers.idle);
    clearTimeout(session.timers.pause);
    session.hidden = false;
    this.broadcast(session);
    if (session.info) {
      this.broadcast(session, { type: 'info', text: session.info }); // e.g. why it runs on another kind of phone
      session.info = null;
    }
    if (session.login) this.broadcast(session, { type: 'login', state: 'working', id: session.login.id, label: session.login.label, step: session.login.step });
    if (session.device) this.wake(session).then(() => session.client === ws && session.state !== 'installing' && this.startStream(session)).catch(() => {});

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      this.onClientMessage(session, msg);
    });
    ws.on('close', () => {
      if (session.client !== ws) return;
      session.client = null;
      this.stopStream(session);
      this.armIdle(session);
      // Tab closed (or connection lost): freeze the phone while we wait to see if they come back.
      this.armPause(session);
    });
    ws.on('error', () => {});
  }

  // Nobody is watching: freeze the phone in a few seconds. Not while it is still being set up (an app being installed
  // or opened would stall until the visitor came back; setup freezes it itself when it finishes), nor while a sign-in runs.
  armPause(session) {
    clearTimeout(session.timers.pause);
    session.timers.pause = setTimeout(() => {
      const d = session.device;
      if (session.client || session.login || !d || session.state === 'ended' || d.settingUp) return;
      this.pool.pause(d, { trim: true });
    }, 3000);
  }

  // Make sure the session's phone is running (it may have been paused while nobody was watching).
  async wake(session) {
    clearTimeout(session.timers.pause);
    if (session.device && session.device.paused) await this.pool.resume(session.device);
  }

  // The visitor's tab was hidden or shown again. Switching to another tab and back must be instant, so the video
  // keeps running and the phone stays awake for PAUSE_HIDDEN_SECONDS (stopping the video at once meant 1-2 s of a
  // frozen picture on every return). Only after that is the video stopped and the phone frozen (0% CPU).
  onVisibility(session, hidden) {
    session.hidden = hidden;
    clearTimeout(session.timers.pause);
    if (hidden) {
      session.timers.pause = setTimeout(() => {
        if (!session.hidden) return;
        this.stopStream(session);
        if (!session.login && session.device && !session.device.settingUp) this.pool.pause(session.device);
      }, cfg.PAUSE_HIDDEN_SECONDS * 1000);
    } else if (session.device && session.client) {
      if (session.stream && !session.device.paused) return; // still live: nothing to restart
      const ws = session.client;
      this.wake(session).then(() => session.client === ws && !session.hidden && session.state !== 'installing' && this.startStream(session)).catch(() => {});
    }
  }

  armIdle(session) {
    if (session.state === 'ended') return;
    clearTimeout(session.timers.idle);
    session.timers.idle = setTimeout(() => {
      if (!session.client) this.end(session, 'Nobody was connected, so the phone was shut down.');
    }, cfg.IDLE_SECONDS * 1000);
  }

  startStream(session) {
    if (session.stream || !session.device || !session.client) return;
    const ws = session.client;
    const dev = session.device;
    const stream = new ScrcpyStream(dev.serial, {
      maxSize: session.maxSize || cfg.MAX_SIZE,
      pushed: Boolean(dev.scrcpyPushed),
      onPushed: () => {
        dev.scrcpyPushed = true;
      },
      onPushReset: () => {
        dev.scrcpyPushed = false;
      },
    });
    session.stream = stream;
    let dropping = false;
    let resetAt = 0;
    const live = () => session.stream === stream; // a stopped stream's last events must not reach the page

    stream.on('size', (size) => {
      if (!live()) return;
      if (session.displayAt && Date.now() - session.displayAt < 15000) {
        log('session', `${session.id.slice(0, 6)}   new screen shape on the video ${((Date.now() - session.displayAt) / 1000).toFixed(1)}s after it was asked for`);
        session.displayAt = 0;
      }
      this.broadcast(session, { type: 'size', ...size });
    });
    stream.on('clipboard', (text) => live() && this.broadcast(session, { type: 'clipboard', text }));
    stream.on('packet', (p) => {
      if (!live()) return;
      if (!p.config) session.lastFrameAt = Date.now();
      if (ws.readyState !== 1) return;
      // If the visitor's connection cannot keep up, skip frames until the next keyframe instead of building lag.
      if (!p.config) {
        if (dropping) {
          if (!p.key || ws.bufferedAmount > 256 * 1024) {
            // The request for a new keyframe can be lost (the encoder was restarting): ask again, or the picture
            // would stay frozen for good once the connection has caught up.
            if (ws.bufferedAmount <= 256 * 1024 && Date.now() - resetAt > 2000) {
              resetAt = Date.now();
              stream.simple(MSG.RESET_VIDEO);
            }
            return;
          }
          dropping = false;
        } else if (ws.bufferedAmount > 2 * 1024 * 1024) {
          dropping = true;
          resetAt = Date.now();
          stream.simple(MSG.RESET_VIDEO);
          return;
        }
      }
      const head = Buffer.alloc(9);
      head[0] = (p.config ? 1 : 0) | (p.key ? 2 : 0);
      head.writeBigUInt64BE(p.pts, 1);
      ws.send(Buffer.concat([head, p.data]), { binary: true });
    });
    stream.on('close', (reason) => {
      if (session.stream === stream) session.stream = null;
      if (stream.stoppedByUs || session.state === 'ended' || session.client !== ws || ws.readyState !== 1) return;
      // The phone's process is gone: the pool moves the session to a fresh phone right now (recover).
      if (session.device && this.pool.check(session.device)) return;
      // Otherwise keep retrying for ~15 s: if the phone stopped answering, the pool notices within ~8 s and moves the
      // session to a fresh phone, which is better than ending it here.
      if (session.streamRetries++ < 10) {
        log('session', `${session.id.slice(0, 6)} stream closed (${reason}), restarting`);
        // Skip if the session moved to a fresh phone meanwhile (still installing) or the visitor left. The first
        // retry is quick (the picture is frozen meanwhile); later ones wait longer for a phone that is struggling.
        const wait = session.streamRetries === 1 ? 250 : 1500;
        setTimeout(() => session.device && session.client === ws && session.state !== 'installing' && session.state !== 'ended' && this.startStream(session), wait);
      } else {
        this.end(session, 'Lost the connection to the phone screen.', true);
      }
    });
    stream.start().then(
      () => {
        session.streamRetries = 0;
      },
      (err) => {
        log('session', `${session.id.slice(0, 6)} stream failed: ${err.message}`);
        stream.close('start failed');
      },
    );
  }

  stopStream(session) {
    if (session.stream) {
      const s = session.stream;
      session.stream = null;
      s.stoppedByUs = true;
      s.close('stopped');
    }
  }

  // The viewer's display size changed a lot (e.g. full screen): restart the stream at the new size.
  resizeStream(session, requested) {
    const next = this.streamSize(requested);
    const prev = session.maxSize || cfg.MAX_SIZE;
    if (Math.abs(next - prev) / prev < 0.15) return;
    session.maxSize = next;
    if (!session.stream) return;
    this.stopStream(session);
    this.startStream(session);
  }

  onClientMessage(session, m) {
    const s = session.stream;
    if (['touch', 'key', 'text', 'scroll', 'nav'].includes(m.t) || (m.t === 'clip' && m.paste)) session.touched = true;
    const n = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo);
    switch (m.t) {
      case 'touch':
        if (s) s.touch(n(m.a, 0, 3) | 0, n(m.p, 0, 9) | 0, n(m.x, 0, 1), n(m.y, 0, 1), m.pr === undefined ? 1 : n(m.pr, 0, 1));
        break;
      case 'key':
        if (s) {
          const code = n(m.k, 0, 400) | 0;
          const meta = n(m.m, 0, 0x7fffffff) | 0;
          if (m.a === 0 || m.a === 1) s.key(m.a, code, meta, n(m.r, 0, 1000) | 0);
          else s.press(code, meta);
          if ((code === 4 || code === 3) && m.a !== 0) this.keepAppInFront(session);
        }
        break;
      case 'text':
        if (s && typeof m.s === 'string' && m.s.length) s.text(m.s.slice(0, 300));
        break;
      case 'scroll':
        if (s) s.scroll(n(m.x, 0, 1), n(m.y, 0, 1), n(m.h, -16, 16), n(m.v, -16, 16));
        break;
      case 'clip':
        if (s && typeof m.s === 'string') s.setClipboard(m.s, Boolean(m.paste));
        break;
      case 'nav':
        if (!s) break;
        if (m.k === 'home' && session.device && session.device.emptyHome) this.bringToFront(session).catch(() => {}); // see keepAppInFront
        else if (KEYCODE[m.k]) s.press(KEYCODE[m.k]);
        if (m.k === 'back' || m.k === 'home') this.keepAppInFront(session);
        else if (m.k === 'rotate') s.simple(MSG.ROTATE);
        else if (m.k === 'notifications') s.simple(MSG.EXPAND_NOTIFICATIONS);
        else if (m.k === 'quicksettings') s.simple(MSG.EXPAND_SETTINGS);
        else if (m.k === 'collapse') s.simple(MSG.COLLAPSE_PANELS);
        break;
      case 'reset-video':
        if (s) s.simple(MSG.RESET_VIDEO);
        break;
      case 'visibility':
        this.onVisibility(session, Boolean(m.hidden));
        break;
      case 'quality':
        this.resizeStream(session, m.max);
        break;
      case 'app':
        if (m.k === 'restart' || m.k === 'clear') this.appAction(session, m.k).catch(() => {});
        break;
      case 'login':
        if (typeof m.a === 'string') this.loginAs(session, m.a).catch(() => {});
        break;
      case 'login-cancel':
        this.cancelLogin(session);
        break;
      case 'display':
        this.setDisplay(session, m.size, m.orient).catch(() => {});
        break;
      case 'type':
        if (typeof m.a === 'string' && typeof m.f === 'string') this.typeField(session, m.a, m.f).catch(() => {});
        break;
      case 'ping':
        this.broadcast(session, { type: 'pong', t: m.t0 });
        break;
      default:
    }
  }

  end(session, reason = 'Session ended.', error = false, { close = false } = {}) {
    if (session.state === 'ended') return;
    session.state = 'ended';
    if (close) session.closeTab = true;
    session.message = reason;
    session.error = error;
    for (const t of Object.values(session.timers)) clearTimeout(t);
    this.stopStream(session);
    this.pool.cancel(session);
    if (session.device) {
      this.pool.release(session.device); // first: the phone must never stay "in use" with no session
      this.dropStates(session.device);
    }
    session.device = null;
    this.broadcast(session, { ...session.status(), error });
    log('session', `${session.id.slice(0, 6)} ended: ${reason}`);
    this.persistSoon();
    // Keep the record briefly so a reconnecting page learns why it ended.
    setTimeout(() => this.sessions.delete(session.id), 10 * 60000);
  }

  async endAll() {
    for (const s of this.sessions.values()) this.end(s, 'The server is restarting.');
  }
}

module.exports = { SessionManager };
